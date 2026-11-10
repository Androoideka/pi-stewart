import test from "node:test";
import assert from "node:assert/strict";
import {
  StewartSurface,
  type SurfaceUI,
  type SurfaceOptions,
} from "../src/surface.js";
import type { GateClient, GateEntry, Resolution } from "../src/gate.js";

const tick = () => new Promise((r) => setImmediate(r));

// Flush microtasks + any armed timers of the given ms.
async function settle(ms = 0): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
  await tick();
}

function entry(id: string, status = "pending"): GateEntry {
  return { id, summary: `sum-${id}`, detail: `cmd-${id}`, ageSecs: 1, status };
}

class FakeUI implements SurfaceUI {
  hasUI = true;
  notifications: Array<[string, string | undefined]> = [];
  status: string | undefined;
  dialogs: Array<{
    title: string;
    options: string[];
    signal?: AbortSignal;
    resolve: (v: string | undefined) => void;
  }> = [];
  inputs: Array<{
    title: string;
    placeholder?: string;
    signal?: AbortSignal;
    resolve: (v: string | undefined) => void;
  }> = [];

  select(title: string, options: string[], opts?: { signal?: AbortSignal }) {
    return new Promise<string | undefined>((resolve) => {
      const d = { title, options, signal: opts?.signal, resolve };
      this.dialogs.push(d);
      opts?.signal?.addEventListener("abort", () => resolve(undefined));
    });
  }
  input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }) {
    return new Promise<string | undefined>((resolve) => {
      const d = { title, placeholder, signal: opts?.signal, resolve };
      this.inputs.push(d);
      opts?.signal?.addEventListener("abort", () => resolve(undefined));
    });
  }
  // Mirrors the adapter in index.ts: headless sessions get no UI calls.
  notify(message: string, type?: "info" | "warning" | "error"): void {
    if (this.hasUI) this.notifications.push([message, type]);
  }
  setStatus(_key: string, text: string | undefined): void {
    if (this.hasUI) this.status = text;
  }

  get lastDialog() {
    return this.dialogs[this.dialogs.length - 1];
  }
  async answerLast(option: string | undefined): Promise<void> {
    const d = this.lastDialog;
    assert.ok(d, "no open dialog");
    d.resolve(option);
    await settle();
  }
  async answerLastInput(text: string | undefined): Promise<void> {
    const d = this.inputs[this.inputs.length - 1];
    assert.ok(d, "no open input");
    d.resolve(text);
    await settle();
  }
  note(prefix: string): string {
    return this.notifications
      .filter(([m]) => m.startsWith(prefix))
      .map(([m, t]) => `${m}${t ? ` [${t}]` : ""}`)
      .join(" | ");
  }
}

class FakeGate implements GateClient {
  gateUp = false;
  entries: GateEntry[] = [];
  resolves: Array<[string, "approve" | "deny", string]> = [];
  connectCalls = 0;
  closeCalls = 0;
  connectFail = false;
  private upCbs = new Set<() => void>();
  private downCbs = new Set<() => void>();
  private busDeadCbs = new Set<() => void>();
  private requestedCbs = new Set<(e: GateEntry) => void>();
  private resolvedCbs = new Set<(r: Resolution) => void>();

  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.connectFail) throw new Error("bus failed");
  }
  async list(): Promise<GateEntry[]> {
    if (!this.gateUp) throw new Error("gate not up");
    return this.entries;
  }
  resolveFail: string | null = null;
  async resolve(id: string, decision: "approve" | "deny", reason: string): Promise<void> {
    if (!this.gateUp) throw new Error("gate not up");
    if (this.resolveFail) throw new Error(this.resolveFail);
    this.resolves.push([id, decision, reason]);
    // The real gate emits Resolved before replying to the method; keep
    // that ordering so the double-report path is exercised.
    this.fireResolved({ id, decision, reason });
  }
  onGateUp(cb: () => void): void { this.upCbs.add(cb); }
  onGateDown(cb: () => void): void { this.downCbs.add(cb); }
  onBusDead(cb: () => void): void { this.busDeadCbs.add(cb); }
  onRequested(cb: (e: GateEntry) => void): void { this.requestedCbs.add(cb); }
  onResolved(cb: (r: Resolution) => void): void { this.resolvedCbs.add(cb); }
  close(): void { this.closeCalls++; }

  // test drivers
  fireUp(): void { this.gateUp = true; for (const cb of this.upCbs) cb(); }
  fireDown(): void { this.gateUp = false; for (const cb of this.downCbs) cb(); }
  fireBusDead(): void { this.gateUp = false; for (const cb of this.busDeadCbs) cb(); }
  fireRequested(e: GateEntry): void { for (const cb of this.requestedCbs) cb(e); }
  fireResolved(r: Resolution): void { for (const cb of this.resolvedCbs) cb(r); }
}

async function boot(
  gate: FakeGate,
  ui: FakeUI,
  opts: SurfaceOptions = {},
): Promise<StewartSurface> {
  const surface = new StewartSurface(gate, ui, opts);
  await surface.start();
  return surface;
}

test("gate up on connect: snapshot requests become dialogs", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.entries = [entry("r1"), entry("r2")];
  gate.fireUp();
  const surface = await boot(gate, ui);
  assert.equal(surface.state, "up");
  assert.equal(ui.dialogs.length, 1); // one at a time
  assert.deepEqual(ui.lastDialog.options, ["Approve", "Deny", "Deny with reason…"]);
  assert.match(ui.note("sum-r1"), /\$ cmd-r1/); // details as a chat line
  await surface.stop();
});

test("selector approves, then the queued dialog opens", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  gate.fireRequested(entry("r2"));
  await settle();
  assert.equal(ui.dialogs.length, 1);
  assert.match(ui.note("sum-r1"), /\$ cmd-r1/);
  await ui.answerLast("Approve");
  assert.deepEqual(gate.resolves, [["r1", "approve", ""]]);
  assert.equal(ui.dialogs.length, 2);
  assert.match(ui.note("sum-r2"), /\$ cmd-r2/);
  await ui.answerLast("Deny");
  assert.deepEqual(gate.resolves, [["r1", "approve", ""], ["r2", "deny", ""]]);
  assert.match(ui.note("stewart: r1 approved"), /approved/);
  assert.match(ui.note("stewart: r2 denied"), /denied/);
  await surface.stop();
});

test("deny with reason: the reason is recorded", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  await ui.answerLast("Deny with reason…");
  assert.equal(ui.inputs.length, 1); // reason input is open
  assert.match(ui.inputs[0].placeholder ?? "", /history/);
  await ui.answerLastInput("risky: touches /etc");
  assert.deepEqual(gate.resolves, [["r1", "deny", "risky: touches /etc"]]);
  assert.match(ui.note("stewart: r1 denied"), /denied/);
  await surface.stop();
});

test("own decision: the Resolved signal does not double-report", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  await ui.answerLast("Deny with reason…");
  await ui.answerLastInput("because");
  const lines = ui.notifications.filter(([m]) => m.startsWith("stewart: r1"));
  assert.deepEqual(lines, [["stewart: r1 denied", "warning"]]);
  await surface.stop();
});

test("esc on the selector is a plain deny", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  await ui.answerLast(undefined);
  assert.deepEqual(gate.resolves, [["r1", "deny", ""]]);
  assert.equal(ui.inputs.length, 0);
  await surface.stop();
});

test("empty reason input is a plain deny", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  await ui.answerLast("Deny with reason…");
  await ui.answerLastInput("   ");
  assert.deepEqual(gate.resolves, [["r1", "deny", ""]]);
  await surface.stop();
});

test("gate down while the reason input is open: no decision recorded", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  await ui.answerLast("Deny with reason…");
  assert.equal(ui.inputs.length, 1);
  gate.fireDown();
  await settle();
  assert.equal(gate.resolves.length, 0);
  assert.equal(ui.inputs[0].signal?.aborted, true);
  await surface.stop();
});

test("resolved elsewhere: dialog dismissed, no Resolve recorded", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  assert.equal(ui.dialogs.length, 1);
  gate.fireResolved({ id: "r1", decision: "approve", reason: "from CLI" });
  await settle();
  assert.equal(gate.resolves.length, 0);
  assert.equal(ui.lastDialog.signal?.aborted, true);
  assert.match(ui.note("stewart: r1 approve"), /from CLI/);
  await surface.stop();
});

test("gate down: open dialogs dismissed with a warning", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  assert.equal(ui.dialogs.length, 1);
  gate.fireDown();
  await settle();
  assert.equal(surface.state, "gate-down");
  assert.equal(ui.lastDialog.signal?.aborted, true);
  assert.match(ui.note("stewart: gate went down"), /dropped/);
  await surface.stop();
});

test("bus dead: warns, retries the reconnect, then picks up requests", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.connectFail = true;
  const surface = await boot(gate, ui, { reconnectMs: 20 });
  assert.equal(surface.state, "bus-dead");
  assert.match(ui.note("stewart: session bus lost"), /retrying/);

  gate.connectFail = false;
  await settle(60); // let the retry fire
  assert.equal(gate.connectCalls, 2);
  assert.equal(surface.state, "gate-down"); // bus back, gate still down

  gate.fireUp();
  await settle();
  assert.equal(surface.state, "up");
  gate.fireRequested(entry("r9"));
  await settle();
  assert.equal(ui.dialogs.length, 1);
  assert.match(ui.note("sum-r9"), /\$ cmd-r9/);
  await surface.stop();
});

test("bus dies mid-dialog: dialog dismissed, no per-request noise", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  gate.fireBusDead();
  await settle();
  assert.equal(surface.state, "bus-dead");
  assert.equal(ui.lastDialog.signal?.aborted, true);
  assert.equal(ui.note("stewart: could not record"), "");
  await surface.stop();
});

test("headless: no dialogs, no status", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  ui.hasUI = false;
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  assert.equal(ui.dialogs.length, 0);
  assert.equal(gate.resolves.length, 0); // no UI -> no decision
  assert.equal(ui.status, undefined);
  await surface.stop();
});

test("stop: closes the gate and aborts open dialogs", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  surface.stop();
  assert.equal(gate.closeCalls, 1);
  assert.equal(ui.lastDialog.signal?.aborted, true);
  assert.equal(ui.status, undefined);
});

test("lost race: gate says no pending request -> resolved elsewhere, no error", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  gate.resolveFail = "no pending request r1";
  await ui.answerLast("Approve");
  assert.equal(ui.dialogs.length, 1); // no second dialog (only one was tracked)
  assert.match(ui.note("stewart:"), /r1 was resolved elsewhere/);
  assert.ok(!ui.note("stewart:").includes("could not record"));
  await surface.stop();
});

test("resolve failure that is not a lost race still warns", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.fireRequested(entry("r1"));
  await settle();
  gate.resolveFail = "boom";
  await ui.answerLast("Approve");
  assert.match(ui.note("stewart:"), /could not record decision for r1: boom/);
  await surface.stop();
});

test("report formats ages for old entries", async () => {
  const gate = new FakeGate();
  const ui = new FakeUI();
  gate.fireUp();
  const surface = await boot(gate, ui);
  gate.entries = [
    { ...entry("r1"), ageSecs: 59 },
    { ...entry("r2"), ageSecs: 75 },
    { ...entry("r3"), ageSecs: 3700 },
  ];
  const report = await surface.report();
  assert.match(report, /PENDING r1 \(59s\)/);
  assert.match(report, /PENDING r2 \(1m\)/);
  assert.match(report, /PENDING r3 \(1h\)/);
  await surface.stop();
});
