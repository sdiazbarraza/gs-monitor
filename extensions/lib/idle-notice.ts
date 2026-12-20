/**
 * Pending idle notices: one durable record per stuck session, re-injected into its orchestrator on every turn until
 * the session advances, is relaunched or disappears (the "wardog" rule).
 *
 * ## Why a pending record instead of a one-shot message
 *
 * A session idle or stuck past the threshold used to be reported once, like any other state change. One message is
 * easy to forget: the orchestrator reads it, moves on and ends its turn while the stuck session stays stuck. So
 * every stuck live session owns one pending record under `<sessions root>/.gs-monitor/notices` (override
 * `GS_MONITOR_NOTICES_DIR`), keeping the same shared-store channel as the progress and prompt records.
 *
 * ## When it clears
 *
 * A pending notice never disappears without a record. It closes in only two ways: a recorded orchestrator decision
 * (`resolved`, S5) or `auto-resolved` when the session advances again (its file moves and its phase leaves
 * `idle`/`stalled`), is replaced by a newer session in the same worktree/cwd (relaunch), or its file disappears. The
 * `auto-resolved` closure keeps the observed change (state, minutes, last step) as evidence. It is never aged out
 * while the session is still there. A closed session whose worktree already has a newer live session is a ghost and
 * is closed as relaunched instead of counting as unresolved.
 *
 * The monitor running inside the orchestrator reads the records addressed to it and re-injects the exact required
 * action at the start of every orchestrator turn (`before_agent_start`), and the `turn_end` boundary continues the
 * run with the same reminder while any notice is pending. The monitor itself never closes, kills or respawns
 * anything; it only reports and obliges.
 */

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { MonitorEnv } from "./env.ts"
import type { Exec } from "./exec.ts"
import { firstLine, sessionMessage } from "./monitor.ts"
import { liveSessionIds, tabWorktreeOf, type SessionState } from "./session-state.ts"
import { resolveSessionsRoot } from "./sessions.ts"

/** Record schema of one pending idle notice. */
export const NOTICE_RECORD_SCHEMA = "gs-monitor.notice/v1"

/** The custom-message type the reminder is injected as. */
export const NOTICE_MESSAGE_TYPE = "gs-monitor.notice"

/** Root of the notice records; defaults to `<sessions root>/.gs-monitor/notices`. */
export const NOTICE_DIR_ENV = "GS_MONITOR_NOTICES_DIR"

const RECORD_SUFFIX = ".json"

/** Bound on each read-only git command used to enrich a notice. */
export const NOTICE_GIT_TIMEOUT_MS = 3_000
/** Bound on the assistant line and other free-text fields carried by a notice. */
export const NOTICE_TEXT_MAX = 120
const NOTICE_FIELD_MAX = 80
const NOTICE_COMMIT_MAX = 100

/** One pending notice: the stuck session and what the orchestrator has to do about it. */
export interface IdleNoticeRecord {
	schema: string
	status: "pending"
	sessionId: string
	persona: string
	project: string
	/** The tab/worktree locator the store allows: worktree root when recorded, else cwd. */
	tab: string
	worktree?: string
	cwd: string
	minutes: number
	phase: "idle" | "stalled"
	lastStep?: string
	issue?: number
	branch?: string
	lastCommit?: string
	dirty?: number
	lastAssistant?: string
	orchestratorSessionId: string
	firstSeenAtMs: number
	updatedAtMs: number
}

/** Why a pending notice closed by itself, with the observed evidence (S4). */
export type NoticeAutoResolveReason = "advanced" | "relaunched" | "disappeared"

/** The observed change that justifies an `auto-resolved` closure. */
export interface NoticeClosureEvidence {
	state: string
	minutes: number
	lastStep: string
}

/** A notice that closed because the session advanced, was relaunched or disappeared. */
export interface AutoResolvedNoticeRecord extends Omit<IdleNoticeRecord, "status"> {
	status: "auto-resolved"
	closedAtMs: number
	reason: NoticeAutoResolveReason
	evidence: NoticeClosureEvidence
}

/** A notice closed by a recorded orchestrator decision (S5). */
export interface ResolvedNoticeRecord extends Omit<IdleNoticeRecord, "status"> {
	status: "resolved"
	closedAtMs: number
	decision?: Record<string, unknown>
}

export type ClosedNoticeRecord = AutoResolvedNoticeRecord | ResolvedNoticeRecord
export type StoredNoticeRecord = IdleNoticeRecord | ClosedNoticeRecord

export type NoticeClosureInput =
	| { status: "auto-resolved"; closedAtMs: number; reason: NoticeAutoResolveReason; evidence: NoticeClosureEvidence }
	| { status: "resolved"; closedAtMs: number; decision?: Record<string, unknown> }

/** The bounded evidence read from a stuck session and its worktree when a notice is built. */
export interface NoticeEvidence {
	lastStep?: string
	issue?: number
	branch?: string
	lastCommit?: string
	dirty?: number
	lastAssistant?: string
}

export interface NoticeRecordFailure {
	scope: string
	cause: string
}

export interface NoticeRecordScan {
	records: IdleNoticeRecord[]
	failures: NoticeRecordFailure[]
}

export interface NoticeCandidate {
	session: SessionState
	orchestratorSessionId: string
}

export interface NoticeSyncResult {
	records: IdleNoticeRecord[]
	failures: NoticeRecordFailure[]
	cleared: number
}

/** Where notice records live: `GS_MONITOR_NOTICES_DIR` when set, else `.gs-monitor/notices` in the sessions root. */
export function resolveNoticeRoot(options: { env?: MonitorEnv; sessionsRoot?: string; homeDir?: string } = {}): string {
	const override = options.env?.[NOTICE_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return override
	const sessionsRoot = options.sessionsRoot ?? resolveSessionsRoot({ env: options.env, homeDir: options.homeDir })
	return join(sessionsRoot, ".gs-monitor", "notices")
}

/** Builds the pending record of one stuck session, preserving the moment it was first seen. */
export function noticeRecordOf(
	session: SessionState,
	orchestratorSessionId: string,
	nowMs: number,
	firstSeenAtMs = nowMs,
	evidence: NoticeEvidence = {},
): IdleNoticeRecord {
	const tab = tabWorktreeOf(session)
	const record: IdleNoticeRecord = {
		schema: NOTICE_RECORD_SCHEMA,
		status: "pending",
		sessionId: session.sessionId,
		persona: session.persona,
		project: session.project,
		tab,
		cwd: session.cwd ?? "desconocido",
		minutes: session.minutes,
		phase: session.phase === "stalled" ? "stalled" : "idle",
		orchestratorSessionId,
		firstSeenAtMs,
		updatedAtMs: nowMs,
	}
	if (session.worktree !== undefined && session.worktree.length > 0) record.worktree = session.worktree
	const lastStep = boundedLine(evidence.lastStep ?? session.openTool ?? session.lastStep, NOTICE_FIELD_MAX)
	if (lastStep !== undefined) record.lastStep = lastStep
	const issue = evidence.issue ?? issueNumberOf(session.worktree) ?? issueNumberOf(session.cwd)
	if (issue !== undefined) record.issue = issue
	if (evidence.branch !== undefined) {
		const branch = boundedLine(evidence.branch, NOTICE_FIELD_MAX)
		if (branch !== undefined) record.branch = branch
	}
	if (evidence.lastCommit !== undefined) {
		const lastCommit = boundedLine(evidence.lastCommit, NOTICE_COMMIT_MAX)
		if (lastCommit !== undefined) record.lastCommit = lastCommit
	}
	if (evidence.dirty !== undefined && Number.isFinite(evidence.dirty)) record.dirty = Math.max(0, Math.floor(evidence.dirty))
	if (evidence.lastAssistant !== undefined) {
		const lastAssistant = boundedLine(evidence.lastAssistant, NOTICE_TEXT_MAX)
		if (lastAssistant !== undefined) record.lastAssistant = lastAssistant
	}
	return record
}

/**
 * Reconciles the store with one scan: publishes one pending record per live stuck session, keeps its first sighting
 * and clears every record whose session advanced, was replaced/relaunched, disappeared or is a ghost.
 */
export async function syncNoticeRecords(
	root: string,
	candidates: readonly NoticeCandidate[],
	sessions: readonly SessionState[],
	nowMs: number,
	evidenceFor?: (session: SessionState) => Promise<NoticeEvidence>,
): Promise<NoticeSyncResult> {
	const store = readStoredRecords(root)
	const failures = [...store.failures]
	const pending = store.all.filter((record): record is IdleNoticeRecord => record.status === "pending")
	// S8: once a valid decision closed a notice as `resolved`, the same session does not get a new pending notice
	// on the next tick; the recorded decision is the end of that obligation, not a temporary silence.
	const resolvedSessions = new Set(store.all.filter((record) => record.status === "resolved").map((record) => record.sessionId))
	const live = liveSessionIds(sessions)
	const sessionById = new Map(sessions.map((session) => [session.sessionId, session]))
	const desired = new Map<string, NoticeCandidate>()
	for (const candidate of candidates) {
		const session = candidate.session
		if (session.phase !== "idle" && session.phase !== "stalled") continue
		if (!live.has(session.sessionId)) continue
		if (resolvedSessions.has(session.sessionId)) continue
		desired.set(session.sessionId, candidate)
	}
	// A still-stuck live session whose delegation read failed keeps its existing notice instead of losing its
	// orchestrator; every other record that is not desired is cleared.
	for (const record of pending) {
		if (desired.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		if (session !== undefined && live.has(session.sessionId) && (session.phase === "idle" || session.phase === "stalled")) {
			desired.set(record.sessionId, { session, orchestratorSessionId: record.orchestratorSessionId })
		}
	}
	const existingById = new Map(pending.map((record) => [record.sessionId, record]))
	let cleared = 0
	for (const record of pending) {
		if (desired.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		try {
			closeNoticeRecord(root, record, autoResolvedClosure(record, session, session !== undefined && live.has(session.sessionId), nowMs))
			cleared += 1
		} catch (error) {
			failures.push({ scope: `${record.sessionId}.json`, cause: causeOf(error) })
		}
	}
	const ordered = [...desired.entries()].sort(([left], [right]) => left.localeCompare(right))
	const evidences = await Promise.all(
		ordered.map(async ([, candidate]): Promise<NoticeEvidence> => {
			if (evidenceFor === undefined) return {}
			try {
				return await evidenceFor(candidate.session)
			} catch {
				// A failed read degrades to "no disponible" in the reminder; the notice itself is never lost.
				return {}
			}
		}),
	)
	const records: IdleNoticeRecord[] = []
	for (let index = 0; index < ordered.length; index += 1) {
		const [sessionId, candidate] = ordered[index]
		const previous = existingById.get(sessionId)
		const record = noticeRecordOf(
			candidate.session,
			candidate.orchestratorSessionId,
			nowMs,
			previous?.firstSeenAtMs ?? nowMs,
			evidenceFor === undefined ? {} : (evidences[index] ?? {}),
		)
		publishNoticeRecord(root, record)
		records.push(record)
	}
	return { records, failures, cleared }
}

/** Writes one pending record when it changed; the same state in the same minute leaves the file untouched. */
export function publishNoticeRecord(root: string, record: IdleNoticeRecord): boolean {
	const file = noticePath(root, record.sessionId)
	const stored = readRecord(file)
	if (
		stored !== undefined &&
		stored.status === "pending" &&
		stored.sessionId === record.sessionId &&
		stored.persona === record.persona &&
		stored.project === record.project &&
		stored.tab === record.tab &&
		stored.worktree === record.worktree &&
		stored.cwd === record.cwd &&
		stored.minutes === record.minutes &&
		stored.phase === record.phase &&
		stored.lastStep === record.lastStep &&
		stored.issue === record.issue &&
		stored.branch === record.branch &&
		stored.lastCommit === record.lastCommit &&
		stored.dirty === record.dirty &&
		stored.lastAssistant === record.lastAssistant &&
		stored.orchestratorSessionId === record.orchestratorSessionId &&
		stored.firstSeenAtMs === record.firstSeenAtMs
	) {
		return false
	}
	mkdirSync(root, { recursive: true, mode: 0o700 })
	writeFileSync(file, `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 })
	return true
}

/**
 * The closure of a pending notice by a recorded orchestrator decision (S5): it keeps the decision alongside the
 * original notice record instead of deleting it, so the obligation and why it was discharged stay auditable.
 */
export function resolvedClosure(decision: Record<string, unknown>, closedAtMs: number): NoticeClosureInput {
	return { status: "resolved", closedAtMs, decision }
}

/**
 * Closes one pending record, keeping a durable closure record: either `auto-resolved` with the observed evidence or
 * `resolved` with the recorded orchestrator decision. A pending notice never vanishes without one of the two (S4).
 */
export function closeNoticeRecord(root: string, record: IdleNoticeRecord, closure: NoticeClosureInput): void {
	const stored = { ...record, ...closure, status: closure.status } as StoredNoticeRecord
	mkdirSync(root, { recursive: true, mode: 0o700 })
	writeFileSync(noticePath(root, record.sessionId), `${JSON.stringify(stored, null, "\t")}\n`, { mode: 0o600 })
}

/** Every record in the notice store; a missing directory means nothing is pending, which is not a failure. */
export function readNoticeRecords(root: string): NoticeRecordScan {
	const stored = readStoredRecords(root)
	const records = stored.all
		.filter((record): record is IdleNoticeRecord => record.status === "pending")
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
	return { records, failures: stored.failures }
}

/** Reads every valid record, pending and closed, so reconciliation never reopens a resolved obligation. */
function readStoredRecords(root: string): { all: StoredNoticeRecord[]; failures: NoticeRecordFailure[] } {
	const failures: NoticeRecordFailure[] = []
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { all: [], failures }
		throw error
	}
	const all: StoredNoticeRecord[] = []
	for (const name of names.filter((entry) => entry.endsWith(RECORD_SUFFIX)).sort()) {
		const record = readRecord(join(root, name))
		if (record === undefined) {
			failures.push({ scope: name, cause: "el aviso pendiente no se puede leer" })
			continue
		}
		all.push(record)
	}
	return { all, failures }
}

/** The pending notices one orchestrator session must re-inject, in deterministic order. */
export function noticesFor(scan: NoticeRecordScan, orchestratorSessionId: string): IdleNoticeRecord[] {
	return scan.records
		.filter((record) => record.orchestratorSessionId === orchestratorSessionId)
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
}

/** The exact required action repeated to the orchestrator while any notice is pending. */
export function formatNoticeReminder(notices: readonly IdleNoticeRecord[], command = "session-monitor"): string {
	return notices
		.slice()
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
		.map((notice) => {
			const phase = notice.phase === "stalled" ? "pegada dentro de una llamada" : "en idle"
			const worktree = notice.worktree === undefined ? "" : ` · worktree ${notice.worktree}`
			const lastStep = boundedLine(notice.lastStep, NOTICE_FIELD_MAX) ?? "no disponible"
			const issue = notice.issue === undefined ? "no disponible" : `#${notice.issue}`
			const branch = boundedLine(notice.branch, NOTICE_FIELD_MAX) ?? "no disponible"
			const lastCommit = boundedLine(notice.lastCommit, NOTICE_COMMIT_MAX) ?? "no disponible"
			const dirty = notice.dirty === undefined ? "no disponible" : String(notice.dirty)
			const lastAssistant = boundedLine(notice.lastAssistant, NOTICE_TEXT_MAX) ?? "no disponible"
			const body = [
				`${command} · aviso PENDIENTE de ${notice.persona} · ${notice.project} · sesión ${notice.sessionId}`,
				`${notice.minutes} min sin avance · ${phase} · tab/worktree ${notice.tab}${worktree} · cwd ${notice.cwd} · último paso ${lastStep}`,
				`issue ${issue} · rama ${branch} · último commit ${lastCommit} · dirty ${dirty}`,
				`último texto de ${notice.persona}: ${lastAssistant}`,
				`acción obligatoria: herdr tab close <tab> (la pestaña de ${notice.persona} en ${notice.tab}); gs-tab ${notice.persona} desde ${notice.tab}; orchestrator_send_message con el trabajo pendiente; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`,
			].join("\n")
			return sessionMessage(notice.persona, notice.sessionId, body)
		})
		.join("\n\n")
}

/**
 * Reads the bounded evidence for one stuck session: the issue number in its worktree path, its last step, the last
 * assistant line and read-only git evidence (branch, last commit subject, dirty path count) from the worktree. Every
 * failed read leaves its field undefined so the reminder says "no disponible" and the notice is still produced.
 */
export async function collectNoticeEvidence(session: SessionState, exec: Exec): Promise<NoticeEvidence> {
	const evidence: NoticeEvidence = {}
	const issue = issueNumberOf(session.worktree) ?? issueNumberOf(session.cwd)
	if (issue !== undefined) evidence.issue = issue
	const lastStep = boundedLine(session.openTool ?? session.lastStep, NOTICE_FIELD_MAX)
	if (lastStep !== undefined) evidence.lastStep = lastStep
	const lastAssistant = boundedLine(session.lastAssistant, NOTICE_TEXT_MAX)
	if (lastAssistant !== undefined) evidence.lastAssistant = lastAssistant
	const worktree = session.worktree ?? session.cwd
	if (worktree === undefined || worktree.length === 0) return evidence
	const [branchOut, commitOut, statusOut] = await Promise.all([
		readGit(exec, worktree, ["rev-parse", "--abbrev-ref", "HEAD"]),
		readGit(exec, worktree, ["log", "-1", "--format=%s"]),
		readGit(exec, worktree, ["status", "--porcelain"]),
	])
	const branch = boundedLine(branchOut, NOTICE_FIELD_MAX)
	if (branch !== undefined) evidence.branch = branch
	const lastCommit = boundedLine(commitOut, NOTICE_COMMIT_MAX)
	if (lastCommit !== undefined) evidence.lastCommit = lastCommit
	if (statusOut !== undefined) {
		evidence.dirty = statusOut.split("\n").filter((line) => line.trim().length > 0).length
	}
	return evidence
}

/** Parses `issue-<n>-...` (or `issue-<n>`) from a worktree path, when the path carries one. */
export function issueNumberOf(path: string | undefined): number | undefined {
	if (path === undefined || path.length === 0) return undefined
	const match = /(?:^|[\\/_-])issue-(\d+)(?:-|[\\/]|$)/.exec(path)
	if (match === null) return undefined
	const issue = Number(match[1])
	return Number.isSafeInteger(issue) && issue > 0 ? issue : undefined
}

async function readGit(exec: Exec, cwd: string, args: readonly string[]): Promise<string | undefined> {
	try {
		const result = await exec("git", args, { cwd, timeoutMs: NOTICE_GIT_TIMEOUT_MS })
		if (result.error !== undefined || result.status !== 0) return undefined
		return result.stdout
	} catch {
		return undefined
	}
}

function noticePath(root: string, sessionId: string): string {
	const name = sessionId.replace(/[^A-Za-z0-9._-]/g, "_")
	return join(root, `${name.length > 0 ? name : "sin-id"}${RECORD_SUFFIX}`)
}

function readRecord(file: string): StoredNoticeRecord | undefined {
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(file, "utf8"))
	} catch {
		return undefined
	}
	if (parsed === null || typeof parsed !== "object") return undefined
	const record = parsed as Record<string, unknown>
	const status = record.status
	if (record.schema !== NOTICE_RECORD_SCHEMA) return undefined
	if (status !== "pending" && status !== "auto-resolved" && status !== "resolved") return undefined
	const sessionId = text(record.sessionId)
	const persona = text(record.persona)
	const project = text(record.project)
	const tab = text(record.tab)
	const cwd = text(record.cwd)
	const orchestratorSessionId = text(record.orchestratorSessionId)
	if (
		sessionId === undefined ||
		persona === undefined ||
		project === undefined ||
		tab === undefined ||
		cwd === undefined ||
		orchestratorSessionId === undefined
	) {
		return undefined
	}
	const phase = record.phase
	if (phase !== "idle" && phase !== "stalled") return undefined
	const minutes = record.minutes
	if (typeof minutes !== "number" || !Number.isFinite(minutes)) return undefined
	const firstSeenAtMs = record.firstSeenAtMs
	const updatedAtMs = record.updatedAtMs
	if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) return undefined
	const base: Omit<IdleNoticeRecord, "status"> = {
		schema: NOTICE_RECORD_SCHEMA,
		sessionId,
		persona,
		project,
		tab,
		cwd,
		minutes: Math.max(0, Math.floor(minutes)),
		phase,
		orchestratorSessionId,
		firstSeenAtMs: typeof firstSeenAtMs === "number" && Number.isFinite(firstSeenAtMs) ? firstSeenAtMs : updatedAtMs,
		updatedAtMs,
	}
	const worktree = text(record.worktree)
	if (worktree !== undefined) base.worktree = worktree
	const lastStep = boundedLine(text(record.lastStep), NOTICE_FIELD_MAX)
	if (lastStep !== undefined) base.lastStep = lastStep
	const issue = record.issue
	if (typeof issue === "number" && Number.isSafeInteger(issue) && issue > 0) base.issue = issue
	const branch = boundedLine(text(record.branch), NOTICE_FIELD_MAX)
	if (branch !== undefined) base.branch = branch
	const lastCommit = boundedLine(text(record.lastCommit), NOTICE_COMMIT_MAX)
	if (lastCommit !== undefined) base.lastCommit = lastCommit
	const dirty = record.dirty
	if (typeof dirty === "number" && Number.isFinite(dirty) && dirty >= 0) base.dirty = Math.floor(dirty)
	const lastAssistant = boundedLine(text(record.lastAssistant), NOTICE_TEXT_MAX)
	if (lastAssistant !== undefined) base.lastAssistant = lastAssistant
	if (status === "pending") return { ...base, status: "pending" }
	const closedAtMs = record.closedAtMs
	if (typeof closedAtMs !== "number" || !Number.isFinite(closedAtMs)) return undefined
	if (status === "auto-resolved") {
		const reason = record.reason
		if (reason !== "advanced" && reason !== "relaunched" && reason !== "disappeared") return undefined
		const rawEvidence = record.evidence
		if (rawEvidence === null || typeof rawEvidence !== "object") return undefined
		const evidence = rawEvidence as Record<string, unknown>
		const state = text(evidence.state)
		const observedMinutes = evidence.minutes
		const observedStep = text(evidence.lastStep)
		if (
			state === undefined ||
			typeof observedMinutes !== "number" ||
			!Number.isFinite(observedMinutes) ||
			observedStep === undefined
		) {
			return undefined
		}
		return {
			...base,
			status: "auto-resolved",
			closedAtMs,
			reason,
			evidence: {
				state,
				minutes: Math.max(0, Math.floor(observedMinutes)),
				lastStep: boundedLine(observedStep, NOTICE_FIELD_MAX) ?? observedStep,
			},
		}
	}
	const rawDecision = record.decision
	if (rawDecision !== undefined && (rawDecision === null || typeof rawDecision !== "object")) return undefined
	return rawDecision === undefined
		? { ...base, status: "resolved", closedAtMs }
		: { ...base, status: "resolved", closedAtMs, decision: rawDecision as Record<string, unknown> }
}

/** The observed evidence that closes a pending notice when its session is no longer stuck. */
function autoResolvedClosure(
	record: IdleNoticeRecord,
	session: SessionState | undefined,
	isLive: boolean,
	nowMs: number,
): NoticeClosureInput {
	if (session === undefined) {
		return {
			status: "auto-resolved",
			closedAtMs: nowMs,
			reason: "disappeared",
			evidence: { state: "disappeared", minutes: record.minutes, lastStep: record.lastStep ?? "no disponible" },
		}
	}
	const observedStep = boundedLine(session.openTool ?? session.lastStep, NOTICE_FIELD_MAX) ?? record.lastStep ?? "no disponible"
	if (!isLive) {
		return {
			status: "auto-resolved",
			closedAtMs: nowMs,
			reason: "relaunched",
			evidence: { state: "relaunched", minutes: session.minutes, lastStep: observedStep },
		}
	}
	return {
		status: "auto-resolved",
		closedAtMs: nowMs,
		reason: "advanced",
		evidence: { state: session.phase, minutes: session.minutes, lastStep: observedStep },
	}
}

const TOKEN_PATTERNS: RegExp[] = [
	/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g,
	/\bgh[pousr]_[A-Za-z0-9]{10,}\b/g,
	/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g,
	/\bAKIA[0-9A-Z]{16}\b/g,
	/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
	/\b(?:token|password|passwd|secret|api[_-]?key|authorization)\s*[:=]\s*\S+/gi,
]

function boundedLine(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined
	let line = firstLine(value).replace(/\s+/g, " ").trim()
	if (line.length === 0) return undefined
	for (const pattern of TOKEN_PATTERNS) line = line.replace(pattern, "[redactado]")
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const line = firstLine(value)
	return line.length === 0 ? undefined : line
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}
