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
 * A pending notice never disappears without a record. It closes by a recorded orchestrator decision (`resolved`,
 * S5), as `auto-resolved` when the session advances again (its file moves and its phase leaves `idle`/`stalled`), is
 * replaced by a newer session in the same worktree/cwd (relaunch), or its file disappears, or as `dead-letter` when it
 * exceeds the retry cap without an ack (S19). The `auto-resolved` closure keeps the observed change (state, minutes,
 * last step) as evidence; the dead-letter closure keeps the bounded evidence plus the delivery attempts and escalates
 * to the human. It is never aged out while the session is still there. A closed session whose worktree already has a
 * newer live session is a ghost and is closed as relaunched instead of counting as unresolved.
 *
 * ## Subdivision rule (S14)
 *
 * When the stuck session works on an issue and every running subagent child it launched is idle or stopped, the
 * notice is marked `subdivide` and the reminder orders an explicit TODO list of the remaining subtasks plus workers
 * relaunched with `subagent_run`. The decision tool rejects a closure whose evidence does not carry that subdivision.
 *
 * The monitor running inside the orchestrator reads the records addressed to it and re-injects the exact required
 * action at the start of every orchestrator turn (`before_agent_start`), and the `turn_end` boundary continues the
 * run with the same reminder while any notice is pending. The monitor itself never closes, kills or respawns
 * anything; it only reports and obliges.
 */

import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { readIntervalMs, type MonitorEnv } from "./env.ts"
import type { Exec } from "./exec.ts"
import { firstLine, sessionMessage } from "./monitor.ts"
import { tabWorktreeOf, type SessionState } from "./session-state.ts"
import { resolveSessionsRoot } from "./sessions.ts"

/** Record schema of one pending idle notice. */
export const NOTICE_RECORD_SCHEMA = "gs-monitor.notice/v1"

/** The custom-message type the reminder is injected as. */
export const NOTICE_MESSAGE_TYPE = "gs-monitor.notice"

/** Root of the notice records; defaults to `<sessions root>/.gs-monitor/notices`. */
export const NOTICE_DIR_ENV = "GS_MONITOR_NOTICES_DIR"

const LOG_SUFFIX = ".jsonl"
const LEASE_SUFFIX = ".json"
const LEGACY_NOTICE_SUFFIX = ".json"
const WRITER_FILE = ".writer.json"

/** Bound on each read-only git command used to enrich a notice. */
export const NOTICE_GIT_TIMEOUT_MS = 3_000
/** TTL of the in-memory git evidence cache per session and worktree (S20). */
export const NOTICE_GIT_CACHE_TTL_MS = 60_000
/** Environment override of the git evidence cache TTL (S20). */
export const NOTICE_GIT_CACHE_TTL_ENV = "GS_MONITOR_GIT_CACHE_TTL_MS"
/** TTL of one session liveness lease (S15). */
export const NOTICE_LEASE_TTL_MS = 90_000
/** Environment override of the session lease TTL (S15). */
export const NOTICE_LEASE_TTL_ENV = "GS_MONITOR_LEASE_TTL_MS"
/** Maximum entries kept in one notice log before compaction bounds it (S18). */
export const NOTICE_LOG_MAX_ENTRIES = 16
const NOTICE_LOG_KEEP_ENTRIES = 8
/** Schema of a session liveness lease (S15). */
export const NOTICE_LEASE_SCHEMA = "gs-monitor.session-lease/v1"
/** Schema of the single-writer lease of the notice store (S16). */
export const NOTICE_WRITER_SCHEMA = "gs-monitor.notice-writer/v1"
const NOTICE_WRITER_TTL_MS = 30_000
/** Retries after the initial delivery before a notice dead-letters and escalates to the human (S19). */
export const NOTICE_MAX_RETRIES = 3
/** Environment override of the notice retry cap (S19). */
export const NOTICE_MAX_RETRIES_ENV = "GS_MONITOR_NOTICE_MAX_RETRIES"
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
	/** True when the session works on an issue and all its running subagents are idle or stopped (S14). */
	subdivide?: boolean
	/** Deliveries of this notice without an ack yet (S19); the ack is the closure record. */
	deliveryAttempts?: number
	lastDeliveredAtMs?: number
	/** Monotonic revision of this entry in the session log, for compare-and-swap (S16). */
	revision?: number
	/** Session file path, so a transient read failure is not mistaken for disappearance. */
	sessionFile?: string
	/** Cause of a failed git evidence read, shown next to "no disponible" (S20). */
	gitError?: string
}

/** One session liveness lease: heartbeat renewed by its monitor, expires after its TTL (S15). */
export interface SessionLease {
	schema: string
	sessionId: string
	heartbeatAtMs: number
	ttlMs: number
	expiresAtMs: number
}

/** The lease of the single writer of a notice store, with a fencing token (S16). */
export interface NoticeWriterLease {
	schema: string
	ownerId: string
	fencingToken: number
	heartbeatAtMs: number
	expiresAtMs: number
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

/** The evidence carried by a dead-letter closure (S19): the original notice plus the delivery attempts. */
export interface DeadLetterEvidence extends NoticeClosureEvidence {
	attempts: number
	issue?: number
}

/** A notice that exceeded its retry cap without an ack; the turn loop stops and it escalates to the human (S19). */
export interface DeadLetteredNoticeRecord extends Omit<IdleNoticeRecord, "status"> {
	status: "dead-letter"
	closedAtMs: number
	reason: "retry-cap"
	escalatedToHuman: true
	evidence: DeadLetterEvidence
}

export type ClosedNoticeRecord = AutoResolvedNoticeRecord | ResolvedNoticeRecord | DeadLetteredNoticeRecord
export type StoredNoticeRecord = IdleNoticeRecord | ClosedNoticeRecord

export type NoticeClosureInput =
	| { status: "auto-resolved"; closedAtMs: number; reason: NoticeAutoResolveReason; evidence: NoticeClosureEvidence }
	| { status: "resolved"; closedAtMs: number; decision?: Record<string, unknown> }
	| {
			status: "dead-letter"
			closedAtMs: number
			reason: "retry-cap"
			escalatedToHuman: true
			evidence: DeadLetterEvidence
	  }

/** The bounded evidence read from a stuck session and its worktree when a notice is built. */
export interface NoticeEvidence {
	lastStep?: string
	issue?: number
	branch?: string
	lastCommit?: string
	dirty?: number
	lastAssistant?: string
	/** Set by the caller when the S14 subdivision rule applies to this session. */
	subdivide?: boolean
	/** Cause of the failed git read, when git evidence could not be read (S20). */
	gitError?: string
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
	/** True when the S14 subdivision rule applies: issue in course and every running subagent stopped. */
	subdivide?: boolean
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
		sessionFile: session.file,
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
	if (evidence.subdivide === true) record.subdivide = true
	if (evidence.gitError !== undefined) {
		const gitError = boundedLine(evidence.gitError, NOTICE_TEXT_MAX)
		if (gitError !== undefined) record.gitError = gitError
	}
	return record
}

/**
 * Reconciles the store with one scan: publishes one pending record per live stuck session, keeps its first sighting
 * and clears every record whose session advanced, was replaced/relaunched, disappeared or is a ghost. Liveness is
 * the session's unexpired lease (S15), writes are single-writer and compare-and-swap on the log revision (S16).
 */
export async function syncNoticeRecords(
	root: string,
	candidates: readonly NoticeCandidate[],
	sessions: readonly SessionState[],
	nowMs: number,
	evidenceFor?: (session: SessionState) => Promise<NoticeEvidence>,
): Promise<NoticeSyncResult> {
	const writer = acquireMonitorNoticeWriter(root, nowMs)
	if (writer === undefined) {
		const current = readNoticeRecords(root)
		return {
			records: current.records,
			failures: [...current.failures, { scope: ".writer.json", cause: "otro escritor mantiene el almacén de avisos" }],
			cleared: 0,
		}
	}
	const store = readStoredRecords(root, { writer, nowMs })
	const failures = [...store.failures]
	const pending = store.all.filter((record): record is IdleNoticeRecord => record.status === "pending")
	// S8/S19: once a valid decision closed a notice as `resolved`, or the retry cap dead-lettered it, the same
	// session does not get a new pending notice on the next tick; the recorded closure is the end of that obligation.
	const closedSessions = new Set(
		store.all
			.filter((record) => record.status === "resolved" || record.status === "dead-letter")
			.map((record) => record.sessionId),
	)
	const live = liveSessionIdsWithLeases(sessions, readSessionLeases(root), nowMs)
	const sessionById = new Map(sessions.map((session) => [session.sessionId, session]))
	const desired = new Map<string, NoticeCandidate>()
	for (const candidate of candidates) {
		const session = candidate.session
		if (session.phase !== "idle" && session.phase !== "stalled") continue
		if (!live.has(session.sessionId)) continue
		if (closedSessions.has(session.sessionId)) continue
		desired.set(session.sessionId, candidate)
	}
	// A still-stuck live session whose delegation read failed keeps its existing notice instead of losing its
	// orchestrator; an expired lease never phantom-closes a notice nor revives a ghost.
	const keepPending = new Set<string>()
	for (const record of pending) {
		if (desired.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		const stuck = session !== undefined && (session.phase === "idle" || session.phase === "stalled")
		if (session !== undefined && stuck && live.has(session.sessionId)) {
			desired.set(record.sessionId, { session, orchestratorSessionId: record.orchestratorSessionId })
			continue
		}
		if (session !== undefined && stuck && !hasLiveSuccessor(session, sessions, live)) {
			keepPending.add(record.sessionId)
			continue
		}
		if (session === undefined && record.sessionFile !== undefined && existsSync(record.sessionFile)) {
			// The session file is still there: a failed scan read is not a disappearance (R4-ghostclose).
			keepPending.add(record.sessionId)
		}
	}
	const existingById = new Map(pending.map((record) => [record.sessionId, record]))
	const latestById = new Map(store.all.map((record) => [record.sessionId, record]))
	let cleared = 0
	for (const record of pending) {
		if (desired.has(record.sessionId) || keepPending.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		try {
			const closed = closeNoticeRecord(
				root,
				record,
				autoResolvedClosure(record, session, session !== undefined && live.has(session.sessionId), nowMs),
				{ expectedRevision: record.revision, writer, nowMs },
			)
			if (closed) cleared += 1
		} catch (error) {
			failures.push({ scope: `${record.sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
		}
	}
	const ordered = [...desired.entries()].sort(([left], [right]) => left.localeCompare(right))
	const evidences = await Promise.all(
		ordered.map(async ([, candidate]): Promise<NoticeEvidence> => {
			const base: NoticeEvidence = candidate.subdivide === true ? { subdivide: true } : {}
			if (evidenceFor === undefined) return base
			try {
				return { ...base, ...(await evidenceFor(candidate.session)) }
			} catch {
				// A failed read degrades to "no disponible" in the reminder; the notice itself is never lost.
				return base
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
			evidences[index] ?? {},
		)
		// S19: the delivery clock and attempt count survive reconciliation; they only reset when a new notice is born.
		if (previous?.deliveryAttempts !== undefined) record.deliveryAttempts = previous.deliveryAttempts
		if (previous?.lastDeliveredAtMs !== undefined) record.lastDeliveredAtMs = previous.lastDeliveredAtMs
		try {
			const written = publishNoticeRecord(root, record, {
				expectedRevision: previous?.revision ?? latestById.get(sessionId)?.revision ?? 0,
				writer,
				nowMs,
			})
			if (written || previous !== undefined) records.push(record)
		} catch (error) {
			failures.push({ scope: `${sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
		}
	}
	return { records, failures, cleared }
}

/** Whether a newer live session exists in the same worktree/cwd, so a ghost may really be relaunched (S15). */
function hasLiveSuccessor(session: SessionState, sessions: readonly SessionState[], live: ReadonlySet<string>): boolean {
	const tab = tabWorktreeOf(session)
	for (const other of sessions) {
		if (other.sessionId === session.sessionId) continue
		if (tabWorktreeOf(other) !== tab) continue
		if (other.sessionId > session.sessionId && live.has(other.sessionId)) return true
	}
	return false
}

/** Options shared by notice writes: compare-and-swap on the revision and the single-writer fencing lease (S16). */
export interface NoticeWriteOptions {
	expectedRevision?: number
	writer?: NoticeWriterLease
	nowMs?: number
}

/** Writes one pending record when it changed; the same state in the same minute leaves the log untouched. */
export function publishNoticeRecord(root: string, record: IdleNoticeRecord, options: NoticeWriteOptions = {}): boolean {
	const file = noticePath(root, record.sessionId)
	const current = latestStoredRecord(file)
	if (
		current !== undefined &&
		current.status === "pending" &&
		current.sessionId === record.sessionId &&
		current.persona === record.persona &&
		current.project === record.project &&
		current.tab === record.tab &&
		current.worktree === record.worktree &&
		current.cwd === record.cwd &&
		current.minutes === record.minutes &&
		current.phase === record.phase &&
		current.lastStep === record.lastStep &&
		current.issue === record.issue &&
		current.branch === record.branch &&
		current.lastCommit === record.lastCommit &&
		current.dirty === record.dirty &&
		current.lastAssistant === record.lastAssistant &&
		current.orchestratorSessionId === record.orchestratorSessionId &&
		current.firstSeenAtMs === record.firstSeenAtMs &&
		current.subdivide === record.subdivide &&
		current.deliveryAttempts === record.deliveryAttempts &&
		current.lastDeliveredAtMs === record.lastDeliveredAtMs &&
		current.gitError === record.gitError
	) {
		return false
	}
	return appendNoticeEntry(root, record, options)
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
 * Returns false when compare-and-swap rejects the write because a newer revision won (S16).
 */
export function closeNoticeRecord(
	root: string,
	record: IdleNoticeRecord,
	closure: NoticeClosureInput,
	options: NoticeWriteOptions = {},
): boolean {
	const stored = { ...record, ...closure, status: closure.status } as StoredNoticeRecord
	return appendNoticeEntry(root, stored, {
		expectedRevision: options.expectedRevision ?? record.revision,
		writer: options.writer,
		nowMs: options.nowMs,
	})
}

/** Every record in the notice store; a missing directory means nothing is pending, which is not a failure. */
export function readNoticeRecords(root: string): NoticeRecordScan {
	const stored = readStoredRecords(root)
	const records = stored.all
		.filter((record): record is IdleNoticeRecord => record.status === "pending")
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
	return { records, failures: stored.failures }
}

/** Reads every latest record, pending and closed, so reconciliation never reopens a resolved obligation. */
function readStoredRecords(
	root: string,
	options: { writer?: NoticeWriterLease; nowMs?: number } = {},
): { all: StoredNoticeRecord[]; failures: NoticeRecordFailure[] } {
	const failures: NoticeRecordFailure[] = []
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { all: [], failures }
		throw error
	}
	const sorted = names.slice().sort()
	const all: StoredNoticeRecord[] = []
	const seenLogs = new Set<string>()
	for (const name of sorted.filter((entry) => entry.endsWith(LOG_SUFFIX))) {
		const file = join(root, name)
		try {
			const entries = loadNoticeLog(file)
			const latest = entries.at(-1)
			if (latest === undefined) {
				failures.push({ scope: name, cause: "el aviso pendiente no se puede leer" })
				continue
			}
			all.push(latest)
			seenLogs.add(file)
		} catch {
			failures.push({ scope: name, cause: "el aviso pendiente no se puede leer" })
			seenLogs.add(file)
		}
	}
	// S25: legacy `<session id>.json` records are read and migrated into the append-only session log. Once a
	// session log exists it is authoritative; an unreadable legacy file degrades with its cause and is never deleted.
	for (const name of sorted.filter((entry) => entry.endsWith(LEGACY_NOTICE_SUFFIX) && entry !== WRITER_FILE)) {
		let record: StoredNoticeRecord
		try {
			const parsed = JSON.parse(readFileSync(join(root, name), "utf8")) as unknown
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("entrada ilegible")
			const parsedRecord = parseStoredRecord(parsed as Record<string, unknown>)
			if (parsedRecord === undefined) throw new Error("entrada ilegible")
			record = parsedRecord
		} catch {
			failures.push({ scope: name, cause: "el aviso legacy no se puede leer" })
			continue
		}
		const target = noticePath(root, record.sessionId)
		if (seenLogs.has(target) || existsSync(target)) continue
		const migrated = migrateLegacyNotice(root, name, record, options, failures)
		all.push(migrated)
		seenLogs.add(target)
	}
	return { all, failures }
}

/** Appends a legacy `.json` record as the first entry of its session log, keeping pending state and counters (S25). */
function migrateLegacyNotice(
	root: string,
	legacyName: string,
	record: StoredNoticeRecord,
	options: { writer?: NoticeWriterLease; nowMs?: number },
	failures: NoticeRecordFailure[],
): StoredNoticeRecord {
	try {
		const writer = options.writer ?? acquireMonitorNoticeWriter(root, options.nowMs ?? Date.now())
		if (writer === undefined) {
			failures.push({ scope: legacyName, cause: "otro escritor mantiene el almacén de avisos" })
			return record
		}
		const written = appendNoticeEntry(root, record, {
			expectedRevision: 0,
			writer,
			nowMs: options.nowMs ?? writer.heartbeatAtMs,
		})
		if (!written) return latestStoredRecord(noticePath(root, record.sessionId)) ?? record
		return { ...record, revision: 1 }
	} catch (error) {
		failures.push({ scope: legacyName, cause: causeOf(error) })
		return record
	}
}

interface CachedNoticeLog {
	ino: number
	size: number
	mtimeMs: number
	entries: StoredNoticeRecord[]
}

/** Parsed logs kept in memory and validated by stat, so a turn reads each changed log once, not once per notice. */
const NOTICE_LOG_CACHE = new Map<string, CachedNoticeLog>()

function loadNoticeLog(file: string): StoredNoticeRecord[] {
	const stat = statSync(file)
	const cached = NOTICE_LOG_CACHE.get(file)
	if (cached !== undefined && cached.ino === stat.ino && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
		return cached.entries
	}
	const text = readFileSync(file, "utf8")
	const entries: StoredNoticeRecord[] = []
	for (const line of text.split("\n")) {
		const trimmed = line.trim()
		if (trimmed.length === 0) continue
		const parsed = JSON.parse(trimmed) as unknown
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("entrada ilegible")
		const record = parseStoredRecord(parsed as Record<string, unknown>)
		if (record === undefined) throw new Error("entrada ilegible")
		entries.push(record)
	}
	if (entries.length === 0) throw new Error("log de avisos vacío")
	NOTICE_LOG_CACHE.set(file, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, entries })
	return entries
}

function latestStoredRecord(file: string): StoredNoticeRecord | undefined {
	try {
		return loadNoticeLog(file).at(-1)
	} catch {
		return undefined
	}
}

