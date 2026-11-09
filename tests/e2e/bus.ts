/**
 * Resolve a usable dbus-daemon binary:
 *   1. DBUS_DAEMON env var (explicit override)
 *   2. `dbus-daemon` on PATH (system install, e.g. on the host)
 *   3. .sandbox/bin/dbus-daemon shim (rootless container where the bookworm
 *      debs were extracted to a writable prefix instead of apt-installed)
 * Returns null when none is usable — the E2E suites skip.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export function findDbusDaemon(): string | null {
  if (process.env.DBUS_DAEMON) return process.env.DBUS_DAEMON;
  if (spawnSync("dbus-daemon", ["--version"], { stdio: "ignore" }).status === 0) {
    return "dbus-daemon";
  }
  const shim = join(here, "../../.sandbox/bin/dbus-daemon");
  if (existsSync(shim) && spawnSync(shim, ["--version"], { stdio: "ignore" }).status === 0) {
    return shim;
  }
  return null;
}
