/**
 * D-Bus client for the stewart hitl gate.
 *
 * Protocol (stewart's elevation-protocol crate):
 *   org.hitl.elevation @ /elevation
 *     List() -> a(sssts)                 rows: [id, summary, detail, ageSecs, status]
 *                                         (ageSecs is u64, wire type "t")
 *     Resolve(id, decision, reason)
 *     signal Requested(id, summary, detail)
 *     signal Resolved(id, decision, reason)
 *
 * The bus connection is the long-lived resource; the gate is watched on
 * top of it via NameOwnerChanged (the same liveness pattern stewart's
 * own caller_monitor uses). Nothing is polled: requests arrive as
 * Requested signals, the gate's death as a NameOwnerChanged with an
 * empty new owner, the bus's death as a connection error.
 *
 * Transport: @httptoolkit/dbus-native. The package's own types only
 * cover createClient/getService/disconnect, so the rest of the
 * MessageBus surface this client uses is pinned by the structural Bus
 * type below.
 */
import { createClient } from "@httptoolkit/dbus-native";

export const GATE_BUS_NAME = "org.hitl.elevation";
export const GATE_OBJECT_PATH = "/elevation";
export const GATE_INTERFACE = "org.hitl.elevation";

const BUS_IFACE = "org.freedesktop.DBus";
const BUS_PATH = "/org/freedesktop/DBus";

export interface GateEntry {
  id: string;
  summary: string;
  detail: string;
  /** Seconds since the request was registered (or resolved). */
  ageSecs: number;
  status: string; // "pending" | "approved" | "denied" | "cancelled"
}

export interface Resolution {
  id: string;
  decision: string; // "approve" | "deny" | "cancelled"
  reason: string;
}

export class GateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GateError";
  }
}

type DecodedEntry = [string, string, string, unknown, string];

/** u64 ("t") decodes to a Long instance; normalize to number. */
function toSeconds(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  const n = (v as { toNumber?: unknown } | null)?.toNumber;
  if (typeof n === "function") return (n as () => number).call(v);
  return Number(v);
}

/** What the surface needs from the gate (implemented by Gate, faked in tests). */
export interface GateClient {
  readonly gateUp: boolean;
  /** Connect to the session bus and start watching the gate's name.
   *  Resolves once the bus is up — even if the gate is not. Rejects if
   *  the bus connection fails or dies while connecting. */
  connect(): Promise<void>;
  list(): Promise<GateEntry[]>;
  resolve(id: string, decision: "approve" | "deny", reason: string): Promise<void>;
  /** The gate's bus name was acquired (initial connect or restart). */
  onGateUp(cb: () => void): void;
  /** The gate's bus name was released: its in-memory requests are gone. */
  onGateDown(cb: () => void): void;
  /** The session bus connection died; the Gate is closed. Reconnect. */
  onBusDead(cb: () => void): void;
  onRequested(cb: (e: GateEntry) => void): void;
  onResolved(cb: (r: Resolution) => void): void;
  close(): void;
}

/** The slice of @httptoolkit/dbus-native's MessageBus this client uses. */
type Bus = {
  connection: {
    on(event: "error" | "end", cb: (err?: Error) => void): unknown;
    once(event: "connect", cb: () => void): unknown;
    removeAllListeners(): unknown;
  };
  signals: {
    on(key: string, cb: (body: unknown[], signature: string) => void): unknown;
    removeAllListeners(key?: string): unknown;
  };
  invoke(msg: {
    path: string;
    destination: string;
    interface: string;
    member: string;
    signature?: string;
    body?: unknown[];
  }): Promise<unknown>;
  addMatch(rule: string): Promise<void>;
  mangle(sel: { path: string; interface: string; member: string }): string;
  getService(name: string): { getObject(path: string): Promise<unknown> };
  disconnect(): Promise<void>;
};

export class Gate implements GateClient {
  private bus: Bus | null = null;
  private closed = false;
  private gateUp_ = false;
  private acquiring = false;
  /** Bumped on every teardown so an in-flight acquire can be invalidated. */
  private gen = 0;
  /** Acquire retries within one trigger chain (see acquire's catch). */
  private acquireRetries = 0;
  private static readonly ACQUIRE_RETRY_MS = 200;
  private static readonly ACQUIRE_RETRIES = 5;
  /** Keys of the gate-signal listeners on the current bus (teardown). */
  private signalKeys: string[] = [];
  private inflight = new Set<(e: Error) => void>();
  private connectBail: (() => void) | null = null;
  private gateUpCbs = new Set<() => void>();
  private gateDownCbs = new Set<() => void>();
  private busDeadCbs = new Set<() => void>();
  private requestedCbs = new Set<(e: GateEntry) => void>();
  private resolvedCbs = new Set<(r: Resolution) => void>();

  get gateUp(): boolean {
    return this.gateUp_;
  }

  async connect(): Promise<void> {
    this.close();
    this.closed = false;
    const bus = createClient({}) as unknown as Bus;
    this.bus = bus;

    bus.connection.on("error", () => this.onBusError());
    bus.connection.on("end", () => {
      // only the current connection counts: a late "end" from a replaced
      // connection (reconnect) must not kill the new one
      if (this.bus === bus) this.onBusError();
    });

    // A call whose reply never comes (the bus dies mid-round-trip) never
    // settles in this library either, so every round-trip below is raced
    // against the bail promise that onBusError/close fires.
    const bail = new Promise<void>((r) => {
      this.connectBail = r;
    });
    try {
      await Promise.race([
        new Promise<void>((resolve) => bus.connection.once("connect", resolve)),
        bail,
      ]);
      if (this.closed || this.bus === null) throw new GateError("gate closed");
      // Subscribe to the bus's NameOwnerChanged before acquiring: the
      // listener goes first, then the match rule is activated (awaitable)
      // — a signal is only delivered once its rule is active, so there is
      // no gap the gate can slip a signal through.
      bus.signals.on(
        bus.mangle({ path: BUS_PATH, interface: BUS_IFACE, member: "NameOwnerChanged" }),
        (body: unknown[]) => this.onNameOwnerChanged(body as [string, string, string]),
      );
      await Promise.race([
        bus.addMatch(
          `type='signal',sender='${BUS_IFACE}',interface='${BUS_IFACE}',` +
            `path='${BUS_PATH}',member='NameOwnerChanged'`,
        ),
        bail,
      ]);
      if (this.closed || this.bus === null) throw new GateError("gate closed");
      await this.acquire(true);
    } finally {
      this.connectBail = null;
    }
  }

  /** Introspect the gate and subscribe to its signals. */
  private async acquire(fresh = false): Promise<void> {
    if (this.closed || this.gateUp_ || this.acquiring || !this.bus) return;
    if (fresh) this.acquireRetries = 0;
    this.acquiring = true;
    const gen = this.gen;
    const bus = this.bus;
    try {
      // Probe: introspect the gate object. Fails fast if the name has no
      // owner, or the object is not exported yet (the gate used to export
      // it slightly after taking the name — the retry below covers that
      // window for old gate binaries).
      await this.raced(bus.getService(GATE_BUS_NAME).getObject(GATE_OBJECT_PATH));
      if (this.closed || this.bus === null || this.gen !== gen) return;
      // Clear any half-registered listeners from a failed attempt.
      for (const k of this.signalKeys) bus.signals.removeAllListeners(k);
      this.signalKeys = [];
      // Gate signals: listeners first, then the (awaitable) match rules —
      // active before the gate counts as up, so a Requested signal cannot
      // land in the gap (the post-up snapshot covers requests registered
      // while we were down, not this window).
      const requestedKey = bus.mangle({
        path: GATE_OBJECT_PATH,
        interface: GATE_INTERFACE,
        member: "Requested",
      });
      const resolvedKey = bus.mangle({
        path: GATE_OBJECT_PATH,
        interface: GATE_INTERFACE,
        member: "Resolved",
      });
      bus.signals.on(requestedKey, (body: unknown[]) => {
        if (this.bus !== bus || !this.gateUp_) return;
        const [id, summary, detail] = body as [string, string, string];
        for (const cb of this.requestedCbs)
          cb({ id, summary, detail, ageSecs: 0, status: "pending" });
      });
      bus.signals.on(resolvedKey, (body: unknown[]) => {
        if (this.bus !== bus || !this.gateUp_) return;
        const [id, decision, reason] = body as [string, string, string];
        for (const cb of this.resolvedCbs) cb({ id, decision, reason });
      });
      this.signalKeys = [requestedKey, resolvedKey];
      await this.raced(bus.addMatch(this.signalMatchRule("Requested")));
      await this.raced(bus.addMatch(this.signalMatchRule("Resolved")));
      if (this.closed || this.bus === null || this.gen !== gen) {
        this.teardownSignals();
        return;
      }
      this.gateUp_ = true;
      this.acquireRetries = 0;
      for (const cb of this.gateUpCbs) cb();
    } catch {
      // Gate not (yet) up, or a transient introspection failure while it
      // is: the gate used to export its object slightly after taking the
      // bus name, so an introspection racing that window fails. Retry a
      // few times; if the gate is truly down each attempt fails fast and
      // the budget expires into the NameOwnerChanged watch, which
      // re-acquires on the next up.
      if (
        !this.closed &&
        this.bus !== null &&
        this.gen === gen &&
        this.acquireRetries < Gate.ACQUIRE_RETRIES
      ) {
        this.acquireRetries++;
        const t = setTimeout(() => {
          if (this.gen === gen && !this.gateUp_ && !this.acquiring) {
            void this.acquire();
          }
        }, Gate.ACQUIRE_RETRY_MS);
        t.unref?.();
      }
    } finally {
      this.acquiring = false;
    }
  }

  /** Same rule string the library's proxy layer builds for a signal. */
  private signalMatchRule(member: string): string {
    return (
      `type='signal',sender=${GATE_BUS_NAME},interface='${GATE_INTERFACE}',` +
      `path='${GATE_OBJECT_PATH}',member='${member}'`
    );
  }

  private onNameOwnerChanged([name, , newOwner]: [string, string, string]): void {
    if (name !== GATE_BUS_NAME) return;
    if (!newOwner) {
      this.onGateLoss();
    } else if (!this.gateUp_) {
      void this.acquire(true);
    } else {
      // The name moved to a different owner while we were connected (a
      // real bus always releases before re-acquiring, so this is a
      // defensive path): re-establish the subscription against the new
      // owner.
      this.reacquire();
    }
  }

  private reacquire(): void {
    this.gen++;
    this.gateUp_ = false;
    this.acquireRetries = 0;
    this.teardownSignals();
    void this.acquire(true);
  }

  private onGateLoss(): void {
    if (!this.gateUp_) return;
    this.gen++;
    this.gateUp_ = false;
    this.acquireRetries = 0;
    this.teardownSignals();
    this.rejectInflight("gate connection lost");
    for (const cb of this.gateDownCbs) cb();
  }

  private onBusError(): void {
    // idempotent: "error" and "end" can both arrive for one death
    if (this.closed || this.bus === null) return;
    this.gen++;
    this.gateUp_ = false;
    this.teardownSignals();
    this.rejectInflight("bus connection lost");
    this.closeBus();
    this.connectBail?.();
    this.connectBail = null;
    for (const cb of this.busDeadCbs) cb();
  }

  private teardownSignals(): void {
    const bus = this.bus;
    if (bus) {
      for (const k of this.signalKeys) bus.signals.removeAllListeners(k);
    }
    this.signalKeys = [];
  }

  private rejectInflight(message: string): void {
    for (const reject of this.inflight) reject(new GateError(message));
    this.inflight.clear();
  }

  /**
   * Race a round-trip against connection loss: the library never
   * rejects in-flight calls when the connection dies, so an unanswered
   * call would hang its promise forever.
   */
  private raced<T>(call: Promise<T>): Promise<T> {
    let reject: (e: Error) => void;
    const bail = new Promise<never>((_, r) => {
      reject = r;
    });
    this.inflight.add(reject!);
    return Promise.race([call, bail]).finally(() => this.inflight.delete(reject!));
  }

  /** Snapshot of the pending queue and recent history. */
  async list(): Promise<GateEntry[]> {
    if (!this.bus || !this.gateUp_) throw new GateError("gate not connected");
    const bus = this.bus;
    const rows = (await this.raced(
      bus.invoke({
        path: GATE_OBJECT_PATH,
        destination: GATE_BUS_NAME,
        interface: GATE_INTERFACE,
        member: "List",
        signature: "",
        body: [],
      }),
    )) as DecodedEntry[] | null | undefined;
    return (rows ?? []).map(([id, summary, detail, ageSecs, status]) => ({
      id,
      summary,
      detail,
      ageSecs: toSeconds(ageSecs),
      status,
    }));
  }

  async resolve(id: string, decision: "approve" | "deny", reason: string): Promise<void> {
    if (!this.bus || !this.gateUp_) throw new GateError("gate not connected");
    const bus = this.bus;
    await this.raced(
      bus.invoke({
        path: GATE_OBJECT_PATH,
        destination: GATE_BUS_NAME,
        interface: GATE_INTERFACE,
        member: "Resolve",
        signature: "sss",
        body: [id, decision, reason],
      }),
    );
  }

  onGateUp(cb: () => void): void {
    this.gateUpCbs.add(cb);
  }

  onGateDown(cb: () => void): void {
    this.gateDownCbs.add(cb);
  }

  onBusDead(cb: () => void): void {
    this.busDeadCbs.add(cb);
  }

  onRequested(cb: (e: GateEntry) => void): void {
    this.requestedCbs.add(cb);
  }

  onResolved(cb: (r: Resolution) => void): void {
    this.resolvedCbs.add(cb);
  }

  close(): void {
    this.closed = true;
    this.gen++;
    this.gateUp_ = false;
    this.teardownSignals();
    this.rejectInflight("closed");
    this.closeBus();
    this.connectBail?.();
    this.connectBail = null;
  }

  private closeBus(): void {
    if (this.bus) {
      this.bus.signals.removeAllListeners();
      this.bus.connection.removeAllListeners();
      void this.bus.disconnect();
      this.bus = null;
    }
  }
}
