/**
 * Pull Request Monitor extension
 *
 * `/pr-monitor on` shows the open pull requests of the Git repository of the current directory —
 * number, title and check state — refreshed every 60 s in the footer status line and as a widget above
 * the editor. `/pr-monitor off` stops the timer and clears both lines.
 *
 * `gh pr list --json number,title,statusCheckRollup` runs per refresh with a timeout; nothing is
 * written to the repository. A missing `gh`, an unauthenticated `gh`, a directory that is not a Git
 * repository or an unexpected payload degrades to a single "no disponible" line carrying the cause,
 * with the monitor left active. Activation is per session and never persisted.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { defaultExec, type Exec } from "./lib/exec.ts"
import {
	createMonitor,
	type MonitorContext,
	type MonitorTimers,
} from "./lib/monitor.ts"
import { loadPullRequests, PR_INTERVAL_MS } from "./lib/prs.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"

export const COMMAND = "pr-monitor"
export const INTERVAL_ENV = "GS_MONITOR_PR_INTERVAL_MS"
export const MESSAGE_TYPE = "gs-monitor.pr-monitor"
/** First line of every announcement, the same shape as the runtime notices. */
export const HEADER = `[${COMMAND}]`

export interface PrMonitorDeps {
	env?: MonitorEnv
	exec?: Exec
	timers?: MonitorTimers
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

export function prMonitor(pi: ExtensionAPI, deps: PrMonitorDeps = {}): void {
	const env = deps.env ?? process.env
	const exec = deps.exec ?? defaultExec
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, PR_INTERVAL_MS)
	const registry = deps.registry ?? monitorRegistry

	// The last text announced; a refresh that repeats it sends nothing.
	let announced: string | undefined
	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		refresh: async (ctx) => loadPullRequests({ cwd: ctx.cwd, exec, command: COMMAND }),
		deliver: (_ctx, lines) => {
			const text = lines.join("\n")
			if (text === announced) return
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: `${HEADER}\n\n${text}`, display: true },
				{ deliverAs: "steer" },
			)
			announced = text
		},
	})

	// One code path per monitor: `/pr-monitor` and `/gs-monitor` drive this same pair.
	registry.register({ name: COMMAND, start: (ctx) => monitor.start(ctx), stop: () => monitor.stop() })

	pi.registerCommand(COMMAND, {
		description:
			"Muestra los pull requests abiertos del repositorio del directorio actual con el estado de sus checks. Uso: /pr-monitor on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(`pr-monitor activado (refresco cada ${seconds(intervalMs)}).`, "info")
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("pr-monitor desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
	})
}

export default prMonitor

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}
