/**
 * E2E: the Gate client against a real D-Bus session bus (a private
 * dbus-daemon) and a fake org.hitl.elevation service, exercising the full
 * signal-driven lifecycle: connect, snapshot, Requested/Resolved signals,
 * gate down/up, bus death.
 *
 * Skipped when dbus-daemon is not available (the dev container gains it
 * via the Containerfile; `sandbox-provision` then enables this suite).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import dbus from "dbus-next";
import { Gate, type GateEntry, type Resolution } from "../../src/gate.js";
import { findDbusDaemon } from "./bus.js";

const dbusDaemon = findDbusDaemon();

function withTimeout<T>(p: Promise<T>, ms = 5000): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms)),
  ]);
}

/** A faithful-enough fake of the stewart hitl gate service. */
class Elevation extends dbus.interface.Interface {
  rows: Array<[string, string, string, bigint, string]> = [];
  resolves: Array<[string, string, string]> = [];
  private sigRequested: [string, string, string] = ["", "", ""];
  private sigResolved: [string, string, string] = ["", "", ""];

  constructor() {
    super("org.hitl.elevation");
  }

  List(): unknown[] {
    return this.rows;
  }
  Resolve(id: string, decision: string, reason: string): void {
    this.resolves.push([id, decision, reason]);
    this.rows = this.rows.filter((r) => r[0] !== id);
  }
  Requested(): [string, string, string] {
    return this.sigRequested;
  }
  Resolved(): [string, string, string] {
    return this.sigResolved;
  }
  emitRequested(id: string, summary: string, detail: string): void {
    this.sigRequested = [id, summary, detail];
    this.Requested();
  }
  emitResolved(id: string, decision: string, reason: string): void {
    this.sigResolved = [id, decision, reason];
    this.Resolved();
  }
}

(Elevation as unknown as {
  configureMembers(m: {
    methods: Record<string, { inSignature?: string; outSignature?: string }>;
    signals: Record<string, { signature: string }>;
  }): void;
}).configureMembers({
  methods: {
    // Same signatures as the real gate: age is u64 ("t").
    List: { outSignature: "a(sssts)" },
    Resolve: { inSignature: "sss" },
  },
  signals: {
    Requested: { signature: "sss" },
    Resolved: { signature: "sss" },
  },
});

function startFakeGate(): Promise<{ bus: dbus.MessageBus; iface: Elevation }> {
  return new Promise((resolve, reject) => {
    const bus = dbus.sessionBus();
    bus.once("error", reject);
    bus.once("connect", async () => {
      try {
        await bus.requestName("org.hitl.elevation", 0);
        const iface = new Elevation();
        bus.export("/elevation", iface);
        resolve({ bus, iface });
      } catch (e) {
        reject(e);
      }
    });
  });
}

test("gate e2e: full lifecycle on a private bus", {
  skip: dbusDaemon ? false : "dbus-daemon not available",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stewart-e2e-"));
  const address = `unix:path=${join(dir, "bus")}`;
  const daemon = spawn(dbusDaemon!, ["--session", `--address=${address}`, "--nofork"], {
    stdio: "ignore",
  });
  daemon.unref();

  let gate: Gate | null = null;
  t.after(() => {
    gate?.close();
    if (!daemon.killed) daemon.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  // Wait for the bus socket.
  const deadline = Date.now() + 5000;
  while (!existsSync(join(dir, "bus")) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(existsSync(join(dir, "bus")), "dbus-daemon did not start");
  process.env.DBUS_SESSION_BUS_ADDRESS = address;

  const fake = await withTimeout(startFakeGate());

  await t.test("connects, sees the gate up, decodes the snapshot (u64 age -> number)", async () => {
    gate = new Gate();
    fake.iface.rows = [
      ["r1", "sudo apt install foo", "sudo apt install foo", 42n, "pending"],
      ["r2", "old approved", "old approved", 3700n, "approved"],
    ];
    await withTimeout(gate.connect());
    assert.equal(gate.gateUp, true);
    const entries = await withTimeout(gate.list());
    assert.deepEqual(entries, [
      { id: "r1", summary: "sudo apt install foo", detail: "sudo apt install foo", ageSecs: 42, status: "pending" },
      { id: "r2", summary: "old approved", detail: "old approved", ageSecs: 3700, status: "approved" },
    ]);
  });

  await t.test("Requested signal reaches onRequested", async () => {
    assert.ok(gate);
    const g = gate;
    const req = new Promise<GateEntry>((r) => g.onRequested(r));
    fake.iface.emitRequested("r3", "reboot", "systemctl reboot");
    const e = await withTimeout(req);
    assert.deepEqual(e, { id: "r3", summary: "reboot", detail: "systemctl reboot", ageSecs: 0, status: "pending" });
  });

  await t.test("resolve round-trips; Resolved signal reaches onResolved", async () => {
    assert.ok(gate);
    const g = gate;
    const resolved = new Promise<Resolution>((r) => g.onResolved(r));
    await withTimeout(g.resolve("r3", "approve", "pi-tui"));
    assert.deepEqual(fake.iface.resolves, [["r3", "approve", "pi-tui"]]);
    fake.iface.emitResolved("r3", "approve", "pi-tui");
    const r = await withTimeout(resolved);
    assert.deepEqual(r, { id: "r3", decision: "approve", reason: "pi-tui" });
  });

  await t.test("gate down releases the name -> onGateDown; restart -> onGateUp", async () => {
    assert.ok(gate);
    const g = gate;
    const down = new Promise<void>((r) => g.onGateDown(r));
    fake.bus.disconnect();
    await withTimeout(down);
    assert.equal(g.gateUp, false);
    assert.rejects(g.list(), /gate not connected/);

    // Register before triggering: the daemon emits NameOwnerChanged the
    // moment the fake re-acquires the name, and dbus-next does not buffer
    // signals for listeners registered afterwards. (startFakeGate resolves
    // only after requestName, so the signal may already be dispatched by
    // the time an after-the-fact listener is added — a race that flips
    // with event-loop scheduling.)
    const up = new Promise<void>((r) => g.onGateUp(r));
    const fake2 = await withTimeout(startFakeGate());
    await withTimeout(up);
    assert.equal(g.gateUp, true);
    fake2.iface.rows = [["r4", "fresh", "fresh", 7n, "pending"]];
    const entries = await withTimeout(g.list());
    assert.deepEqual(entries.map((e) => e.id), ["r4"]);
  });

  await t.test("bus death -> onBusDead", async () => {
    assert.ok(gate);
    const g = gate;
    const busDead = new Promise<void>((r) => g.onBusDead(r));
    daemon.kill("SIGKILL");
    await withTimeout(busDead);
    assert.equal(g.gateUp, false);
  });
});

test("gate e2e: connect() rejects (does not hang) when the bus is unreachable", {
  skip: dbusDaemon ? false : "dbus-daemon not available",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stewart-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${join(dir, "nonexistent")}`;
  const gate = new Gate();
  await assert.rejects(withTimeout(gate.connect(), 5000), /gate closed/);
  gate.close();
});
