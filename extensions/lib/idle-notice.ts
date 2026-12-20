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

