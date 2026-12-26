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

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { writeFileAtomicSync } from "./atomic.ts"
import { readIntervalMs, type MonitorEnv } from "./env.ts"
import type { Exec } from "./exec.ts"
import { firstLine, sessionMessage } from "./monitor.ts"
import { tabWorktreeOf, worktreeKeyOf, type SessionState } from "./session-state.ts"
import { resolveSessionsRoot } from "./sessions.ts"
import { resolveWorkspaceStoreRoot } from "./workspace.ts"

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
/** Total attempts to take the writer lease for an orchestrator ack before reporting contention (S26). */
export const NOTICE_ACK_MAX_ATTEMPTS = 3
/** Environment override of the ack writer-lease attempts (S26). */
export const NOTICE_ACK_MAX_ATTEMPTS_ENV = "GS_MONITOR_NOTICE_ACK_ATTEMPTS"
/** Short wait between ack writer-lease attempts (S26). */
export const NOTICE_ACK_RETRY_MS = 50
/** Environment override of the short wait between ack writer-lease attempts (S26). */
export const NOTICE_ACK_RETRY_MS_ENV = "GS_MONITOR_NOTICE_ACK_RETRY_MS"
/** Bound on the assistant line and other free-text fields carried by a notice. */
export const NOTICE_TEXT_MAX = 120
/** S6: bound of the delivered turn reply text (larger than the one-line assistant evidence). */
export const NOTICE_REPLY_MAX = 800
/** S1: bound of the open-question text and of the alternatives carried by a question notice. */
export const NOTICE_QUESTION_MAX = 300
const NOTICE_FIELD_MAX = 80
const NOTICE_COMMIT_MAX = 100
const NOTICE_ALTERNATIVES_MAX = 8

/** S1/S6: what a pending notice is about: a stuck session (absent), an open question, or an unsent turn reply. */
export type NoticeKind = "question" | "reply" | "heartbeat"

/** The observed phase of a notice: stuck and question phases, waiting for input and advancing heartbeats. */
export type NoticePhase = "idle" | "stalled" | "pending" | "defect" | "advancing" | "waiting"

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
	phase: NoticePhase
	/** S1/S6: absent for a stuck-session notice; "question" or "reply" for the new pending kinds. */
	kind?: NoticeKind
	/** S1: the open question this session is blocked on. */
	question?: string
	/** S1: the alternatives the open question offered, as the prompt shows them. */
	alternatives?: string[]
	/** S6: the last assistant text of an idle session that ended its turn without orchestrator_send_message. */
	replyText?: string
	/** S6: identity of that reply, so a later reply reopens a notice whose previous one was resolved. */
	replyKey?: string
	/** S8: bucket of the heartbeat interval this progress heartbeat belongs to. */
	heartbeatAtMs?: number
	/** S8: the delegated work ended (final heartbeat); once set, the heartbeat becomes a blocking obligation. */
	finished?: boolean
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
	kind?: NoticeKind
	question?: string
	alternatives?: string[]
	replyText?: string
	replyKey?: string
	heartbeatAtMs?: number
	finished?: boolean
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
	/** S1/S6/S8: absent for a stuck session; question, reply or progress heartbeat otherwise. */
	kind?: NoticeKind
	question?: string
	alternatives?: string[]
	replyText?: string
	replyKey?: string
	heartbeatAtMs?: number
	finished?: boolean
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
	return resolveWorkspaceStoreRoot({ env: options.env, sessionsRoot, kind: "notices", overrideEnv: NOTICE_DIR_ENV })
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
		phase:
			session.phase === "stalled"
				? "stalled"
				: session.phase === "pending"
					? "pending"
					: session.phase === "defect"
						? "defect"
						: session.phase === "advancing"
							? "advancing"
							: session.phase === "waiting"
								? "waiting"
								: "idle",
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
	if (evidence.kind !== undefined) record.kind = evidence.kind
	if (evidence.question !== undefined) {
		const question = boundedText(evidence.question, NOTICE_QUESTION_MAX)
		if (question !== undefined) record.question = question
	}
	if (evidence.alternatives !== undefined) {
		const alternatives = evidence.alternatives
			.map((label) => boundedLine(label, NOTICE_FIELD_MAX))
			.filter((label): label is string => label !== undefined)
			.slice(0, NOTICE_ALTERNATIVES_MAX)
		if (alternatives.length > 0) record.alternatives = alternatives
	}
	if (evidence.replyText !== undefined) {
		const replyText = boundedText(evidence.replyText, NOTICE_REPLY_MAX)
		if (replyText !== undefined) record.replyText = replyText
	}
	if (evidence.replyKey !== undefined) {
		const replyKey = boundedLine(evidence.replyKey, NOTICE_FIELD_MAX)
		if (replyKey !== undefined) record.replyKey = replyKey
	}
	if (evidence.heartbeatAtMs !== undefined && Number.isFinite(evidence.heartbeatAtMs)) record.heartbeatAtMs = evidence.heartbeatAtMs
	if (evidence.finished === true) record.finished = true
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
		// Another monitor owns the store: healthy contention, not a degradation. Skip the writes and keep the
		// records already stored; the owner reconciles on its next cycle (S16).
		const current = readNoticeRecords(root)
		return { records: current.records, failures: current.failures, cleared: 0 }
	}
	const store = readStoredRecords(root, { writer, nowMs })
	const failures = [...store.failures]
	const pending = store.all.filter((record): record is IdleNoticeRecord => record.status === "pending")
	// S8/S19: once a valid decision closed a notice as `resolved`, or the retry cap dead-lettered it, the same
	// obligation does not get a new pending notice on the next tick; a reply notice is scoped to its own reply, so a
	// later turn of the same session is a new obligation.
	const closedRecords = store.all.filter(
		(record): record is ResolvedNoticeRecord | DeadLetteredNoticeRecord =>
			record.status === "resolved" || record.status === "dead-letter",
	)
	const closedByDecision = (sessionId: string, candidate: NoticeCandidate): boolean =>
		closedRecords.some(
			(record) =>
				record.sessionId === sessionId &&
				(record.kind ?? undefined) === (candidate.kind ?? undefined) &&
				(candidate.kind !== "reply" || record.replyKey === candidate.replyKey) &&
				// S8: a working heartbeat is a new continuity report, never suppressed by an older closure; only the
				// very same final heartbeat stays closed once a decision resolved it.
				(candidate.kind !== "heartbeat" ||
					(candidate.finished === true && record.finished === true && record.heartbeatAtMs === candidate.heartbeatAtMs)),
		)
	const leases = readSessionLeases(root)
	const live = liveSessionIdsWithLeases(sessions, leases, nowMs)
	const sessionById = new Map(sessions.map((session) => [session.sessionId, session]))
	const desired = new Map<string, NoticeCandidate>()
	for (const candidate of candidates) {
		const session = candidate.session
		if (candidate.kind === undefined && session.phase !== "idle" && session.phase !== "stalled") continue
		if (!live.has(session.sessionId)) continue
		if (closedByDecision(session.sessionId, candidate)) continue
		desired.set(session.sessionId, candidate)
	}
	// A still-stuck or still-blocked live session whose delegation read failed keeps its existing notice instead of
	// losing its orchestrator; an expired lease never phantom-closes a notice nor revives a ghost. A notice whose
	// session is no longer the live session of its worktree is pruned even when its session/progress file still exists
	// or its old lease is still unexpired: the live session (newest for that worktree) supersedes it.
	const keepPending = new Set<string>()
	for (const record of pending) {
		if (desired.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		const stuck = session !== undefined && (session.phase === "idle" || session.phase === "stalled")
		const blocked = session !== undefined && (session.phase === "pending" || session.phase === "defect")
		const waitingInput = session !== undefined && session.phase === "waiting"
		// A final heartbeat (S8) stays pending until the orchestrator records a decision or the retry cap dead-letters it.
		if (record.kind === "heartbeat" && record.finished === true) {
			keepPending.add(record.sessionId)
			continue
		}
		// A question notice only survives while the question is still open; a reply/waiting notice while the session
		// is stuck or still waiting for input; a stuck notice while the session is stuck.
		const needsNotice = record.kind === "question" ? blocked : record.kind === "reply" ? stuck || waitingInput : stuck
		// A notice whose session is no longer the live session of its worktree is pruned even when its session/progress
		// file still exists or its old lease is still unexpired: the live session (newest for that worktree) supersedes it.
		const successor = liveSuccessorInWorktree(record, session, sessions, live)
		if (successor !== undefined) continue
		if (session !== undefined && needsNotice && live.has(session.sessionId)) {
			const restored: NoticeCandidate = { session, orchestratorSessionId: record.orchestratorSessionId }
			if (record.kind !== undefined) restored.kind = record.kind
			if (record.question !== undefined) restored.question = record.question
			if (record.alternatives !== undefined) restored.alternatives = record.alternatives
			if (record.replyText !== undefined) restored.replyText = record.replyText
			if (record.replyKey !== undefined) restored.replyKey = record.replyKey
			if (record.heartbeatAtMs !== undefined) restored.heartbeatAtMs = record.heartbeatAtMs
			if (record.finished === true) restored.finished = true
			if (record.subdivide === true) restored.subdivide = true
			desired.set(record.sessionId, restored)
			continue
		}
		if (session !== undefined && needsNotice) {
			keepPending.add(record.sessionId)
			continue
		}
		if (session === undefined) {
			// A failed scan read is not a disappearance (R4-ghostclose): the session file still being there, or its
			// lease still being live, keeps the notice pending until the session really goes away or is superseded.
			const filePresent = record.sessionFile !== undefined && existsSync(record.sessionFile)
			const leaseLive = isLeaseLive(leases.get(record.sessionId), nowMs)
			if (filePresent || leaseLive) {
				keepPending.add(record.sessionId)
				continue
			}
		}
	}
	const existingById = new Map(pending.map((record) => [record.sessionId, record]))
	const latestById = new Map(store.all.map((record) => [record.sessionId, record]))
	const kindKey = (record: { kind?: NoticeKind }): string => record.kind ?? "stuck"
	let cleared = 0
	// Sessions whose previous pending obligation was closed because a different kind of notice superseded it (S8):
	// the new notice starts a fresh obligation (own clocks and counters) right after the recorded closure.
	const superseded = new Set<string>()
	for (const record of pending) {
		const candidate = desired.get(record.sessionId)
		if (candidate !== undefined) {
			if (kindKey(record) === kindKey(candidate)) continue
			const session = sessionById.get(record.sessionId)
			try {
				const closed = closeNoticeRecord(
					root,
					record,
					autoResolvedClosure(record, session, session !== undefined && live.has(session.sessionId), false, nowMs),
					{ expectedRevision: record.revision, writer, nowMs },
				)
				if (closed) {
					cleared += 1
					superseded.add(record.sessionId)
				}
			} catch (error) {
				failures.push({ scope: `${record.sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
			}
			continue
		}
		if (keepPending.has(record.sessionId)) continue
		const session = sessionById.get(record.sessionId)
		const successorLive = liveSuccessorInWorktree(record, session, sessions, live) !== undefined
		try {
			const closed = closeNoticeRecord(
				root,
				record,
				autoResolvedClosure(
					record,
					session,
					session !== undefined && live.has(session.sessionId),
					successorLive,
					nowMs,
				),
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
			const base: NoticeEvidence = {}
			if (candidate.kind !== undefined) base.kind = candidate.kind
			if (candidate.question !== undefined) base.question = candidate.question
			if (candidate.alternatives !== undefined) base.alternatives = candidate.alternatives
			if (candidate.replyText !== undefined) base.replyText = candidate.replyText
			if (candidate.replyKey !== undefined) base.replyKey = candidate.replyKey
			if (candidate.heartbeatAtMs !== undefined) base.heartbeatAtMs = candidate.heartbeatAtMs
			if (candidate.finished === true) base.finished = true
			if (candidate.subdivide === true) base.subdivide = true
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
		const wasSuperseded = superseded.has(sessionId)
		const previous = wasSuperseded ? undefined : existingById.get(sessionId)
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
		const baseRevision = wasSuperseded
			? (existingById.get(sessionId)?.revision ?? 0) + 1
			: previous?.revision ?? latestById.get(sessionId)?.revision ?? 0
		try {
			const written = publishNoticeRecord(root, record, { expectedRevision: baseRevision, writer, nowMs })
			if (written || previous !== undefined) records.push(record)
		} catch (error) {
			failures.push({ scope: `${sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
		}
	}
	return { records, failures, cleared }
}

/**
 * The live session of the same worktree that supersedes a pending notice (the newest live session there when the
 * notice's own session is not it), so a ghost is pruned even if its record/session file still exists or its old
 * lease is unexpired (S15). When the session is missing from the scan, the notice's recorded worktree identity
 * (cwd, else worktree, else tab) is compared against every live session.
 */
function liveSuccessorInWorktree(
	record: IdleNoticeRecord,
	session: SessionState | undefined,
	sessions: readonly SessionState[],
	live: ReadonlySet<string>,
): SessionState | undefined {
	const key = session !== undefined ? worktreeKeyOf(session) : noticeWorktreeKeyOf(record)
	let chosen: SessionState | undefined
	for (const other of sessions) {
		if (other.sessionId === record.sessionId) continue
		if (!live.has(other.sessionId)) continue
		if (worktreeKeyOf(other) !== key) continue
		if (chosen === undefined || other.sessionId > chosen.sessionId) chosen = other
	}
	return chosen
}

/** The worktree identity recorded on a notice: cwd when known, else the recorded worktree root, else its tab. */
function noticeWorktreeKeyOf(record: Pick<IdleNoticeRecord, "cwd" | "worktree" | "tab">): string {
	const cwd = record.cwd?.trim()
	if (cwd !== undefined && cwd.length > 0 && cwd !== "desconocido") return cwd
	const worktree = record.worktree?.trim()
	if (worktree !== undefined && worktree.length > 0) return worktree
	const tab = record.tab?.trim()
	return tab !== undefined && tab.length > 0 ? tab : "desconocido"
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
		current.kind === record.kind &&
		current.question === record.question &&
		JSON.stringify(current.alternatives ?? null) === JSON.stringify(record.alternatives ?? null) &&
		current.replyText === record.replyText &&
		current.replyKey === record.replyKey &&
		current.heartbeatAtMs === record.heartbeatAtMs &&
		current.finished === record.finished &&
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
/** Bound of the in-memory log cache so a long-lived process cannot grow with every session ever seen (R4-log-cache-no-eviction). */
const NOTICE_LOG_CACHE_MAX = 64

function cacheNoticeLog(file: string, entry: CachedNoticeLog): void {
	if (!NOTICE_LOG_CACHE.has(file) && NOTICE_LOG_CACHE.size >= NOTICE_LOG_CACHE_MAX) {
		const oldest = NOTICE_LOG_CACHE.keys().next().value
		if (oldest !== undefined) NOTICE_LOG_CACHE.delete(oldest)
	}
	NOTICE_LOG_CACHE.set(file, entry)
}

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
	cacheNoticeLog(file, { ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, entries })
	return entries
}

function latestStoredRecord(file: string): StoredNoticeRecord | undefined {
	try {
		return loadNoticeLog(file).at(-1)
	} catch {
		return undefined
	}
}

/** Appends one revision to a session log with compare-and-swap, fencing and bounded compaction (S16, S18). */
function appendNoticeEntry(root: string, record: StoredNoticeRecord, options: NoticeWriteOptions): boolean {
	mkdirSync(root, { recursive: true, mode: 0o700 })
	if (options.writer !== undefined) {
		const nowMs = options.nowMs ?? options.writer.heartbeatAtMs
		if (!verifyNoticeWriter(root, options.writer, nowMs)) {
			throw new Error("escritura rechazada: fencing del almacén de avisos vencido o reemplazado")
		}
	}
	const file = noticePath(root, record.sessionId)
	let entries: StoredNoticeRecord[] = []
	try {
		entries = [...loadNoticeLog(file)]
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	const current = entries.at(-1)
	const currentRevision = current?.revision ?? 0
	if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) return false
	if (
		current !== undefined &&
		(current.status === "resolved" || current.status === "dead-letter") &&
		record.status === "pending"
	) {
		return false
	}
	const next: StoredNoticeRecord = { ...record, revision: currentRevision + 1 }
	entries.push(next)
	if (entries.length > NOTICE_LOG_MAX_ENTRIES) entries = entries.slice(-NOTICE_LOG_KEEP_ENTRIES)
	writeNoticeLogAtomic(file, entries)
	return true
}

function writeNoticeLogAtomic(file: string, entries: readonly StoredNoticeRecord[]): void {
	const content = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`
	writeFileAtomicSync(file, content, 0o600)
	const stat = statSync(file)
	cacheNoticeLog(file, {
		ino: stat.ino,
		size: stat.size,
		mtimeMs: stat.mtimeMs,
		entries: [...entries],
	})
}

export { writeFileAtomicSync } from "./atomic.ts"

/** Writes or renews the liveness lease of one session with heartbeat and TTL (S15). */
export function heartbeatSessionLease(
	root: string,
	sessionId: string,
	nowMs: number,
	ttlMs = NOTICE_LEASE_TTL_MS,
): SessionLease {
	const lease: SessionLease = {
		schema: NOTICE_LEASE_SCHEMA,
		sessionId,
		heartbeatAtMs: nowMs,
		ttlMs,
		expiresAtMs: nowMs + ttlMs,
	}
	const dir = join(root, ".leases")
	mkdirSync(dir, { recursive: true, mode: 0o700 })
	writeFileAtomicSync(leasePath(root, sessionId), `${JSON.stringify(lease)}\n`, 0o600)
	return lease
}

/** Reads one session lease; an absent or unreadable lease is not live. */
export function readSessionLease(root: string, sessionId: string): SessionLease | undefined {
	return readSessionLeases(root).get(sessionId)
}

/** Reads every valid session lease in the store. */
export function readSessionLeases(root: string): Map<string, SessionLease> {
	const leases = new Map<string, SessionLease>()
	let names: string[]
	try {
		names = readdirSync(join(root, ".leases"))
	} catch {
		return leases
	}
	for (const name of names.filter((entry) => entry.endsWith(LEASE_SUFFIX))) {
		try {
			const parsed = JSON.parse(readFileSync(join(root, ".leases", name), "utf8")) as Record<string, unknown>
			if (parsed.schema !== NOTICE_LEASE_SCHEMA) continue
			const sessionId = text(parsed.sessionId)
			const heartbeatAtMs = parsed.heartbeatAtMs
			const ttlMs = parsed.ttlMs
			const expiresAtMs = parsed.expiresAtMs
			if (
				sessionId === undefined ||
				typeof heartbeatAtMs !== "number" ||
				!Number.isFinite(heartbeatAtMs) ||
				typeof ttlMs !== "number" ||
				!Number.isFinite(ttlMs) ||
				typeof expiresAtMs !== "number" ||
				!Number.isFinite(expiresAtMs)
			) {
				continue
			}
			leases.set(sessionId, { schema: NOTICE_LEASE_SCHEMA, sessionId, heartbeatAtMs, ttlMs, expiresAtMs })
		} catch {
			// An unreadable lease is treated as expired, never as live.
		}
	}
	return leases
}

/** Whether a lease is still live at `nowMs`: liveness expires with its TTL, never inferred from file existence. */
export function isLeaseLive(lease: SessionLease | undefined, nowMs: number): boolean {
	if (lease === undefined) return false
	return Number.isFinite(lease.expiresAtMs) && nowMs < lease.expiresAtMs
}

/** Live sessions: one per worktree/cwd, only when the newest session's lease has not expired (S15). */
export function liveSessionIdsWithLeases(
	sessions: readonly SessionState[],
	leases: ReadonlyMap<string, SessionLease>,
	nowMs: number,
): Set<string> {
	const newestByWorktree = new Map<string, SessionState>()
	for (const session of sessions) {
		const key = worktreeKeyOf(session)
		const current = newestByWorktree.get(key)
		if (current === undefined || session.sessionId > current.sessionId) newestByWorktree.set(key, session)
	}
	const live = new Set<string>()
	for (const session of newestByWorktree.values()) {
		if (isLeaseLive(leases.get(session.sessionId), nowMs)) live.add(session.sessionId)
	}
	return live
}

/**
 * Removes expired leases of sessions no longer being observed, so the lease directory does not grow forever with
 * session churn (R4-lease-dir-unbounded). Live leases and leases of currently observed sessions are kept.
 */
export function pruneExpiredSessionLeases(root: string, observedSessionIds: ReadonlySet<string>, nowMs: number): number {
	let removed = 0
	for (const [sessionId, lease] of readSessionLeases(root)) {
		if (observedSessionIds.has(sessionId) || isLeaseLive(lease, nowMs)) continue
		try {
			unlinkSync(leasePath(root, sessionId))
			removed += 1
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") continue
		}
	}
	return removed
}

/** Acquires the single-writer fencing lease of a notice store; another active owner is fenced out (S16). */
export function acquireNoticeWriter(
	root: string,
	ownerId: string,
	nowMs: number,
	ttlMs = NOTICE_WRITER_TTL_MS,
): NoticeWriterLease | undefined {
	mkdirSync(root, { recursive: true, mode: 0o700 })
	const existing = readNoticeWriter(root)
	const active = existing !== undefined && existing.expiresAtMs > nowMs
	if (active && existing.ownerId !== ownerId) return undefined
	const fencingToken = active && existing !== undefined ? existing.fencingToken : (existing?.fencingToken ?? 0) + 1
	const lease: NoticeWriterLease = {
		schema: NOTICE_WRITER_SCHEMA,
		ownerId,
		fencingToken,
		heartbeatAtMs: nowMs,
		expiresAtMs: nowMs + ttlMs,
	}
	writeFileAtomicSync(writerPath(root), `${JSON.stringify(lease)}\n`, 0o600)
	return lease
}

/** Verifies that the given fencing lease is still the current, unexpired writer of the store (S16). */
export function verifyNoticeWriter(root: string, writer: NoticeWriterLease, nowMs: number): boolean {
	const existing = readNoticeWriter(root)
	if (existing === undefined) return false
	return (
		existing.ownerId === writer.ownerId &&
		existing.fencingToken === writer.fencingToken &&
		existing.expiresAtMs > nowMs
	)
}

const PROCESS_WRITER_OWNER = `pid-${process.pid}-${Math.random().toString(36).slice(2, 10)}`

/** The writer lease used by this process's monitor operations, shared so they do not fence each other out. */
export function acquireMonitorNoticeWriter(root: string, nowMs: number): NoticeWriterLease | undefined {
	return acquireNoticeWriter(root, PROCESS_WRITER_OWNER, nowMs, NOTICE_WRITER_TTL_MS)
}

export interface NoticeWriterRetryOptions {
	env?: MonitorEnv
	maxAttempts?: number
	retryMs?: number
	/** Test seam: replaces the blocking short wait; receives the wait in milliseconds. */
	wait?: (ms: number) => void
}

/** The total ack lease attempts configured for this activation (S26); invalid values fall back to the default. */
export function readNoticeAckMaxAttempts(env?: MonitorEnv): number {
	return readIntervalMs(env, NOTICE_ACK_MAX_ATTEMPTS_ENV, NOTICE_ACK_MAX_ATTEMPTS)
}

/** The short wait between ack lease attempts (S26); invalid values fall back to the default. */
export function readNoticeAckRetryMs(env?: MonitorEnv): number {
	return readIntervalMs(env, NOTICE_ACK_RETRY_MS_ENV, NOTICE_ACK_RETRY_MS)
}

function waitSync(ms: number): void {
	if (ms <= 0) return
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Acquires the store's single-writer lease for an orchestrator ack, waiting and retrying a bounded number of times
 * while another monitor holds it (S26). Returns undefined once every attempt was fenced out; the caller reports
 * contention without writing anything, so the notice stays pending.
 */
export function acquireNoticeWriterForAck(
	root: string,
	nowMs: number,
	options: NoticeWriterRetryOptions = {},
): NoticeWriterLease | undefined {
	const env = options.env ?? process.env
	const maxAttempts = Math.max(1, options.maxAttempts ?? readNoticeAckMaxAttempts(env))
	const retryMs = options.retryMs ?? readNoticeAckRetryMs(env)
	const wait = options.wait ?? waitSync
	let attemptNowMs = nowMs
	for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
		const writer = acquireMonitorNoticeWriter(root, attemptNowMs)
		if (writer !== undefined) return writer
		if (attempt < maxAttempts) {
			wait(retryMs)
			attemptNowMs += retryMs
		}
	}
	return undefined
}

function readNoticeWriter(root: string): NoticeWriterLease | undefined {
	try {
		const parsed = JSON.parse(readFileSync(writerPath(root), "utf8")) as Record<string, unknown>
		if (parsed.schema !== NOTICE_WRITER_SCHEMA) return undefined
		const ownerId = text(parsed.ownerId)
		const fencingToken = parsed.fencingToken
		const heartbeatAtMs = parsed.heartbeatAtMs
		const expiresAtMs = parsed.expiresAtMs
		if (
			ownerId === undefined ||
			typeof fencingToken !== "number" ||
			!Number.isFinite(fencingToken) ||
			typeof heartbeatAtMs !== "number" ||
			!Number.isFinite(heartbeatAtMs) ||
			typeof expiresAtMs !== "number" ||
			!Number.isFinite(expiresAtMs)
		) {
			return undefined
		}
		return { schema: NOTICE_WRITER_SCHEMA, ownerId, fencingToken, heartbeatAtMs, expiresAtMs }
	} catch {
		return undefined
	}
}

function writerPath(root: string): string {
	return join(root, ".writer.json")
}

function leasePath(root: string, sessionId: string): string {
	const name = sessionName(sessionId)
	return join(root, ".leases", `${name}${LEASE_SUFFIX}`)
}

/** The pending notices one orchestrator session must re-inject, in deterministic order. */
export function noticesFor(scan: NoticeRecordScan, orchestratorSessionId: string): IdleNoticeRecord[] {
	return scan.records
		.filter((record) => record.orchestratorSessionId === orchestratorSessionId)
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
}

/** The retry cap configured for this activation (S19); a non-positive or invalid value falls back to the default. */
export function readNoticeMaxRetries(env?: MonitorEnv): number {
	return readIntervalMs(env, NOTICE_MAX_RETRIES_ENV, NOTICE_MAX_RETRIES)
}

/**
 * Delivers one reminder round: every pending notice still under its retry cap records one more delivery attempt
 * (at-least-once, unacked until closure), and any notice that already used its initial delivery plus the cap
 * dead-letters instead of blocking again (S19).
 */
export function deliverNoticeRecords(
	root: string,
	notices: readonly IdleNoticeRecord[],
	nowMs: number,
	maxRetries: number,
): { delivered: IdleNoticeRecord[]; deadLettered: DeadLetteredNoticeRecord[]; failures: NoticeRecordFailure[] } {
	const delivered: IdleNoticeRecord[] = []
	const deadLettered: DeadLetteredNoticeRecord[] = []
	const failures: NoticeRecordFailure[] = []
	const writer = acquireMonitorNoticeWriter(root, nowMs)
	if (writer === undefined) {
		// Fail closed on the write: without the store's writer lease no delivery attempt or dead-letter closure is
		// persisted (S16), but the pending reminders still block the turn through the normal path (S26).
		failures.push({ scope: ".writer.json", cause: "otro escritor mantiene el almacén de avisos" })
		return { delivered: [...notices], deadLettered, failures }
	}
	for (const notice of notices) {
		const attempts = notice.deliveryAttempts ?? 0
		const expectedRevision = notice.revision ?? 0
		if (attempts > maxRetries) {
			const evidence: DeadLetterEvidence = {
				state: notice.phase,
				minutes: notice.minutes,
				lastStep: notice.lastStep ?? "no disponible",
				attempts,
			}
			if (notice.issue !== undefined) evidence.issue = notice.issue
			const closure: NoticeClosureInput = {
				status: "dead-letter",
				closedAtMs: nowMs,
				reason: "retry-cap",
				escalatedToHuman: true,
				evidence,
			}
			try {
				const closed = closeNoticeRecord(root, notice, closure, { expectedRevision, writer, nowMs })
				if (!closed) {
					failures.push({ scope: `${notice.sessionId}${LOG_SUFFIX}`, cause: "la escritura dead-letter perdió la revisión" })
					continue
				}
				deadLettered.push({ ...notice, ...closure, status: "dead-letter" } as DeadLetteredNoticeRecord)
			} catch (error) {
				failures.push({ scope: `${notice.sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
			}
			continue
		}
		const updated: IdleNoticeRecord = { ...notice, deliveryAttempts: attempts + 1, lastDeliveredAtMs: nowMs }
		try {
			const written = publishNoticeRecord(root, updated, { expectedRevision, writer, nowMs })
			if (!written) {
				// A compare-and-swap rejection is not a delivery: reporting it would repeat the reminder without
				// advancing the persisted retry counter (R4-unfenced-delivery-writes).
				failures.push({ scope: `${notice.sessionId}${LOG_SUFFIX}`, cause: "la entrega perdió la revisión" })
				continue
			}
			delivered.push(updated)
		} catch (error) {
			failures.push({ scope: `${notice.sessionId}${LOG_SUFFIX}`, cause: causeOf(error) })
		}
	}
	return { delivered, deadLettered, failures }
}

/** One visible line that escalates a dead-lettered notice to the human with its bounded evidence (S19). */
export function formatDeadLetterEscalation(record: DeadLetteredNoticeRecord, command = "session-monitor"): string {
	const issue = record.issue === undefined ? "no disponible" : `#${record.issue}`
	const branch = boundedLine(record.branch, NOTICE_FIELD_MAX) ?? "no disponible"
	const lastCommit = boundedLine(record.lastCommit, NOTICE_COMMIT_MAX) ?? "no disponible"
	const lastStep = boundedLine(record.lastStep, NOTICE_FIELD_MAX) ?? "no disponible"
	const lastAssistant = boundedLine(record.lastAssistant, NOTICE_TEXT_MAX) ?? "no disponible"
	return singleLine(
		[
			`${command} · aviso en dead-letter: ${record.persona} · ${record.project} · sesión ${record.sessionId}`,
			`escalado al humano tras ${record.evidence.attempts} intentos sin ack`,
			`evidencia: ${record.minutes} min sin avance · ${record.phase} · issue ${issue} · rama ${branch} · último commit ${lastCommit} · último paso ${lastStep} · tab/worktree ${record.tab} · último texto: ${lastAssistant}`,
		].join(" · "),
	)
}

/** The exact required action repeated to the orchestrator while any notice is pending. */
export function formatNoticeReminder(notices: readonly IdleNoticeRecord[], command = "session-monitor"): string {
	return notices
		.slice()
		.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
		.map((notice) => formatOneNoticeReminder(notice, command))
		.join("\n\n")
}

/**
 * S8: a progress heartbeat while the work goes on is informational; anything else (including the final heartbeat)
 * is an obligation that blocks ending the orchestrator's turn.
 */
export function isBlockingNotice(notice: IdleNoticeRecord): boolean {
	return notice.kind !== "heartbeat" || notice.finished === true
}

/** One notice reminder, shaped by what the notice is about: heartbeat, stuck session, open question or unsent reply. */
function formatOneNoticeReminder(notice: IdleNoticeRecord, command: string): string {
	const phase =
		notice.phase === "stalled"
			? "pegada dentro de una llamada"
			: notice.phase === "pending" || notice.phase === "defect"
				? "en espera de decisión"
				: notice.phase === "waiting"
					? "esperando input"
					: notice.phase === "advancing"
						? "avanzando"
						: "en idle"
	const worktree = notice.worktree === undefined ? "" : ` · worktree ${notice.worktree}`
	const lastStep = boundedLine(notice.lastStep, NOTICE_FIELD_MAX) ?? "no disponible"
	const issue = notice.issue === undefined ? "no disponible" : `#${notice.issue}`
	const gitCause = boundedLine(notice.gitError, NOTICE_FIELD_MAX)
	const unavailable = gitCause === undefined ? "no disponible" : `no disponible (${gitCause})`
	const branch = boundedLine(notice.branch, NOTICE_FIELD_MAX) ?? unavailable
	const lastCommit = boundedLine(notice.lastCommit, NOTICE_COMMIT_MAX) ?? unavailable
	const dirty = notice.dirty === undefined ? unavailable : String(notice.dirty)
	const lastAssistant = boundedLine(notice.lastAssistant, NOTICE_TEXT_MAX) ?? "no disponible"
	const label =
		notice.kind === "question"
			? " · pregunta abierta"
			: notice.kind === "reply"
				? " · respuesta sin enviar"
				: notice.kind === "heartbeat"
					? notice.finished === true
						? " · terminó"
						: " · heartbeat de progreso"
					: ""
	const lines = [
		`${command} · aviso PENDIENTE de ${notice.persona} · ${notice.project} · sesión ${notice.sessionId}${label}`,
		`${notice.minutes} min sin avance · ${phase} · tab/worktree ${notice.tab}${worktree} · cwd ${notice.cwd} · último paso ${lastStep}`,
		`issue ${issue} · rama ${branch} · último commit ${lastCommit} · dirty ${dirty}`,
	]
	if (notice.kind === "question") {
		const question = boundedText(notice.question, NOTICE_QUESTION_MAX) ?? "no disponible"
		const alternatives =
			notice.alternatives === undefined || notice.alternatives.length === 0
				? "sin alternativas legibles"
				: `alternativas: ${notice.alternatives.map((alternative, index) => `${index + 1} ${alternative}`).join(" · ")}`
		lines.push(`pregunta: ${question} · ${alternatives}`)
		if (notice.lastAssistant !== undefined) lines.push(`último texto de ${notice.persona}: ${lastAssistant}`)
		lines.push(
			`acción obligatoria: responder la pregunta en la sesión ${notice.persona} eligiendo una de las alternativas ofrecidas; si quedó trabada, herdr tab close <tab> (la pestaña de ${notice.persona} en ${notice.tab}) y gs-tab ${notice.persona} desde ${notice.tab}; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`,
		)
		return sessionMessage(notice.persona, notice.sessionId, lines.join("\n"))
	}
	if (notice.kind === "heartbeat") {
		if (notice.lastAssistant !== undefined) lines.push(`último texto de ${notice.persona}: ${lastAssistant}`)
		lines.push(
			notice.finished === true
				? `estado final: ${phase} · la tarea delegada terminó · acción obligatoria: revisar la sesión ${notice.persona} o relanzarla con gs-tab ${notice.persona} desde ${notice.tab}; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`
				: notice.phase === "waiting"
					? `continuidad de ${notice.persona}: esperando input (heartbeat cada intervalo); registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" }) cuando corresponda`
					: `continuidad de ${notice.persona}: sigue trabajando en la tarea (heartbeat cada intervalo); registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" }) cuando corresponda`,
		)
		return sessionMessage(notice.persona, notice.sessionId, lines.join("\n"))
	}
	if (notice.kind === "reply") {
		const replyText = boundedText(notice.replyText, NOTICE_REPLY_MAX) ?? "no disponible"
		lines.push(`respuesta de ${notice.persona}: ${replyText}`)
		lines.push(
			`acción obligatoria: entregar la respuesta con orchestrator_send_message; herdr tab close <tab> (la pestaña de ${notice.persona} en ${notice.tab}); gs-tab ${notice.persona} desde ${notice.tab}; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`,
		)
		return sessionMessage(notice.persona, notice.sessionId, lines.join("\n"))
	}
	const action =
		notice.subdivide === true
			? `acción obligatoria: subdividir la issue ${issue} — todos sus subagentes están en idle o detenidos; dejá un listado TODO explícito de las subtareas restantes y relanzá workers con subagent_run; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`
			: `acción obligatoria: herdr tab close <tab> (la pestaña de ${notice.persona} en ${notice.tab}); gs-tab ${notice.persona} desde ${notice.tab}; orchestrator_send_message con el trabajo pendiente; y registrá la decisión con resolveNotice({ sessionId: "${notice.sessionId}" })`
	lines.push(`último texto de ${notice.persona}: ${lastAssistant}`)
	lines.push(action)
	return sessionMessage(notice.persona, notice.sessionId, lines.join("\n"))
}

/** In-memory, per-activation cache of the read-only git evidence, keyed by session and worktree (S20). */
export interface GitEvidenceCache {
	get(key: string, nowMs: number): NoticeEvidence | undefined
	set(key: string, nowMs: number, evidence: NoticeEvidence): void
}

/** Creates a bounded-TTL git evidence cache that lives only in process memory, never on disk (S20). */
export function createGitEvidenceCache(ttlMs: number): GitEvidenceCache {
	const entries = new Map<string, { atMs: number; evidence: NoticeEvidence }>()
	return {
		get(key, nowMs) {
			const entry = entries.get(key)
			if (entry === undefined || nowMs - entry.atMs >= ttlMs) return undefined
			return { ...entry.evidence }
		},
		set(key, nowMs, evidence) {
			entries.set(key, { atMs: nowMs, evidence: { ...evidence } })
		},
	}
}

/**
 * Reads the bounded evidence for one stuck session: the issue number in its worktree path, its last step, the last
 * assistant line and read-only git evidence (branch, last commit subject, dirty path count) from the worktree. Every
 * failed read leaves its field undefined so the reminder says "no disponible" with its cause and the notice is still
 * produced. Git evidence is cached in memory per session and worktree for the cache TTL (S20).
 */
export async function collectNoticeEvidence(
	session: SessionState,
	exec: Exec,
	cache?: GitEvidenceCache,
	nowMs = Date.now(),
): Promise<NoticeEvidence> {
	const evidence: NoticeEvidence = {}
	const issue = issueNumberOf(session.worktree) ?? issueNumberOf(session.cwd)
	if (issue !== undefined) evidence.issue = issue
	const lastStep = boundedLine(session.openTool ?? session.lastStep, NOTICE_FIELD_MAX)
	if (lastStep !== undefined) evidence.lastStep = lastStep
	const lastAssistant = boundedLine(session.lastAssistant, NOTICE_TEXT_MAX)
	if (lastAssistant !== undefined) evidence.lastAssistant = lastAssistant
	const worktree = session.worktree ?? session.cwd
	if (worktree === undefined || worktree.length === 0) return evidence
	const key = `${session.sessionId}\u0000${worktree}`
	const cached = cache?.get(key, nowMs)
	if (cached !== undefined) return { ...evidence, ...cached }
	const [branchResult, commitResult, statusResult] = await Promise.all([
		readGit(exec, worktree, ["rev-parse", "--abbrev-ref", "HEAD"]),
		readGit(exec, worktree, ["log", "-1", "--format=%s"]),
		readGit(exec, worktree, ["status", "--porcelain"]),
	])
	const gitEvidence: NoticeEvidence = {}
	const causes: string[] = []
	const branch = boundedLine(branchResult.stdout, NOTICE_FIELD_MAX)
	if (branch !== undefined) gitEvidence.branch = branch
	else if (branchResult.cause !== undefined) causes.push(branchResult.cause)
	const lastCommit = boundedLine(commitResult.stdout, NOTICE_COMMIT_MAX)
	if (lastCommit !== undefined) gitEvidence.lastCommit = lastCommit
	else if (commitResult.cause !== undefined) causes.push(commitResult.cause)
	if (statusResult.stdout !== undefined) {
		gitEvidence.dirty = statusResult.stdout.split("\n").filter((line) => line.trim().length > 0).length
	} else if (statusResult.cause !== undefined) {
		causes.push(statusResult.cause)
	}
	if (causes.length > 0) {
		const cause = boundedLine([...new Set(causes)].join("; "), NOTICE_TEXT_MAX)
		if (cause !== undefined) gitEvidence.gitError = cause
	}
	cache?.set(key, nowMs, gitEvidence)
	return { ...evidence, ...gitEvidence }
}

/** Parses `issue-<n>-...` (or `issue-<n>`) from a worktree path, when the path carries one. */
export function issueNumberOf(path: string | undefined): number | undefined {
	if (path === undefined || path.length === 0) return undefined
	const match = /(?:^|[\\/_-])issue-(\d+)(?:-|[\\/]|$)/.exec(path)
	if (match === null) return undefined
	const issue = Number(match[1])
	return Number.isSafeInteger(issue) && issue > 0 ? issue : undefined
}

async function readGit(exec: Exec, cwd: string, args: readonly string[]): Promise<{ stdout?: string; cause?: string }> {
	try {
		const result = await exec("git", args, { cwd, timeoutMs: NOTICE_GIT_TIMEOUT_MS })
		if (result.error !== undefined || result.status !== 0) {
			const cause = firstLine(result.error?.message ?? result.stderr) || `git ${args[0] ?? ""} falló`
			return { cause }
		}
		return { stdout: result.stdout }
	} catch (error) {
		return { cause: causeOf(error) }
	}
}

function sessionName(sessionId: string): string {
	const name = sessionId.replace(/[^A-Za-z0-9._-]/g, "_")
	return name.length > 0 ? name : "sin-id"
}

function noticePath(root: string, sessionId: string): string {
	return join(root, `${sessionName(sessionId)}${LOG_SUFFIX}`)
}

function parseStoredRecord(record: Record<string, unknown>): StoredNoticeRecord | undefined {
	const status = record.status
	if (record.schema !== NOTICE_RECORD_SCHEMA) return undefined
	if (status !== "pending" && status !== "auto-resolved" && status !== "resolved" && status !== "dead-letter") {
		return undefined
	}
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
	if (
		phase !== "idle" &&
		phase !== "stalled" &&
		phase !== "pending" &&
		phase !== "defect" &&
		phase !== "advancing" &&
		phase !== "waiting"
	) {
		return undefined
	}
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
	if (record.kind === "question" || record.kind === "reply" || record.kind === "heartbeat") base.kind = record.kind
	const question = boundedText(typeof record.question === "string" ? record.question : undefined, NOTICE_QUESTION_MAX)
	if (question !== undefined) base.question = question
	if (Array.isArray(record.alternatives)) {
		const alternatives = record.alternatives
			.map((label) => boundedLine(typeof label === "string" ? label : undefined, NOTICE_FIELD_MAX))
			.filter((label): label is string => label !== undefined)
			.slice(0, NOTICE_ALTERNATIVES_MAX)
		if (alternatives.length > 0) base.alternatives = alternatives
	}
	const replyText = boundedText(typeof record.replyText === "string" ? record.replyText : undefined, NOTICE_REPLY_MAX)
	if (replyText !== undefined) base.replyText = replyText
	const replyKey = boundedLine(typeof record.replyKey === "string" ? record.replyKey : undefined, NOTICE_FIELD_MAX)
	if (replyKey !== undefined) base.replyKey = replyKey
	if (typeof record.heartbeatAtMs === "number" && Number.isFinite(record.heartbeatAtMs)) base.heartbeatAtMs = record.heartbeatAtMs
	if (record.finished === true) base.finished = true
	if (record.subdivide === true) base.subdivide = true
	const deliveryAttempts = record.deliveryAttempts
	if (typeof deliveryAttempts === "number" && Number.isFinite(deliveryAttempts) && deliveryAttempts >= 0) {
		base.deliveryAttempts = Math.floor(deliveryAttempts)
	}
	const lastDeliveredAtMs = record.lastDeliveredAtMs
	if (typeof lastDeliveredAtMs === "number" && Number.isFinite(lastDeliveredAtMs)) {
		base.lastDeliveredAtMs = lastDeliveredAtMs
	}
	const revision = record.revision
	if (typeof revision === "number" && Number.isSafeInteger(revision) && revision > 0) base.revision = revision
	const sessionFile = text(record.sessionFile)
	if (sessionFile !== undefined) base.sessionFile = sessionFile
	const gitError = boundedLine(text(record.gitError), NOTICE_TEXT_MAX)
	if (gitError !== undefined) base.gitError = gitError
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
	if (status === "dead-letter") {
		const reason = record.reason
		if (reason !== "retry-cap") return undefined
		const rawEvidence = record.evidence
		if (rawEvidence === null || typeof rawEvidence !== "object") return undefined
		const evidence = rawEvidence as Record<string, unknown>
		const state = text(evidence.state)
		const observedMinutes = evidence.minutes
		const observedStep = text(evidence.lastStep)
		const attempts = evidence.attempts
		if (
			state === undefined ||
			typeof observedMinutes !== "number" ||
			!Number.isFinite(observedMinutes) ||
			observedStep === undefined ||
			typeof attempts !== "number" ||
			!Number.isFinite(attempts) ||
			attempts < 0
		) {
			return undefined
		}
		const deadLetterEvidence: DeadLetterEvidence = {
			state,
			minutes: Math.max(0, Math.floor(observedMinutes)),
			lastStep: boundedLine(observedStep, NOTICE_FIELD_MAX) ?? observedStep,
			attempts: Math.floor(attempts),
		}
		const issue = evidence.issue
		if (typeof issue === "number" && Number.isSafeInteger(issue) && issue > 0) deadLetterEvidence.issue = issue
		return {
			...base,
			status: "dead-letter",
			closedAtMs,
			reason: "retry-cap",
			escalatedToHuman: true,
			evidence: deadLetterEvidence,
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
	hasLiveSuccessorInWorktree: boolean,
	nowMs: number,
): NoticeClosureInput {
	if (session === undefined) {
		if (hasLiveSuccessorInWorktree) {
			return {
				status: "auto-resolved",
				closedAtMs: nowMs,
				reason: "relaunched",
				evidence: { state: "relaunched", minutes: record.minutes, lastStep: record.lastStep ?? "no disponible" },
			}
		}
		return {
			status: "auto-resolved",
			closedAtMs: nowMs,
			reason: "disappeared",
			evidence: { state: "disappeared", minutes: record.minutes, lastStep: record.lastStep ?? "no disponible" },
		}
	}
	const observedStep = boundedLine(session.openTool ?? session.lastStep, NOTICE_FIELD_MAX) ?? record.lastStep ?? "no disponible"
	// `relaunched` is only justified by a newer live session in the same worktree/cwd (R3-3); otherwise the observed
	// change is the session itself advancing, never a phantom relaunch.
	if (!isLive && hasLiveSuccessorInWorktree) {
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

/** Collapses any remaining line break so a visible escalation is always exactly one physical line. */
function singleLine(text: string): string {
	return text.replace(/\s*\r?\n\s*/g, " ").trim()
}

function boundedLine(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined
	let line = firstLine(value).replace(/\s+/g, " ").trim()
	if (line.length === 0) return undefined
	for (const pattern of TOKEN_PATTERNS) line = line.replace(pattern, "[redactado]")
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

/** Collapses a whole multi-line text into one redacted line, bounded to `max` characters. */
function boundedText(value: string | undefined, max: number): string | undefined {
	if (value === undefined) return undefined
	let line = value.replace(/\s+/g, " ").trim()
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
