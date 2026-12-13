/**
 * Session Monitor extension
 *
 * `/session-monitor on` shows how many Pi sessions had activity during the last refresh interval and
 * the identity of each one (project and last-activity time), refreshed every 30 s in the footer status
 * line and as a widget above the editor. `/session-monitor off` stops the timer and clears both lines.
 *
 * The monitor reads the Pi session store without writing to it, and every failure (an unreadable
 * sessions directory, a session file that cannot be read) degrades to a single "no disponible" line
 * carrying the cause, with the monitor left active. When the session runs under kitty with remote
 * control configured, the widget also carries one line per kitty tab (its title and whether it is the
 * active tab); a kitty that is configured but does not answer degrades to its own "no disponible" line.
 * Activation is per session: the extension holds no state on disk, so every new session starts with the
 * monitor off.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { defaultExec, type Exec } from "./lib/exec.ts"
import { kittyLsArgs, loadKittyTabLines } from "./lib/kitty.ts"
import {
	createMonitor,
	degradedLine,
	errorCause,
	type MonitorContext,
	type MonitorTimers,
} from "./lib/monitor.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"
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
	exec?: Exec
	timers?: MonitorTimers
	now?: () => number
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

export function sessionMonitor(pi: ExtensionAPI, deps: SessionMonitorDeps = {}): void {
	const env = deps.env ?? process.env
	const exec = deps.exec ?? defaultExec
	const now = deps.now ?? (() => Date.now())
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, SESSIONS_INTERVAL_MS)
	const registry = deps.registry ?? monitorRegistry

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
			let lines: string[]
			try {
				const sessions = scanSessionActivity(root, { nowMs: now(), windowMs: intervalMs })
				lines = formatSessionLines(sessions, COMMAND)
			} catch (error) {
				return [degradedLine(COMMAND, errorCause(error))]
			}
			// Outside a controllable kitty there is no tab state to report; keep the session lines as they are.
			if (kittyLsArgs(env) === undefined) return lines
			const kittyLines = await loadKittyTabLines({ env, exec, cwd: ctx.cwd, command: "kitty" })
			return [...lines, ...kittyLines]
		},
	})

	// One code path per monitor: `/session-monitor` and `/gs-monitor` drive this same pair.
	registry.register({ name: COMMAND, start: (ctx) => monitor.start(ctx), stop: () => monitor.stop() })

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
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(`session-monitor activado (refresco cada ${seconds(intervalMs)}).`, "info")
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("session-monitor desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
	})
}

export default sessionMonitor

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}
