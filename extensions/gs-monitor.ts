/**
 * gs-monitor extension
 *
 * `/gs-monitor on` is the one command that turns on the whole package: `session-monitor`, `pr-monitor`,
 * `subagent-watch` and `session-state`, each with its own timer. No monitor paints its report in the session's
 * window: `session-monitor`, `subagent-watch` and `session-state` deliver it as hidden context (`display: false`),
 * `pr-monitor` keeps its headed session message, and only a one-line dead-letter escalation is raised visibly when
 * the retry cap is reached. `/gs-monitor off` turns them all off, cancels their timers and clears what any monitor
 * painted. Any other argument prints the same one-line usage and changes nothing.
 *
 * It is an aggregator, not a replacement: every monitor keeps its own command (`/session-monitor`, `/pr-monitor`,
 * `/subagent-watch`, `/session-state`) as an alias, and both entry points drive the same named start/stop pair from
 * `lib/registry.ts`, so a monitor turned on through one is never turned on twice through the other. Activation is
 * idempotent — `on` twice keeps four timers — and `off` with nothing running is a no-op. A monitor that cannot
 * start degrades to its own `no disponible` line with the cause and the other three still start.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import type { MonitorEnv } from "./lib/env.ts"
import { monitorRegistry, type MonitorRegistry, type MonitorStartOutcome } from "./lib/registry.ts"
import { registerWorkspaceSessionStart } from "./lib/workspace.ts"

export const COMMAND = "gs-monitor"

export interface GsMonitorDeps {
	/** The registry to drive; defaults to the process-wide one every monitor registers into. */
	registry?: MonitorRegistry
	/** Environment for the automatic herdr workspace scope; defaults to `process.env`. */
	env?: MonitorEnv
}

export function gsMonitor(pi: ExtensionAPI, deps: GsMonitorDeps = {}): void {
	const registry = deps.registry ?? monitorRegistry
	const env = deps.env ?? process.env
	registerWorkspaceSessionStart(pi, env)

	pi.registerCommand(COMMAND, {
		description:
			"Enciende o apaga los cuatro monitores del paquete (session-monitor, pr-monitor, subagent-watch, session-state). Uso: /gs-monitor on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				const outcomes = await registry.startAll(ctx)
				ctx.ui.notify(activationMessage(outcomes), "info")
				return
			}
			registry.stopAll()
			ctx.ui.notify("gs-monitor desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stopAll()
	})
}

export default gsMonitor

/** `gs-monitor activado: 3 de 4 monitores; no arrancó session-state (<causa>).` */
function activationMessage(outcomes: MonitorStartOutcome[]): string {
	const started = outcomes.filter((outcome) => outcome.ok).length
	const failed = outcomes.filter((outcome) => !outcome.ok)
	const detail =
		failed.length === 0 ? "" : `; no arrancó ${failed.map((outcome) => `${outcome.name} (${outcome.cause})`).join(", ")}`
	return `gs-monitor activado: ${started} de ${outcomes.length} monitores${detail}.`
}
