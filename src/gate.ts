/**
 * D-Bus client for the stewart hitl gate.
 *
 * Protocol (stewart's elevation-protocol crate):
 *   org.hitl.elevation @ /elevation
 *     Request(summary, detail) -> id     (blocks until the decision)
 *     List() -> a(sssus)                 rows: [id, summary, detail, ageSecs, status]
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

type DecodedEntry = [string, string, string, number, string];

/** What the surface needs from the gate (implemented by Gate, faked in tests). */
export interface GateClient {
  readonly gateUp: boolean;
  /** Connect to the session bus and start watching the gate's name.
   *  Resolves once the bus is up — even if the gate is not. Rejects only
   *  if the bus connection itself fails. */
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

export class Gate implements GateClient {
  private bus: MessageBus | null = null;
  private iface: ClientInterface | null = null;
  private closed = false;
  private gateUp_ = false;
  private acquiring = false;
  private inflight = new Set<(e: Error) => void>();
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
    // dbus-next's private match-rule API (the same one its proxy
    // interfaces use): subscribe to the bus's NameOwnerChanged.
    await (
      bus as unknown as { _addMatch(rule: string): Promise<void> }
    )._addMatch(NAME_OWNER_CHANGED_MATCH);

    await this.acquire();
  }

  /** Introspect the gate and subscribe to its signals. */
  private async acquire(): Promise<void> {
    if (this.closed || this.gateUp_ || this.acquiring || !this.bus) return;
    this.acquiring = true;
    try {
      const proxy = await this.bus.getProxyObject(GATE_BUS_NAME, GATE_OBJECT_PATH);
      const iface = proxy.getInterface(GATE_INTERFACE);
      if (this.closed || this.bus === null) {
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
    }
  }

  private onGateLoss(): void {
    if (!this.gateUp_) return;
    this.gateUp_ = false;
    this.teardownIface();
    this.rejectInflight("gate connection lost");
    for (const cb of this.gateDownCbs) cb();
  }

  private onBusError(): void {
    if (this.closed) return;
    this.gateUp_ = false;
    this.teardownIface();
    this.rejectInflight("bus connection lost");
    this.closeBus();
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
      ageSecs,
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
    this.gateUp_ = false;
    this.teardownIface();
    this.rejectInflight("closed");
    this.closeBus();
  }

  private closeBus(): void {
    if (this.bus) {
      this.bus.removeAllListeners();
      this.bus.disconnect();
      this.bus = null;
    }
  }
}
