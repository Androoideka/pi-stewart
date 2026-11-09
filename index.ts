/**
 * pi-stewart — TUI surface for the stewart hitl gate.
 *
 * When the agent's sandbox asks for elevation (via the stewart agent-shell),
 * the gate registers a request on the session bus. This extension watches
 * the gate and shows a selector for each pending request, recording
 * the decision with Resolve(). Requests can still be decided from the
 * desktop notification or the hitl CLI; whichever surface wins, the others
 * reconcile.
 *
 * Headless sessions (print/JSON mode) do not start the surface: the gate's
 * own desktop notification remains the approval channel there.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Gate } from "./src/gate.js";
import { StewartSurface, type SurfaceUI } from "./src/surface.js";

export default function stewartExtension(pi: ExtensionAPI): void {
  let surface: StewartSurface | null = null;

  const adapter = (c: ExtensionContext): SurfaceUI => ({
    get hasUI() {
      return c.hasUI;
    },
    select: (title, options, opts) => c.ui.select(title, options, opts),
    input: (title, placeholder, opts) => c.ui.input(title, placeholder, opts),
    notify: (message, type) => {
      if (c.hasUI) c.ui.notify(message, type);
    },
    setStatus: (key, text) => {
      if (c.hasUI) c.ui.setStatus(key, text);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (!ctx.hasUI) return;
    surface?.stop();
    const gate = new Gate();
    surface = new StewartSurface(gate, adapter(ctx));
    void surface.start();
  });

  pi.on("session_shutdown", async () => {
    surface?.stop();
    surface = null;
  });

  pi.registerCommand("stewart", {
    description: "Show stewart gate status (pending requests + recent history)",
    handler: async (_args, ctx) => {
      if (!surface) {
        ctx.ui.notify("stewart: not started (headless session?)", "warning");
        return;
      }
      let report: string;
      try {
        report = await surface.report();
      } catch (err) {
        report = `stewart: ${err instanceof Error ? err.message : String(err)}`;
      }
      ctx.ui.notify(report, "info");
    },
  });
}
