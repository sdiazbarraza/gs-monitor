/**
 * Subagent Watch extension
 *
 * `/subagent-watch on` delivers, as hidden session context (`display: false`, S13), which subagent tasks are still
 * `running` without an observable change for longer than the stall threshold (5 minutes by default), where each one
 * stopped, and the exact subagent call the orchestrator has to run. Nothing is painted in the window: the model
 * receives the report as context and the human sees no listing. `/subagent-watch off` stops the timer and leaves no
 * line behind. The store is only read: this extension never writes to it and never touches the tasks.
 *
 * ## What this extension cannot do, and why the report names the call
 *
 * The extension API of `@earendil-works/pi-coding-agent` exposes no subagent control at all:
 *
 * - `ExtensionAPI` (`dist/core/extensions/types.d.ts:1237-1466`) has no method to steer or cancel a task. It can
 *   list tool metadata (`getAllTools()`, line 1343, which returns `ToolInfo` — name, description, schema, source —
 *   per line 1590), send a message to *this* session (`sendMessage`, line 1311), and run a shell command
 *   (`exec`, line 1339); none of them reaches another agent's run.
 * - `ExtensionContext` (line 239) offers `abort()` only for the current session's own agent operation (line 268).
 * - `executeTool()` (line 306) — the one way to run another tool through Pi's own validation — exists only on
 *   `ExtensionToolContext` (line 295), the context of a **tool's** `execute()`, and it can only call the tools in
 *   `readonly tools` (lines 296-297). A command handler receives `ExtensionCommandContext` (line 312), which has no
 *   such member, and a monitor refresh runs from a timer with no tool context at all. The package's public surface
 *   (`dist/index.d.ts`) exports nothing for subagents either.
 *
 * The subagent tools themselves are registered by Gentle Shell's own extension
 * (`extensions/gentle-agents.ts:3580` for `subagent_send_message` with `urgent`, `:3574` for `subagent_cancel`), so
 * they are reachable by the model, not by an extension acting on its own. Shelling out to kill a process is out of
 * the question. So the watch stops at detection plus the report line that names `subagent_send_message({
 * task_id, message, urgent: true })` and, if nothing changes within the same threshold, `subagent_cancel({ task_id
 * })` — the orchestrator runs those two calls; this extension never invents a substitute.
 *
 * Every failure (an unreadable store, a missing directory, an invalid record) degrades to a single "no disponible"
 * line carrying the cause, with the monitor left active: nothing here throws into the conversation.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { createMonitor, degradedLine, type MonitorContext, type MonitorTimers } from "./lib/monitor.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"
import { readLivePresence, resolveSessionsRoot } from "./lib/sessions.ts"
import {
	formatWatchLines,
	readSubagentTasks,
	resolveSubagentPresenceRoot,
	resolveSubagentTasksRoot,
	SUBAGENT_INTERVAL_ENV,
	SUBAGENT_INTERVAL_MS,
	SUBAGENT_STALL_ENV,
	SUBAGENT_STALL_MS,
	SUBAGENT_TASKS_DIR_ENV,
	watchReportKey,
} from "./lib/subagent-tasks.ts"
import {
	filterTasksForWorkspace,
	registerWorkspaceSessionStart,
	workspaceSessionScope,
} from "./lib/workspace.ts"

export const COMMAND = "subagent-watch"
export const INTERVAL_ENV = SUBAGENT_INTERVAL_ENV
export const STALL_ENV = SUBAGENT_STALL_ENV
export const TASKS_DIR_ENV = SUBAGENT_TASKS_DIR_ENV
export const MESSAGE_TYPE = "gs-monitor.subagent-watch"
/** First line of every hidden announcement, the same shape as the runtime notices. */
export const HEADER = `[${COMMAND}]`

export interface SubagentWatchDeps {
	env?: MonitorEnv
	timers?: MonitorTimers
	now?: () => number
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

export function subagentWatch(pi: ExtensionAPI, deps: SubagentWatchDeps = {}): void {
	const env = deps.env ?? process.env
	const now = deps.now ?? (() => Date.now())
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, SUBAGENT_INTERVAL_MS)
	const thresholdMs = readIntervalMs(env, STALL_ENV, SUBAGENT_STALL_MS)
	const registry = deps.registry ?? monitorRegistry
	const sessionsRoot = resolveSessionsRoot({ env, homeDir: env.HOME })
	registerWorkspaceSessionStart(pi, env)

	// The last stable state announced; a refresh that only moves the minute counter sends nothing again.
	let announcedKey: string | undefined
	let currentKey: string | undefined
	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		// A read-only refresh: no steering, no cancel, no write. A throw becomes the "no disponible" line.
		refresh: async (ctx) => {
			currentKey = undefined
			const scope = workspaceSessionScope({ env, sessionsRoot })
			const tasksRoot = resolveSubagentTasksRoot({ env, homeDir: env.HOME })
			const own = ctx.sessionManager?.getSessionId?.()
			const tasks = filterTasksForWorkspace(readSubagentTasks(tasksRoot), scope, own)
			const nowMs = now()
			const presenceRoot = resolveSubagentPresenceRoot({ env, homeDir: env.HOME, tasksRoot })
			const presence = presenceRoot === undefined ? undefined : readLivePresence(presenceRoot, { nowMs })
			const options = { nowMs, thresholdMs, command: COMMAND, liveTaskIds: presence?.runningTaskIds }
			const failureLines = scope.failures.map((failure) => degradedLine(COMMAND, `${failure.scope}: ${failure.cause}`))
			currentKey = failureLines.length === 0 ? watchReportKey(tasks, options) : `${watchReportKey(tasks, options)}\n${failureLines.join("\n")}`
			return [...formatWatchLines(tasks, options), ...failureLines]
		},
		// S13: the report is context for the model, never painted in the human's window.
		deliver: (_ctx, lines) => {
			const text = lines.join("\n")
			const key = currentKey ?? text
			if (key === announcedKey) return
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: `${HEADER}\n\n${text}`, display: false },
				{ deliverAs: "steer" },
			)
			announcedKey = key
		},
	})

	// One code path per monitor: `/subagent-watch` and `/gs-monitor` drive this same pair.
	registry.register({
		name: COMMAND,
		start: (ctx) => monitor.start(ctx),
		stop: () => {
			announcedKey = undefined
			currentKey = undefined
			monitor.stop()
		},
	})

	pi.registerCommand(COMMAND, {
		description:
			"Reporta solo los subagentes vivos (seguidos por presence) que siguen en ejecución sin avance más allá del umbral, con el paso donde se detuvieron y la llamada que debe ejecutar el orquestador; omite los registros fantasma y no repite el mismo aviso cuando solo cambian los minutos. Uso: /subagent-watch on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				announcedKey = undefined
				currentKey = undefined
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(
					`subagent-watch activado (umbral ${minutes(thresholdMs)}, refresco cada ${seconds(intervalMs)}).`,
					"info",
				)
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("subagent-watch desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
	})
}

export default subagentWatch

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}

function minutes(ms: number): string {
	return `${Math.round(ms / 60_000)} min`
}
