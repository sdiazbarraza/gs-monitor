/**
 * Read-only view of the subagent task store, and the report of the tasks that stopped advancing.
 *
 * ## The store this reads
 *
 * Gentle Shell writes one JSON file per subagent task at `<agent home>/gentle-agents/tasks/<id>.json`, and the
 * default agent home is `~/.gentle-shell/agent`. Each file is `{ task, thread }` (`StoredTask` at `lib/agents-history.ts:10-13`
 * and `writeTask` at `lib/agents-history.ts:63-66`). Only the parts the watch needs are
 * typed below, and nothing is ever written back.
 *
 * `task.status` is one of `queued`, `running`, `waiting`, `completed`, `failed`, `cancelled` and `timed_out`
 * (`lib/agents-protocol.ts:9-17`), of which the first three are the non-terminal ones
 * (`FINISHED_STATUSES`, `lib/agents-protocol.ts:21`). Only `running` is watched: a `queued` task has not started,
 * and a `waiting` one is blocked on a human answer (`TASK_EVENT.ASK` sets `waiting` and `asked: …` as the step,
 * `lib/agents-protocol.ts:604-605`), so neither is a hang of its own.
 *
 * ## Activity, and the idle/stuck distinction
 *
 * Activity is any observable change of the record: the status, `lastStep`, `lastActivityAt` or the file mtime.
 * The last probe of the store is the clock here, so a task is *idle* when it is still `running` and
 * `max(lastActivityAt, mtime)` is older than the threshold (S2). A task is *stuck* when the last thing the thread
 * recorded is a tool call the store left open — a `{ kind: "tool", running: true }` item. The writer records that
 * at the start of the call and flips it at the end (`TASK_EVENT.TOOL_START` at `lib/agents-protocol.ts:568`,
 * `TASK_EVENT.TOOL_END` at `lib/agents-protocol.ts:572`), and `lastStep` carries the tool name while it runs
 * (`lib/agents-protocol.ts:592-593`). So the clock starts when the call starts: a long build is *advancing* for as
 * long as the start write is inside the threshold, and only a call the store has left open past it is the
 * "stopped inside a tool call" case S2 names — which is exactly what `urgent` is for.
 *
 * One limit is real and worth naming: the store is written **at launch and at the end**, not per step. A task that
 * is still live has exactly the launch record on disk — `status: "running"`, `lastStep: "starting"`, an empty
 * thread — because `persistLaunch` writes it once and `persist` writes again only when the child is gone
 * (`extensions/gentle-agents.ts:1201-1217`: "A finished task goes to disk once, after its child is gone"). So for
 * a live task the store cannot prove what the child is doing right now, and an open tool call only appears on a
 * record written after an abnormal end (a cancel in the middle of a call, or an orphan reconciled on load,
 * `reconcileStored` at `extensions/gentle-agents.ts:2378-2392`). The report therefore states only the position it
 * can evidence — `dentro de la llamada «X»` when the record has an open call, `entre pasos` when it recorded steps
 * that ended, and `en el lanzamiento: el store no se reescribe hasta que la tarea termina` while the record is
 * still the launch snapshot. That last case is the common one for a healthy worker, and saying so keeps the
 * orchestrator from reading a silent store as proof of a hang.
 *
 * ## What the watch cannot do
 *
 * Steering and cancelling a subagent live in the subagent tools (`subagent_send_message` with `urgent`, then
 * `subagent_cancel`), and no extension API reaches them: see the entry point's docstring. So this module produces
 * the report and the exact orchestrator call; it never acts.
 */

import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import type { MonitorEnv } from "./env.ts"
import { firstLine } from "./monitor.ts"
import { PRESENCE_DIR_ENV } from "./sessions.ts"

/** Five minutes without an observable change: the default stall threshold (S3). */
export const SUBAGENT_STALL_MS = 5 * 60_000

/** Default refresh of the watch; the threshold is five minutes, so this sees a crossing within half a minute. */
export const SUBAGENT_INTERVAL_MS = 30_000

export const SUBAGENT_STALL_ENV = "GS_MONITOR_SUBAGENT_STALL_MS"
export const SUBAGENT_INTERVAL_ENV = "GS_MONITOR_SUBAGENT_INTERVAL_MS"
export const SUBAGENT_TASKS_DIR_ENV = "GS_MONITOR_SUBAGENT_TASKS_DIR"

/** The task store under the agent home: `~/.gentle-shell/agent/gentle-agents/tasks`. */
const DEFAULT_AGENT_DIR = ".gentle-shell"
const TASK_FILE_SUFFIX = ".json"

/** The only status the watch follows: see the idle/waiting note in the module docstring. */
const WATCHED_STATUS = "running"

export interface SubagentToolCall {
	name: string
}

export interface SubagentTask {
	id: string
	agent: string
	label: string
	cwd: string
	/** The orchestrator session that launched this child (`parentSessionId` in the record), when it kept one. */
	parentSessionId: string | undefined
	status: string
	lastStep: string
	/** `lastActivityAt` as the writer recorded it, or the file mtime when the record has none. */
	lastActivityMs: number
	startedAtMs: number | undefined
	/** The child's own transcript, when the record kept it (live records carry `null`). */
	sessionPath: string | undefined
	turns: number
	toolCalls: number
	/** How many items the thread kept: the partial evidence the record still holds. */
	threadItems: number
	/**
	 * The record is still the launch snapshot: no thread item and no finished turn. The store is not rewritten
	 * until the task ends, so neither the phase nor the position can be proven from the file.
	 */
	launchSnapshot: boolean
	/** The tool call the thread left open, when the record evidences one. */
	openTool: SubagentToolCall | undefined
	file: string
	fileMtimeMs: number
}

export type SubagentPhase = "advancing" | "idle" | "stalled"

export interface TaskWatch {
	task: SubagentTask
	/** `advancing` inside the threshold; `idle` or `stalled` past it, split by what the record evidences. */
	phase: SubagentPhase
	/** No observable change for at least the threshold: `idle` or `stalled`. */
	stalled: boolean
	/** Whole minutes without observable progress. */
	minutes: number
	idleMs: number
	/** Where the watch last saw it: inside an open call, or between steps. */
	stoppedIn: string
}

export interface WatchOptions {
	/** The moment the watch runs; defaults to now. */
	nowMs?: number
	/** How long without a change counts as stopped; defaults to {@link SUBAGENT_STALL_MS}. */
	thresholdMs?: number
	/** The command name that prefixes the lines; defaults to `subagent-watch`. */
	command?: string
	/**
	 * The task ids a live presence record still tracks, when presence is available. A `running` record absent from
	 * this set is a ghost left by a dead process and is skipped; undefined keeps the legacy status-only view.
	 */
	liveTaskIds?: ReadonlySet<string>
}

/**
 * The directory that holds the task records:
 *
 * 1. `GS_MONITOR_SUBAGENT_TASKS_DIR` when set (the test and power-user override).
 * 2. `$HOME/.gentle-shell/agent/gentle-agents/tasks`, the agent home Gentle Shell resolves by default.
 */
export function resolveSubagentTasksRoot(options: { env?: MonitorEnv; homeDir?: string }): string {
	const override = options.env?.[SUBAGENT_TASKS_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return resolve(override)
	const home = options.homeDir?.trim() || options.env?.HOME?.trim() || homedir()
	return join(home, DEFAULT_AGENT_DIR, "agent", "gentle-agents", "tasks")
}

/** The presence directory beside the task store, or undefined when a custom store has no presence sibling. */
export function resolveSubagentPresenceRoot(options: {
	env?: MonitorEnv
	homeDir?: string
	tasksRoot?: string
}): string | undefined {
	const override = options.env?.[PRESENCE_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return resolve(override)
	const tasksRoot = options.tasksRoot ?? resolveSubagentTasksRoot(options)
	return basename(tasksRoot) === "tasks" ? join(dirname(tasksRoot), "presence") : undefined
}

/**
 * Every task record in the store, newest activity first.
 *
 * An unreadable directory throws, so the caller reports one "no disponible" line with the cause (S7). A file that
 * is not valid JSON, or that carries no task record, throws the same way with the file name in the cause: a
 * half-written store is never silently reported as "no subagents". The writer renames `<id>.json.<pid>-<rand>.tmp`
 * over the task file, so the `.json` suffix is exactly the set of complete records.
 */
export function readSubagentTasks(root: string): SubagentTask[] {
	const tasks: SubagentTask[] = []
	for (const name of readdirSync(root)) {
		if (!name.endsWith(TASK_FILE_SUFFIX)) continue
		tasks.push(readTask(root, name))
	}
	return tasks.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id))
}

/** The tasks the watch follows, longest without progress first. */
export function watchSubagentTasks(tasks: SubagentTask[], options: WatchOptions = {}): TaskWatch[] {
	const nowMs = options.nowMs ?? Date.now()
	const thresholdMs = options.thresholdMs ?? SUBAGENT_STALL_MS
	const watches: TaskWatch[] = []
	for (const task of tasks) {
		if (task.status !== WATCHED_STATUS) continue
		if (options.liveTaskIds !== undefined && !options.liveTaskIds.has(task.id)) continue
		const lastChangeMs = Math.max(task.lastActivityMs, task.fileMtimeMs)
		const idleMs = Math.max(0, nowMs - lastChangeMs)
		const phase: SubagentPhase =
			idleMs < thresholdMs ? "advancing" : task.openTool === undefined ? "idle" : "stalled"
		watches.push({
			task,
			phase,
			stalled: phase !== "advancing",
			minutes: Math.floor(idleMs / 60_000),
			idleMs,
			stoppedIn: stoppedIn(task),
		})
	}
	return watches.sort((left, right) => right.idleMs - left.idleMs || left.task.id.localeCompare(right.task.id))
}

/**
 * The stable key of a watch report: what changed is worth announcing, while the minutes without progress are not.
 * A refresh with the same key sends nothing again even when the minute counter moved on.
 */
export function watchReportKey(tasks: SubagentTask[], options: WatchOptions = {}): string {
	const command = options.command ?? "subagent-watch"
	const thresholdMs = options.thresholdMs ?? SUBAGENT_STALL_MS
	const watches = watchSubagentTasks(tasks, { ...options, thresholdMs })
	return JSON.stringify([
		command,
		thresholdMs,
		watches.map((watch) => [
			watch.task.id,
			watch.task.label,
			watch.task.lastStep,
			watch.phase,
			watch.stoppedIn,
			watch.task.threadItems,
			watch.task.toolCalls,
			watch.task.sessionPath ?? null,
		]),
	])
}

/**
 * The status line plus, for every task past the threshold, the report line and the exact orchestrator call.
 *
 * A stopped task is reported as stopped: id, label, minutes without progress, the last observed step, where it
 * stopped, and the partial evidence the record still holds. The extension cannot steer or cancel a subagent (see
 * the entry point), so the second line names what the orchestrator must run instead, and the header says the task
 * was not cancelled. Nothing here reads as a success.
 */
export function formatWatchLines(tasks: SubagentTask[], options: WatchOptions = {}): string[] {
	const command = options.command ?? "subagent-watch"
	const thresholdMs = options.thresholdMs ?? SUBAGENT_STALL_MS
	const threshold = `${Math.round(thresholdMs / 60_000)} min`
	const watches = watchSubagentTasks(tasks, { ...options, thresholdMs })
	const noun = (count: number): string => (count === 1 ? "subagente" : "subagentes")
	if (watches.length === 0) return [`${command} · sin subagentes en ejecución`]

	const stopped = watches.filter((watch) => watch.stalled)
	const header =
		stopped.length === 0
			? `${command} · ${watches.length} ${noun(watches.length)} en ejecución, ninguno supera el umbral de ${threshold}`
			: `${command} · ${stopped.length} ${noun(stopped.length)} sin avance de ${watches.length} en ejecución · sin cancelar: lo decide el orquestador`
	return [
		header,
		...stopped.flatMap((watch) => [reportLine(watch), orchestratorLine(watch, threshold)]),
	]
}

/**
 * Where the watch last saw the task, limited to what the record proves:
 *
 * - an open tool call in the thread: the call the child stopped inside;
 * - the launch snapshot (no thread item, no finished turn): the store was not rewritten since the launch, so the
 *   position is unknown and the line says why instead of guessing;
 * - anything else: between steps, with no call left open.
 */
function stoppedIn(task: SubagentTask): string {
	if (task.openTool !== undefined) return `dentro de la llamada «${task.openTool.name}»`
	if (task.launchSnapshot) return "en el lanzamiento: el store no se reescribe hasta que la tarea termina"
	return "entre pasos (sin llamada abierta en el store)"
}

/** `id · label · N min sin avance · último paso: … · detenido dónde`. */
function reportLine(watch: TaskWatch): string {
	const { task } = watch
	const step = task.lastStep.length > 0 ? task.lastStep : "sin último paso registrado"
	return `${task.id} · ${task.label} · ${watch.minutes} min sin avance · último paso: ${step} · detenido ${watch.stoppedIn}`
}

/** The exact tool calls the orchestrator must make, then the partial evidence the record still holds. */
function orchestratorLine(watch: TaskWatch, threshold: string): string {
	const { task } = watch
	const id = task.id
	const steps = `${task.threadItems} ${task.threadItems === 1 ? "paso" : "pasos"} del hilo`
	const calls = `${task.toolCalls} ${task.toolCalls === 1 ? "llamada" : "llamadas"} de herramienta`
	const evidence = [steps, calls, task.sessionPath ?? "sin sessionPath"].join(", ")
	return `⇒ ${id}: subagent_send_message({task_id:"${id}", message:"…", urgent:true}) y, si sigue sin avance ${threshold} después, subagent_cancel({task_id:"${id}"}). Evidencia parcial: ${evidence}`
}

/** One complete record, mapped to what the watch reads. */
function readTask(root: string, name: string): SubagentTask {
	const file = join(root, name)
	let text: string
	let fileMtimeMs: number
	try {
		text = readFileSync(file, "utf8")
		fileMtimeMs = Math.round(statSync(file).mtimeMs)
	} catch (error) {
		throw new Error(`${name}: ${causeOf(error)}`)
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch (error) {
		throw new Error(`${name}: ${causeOf(error)}`)
	}
	const record = (parsed as { task?: Record<string, unknown> } | null)?.task
	if (record === undefined || record === null || typeof record !== "object") {
		throw new Error(`${name}: no tiene un registro "task"`)
	}
	if (typeof record.id !== "string" || typeof record.status !== "string") {
		throw new Error(`${name}: el registro "task" no trae id y status`)
	}
	const thread = (parsed as { thread?: { items?: unknown } }).thread?.items
	const items = Array.isArray(thread) ? thread : []
	const lastActivityAt = typeof record.lastActivityAt === "number" ? record.lastActivityAt : fileMtimeMs
	const line = (value: unknown, fallback: string): string =>
		typeof value === "string" && firstLine(value).length > 0 ? firstLine(value) : fallback
	return {
		id: record.id,
		agent: line(record.agent, "subagente"),
		label: line(record.label, record.id),
		cwd: line(record.cwd, ""),
		parentSessionId: optionalLine(record.parentSessionId),
		status: record.status,
		lastStep: line(record.lastStep, ""),
		lastActivityMs: Math.round(lastActivityAt),
		startedAtMs: typeof record.startedAt === "number" ? record.startedAt : undefined,
		sessionPath: typeof record.sessionPath === "string" && record.sessionPath.length > 0 ? record.sessionPath : undefined,
		turns: count(record.turns),
		toolCalls: count(record.toolCalls),
		threadItems: items.length,
		launchSnapshot: items.length === 0 && count(record.turns) === 0,
		openTool: openToolOf(items),
		file,
		fileMtimeMs,
	}
}

/** The tool call the thread left open, if it did. */
function openToolOf(items: unknown[]): SubagentToolCall | undefined {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index] as { kind?: unknown; name?: unknown; running?: unknown } | null
		if (item === null || typeof item !== "object") continue
		if (item.kind !== "tool") continue
		if (item.running === true) return { name: typeof item.name === "string" ? item.name : "herramienta" }
		return undefined
	}
	return undefined
}

/** A trimmed, single-line string, or undefined when the record did not keep one. */
function optionalLine(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const line = firstLine(value)
	return line.length === 0 ? undefined : line
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}
