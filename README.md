# pi-stewart

A pi extension that makes the [stewart](research/stewart) hitl gate easy to
use from the Pi TUI: when the agent's sandbox asks for elevation, a selector
appears where you already are — approve, deny, or deny with a reason.

Requests can still be decided from the desktop notification or the `hitl`
CLI; whichever surface wins, the others reconcile.

## Requirements

- A stewart `hitl-gate` daemon running on your session bus
  (`org.hitl.elevation` on `/elevation`).
- pi (≥1.0) or pi-bolt. The extension is plain TypeScript and loads through
  the normal extension mechanism; it needs `dbus-next` resolvable from the
  extension directory (see Install).

## Install

### Via pi / pi-bolt (GitHub Packages)

Published as `@androoideka/pi-stewart` to the GitHub Packages registry
(private — install access follows the pi-stewart repo).

1. Point npm at the registry for the scope, with a token that has
   `read:packages` — in `~/.npmrc` (or `~/.pi/agent/npm/.npmrc`):

   ```
   @androoideka:registry=https://npm.pkg.github.com
   //npm.pkg.github.com/:_authToken=<PAT>
   ```

2. Add the package to `~/.pi/agent/settings.json`:

   ```json
   { "packages": [ "npm:@androoideka/pi-stewart" ] }
   ```

pi / pi-bolt installs it (with its `dbus-next` dependency) into
`~/.pi/agent/npm/` and checks the registry for updates. pi-bolt does this
with its built-in package manager — no system npm needed.

### Manual (no registry)

The extension is a directory with a `package.json` manifest (a `pi.extensions`
entry pointing at `index.ts`). Drop it into an extensions directory and
install its one dependency:

```sh
# global
cp -r pi-stewart ~/.pi/agent/extensions/
# or project-local
cp -r pi-stewart .pi/extensions/

cd ~/.pi/agent/extensions/pi-stewart   # or wherever you put it
npm install --omit=dev
```

pi discovers project-local extensions in `<project>/.pi/extensions/`, global
ones in `~/.pi/agent/extensions/` (override the agent dir with the
`PI_CODING_AGENT_DIR` env var), and explicit paths via `pi -e <path>`.

With pi-bolt, `pi-bolt compile` bundles the extension and its dependencies
into the binary, so the runtime needs nothing extra.

## Behavior

- **Pending request** → a selector opens (one at a time; the rest queue)
  with the request's summary and command: **Approve**, **Deny**, or
  **Deny with reason…** — the reason is recorded in the gate's history.
  `esc` on the selector is a plain deny.
- **`/stewart`** → the gate's current pending list and recent history.
- **Status line** → `stewart: n pending — <summary>` in the footer while
  anything is pending.
- **Headless sessions** (print/JSON mode): the surface does not start; the
  gate's desktop notification stays the approval channel.

### Failure modes

- **Gate down** (daemon not running or restarted): open dialogs are
  dismissed with a warning; the gate's own caller-death watch cancels the
  affected requests, so the agent's blocked call fails fast. The extension
  re-acquires automatically when the gate comes back and re-snapshots.
- **Session bus gone**: the one retry in the system — reconnect every 10s,
  then a full re-snapshot.
- **Lost race** (you clicked in the TUI while the notification/CLI decided
  first): the dialog is dismissed and the outcome reported; the decision is
  never recorded twice.

## Design notes

Nothing is polled. The extension listens to exactly four event sources:

| source | what it drives |
| --- | --- |
| `Requested` signal | a new dialog |
| `Resolved` signal | dismiss + report (from any surface) |
| `NameOwnerChanged` for `org.hitl.elevation` | gate down/up (re-acquire + snapshot) |
| session-bus connection error | bus-dead state + 10s reconnect |

`List()` is called only on gate-up (snapshot) and by `/stewart`. The
snapshot is what covers requests registered while the extension was down —
signals are not replayed.

The D-Bus layer uses `dbus-next`. Two of its behaviors matter and are
worked around in `src/gate.ts`:

- in-flight method calls are never rejected when the connection dies, so
  every call is raced against connection loss;
- `u64` (the `age_secs` field) decodes to `BigInt` on modern Node, so the
  gate normalizes it to `number` at the boundary.

## Development

```sh
npm install
npm run check       # typecheck + unit tests (no bus needed)
npm run test:e2e    # full lifecycle against a private dbus-daemon
                    # (skipped when dbus-daemon or the stewart binaries are
                    # not available; binaries are looked up in ~/.local/bin,
                    # .sandbox/bin, target/debug)
```

- `src/gate.ts` — the D-Bus client (bus + gate lifecycle, signal delivery).
- `src/surface.ts` — the state machine + dialog pump, UI-agnostic.
- `index.ts` — the pi wiring (session lifecycle, `/stewart`, UI adapter).
- `tests/surface.test.ts` — surface state machine against a fake gate.
- `tests/e2e/gate.test.ts` — the real Gate client against a private
  `dbus-daemon` and a fake `org.hitl.elevation` service.
