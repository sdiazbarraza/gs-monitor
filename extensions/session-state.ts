/**
 * Session State extension
 *
 * `/session-state on` reports, as hidden session context (`display: false`), what every **persona** session of the
 * local store is doing: its persona, its project, the worktree it runs in, the task it recorded, how long it has
 * been without activity, its phase — and, when it is waiting on a question, the question text with the
 * alternatives it offers, or the defect that makes it unanswerable. Nothing is painted in the window: no status
 * line and no widget carry the report, so the human's session keeps its screen and the orchestrator still receives
 * the lines as context. Only the sessions that chose a persona with the `pi-session-personas-gs` package are
 * reported (S14); with none of them the report is one neutral line. `/session-state off` stops the timer and leaves
 * no line behind.
 *
 * ## Only persona sessions
 *
 * The persona choice is the custom session entry `pi-session-personas-gs.persona` (`PERSONA_ENTRY`), persisted as
 * `{ data: { id } }` on the active branch of the session file. A session without it — or one whose last such entry
 * cleared the persona — is not listed and not counted anywhere. The filter narrows what is reported, never where the
 * watch looks: the scan still walks the whole store, so persona sessions in other project folders and worktrees are
 * reported.
 *
 * ## Scope: the whole store, not this session's repository
 *
 * The store is global (`~/.gentle-shell/agent/sessions/<project folder>/*.jsonl`), so the watch walks every project
 * folder and every worktree in it. It never narrows itself to the reporting session's own cwd or session directory:
 * the root comes from `GS_MONITOR_SESSIONS_DIR` or the whole store (`resolveSessionsRoot` without a session
 * directory), and each session is identified by the `cwd` its own header recorded. Two worktrees of one repository
 * are two different `cwd` values, and when a session recorded a worktree root that differs from its cwd, the line
 * carries both, so the orchestrator can tell them apart. An unreadable project folder becomes its own
 * "no disponible" line and the readable sessions are still reported.
 *
 * ## What it answers: nothing
 *
 * The extension reads and reports; it never answers a question and never writes to the session store. The answer
 * handle of an open ask list is a per-process registry (`lib/desktop-feed-answers.ts:12-14,34-42`
 * in Gentle Shell), so no extension can reach a question blocked in another session's process, and no tool injects
 * an answer into it: the available cross-session call is `orchestrator_send_message`
 * (`extensions/gentle-agents.ts:3367`), a notification, not an answer. The line therefore carries the question and
 * its alternatives, says the orchestrator chooses inside them (S10), and says a big-impact answer waits for the
 * human with the alternatives presented as they arrived (S11).
 *
 * Every failure degrades to a single "no disponible" line carrying the cause: a missing or unreadable root as the
 * whole line, an unreadable folder or session file as its own line next to the readable sessions.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { createMonitor, type MonitorContext, type MonitorTimers } from "./lib/monitor.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"
import {
	createSessionStateReader,
	formatSessionStateLines,
	SESSION_STATE_INTERVAL_ENV,
	SESSION_STATE_INTERVAL_MS,
	SESSION_STATE_STALL_ENV,
	SESSION_STATE_STALL_MS,
} from "./lib/session-state.ts"
import { resolveSessionsRoot } from "./lib/sessions.ts"

export const COMMAND = "session-state"
export const INTERVAL_ENV = SESSION_STATE_INTERVAL_ENV
export const STALL_ENV = SESSION_STATE_STALL_ENV
export const MESSAGE_TYPE = "gs-monitor.session-state"
/** First line of every hidden report, the same shape as the runtime notices. */
export const HEADER = `[${COMMAND}]`

export interface SessionStateDeps {
	env?: MonitorEnv
	timers?: MonitorTimers
	now?: () => number
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

export function sessionState(pi: ExtensionAPI, deps: SessionStateDeps = {}): void {
	const env = deps.env ?? process.env
	const now = deps.now ?? (() => Date.now())
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, SESSION_STATE_INTERVAL_MS)
	const thresholdMs = readIntervalMs(env, STALL_ENV, SESSION_STATE_STALL_MS)
	// One reader per activation: a file is parsed again only when it changed, so a refresh over a big store is cheap.
	const reader = createSessionStateReader()
	const registry = deps.registry ?? monitorRegistry

	// The last text delivered; a refresh that repeats it sends nothing.
	let announced: string | undefined
	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		// Read-only: the root is the whole store, never this session's own project folder.
		refresh: async () =>
			formatSessionStateLines(reader.scan(resolveSessionsRoot({ env, homeDir: env.HOME }), { nowMs: now(), thresholdMs }), {
				nowMs: now(),
				thresholdMs,
				command: COMMAND,
			}),
		// The report is context for the orchestrator, never painted in the human's window.
		deliver: (_ctx, lines) => {
			const text = lines.join("\n")
			if (text === announced) return
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: `${HEADER}\n\n${text}`, display: false },
				{ deliverAs: "steer" },
			)
			announced = text
		},
	})

	// One code path per monitor: `/session-state` and `/gs-monitor` drive this same pair.
	registry.register({
		name: COMMAND,
		start: (ctx) => monitor.start(ctx),
		stop: () => {
			announced = undefined
			monitor.stop()
		},
	})

	pi.registerCommand(COMMAND, {
		description:
			"Entrega como contexto oculto el estado de las sesiones con persona del store (entrada pi-session-personas-gs.persona): proyecto, worktree, tarea, minutos sin avance, fase, y la pregunta pendiente con sus alternativas (o el defecto que la hace irresoluble); no pinta nada en la ventana. Uso: /session-state on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				announced = undefined
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(
					`session-state activado (umbral ${minutes(thresholdMs)}, refresco cada ${seconds(intervalMs)}).`,
					"info",
				)
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("session-state desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
	})
}

export default sessionState

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}

function minutes(ms: number): string {
	return `${Math.round(ms / 60_000)} min`
}
