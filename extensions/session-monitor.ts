/**
 * Session Monitor extension
 *
 * `/session-monitor on` shows how many Pi sessions had activity during the last refresh interval and
 * the identity of each one (project and last-activity time), refreshed every 30 s in the footer status
 * line and as a widget above the editor. `/session-monitor off` stops the timer and clears both lines.
 *
 * The monitor reads the Pi session store without writing to it, and every failure (an unreadable
 * sessions directory, a session file that cannot be read) degrades to a single "no disponible" line
 * carrying the cause, with the monitor left active. Activation is per session: the extension holds no
 * state on disk, so every new session starts with the monitor off.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import {
	createMonitor,
	degradedLine,
	errorCause,
	type MonitorContext,
	type MonitorTimers,
} from "./lib/monitor.ts"
import {
	formatSessionLines,
	resolveSessionsRoot,
	scanSessionActivity,
	SESSIONS_INTERVAL_MS,
} from "./lib/sessions.ts"

export const COMMAND = "session-monitor"
export const INTERVAL_ENV = "GS_MONITOR_SESSIONS_INTERVAL_MS"

export interface SessionMonitorDeps {
	env?: MonitorEnv
	timers?: MonitorTimers
	now?: () => number
}

export function sessionMonitor(pi: ExtensionAPI, deps: SessionMonitorDeps = {}): void {
	const env = deps.env ?? process.env
	const now = deps.now ?? (() => Date.now())
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, SESSIONS_INTERVAL_MS)

	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		refresh: async (ctx) => {
			const root = resolveSessionsRoot({
				env,
				sessionDir: ctx.sessionManager?.getSessionDir?.(),
				homeDir: env.HOME,
			})
			try {
				const sessions = scanSessionActivity(root, { nowMs: now(), windowMs: intervalMs })
				return formatSessionLines(sessions, COMMAND)
			} catch (error) {
				return [degradedLine(COMMAND, errorCause(error))]
			}
		},
	})

	pi.registerCommand(COMMAND, {
		description:
			"Muestra cuántas sesiones Pi tuvieron actividad en el último intervalo y la identidad de cada una. Uso: /session-monitor on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				await monitor.start(ctx)
				ctx.ui.notify(`session-monitor activado (refresco cada ${seconds(intervalMs)}).`, "info")
				return
			}
			monitor.stop()
			ctx.ui.notify("session-monitor desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		monitor.stop()
	})
}

export default sessionMonitor

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}
