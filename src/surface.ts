/**
 * The TUI surface: turns each pending gate request into a selector dialog
 * (one at a time) and records the decision with Resolve().
 *
 * Fully event-driven — nothing is polled:
 *   - requests arrive as Requested signals
 *   - resolutions (from any surface) arrive as Resolved signals
 *   - the gate's death arrives as NameOwnerChanged (empty new owner):
 *     its in-memory requests are gone and their callers fail fast, so
 *     open dialogs are dismissed
 *   - the bus's death arrives as a connection error: the only retry in
 *     the system (10s), then a full reconnect + re-snapshot
 *
 * Every state transition goes through reconcile(pendingSet), so signal
 * and snapshot triggers share one logic path. Requests resolved by
 * another surface (desktop notification, hitl CLI) are detected and
 * their dialogs dismissed; the outcome is reported, never re-decided.
 */
import type { GateClient, GateEntry, Resolution } from "./gate.js";

export interface SurfaceUI {
  readonly hasUI: boolean;
  select(
    title: string,
    options: string[],
    opts?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  input(
    title: string,
    placeholder?: string,
    opts?: { signal?: AbortSignal },
  ): Promise<string | undefined>;
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
}

export interface SurfaceOptions {
  /** Reconnect retry interval after a session-bus death. Default 10s. */
  reconnectMs?: number;
}

interface Tracked {
  entry: GateEntry;
  dialog: AbortController | null;
}

const STATUS_KEY = "stewart";

type State = "starting" | "up" | "gate-down" | "bus-dead";

export class StewartSurface {
  private gate: GateClient;
  private ui: SurfaceUI;
  private tracked = new Map<string, Tracked>();
  private dialogQueue: string[] = [];
  private activeDialogId: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private state_: State = "starting";
  private gateDownNotified = false;
  private busDeadNotified = false;
  private opts: Required<SurfaceOptions>;
  /** Decisions we sent but whose method reply has not landed yet. The
   *  gate emits Resolved before replying to Resolve, so the signal for
   *  our own decision usually arrives first: matching it here stops the
   *  signal handler from reporting what answer() is about to report. */
  private pendingDecisions = new Map<string, { decision: "approve" | "deny"; reason: string }>();

  constructor(gate: GateClient, ui: SurfaceUI, opts: SurfaceOptions = {}) {
    this.gate = gate;
    this.ui = ui;
    this.opts = { reconnectMs: 10_000, ...opts };
    this.gate.onGateUp(() => this.handleGateUp());
    this.gate.onGateDown(() => this.handleGateDown());
    this.gate.onBusDead(() => this.handleBusDead());
    this.gate.onRequested((e) => this.handleRequested(e));
    this.gate.onResolved((r) => this.handleResolved(r));
  }

  get state(): State {
    return this.state_;
  }

  async start(): Promise<void> {
    await this.connectGate();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.gate.close();
    for (const t of this.tracked.values()) t.dialog?.abort();
    this.tracked.clear();
    this.dialogQueue = [];
    this.activeDialogId = null;
    this.ui.setStatus(STATUS_KEY, undefined);
  }

  /** Snapshot for the /stewart command. */
  async report(): Promise<string> {
    if (this.state !== "up") {
      return `stewart: ${this.state === "bus-dead" ? "session bus lost — retrying" : "gate unreachable"}`;
    }
    const entries = await this.gate.list();
    const pending = entries.filter((e) => e.status === "pending");
    const history = entries.filter((e) => e.status !== "pending").slice(0, 10);
    const lines: string[] = [`gate: up · ${pending.length} pending`];
    for (const e of pending) lines.push(`PENDING ${e.id} (${age(e.ageSecs)}) ${e.summary}`);
    for (const e of history) lines.push(`${e.status.toUpperCase()} ${e.id} (${age(e.ageSecs)}) ${e.summary}`);
    return lines.join("\n");
  }

  // --- gate lifecycle -----------------------------------------------------

  private async connectGate(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.gate.connect();
    } catch {
      this.setState("bus-dead");
      this.warnBusDead();
      this.scheduleReconnect();
      return;
    }
    this.busDeadNotified = false;
    if (this.gate.gateUp) {
      this.setState("up");
      this.gateDownNotified = false;
      void this.snapshot();
    } else {
      this.setState("gate-down");
      this.warnGateDown();
    }
  }

  private handleGateUp(): void {
    if (this.stopped) return;
    this.setState("up");
    this.gateDownNotified = false;
    void this.snapshot();
  }

  private handleGateDown(): void {
    if (this.stopped) return;
    // The gate's requests live in its memory: they are gone, and their
    // callers (agent-shell) failed fast on the same NameOwnerChanged.
    this.dismissAll();
    this.ui.notify(
      "stewart: gate went down — pending requests were dropped",
      "warning",
    );
    this.setState("gate-down");
    this.warnGateDown();
  }

  private handleBusDead(): void {
    if (this.stopped) return;
    this.dismissAll();
    this.warnBusDead();
    this.setState("bus-dead");
    this.scheduleReconnect();
  }

  private warnBusDead(): void {
    if (this.busDeadNotified) return;
    this.busDeadNotified = true;
    this.ui.notify(
      "stewart: session bus lost — retrying every 10s",
      "warning",
    );
  }

  private warnGateDown(): void {
    if (this.gateDownNotified) return;
    this.gateDownNotified = true;
    this.ui.notify(
      "stewart: hitl gate unreachable — approvals will use the desktop notification or the hitl CLI",
      "warning",
    );
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectGate();
    }, this.opts.reconnectMs);
  }

  /** Post-up snapshot: reconcile anything that happened while we were down. */
  private async snapshot(): Promise<void> {
    if (this.stopped || this.state !== "up") return;
    try {
      await this.reconcile(await this.gate.list());
    } catch {
      // The bus-error / gate-down handlers own the recovery.
    }
  }

  private setState(state: State): void {
    this.state_ = state;
    this.updateStatus();
  }

  // --- request lifecycle ----------------------------------------------------

  private handleRequested(entry: GateEntry): void {
    if (this.state !== "up" || this.tracked.has(entry.id)) return;
    this.track(entry);
    this.pumpDialogs();
    this.updateStatus();
  }

  private handleResolved(r: Resolution): void {
    const own = this.pendingDecisions.get(r.id);
    if (own && own.decision === r.decision && own.reason === r.reason) {
      return; // echo of our own decision; answer() reports the outcome
    }
    const t = this.tracked.get(r.id);
    if (!t) return;
    this.untrack(r.id);
    if (t.dialog) t.dialog.abort(); // dismiss; select()/input() resolve undefined
    this.ui.notify(
      `stewart: ${r.id} ${r.decision}${r.reason ? ` — ${r.reason}` : ""}`,
      r.decision === "approve" ? "info" : "warning",
    );
    this.updateStatus();
    this.pumpDialogs();
  }

  /**
   * Single source of truth: given the gate's current entries, drop
   * resolved requests, track new ones, and pump the dialog queue.
   */
  private async reconcile(entries: GateEntry[]): Promise<void> {
    const pending = new Set(
      entries.filter((e) => e.status === "pending").map((e) => e.id),
    );
    for (const id of [...this.tracked.keys()]) {
      if (pending.has(id)) continue;
      const t = this.tracked.get(id)!;
      this.untrack(id);
      if (t.dialog) t.dialog.abort();
      // Resolution happened outside our signal view (we were down):
      // report it from the snapshot.
      const entry = entries.find((e) => e.id === id);
      if (entry) {
        this.ui.notify(
          `stewart: ${id} ${entry.status}`,
          entry.status === "approved" ? "info" : "warning",
        );
      }
    }
    for (const e of entries) {
      if (e.status === "pending" && !this.tracked.has(e.id)) this.track(e);
    }
    this.pumpDialogs();
    this.updateStatus();
  }

  private track(entry: GateEntry): void {
    this.tracked.set(entry.id, { entry, dialog: null });
    if (!this.dialogQueue.includes(entry.id)) this.dialogQueue.push(entry.id);
  }

  private untrack(id: string): void {
    this.tracked.delete(id);
    this.dialogQueue = this.dialogQueue.filter((x) => x !== id);
    if (this.activeDialogId === id) this.activeDialogId = null;
  }

  /** Dismiss every open dialog without reporting an outcome. */
  private dismissAll(): void {
    for (const t of this.tracked.values()) t.dialog?.abort();
    this.tracked.clear();
    this.dialogQueue = [];
    this.activeDialogId = null;
    this.updateStatus();
  }

  private pumpDialogs(): void {
    if (this.stopped || this.state !== "up" || this.activeDialogId !== null) return;
    while (this.dialogQueue.length > 0) {
      const id = this.dialogQueue.shift()!;
      const t = this.tracked.get(id);
      if (!t) continue; // resolved before its dialog got the slot
      this.openDialog(id, t);
      return;
    }
  }

  private openDialog(id: string, t: Tracked): void {
    if (!this.ui.hasUI) return; // headless: the gate's notification is the surface
    this.activeDialogId = id;
    const controller = new AbortController();
    t.dialog = controller;
    // pi's select() has no message slot, so the request details go out as
    // a chat line just before the selector appears. No key hints anywhere:
    // pi's selector renders its own footer (navigate/select/cancel).
    const message = [t.entry.summary, "", `$ ${t.entry.detail}`].join("\n");
    let chosen: Promise<string | undefined>;
    try {
      this.ui.notify(message, "info");
      chosen = this.ui.select(
        "Stewart: approval required",
        ["Approve", "Deny", "Deny with reason…"],
        { signal: controller.signal },
      );
    } catch (err) {
      this.activeDialogId = null;
      t.dialog = null;
      this.ui.notify(
        `stewart: could not show dialog for ${id}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      this.pumpDialogs();
      return;
    }
    void chosen.then(async (choice) => {
      try {
        if (this.stopped) {
          t.dialog = null;
          return;
        }
        if (controller.signal.aborted) {
          // Dismissed because the request was resolved elsewhere (or the
          // gate went down): pump the queue, never re-decide.
          t.dialog = null;
          if (this.activeDialogId === id) this.activeDialogId = null;
          this.pumpDialogs();
          return;
        }
        let decision: "approve" | "deny";
        let reason = "";
        if (choice === "Approve") {
          decision = "approve";
        } else if (choice === "Deny with reason…") {
          decision = "deny";
          reason =
            (await this.ui.input(
              "Reason for denial",
              "optional — recorded in the gate's history",
              { signal: controller.signal },
            )) ?? "";
          if (this.stopped || controller.signal.aborted) {
            // The gate went down (or we stopped) while the reason input
            // was open: the request is gone, don't re-decide.
            t.dialog = null;
            if (this.activeDialogId === id) this.activeDialogId = null;
            this.pumpDialogs();
            return;
          }
        } else {
          // "Deny", or Esc on the selector.
          decision = "deny";
        }
        t.dialog = null;
        if (this.activeDialogId === id) this.activeDialogId = null;
        void this.answer(id, decision, reason.trim());
      } catch (err) {
        t.dialog = null;
        if (this.activeDialogId === id) this.activeDialogId = null;
        this.ui.notify(
          `stewart: could not record decision for ${id}: ${err instanceof Error ? err.message : String(err)}`,
          "error",
        );
        this.pumpDialogs();
      }
    });
  }

  private async answer(
    id: string,
    decision: "approve" | "deny",
    reason: string,
  ): Promise<void> {
    const t = this.tracked.get(id);
    if (!t) return; // resolved elsewhere while the user was deciding
    this.pendingDecisions.set(id, { decision, reason });
    try {
      // The reason lands in the gate's history and its Resolved signal.
      // Approve and plain deny record nothing; only an annotated deny
      // carries text.
      await this.gate.resolve(id, decision, reason);
      this.untrack(id);
      this.ui.notify(
        `stewart: ${id} ${decision === "approve" ? "approved" : "denied"}`,
        decision === "approve" ? "info" : "warning",
      );
    } catch (err) {
      this.untrack(id);
      if (this.state === "up") {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("no pending request")) {
          // Lost the race: the desktop notification or the CLI resolved
          // the request while the user was deciding. The Resolved signal
          // has already reported (or will report) the outcome.
          this.ui.notify(`stewart: ${id} was resolved elsewhere`, "info");
        } else {
          this.ui.notify(`stewart: could not record decision for ${id}: ${msg}`, "warning");
        }
      }
      // otherwise: the gate-down / bus-dead notification already covered it
    } finally {
      this.pendingDecisions.delete(id);
    }
    this.updateStatus();
    this.pumpDialogs();
  }

  private updateStatus(): void {
    const pending = [...this.tracked.values()];
    if (pending.length === 0) {
      this.ui.setStatus(STATUS_KEY, undefined);
      return;
    }
    const first = pending[0].entry;
    const label =
      pending.length === 1
        ? `1 pending — ${truncate(first.summary, 60)}`
        : `${pending.length} pending — ${truncate(first.summary, 60)} +${pending.length - 1}`;
    this.ui.setStatus(STATUS_KEY, `stewart: ${label}`);
  }

  private clearTimers(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + "…";
}

function age(secs: number): string {
  if (secs < 60) return `${secs}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  return `${Math.floor(secs / 3600)}h`;
}
