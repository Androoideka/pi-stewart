/**
 * Full-chain E2E: the real stewart binaries (hitl-gate daemon + agent-shell
 * caller) against a private dbus-daemon, with the pi-stewart Gate client as
 * the deciding surface. Validates zbus <-> @httptoolkit/dbus-native interop (introspection,
 * u64 ages, signals) and the whole protocol: approve, deny, and
 * caller-death cancellation.
 *
 * Skipped when dbus-daemon or the stewart binaries are not available
 * (installed release, .sandbox/bin copy, or a local source build).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Gate, type GateEntry, type Resolution } from "../../src/gate.js";
import { findDbusDaemon } from "./bus.js";

const here = dirname(fileURLToPath(import.meta.url));
// The stewart binaries, in preference order:
// 1. the installed release (~/.local/bin — install-stewart's target; on the
//    host that's the real install, in the sandbox the HOME differs)
// 2. the project-local copy (.sandbox/bin — the sandbox can't see the host's
//    home, so the release binaries are copied in; gitignored)
// 3. a local source build (research/stewart/target/debug) — last resort;
//    debug builds go stale silently (a binary built before a protocol fix
//    hangs the suite for no visible reason)
const projectRoot = join(here, "../..");
const stuartCandidates = [
  join(process.env.HOME ?? "", ".local", "bin"),
  join(projectRoot, ".sandbox", "bin"),
  join(projectRoot, "research", "stewart", "target", "debug"),
];
const STUART = stuartCandidates.find((p) => existsSync(join(p, "hitl-gate")));
const gateBin = STUART ? join(STUART, "hitl-gate") : "";
const shellBin = STUART ? join(STUART, "agent-shell") : "";

const dbusDaemon = findDbusDaemon();
const have = dbusDaemon !== null && STUART !== undefined && existsSync(shellBin);

function withTimeout<T>(p: Promise<T>, ms = 10000): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

interface ShellRun {
  proc: ChildProcess;
  done: Promise<{ code: number | null; out: string; err: string }>;
}

function runShell(command: string, cwd: string): ShellRun {
  const proc = spawn(shellBin, ["-c", command], { cwd, env: process.env });
  let out = "";
  let err = "";
  proc.stdout.on("data", (d) => (out += String(d)));
  proc.stderr.on("data", (d) => (err += String(d)));
  const done = new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
    proc.on("close", (code) => resolve({ code, out, err }));
  });
  return { proc, done };
}

test("full chain: agent-shell -> hitl-gate -> Gate client", {
  skip: have ? false : "dbus-daemon or stewart binaries not available (looked in ~/.local/bin, .sandbox/bin, target/debug)",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stewart-full-"));
  const address = `unix:path=${join(dir, "bus")}`;
  const bus = spawn(dbusDaemon!, ["--session", `--address=${address}`, "--nofork"], {
    stdio: "ignore",
  });
  bus.unref();

  let client: Gate | null = null;
  const shells: ChildProcess[] = [];
  t.after(() => {
    client?.close();
    for (const s of shells) if (!s.killed) s.kill("SIGKILL");
    if (!gate.killed) gate.kill("SIGKILL");
    if (!bus.killed) bus.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  const deadline = Date.now() + 5000;
  while (!existsSync(join(dir, "bus")) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(join(dir, "bus")), "dbus-daemon did not start");
  process.env.DBUS_SESSION_BUS_ADDRESS = address;

  // the gate only after the bus is up: its session-bus connect fails
  // (and the process exits) if the socket does not exist yet
  const gate = spawn(gateBin, [], { env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: address }, stdio: "ignore" });
  gate.unref();

  client = new Gate();
  await withTimeout(client.connect());
  // the gate may take a moment to acquire its name (or come up after us);
  // the NameOwnerChanged path covers that
  if (!client.gateUp) {
    await withTimeout(new Promise<void>((r) => client.onGateUp(r)));
  }
  assert.equal(client.gateUp, true, "real hitl-gate should be visible on the bus");

  const shellCwd = mkdtempSync(join(dir, "cwd-"));

  await t.test("approve: agent-shell runs the command, exit 0", async () => {
    assert.ok(client);
    const c = client;
    const requested = new Promise<GateEntry>((r) => c.onRequested(r));
    const resolved = new Promise<Resolution>((r) => c.onResolved(r));
    const run = runShell("local --reason 'e2e approve' -- echo E2E-APPROVED", shellCwd);
    shells.push(run.proc);

    const e = await withTimeout(requested);
    assert.equal(e.status, "pending");
    assert.equal(e.summary, "e2e approve");
    assert.match(e.detail, /echo E2E-APPROVED/);

    await withTimeout(c.resolve(e.id, "approve", "pi-tui"));
    const r = await withTimeout(resolved);
    assert.deepEqual(r, { id: e.id, decision: "approve", reason: "pi-tui" });

    const { code, out } = await withTimeout(run.done);
    assert.equal(code, 0);
    assert.match(out, /E2E-APPROVED/);
  });

  await t.test("deny: the command never runs, exit 3", async () => {
    assert.ok(client);
    const c = client;
    const requested = new Promise<GateEntry>((r) => c.onRequested(r));
    const run = runShell("local --reason 'e2e deny' -- echo SHOULD-NOT-RUN", shellCwd);
    shells.push(run.proc);

    const e = await withTimeout(requested);
    await withTimeout(c.resolve(e.id, "deny", "pi-tui"));
    const { code, out } = await withTimeout(run.done);
    assert.equal(code, 3);
    assert.ok(!out.includes("SHOULD-NOT-RUN"));
  });

  await t.test("cancellation: killing the caller drops the request as cancelled", async () => {
    assert.ok(client);
    const c = client;
    const requested = new Promise<GateEntry>((r) => c.onRequested(r));
    const resolved = new Promise<Resolution>((r) => c.onResolved(r));
    const run = runShell("local --reason 'e2e cancel' -- sleep 30", shellCwd);
    shells.push(run.proc);

    const e = await withTimeout(requested);
    run.proc.kill("SIGKILL"); // what the harness does on abort
    const r = await withTimeout(resolved);
    assert.equal(r.id, e.id);
    assert.equal(r.decision, "cancelled");
    const { code } = await withTimeout(run.done);
    assert.equal(code, null); // SIGKILL
  });

  await t.test("history: List() shows the resolved entries with u64 ages", async () => {
    assert.ok(client);
    const entries = await withTimeout(client.list());
    const approved = entries.find((e) => e.summary === "e2e approve");
    assert.ok(approved, "approved request should be in history");
    assert.equal(approved!.status, "approved");
    assert.equal(typeof approved!.ageSecs, "number");
  });
});
