/**
 * The progress report the package produces for every delegated session, and the store that carries it to the
 * orchestrator (S21, S22).
 *
 * ## Why a store plus an in-session delivery
 *
 * The report has to be produced by the package and reach the orchestrator's *conversation*, not the screen of the
 * session that produced it (S21). Two facts decide the shape:
 *
 * - `ExtensionAPI` has no cross-session send (`dist/core/extensions/types.d.ts:1237-1466`): the only message
 *   injection is `sendMessage` into the session that owns the extension (line 1312, "Send a custom message to the
 *   session"), and `orchestrator_send_message` (`extensions/gentle-agents.ts:3367`) is a model-facing tool guarded by
 *   a human consent prompt (`:3433`), which an extension cannot and must not answer.
 * - The pattern Gentle Shell itself uses for an inter-session notification is exactly this one: the recipient's own
 *   extension calls `pi.sendMessage` when the transport hands it a notification (`deliverOrchestratorMessage`,
 *   `extensions/gentle-agents.ts:1102,1827`).
 *
 * So each cycle every monitor writes one record per delegated session into a shared store, and the monitor running
 * inside the orchestrator session delivers the records addressed to that session with `pi.sendMessage`. Nothing is
 * painted: the screen keeps only the pending-prompt mark of the session and the degradation lines (S21).
 *
 * ## Who the orchestrator is
 *
 * From a monitor's point of view the orchestrator of a delegated session is the session that launched it, and the
 * package already knows it: the subagent task store records `parentSessionId` next to the child's own `sessionPath`
 * (`lib/agents-protocol.ts:158,170`, read from `<agent home>/gentle-agents/tasks/*.json` per
 * `lib/agents-history.ts:22-24`; the reader is `subagent-tasks.ts`). A session whose file is no task record's
 * `sessionPath` was not delegated by a session — the human is its orchestrator — so it has no recipient and nothing
 * is delivered for it.
 *
 * ## Once per state change
 *
 * A record is rewritten only when its signature changes. The signature covers what S22 names — the task, the last
 * observed step and whether the session waits for a decision — plus the phase, and deliberately excludes the minutes
 * without progress and the file clock: those change on their own and would turn every cycle into a delivery. So one
 * state change is one write, and the orchestrator's monitor delivers each signature once per activation.
 */

import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { readIntervalMs, type MonitorEnv } from "./env.ts"
import { issueNumberOf } from "./idle-notice.ts"
import { firstLine, sessionMessage } from "./monitor.ts"
import { isRddConsent } from "./prompt-watch.ts"
import type { SessionPhase, SessionState } from "./session-state.ts"
import { resolveSessionsRoot } from "./sessions.ts"
import { resolveWorkspaceStoreRoot } from "./workspace.ts"
import type { SubagentTask } from "./subagent-tasks.ts"

/** Record schema of one progress report. */
export const PROGRESS_RECORD_SCHEMA = "gs-monitor.progress/v1"

/** The custom-message type the report is delivered as, so the orchestrator can tell it from a peer's message. */
export const PROGRESS_MESSAGE_TYPE = "gs-monitor.progress"

/** S9: the periodic state report is one message headed `[session-monitor]`, like the `[pr-monitor]` list. */
export const SESSION_REPORT_MESSAGE_TYPE = "gs-monitor.session-report"
export const SESSION_REPORT_HEADER = "[session-monitor]"

/** Root of the progress records; defaults to `<sessions root>/.gs-monitor/progress`. */
export const PROGRESS_DIR_ENV = "GS_MONITOR_PROGRESS_DIR"

/** A record older than this is the ghost of a session that stopped publishing; it is not delivered. */
export const PROGRESS_MAX_AGE_MS = 30 * 60_000

/** S7: even with an unchanged state, the report is refreshed and delivered again every this often. */
export const PROGRESS_REPEAT_MS = 2 * 60_000

/** Override of the periodic report interval (S7). */
export const PROGRESS_REPEAT_ENV = "GS_MONITOR_PROGRESS_REPEAT_MS"

/** The periodic report interval configured for this activation (S7); an invalid value falls back to the default. */
export function readProgressRepeatMs(env?: MonitorEnv): number {
	return readIntervalMs(env, PROGRESS_REPEAT_ENV, PROGRESS_REPEAT_MS)
}

const RECORD_SUFFIX = ".json"

/** What the task store says about the orchestrator of one child session. */
export interface Delegation {
	orchestratorSessionId: string
	/** The subagent task record, when the session was delegated through the task store; sessions opened from a tab have none. */
	task?: SubagentTask
}

/** The state a record reports: exactly the fields S8/S13/S14 own, plus the decision flag of S22. */
export interface ProgressState {
	sessionId: string
	persona: string
	project: string
	task: string
	lastStep: string
	phase: SessionPhase
	minutes: number
	cwd: string
	worktree: string | undefined
	/** S22: the session is blocked on a decision (a question, or any open blocking prompt). */
	waiting: boolean
	/** S9: the branch of the session worktree, from read-only git evidence, when known. */
	branch?: string
	/** S9: the issue number parsed from the worktree or cwd path, when present. */
	issue?: number
	/** Stable identity of the state: the delivery key. */
	signature: string
}

/** One stored report. */
export interface ProgressRecord extends ProgressState {
	schema: string
	orchestratorSessionId: string
	updatedAtMs: number
}

export interface ProgressRecordFailure {
	scope: string
	cause: string
}

export interface ProgressRecordScan {
	records: ProgressRecord[]
	failures: ProgressRecordFailure[]
}

/**
 * Where progress records live: `GS_MONITOR_PROGRESS_DIR` when set, else `.gs-monitor/progress` inside the sessions
 * root the monitor already watches. Like the prompt records, the directory is invisible to both store scans (they
 * only look at `*.jsonl` files), so the session store itself stays read-only.
 */
export function resolveProgressRoot(options: { env?: MonitorEnv; sessionsRoot?: string; homeDir?: string } = {}): string {
	const override = options.env?.[PROGRESS_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return override
	const sessionsRoot = options.sessionsRoot ?? resolveSessionsRoot({ env: options.env, homeDir: options.homeDir })
	return resolveWorkspaceStoreRoot({ env: options.env, sessionsRoot, kind: "progress", overrideEnv: PROGRESS_DIR_ENV })
}

/**
 * The orchestrator of every delegated session, keyed by the resolved session file and by the session id the file
 * name carries (`<timestamp>_<id>.jsonl`). The first record wins, so a continued task keeps the orchestrator of its
 * first launch.
 */
export function delegationIndex(tasks: readonly SubagentTask[]): Map<string, Delegation> {
	const index = new Map<string, Delegation>()
	for (const task of tasks) {
		if (task.parentSessionId === undefined || task.sessionPath === undefined) continue
		const delegation: Delegation = { orchestratorSessionId: task.parentSessionId, task }
		const path = resolve(task.sessionPath)
		if (!index.has(path)) index.set(path, delegation)
		const id = sessionIdOfPath(task.sessionPath)
		if (id !== undefined && !index.has(id)) index.set(id, delegation)
	}
	return index
}

/** The session id a session file name carries: `<project>/<timestamp>_<id>.jsonl`. */
export function sessionIdOfPath(path: string): string | undefined {
	const name = path.slice(path.lastIndexOf("/") + 1)
	if (!name.endsWith(".jsonl")) return undefined
	const stem = name.slice(0, -".jsonl".length)
	const separator = stem.lastIndexOf("_")
	const id = separator >= 0 ? stem.slice(separator + 1) : stem
	return id.length > 0 ? id : undefined
}

/** The delegation of one scanned session, by its file or by its own session id. */
export function delegationOf(session: SessionState, index: Map<string, Delegation>): Delegation | undefined {
	return index.get(resolve(session.file)) ?? index.get(session.sessionId)
}

/**
 * The report of one session: the S8/S13/S14 fields, the last observed step and the decision flag of S22, and the
 * signature a delivery is deduplicated by.
 */
export function progressStateOf(
	session: SessionState,
	delegation: Delegation | undefined,
	options: { openPrompt?: boolean; branch?: string } = {},
): ProgressState {
	// The open call is where the session is now; an answered one is the step it came from; the task record is the
	// fallback the store keeps when the session file records no call at all.
	const lastStep = session.openTool ?? session.lastStep ?? delegation?.task?.lastStep
	// A question, a human-only consent select (gentle_review) or any other open blocking prompt leaves the session
	// waiting for a decision; the monitor reports that and never answers it on its own.
	const waiting =
		session.phase === "pending" ||
		session.phase === "defect" ||
		session.phase === "waiting" ||
		isRddConsent({ openTool: session.openTool }) ||
		options.openPrompt === true
	const state: ProgressState = {
		sessionId: session.sessionId,
		persona: session.persona,
		project: session.project,
		task: session.task ?? "sin tarea registrada",
		lastStep: lastStep === undefined || lastStep.length === 0 ? "sin paso registrado" : lastStep,
		phase: session.phase,
		minutes: session.minutes,
		cwd: session.cwd ?? "desconocido",
		worktree: session.worktree,
		waiting,
		signature: "",
	}
	const branch = options.branch?.trim()
	if (branch !== undefined && branch.length > 0) state.branch = firstLine(branch)
	const issue = issueNumberOf(session.worktree) ?? issueNumberOf(session.cwd)
	if (issue !== undefined) state.issue = issue
	state.signature = signatureOf(state)
	return state
}

/** The delivery key: what S22 names, plus the phase, branch and issue. Minutes and clocks are not part of it. */
function signatureOf(state: ProgressState): string {
	return [
		state.persona,
		state.project,
		state.task,
		state.lastStep,
		state.phase,
		state.waiting ? "waiting" : "free",
		state.branch ?? "",
		state.issue === undefined ? "" : `#${state.issue}`,
	].join("|")
}

/** The record of one state, addressed to its orchestrator. */
export function progressRecordOf(
	state: ProgressState,
	delegation: Delegation,
	nowMs: number,
): ProgressRecord {
	const record: ProgressRecord = {
		schema: PROGRESS_RECORD_SCHEMA,
		...state,
		orchestratorSessionId: delegation.orchestratorSessionId,
		updatedAtMs: nowMs,
	}
	if (state.worktree === undefined) delete (record as { worktree?: string }).worktree
	return record
}

/**
 * Publishes one report, and answers whether it was written: a record whose signature is already stored is left
 * untouched inside the repeat window, so one state change is one write and one delivery downstream. Once the repeat
 * window elapses (S7) the unchanged record is refreshed so its minutes and clock stay fresh for the periodic report.
 */
export function publishProgressRecord(
	root: string,
	record: ProgressRecord,
	options: { repeatMs?: number } = {},
): boolean {
	const file = recordPath(root, record.sessionId)
	const stored = readRecord(file)
	const repeatMs = options.repeatMs ?? PROGRESS_REPEAT_MS
	if (
		stored !== undefined &&
		stored.signature === record.signature &&
		stored.orchestratorSessionId === record.orchestratorSessionId &&
		record.updatedAtMs - stored.updatedAtMs < repeatMs
	) {
		return false
	}
	mkdirSync(root, { recursive: true, mode: 0o700 })
	writeFileSync(file, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 })
	return true
}

/** Removes the progress record of one session; a record that is already gone is not a failure. */
export function clearProgressRecord(root: string, sessionId: string): void {
	try {
		unlinkSync(recordPath(root, sessionId))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		throw error
	}
}

/**
 * Removes the progress records whose session is no longer live (a closed or superseded session in a worktree that
 * already has a newer live session). Unreadable files are left for the reader to report; returns how many went.
 */
export function pruneProgressRecords(root: string, liveSessionIds: ReadonlySet<string>): number {
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0
		throw error
	}
	let removed = 0
	for (const name of names.filter((entry) => entry.endsWith(RECORD_SUFFIX)).sort()) {
		const file = join(root, name)
		const record = readRecord(file)
		if (record === undefined || liveSessionIds.has(record.sessionId)) continue
		try {
			unlinkSync(file)
			removed += 1
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
		}
	}
	return removed
}

/** Every record in the store. A missing directory means nothing was published yet, which is not a failure. */
export function readProgressRecords(root: string): ProgressRecordScan {
	const failures: ProgressRecordFailure[] = []
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { records: [], failures }
		throw error
	}
	const records: ProgressRecord[] = []
	for (const name of names.filter((entry) => entry.endsWith(RECORD_SUFFIX)).sort()) {
		const record = readRecord(join(root, name))
		if (record === undefined) {
			failures.push({ scope: name, cause: "el registro no se puede leer" })
			continue
		}
		records.push(record)
	}
	return { records, failures }
}

/** The reports a session must deliver: addressed to it, and not yet aged out. */
export function recordsFor(scan: ProgressRecordScan, orchestratorSessionId: string, nowMs: number): ProgressRecord[] {
	return scan.records.filter(
		(record) =>
			record.orchestratorSessionId === orchestratorSessionId &&
			nowMs - record.updatedAtMs < PROGRESS_MAX_AGE_MS,
	)
}

/**
 * The line delivered to the orchestrator: the persona, the project, the current task, the last observed step, the
 * decision flag, the phase, the minutes without progress and the cwd/worktree — every figure computed here, from the
 * stores, never by hand (S22).
 */
export function formatProgressMessage(record: ProgressRecord, command = "session-monitor"): string {
	const worktree = record.worktree === undefined ? "" : ` · worktree ${record.worktree}`
	const body = [
		`${command} · avance de ${record.persona} · ${record.project} · tarea «${record.task}»`,
		`evento: ${progressEvent(record.phase)}`,
		`último paso: ${record.lastStep}`,
		`espera decisión: ${record.waiting ? "sí" : "no"}`,
		`${phaseLabel(record.phase)}`,
		`${record.minutes} min sin avance`,
		...(asksInterrupt(record) ? ["pedido al orquestador: ¿interrumpir la sesión? sí o no"] : []),
		`cwd ${record.cwd}${worktree}`,
		`sesión ${record.sessionId}`,
	].join(" · ")
	return sessionMessage(record.persona, record.sessionId, body)
}

/**
 * Past the stall threshold a stopped session is never dropped: its report asks the orchestrator whether to interrupt
 * it. The monitor never closes, kills or respawns the session; the orchestrator takes that decision.
 */
function asksInterrupt(record: Pick<ProgressState, "phase" | "waiting">): boolean {
	return (record.phase === "idle" || record.phase === "stalled") && !record.waiting
}

/**
 * What the orchestrator has to act on: `bloqueada` when the session waits for a decision it cannot take,
 * `esperando input` when it ended its turn waiting for human input, `detenida` when it stopped working (its turn
 * closed or it is stuck inside a call) and `avanzando` while it still works.
 */
export function progressEvent(phase: SessionPhase): "bloqueada" | "detenida" | "avanzando" | "esperando input" {
	if (phase === "waiting") return "esperando input"
	if (phase === "pending" || phase === "defect") return "bloqueada"
	return phase === "advancing" ? "avanzando" : "detenida"
}

/** The phase, in the same words `session-state` uses so the orchestrator reads one vocabulary. */
function phaseLabel(phase: SessionPhase): string {
	return phase === "stalled" ? "pegado dentro de una llamada" : PHASE_LABELS[phase]
}

const PHASE_LABELS: Record<Exclude<SessionPhase, "stalled">, string> = {
	advancing: "avanzando",
	waiting: "esperando input",
	idle: "en idle",
	pending: "pendiente",
	defect: "defecto",
}

/**
 * S9: the periodic state report delivered as one `[session-monitor]` message, the same list shape `pr-monitor` uses:
 * a header count and one line per session with its structured fields — persona, worktree, branch, issue, task,
 * state/phase, whether it waits for a decision, minutes and last step. The body excludes the bracketed header; the
 * caller prepends `[session-monitor]` and a blank line.
 */
export function formatSessionReport(records: readonly ProgressRecord[], command = "session-monitor"): string {
	const sorted = [...records].sort(
		(left, right) => left.persona.localeCompare(right.persona) || left.sessionId.localeCompare(right.sessionId),
	)
	const count = sorted.length
	const lines = [`${command} · ${count} ${count === 1 ? "sesión" : "sesiones"}`]
	for (const record of sorted) {
		lines.push(
			[
				`persona: ${record.persona}`,
				`worktree: ${record.worktree ?? record.cwd}`,
				`rama: ${record.branch ?? "no disponible"}`,
				`issue: ${record.issue === undefined ? "no disponible" : `#${record.issue}`}`,
				`tarea: «${record.task}»`,
				`estado: ${phaseLabel(record.phase)}`,
				`espera decisión: ${record.waiting ? "sí" : "no"}`,
				`minutos: ${record.minutes}`,
				`último paso: ${record.lastStep}`,
				`sesión: ${record.sessionId}`,
			].join(" · "),
		)
	}
	return lines.join("\n")
}

function recordPath(root: string, sessionId: string): string {
	const name = sessionId.replace(/[^A-Za-z0-9._-]/g, "_")
	return join(root, `${name.length > 0 ? name : "sin-id"}${RECORD_SUFFIX}`)
}

/** One record, or undefined when the file is absent or unusable. */
function readRecord(file: string): ProgressRecord | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"))
	} catch {
		return undefined
	}
	if (parsed === null || typeof parsed !== "object") return undefined
	const record = parsed as Record<string, unknown>
	if (record.schema !== PROGRESS_RECORD_SCHEMA) return undefined
	const sessionId = text(record.sessionId)
	const orchestratorSessionId = text(record.orchestratorSessionId)
	const signature = text(record.signature)
	if (sessionId === undefined || orchestratorSessionId === undefined || signature === undefined) return undefined
	const updatedAtMs = record.updatedAtMs
	if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) return undefined
	const phase = record.phase
	if (!isPhase(phase)) return undefined
	return {
		schema: PROGRESS_RECORD_SCHEMA,
		sessionId,
		orchestratorSessionId,
		persona: text(record.persona) ?? "sin persona",
		project: text(record.project) ?? "sin proyecto",
		task: text(record.task) ?? "sin tarea registrada",
		lastStep: text(record.lastStep) ?? "sin paso registrado",
		phase,
		minutes: typeof record.minutes === "number" && Number.isFinite(record.minutes) ? Math.max(0, Math.floor(record.minutes)) : 0,
		cwd: text(record.cwd) ?? "desconocido",
		worktree: text(record.worktree),
		waiting: record.waiting === true,
		...(text(record.branch) === undefined ? {} : { branch: text(record.branch) }),
		...(typeof record.issue === "number" && Number.isSafeInteger(record.issue) && record.issue > 0 ? { issue: record.issue } : {}),
		signature,
		updatedAtMs,
	}
}

function isPhase(value: unknown): value is SessionPhase {
	return (
		value === "advancing" ||
		value === "idle" ||
		value === "stalled" ||
		value === "pending" ||
		value === "defect" ||
		value === "waiting"
	)
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const line = firstLine(value)
	return line.length === 0 ? undefined : line
}
