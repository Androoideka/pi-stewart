/**
 * D-Bus client for the stewart hitl gate.
 *
 * Protocol (stewart's elevation-protocol crate):
 *   org.hitl.elevation @ /elevation
 *     Request(summary, detail) -> id     (blocks until the decision)
 *     List() -> a(sssts)                 rows: [id, summary, detail, ageSecs, status]
 *                                         (ageSecs is u64, wire type "t")
 *     Status(id) -> (bss)                (not used here; the snapshot covers the gap)
 *     Resolve(id, decision, reason)
 *     signal Requested(id, summary, detail)
 *     signal Resolved(id, decision, reason)
 *
 * The bus connection is the long-lived resource; the gate is watched on
 * top of it via NameOwnerChanged (the same liveness pattern stewart's
 * own caller_monitor uses). Nothing is polled: requests arrive as
 * Requested signals, the gate's death as a NameOwnerChanged with an
 * empty new owner, the bus's death as a connection error.
 */
import {
  sessionBus,
  type ClientInterface,
  type MessageBus,
} from "dbus-next";

export const GATE_BUS_NAME = "org.hitl.elevation";
export const GATE_OBJECT_PATH = "/elevation";
export const GATE_INTERFACE = "org.hitl.elevation";

const NAME_OWNER_CHANGED_MATCH =
  "type='signal',sender='org.freedesktop.DBus',interface='org.freedesktop.DBus',path='/org/freedesktop/DBus',member='NameOwnerChanged'";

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

type DecodedEntry = [string, string, string, number | bigint, string];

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

type BusMessage = {
  sender?: string;
  path?: string;
  interface?: string;
  member?: string;
  body?: unknown[];
};

type BusWithMatches = {
  _addMatch(rule: string): Promise<unknown>;
};

export class Gate implements GateClient {
  private bus: MessageBus | null = null;
  private iface: ClientInterface | null = null;
  private closed = false;
  private gateUp_ = false;
  private acquiring = false;
  /** Bumped on every teardown so an in-flight acquire can be invalidated. */
  private gen = 0;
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
    const bus = sessionBus();
    this.bus = bus;

    bus.on("error", () => this.onBusError());
    bus.on("message", (msg: BusMessage) => this.onMessage(msg));
    // dbus-next forwards the connection's "error" to the bus, but not its
    // "end": a SIGKILLed bus daemon is a clean EOF, so without this the
    // bus death would stay silent until the next write. (Private API,
    // like _addMatch below.)
    const conn = (bus as unknown as {
      _connection?: { on(event: string, cb: () => void): unknown };
    })._connection;
    conn?.on("end", () => {
      // only the current connection counts: a late "end" from a replaced
      // connection (reconnect) must not kill the new one
      if (this.bus === bus) this.onBusError();
    });
    // dbus-next's private match-rule API (the same one its proxy
    // interfaces use): subscribe to the bus's NameOwnerChanged.
    //
    // The AddMatch round-trip is raced against the bus dying: if the
    // connection never comes up, the call would otherwise hang forever
    // (dbus-next never settles in-flight calls on disconnect) and this
    // promise would never settle. The "error" event owns the failure
    // path; the race just makes connect() observe it.
    const bail = new Promise<void>((r) => {
      this.connectBail = r;
    });
    try {
      await Promise.race([
        (bus as unknown as BusWithMatches)._addMatch(NAME_OWNER_CHANGED_MATCH),
        bail,
      ]);
      if (this.closed || this.bus === null) throw new GateError("gate closed");
      await this.acquire();
    } finally {
      this.connectBail = null;
    }
  }

  /** Introspect the gate and subscribe to its signals. */
  private async acquire(): Promise<void> {
    if (this.closed || this.gateUp_ || this.acquiring || !this.bus) return;
    this.acquiring = true;
    const gen = this.gen;
    try {
      const proxy = await this.bus.getProxyObject(GATE_BUS_NAME, GATE_OBJECT_PATH);
      const iface = proxy.getInterface(GATE_INTERFACE);
      if (this.closed || this.bus === null || this.gen !== gen) {
        iface.removeAllListeners();
        return;
      }
      iface.on("Requested", (id: string, summary: string, detail: string) => {
        if (this.iface !== iface) return;
        for (const cb of this.requestedCbs)
          cb({ id, summary, detail, ageSecs: 0, status: "pending" });
      });
      iface.on("Resolved", (id: string, decision: string, reason: string) => {
        if (this.iface !== iface) return;
        for (const cb of this.resolvedCbs) cb({ id, decision, reason });
      });
      // The "newListener" hook above only *issues* the AddMatch calls; make
      // them active before the gate counts as up, so a Requested signal
      // cannot land in the gap between the two (the post-up snapshot
      // covers requests registered while we were down, not this window).
      const bus = this.bus as unknown as BusWithMatches;
      await bus._addMatch(this.signalMatchRule("Requested"));
      await bus._addMatch(this.signalMatchRule("Resolved"));
      if (this.closed || this.bus === null || this.gen !== gen) {
        iface.removeAllListeners();
        return;
      }
      this.iface = iface;
      this.gateUp_ = true;
      for (const cb of this.gateUpCbs) cb();
    } catch {
      // Gate not (yet) up: the NameOwnerChanged watch re-acquires when the
      // name appears. A transient introspection failure while the gate is
      // up is not retried; the next down/up cycle recovers.
    } finally {
      this.acquiring = false;
    }
  }

  /** Same rule string dbus-next's ProxyInterface builds for a signal. */
  private signalMatchRule(member: string): string {
    return (
      `type='signal',sender=${GATE_BUS_NAME},interface='${GATE_INTERFACE}',` +
      `path='${GATE_OBJECT_PATH}',member='${member}'`
    );
  }

  private onMessage(msg: BusMessage): void {
    if (msg.sender !== "org.freedesktop.DBus" || msg.member !== "NameOwnerChanged") {
      return;
    }
    const [name, , newOwner] = (msg.body ?? []) as [string, string, string];
    if (name !== GATE_BUS_NAME) return;
    if (!newOwner) {
      this.onGateLoss();
    } else if (!this.gateUp_) {
      void this.acquire();
    } else {
      // The name moved to a different owner while we were connected (a
      // real bus always releases before re-acquiring, so this is a
      // defensive path): re-establish the proxy against the new owner.
      this.reacquire();
    }
  }

  private reacquire(): void {
    this.gen++;
    this.gateUp_ = false;
    this.teardownIface();
    void this.acquire();
  }

  private onGateLoss(): void {
    if (!this.gateUp_) return;
    this.gen++;
    this.gateUp_ = false;
    this.teardownIface();
    this.rejectInflight("gate connection lost");
    for (const cb of this.gateDownCbs) cb();
  }

  private onBusError(): void {
    // idempotent: "error" and "end" can both arrive for one death
    if (this.closed || this.bus === null) return;
    this.gen++;
    this.gateUp_ = false;
    this.teardownIface();
    this.rejectInflight("bus connection lost");
    this.closeBus();
    this.connectBail?.();
    this.connectBail = null;
    for (const cb of this.busDeadCbs) cb();
  }

  private teardownIface(): void {
    if (this.iface) {
      this.iface.removeAllListeners();
      this.iface = null;
    }
  }

  private rejectInflight(message: string): void {
    for (const reject of this.inflight) reject(new GateError(message));
    this.inflight.clear();
  }

  /**
   * Race a method call against connection loss: dbus-next never rejects
   * in-flight calls when the connection dies, so an unanswered call would
   * hang its promise forever.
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
    if (!this.iface) throw new GateError("gate not connected");
    const rows = (await this.raced(this.iface.List())) as DecodedEntry[] | null;
    return (rows ?? []).map(([id, summary, detail, ageSecs, status]) => ({
      id,
      summary,
      detail,
      // u64 ("t") decodes to BigInt on modern Node; normalize to number.
      ageSecs: Number(ageSecs),
      status,
    }));
  }

  async resolve(id: string, decision: "approve" | "deny", reason: string): Promise<void> {
    if (!this.iface) throw new GateError("gate not connected");
    await this.raced(this.iface.Resolve(id, decision, reason));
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
    this.teardownIface();
    this.rejectInflight("closed");
    this.closeBus();
    this.connectBail?.();
    this.connectBail = null;
  }

  private closeBus(): void {
    if (this.bus) {
      this.bus.removeAllListeners();
      this.bus.disconnect();
      this.bus = null;
    }
  }
}
