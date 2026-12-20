/**
 * Pending PR notices: one durable record per open pull request watched by `pr-monitor` (S21-S24).
 *
 * ## Why a record per PR
 *
 * `pr-monitor` used to be only an announcement of the list of open pull requests. Now every watched PR owns a record
 * carrying the observed state — PR number, branch, head, check state, changed lines, requested review and conflict —
 * with a renewable observation clock and a registered closure that keeps the observed evidence.
 *
 * ## Rubric (S23)
 *
 * The record classifies the PR in priority order:
 *
 * 1. red checks or conflict -> `act` (actionable);
 * 2. more than 400 changed lines -> `split` into chained PRs (actionable);
 * 3. requested review or pending RDD review consent -> `escalate` to the human (actionable);
 * 4. checks still running -> `wait` without looping, renewing the observation (not actionable);
 * 5. nothing to do -> close the record with the observed evidence.
 *
 * ## Obligation and decision (S22)
 *
 * While a PR record addressed to the orchestrator session is actionable, the `turn_end` guard of `pr-monitor` does
 * not let the turn close; it re-injects the exact reminder as hidden context (`display: false`). The orchestrator
 * closes the record through the `resolvePrDecision` tool with action, reason, next step and evidence, or with
 * `type: "escalate"` carrying the question and alternatives exactly as they arrived. Validation runs before any
 * write, so a rejected call leaves the record intact.
 *
 * ## Store and failures (S24)
 *
 * Records live in one append-only log per PR (`pr-<number>.jsonl`) under `GS_MONITOR_PR_NOTICES_DIR`, else
 * `<notices root>/prs`. Writes are crash-consistent (temporary file, fsync, atomic rename) and fenced with the same
 * single-writer lease as the idle notice store. Any unreadable record degrades to a `no disponible` line with its
 * cause; the monitor is never broken.
 */

import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { MonitorEnv } from "./env.ts"
import {
	acquireMonitorNoticeWriter,
	writeFileAtomicSync,
	verifyNoticeWriter,
	type NoticeWriterLease,
} from "./idle-notice.ts"
import { firstLine } from "./monitor.ts"
import { resolveNoticeRoot } from "./idle-notice.ts"
import type { CheckSummary } from "./prs.ts"

/** Schema of one pending/closed PR notice record. */
export const PR_NOTICE_SCHEMA = "gs-monitor.pr-notice/v1"
/** Schema of the decision object stored inside a resolved PR notice. */
export const PR_DECISION_SCHEMA = "gs-monitor.pr-decision/v1"
/** The custom-message type the PR reminder is injected as (hidden context). */
export const PR_NOTICE_MESSAGE_TYPE = "gs-monitor.pr-notice"
/** Root override of the PR notice records; defaults to `<notices root>/prs`. */
export const PR_NOTICE_DIR_ENV = "GS_MONITOR_PR_NOTICES_DIR"
/** The tool the orchestrator calls to close an actionable PR notice with its decision (S22). */
export const RESOLVE_PR_DECISION_TOOL = "resolvePrDecision"
/** A PR with more than this many changed lines must split into chained PRs (S23). */
export const PR_SPLIT_LINES = 400

const LOG_SUFFIX = ".jsonl"
const MAX_LOG_ENTRIES = 16
const KEEP_LOG_ENTRIES = 8

/** The best-continuation rubric for PRs (S23), in priority order. */
export const PR_RUBRIC = [
	"1 · checks rojos o conflicto: actuar",
	"2 · PR de más de 400 líneas: dividir en PRs encadenados",
	"3 · revisión pedida o consentimiento de review RDD pendiente: escalar al humano",
	"4 · checks todavía corriendo: esperar sin bucle con la observación renovada",
	"5 · nada que hacer: cerrar el registro con la evidencia observada",
] as const

export type PrRubricCategory = "act" | "split" | "escalate" | "wait" | "close"

export interface PrObservation {
	pr: number
	title: string
	repo: string
	branch: string
	head: string
	checks: CheckSummary
	changedLines: number
	reviewRequested: boolean
	rddConsentPending: boolean
	conflict: boolean
}

export interface PrRubricResult {
	category: PrRubricCategory
	/** True only for `act`, `split` and `escalate`: those block `turn_end` until decided (S22). */
	actionable: boolean
	step: 1 | 2 | 3 | 4 | 5
	reason: string
	signature: string
}

export interface PrObservationEvidence {
	state: string
	pr: number
	repo: string
	branch: string
	head: string
	checks: CheckSummary
	changedLines: number
	reviewRequested: boolean
	rddConsentPending: boolean
	conflict: boolean
	reason: string
}

export interface PendingPrNoticeRecord {
	schema: string
	status: "pending"
	pr: number
	title: string
	repo: string
	branch: string
	head: string
	checks: CheckSummary
	changedLines: number
	reviewRequested: boolean
	rddConsentPending: boolean
	conflict: boolean
	category: PrRubricCategory
	actionable: boolean
	step: number
	reason: string
	signature: string
	orchestratorSessionId: string
	firstSeenAtMs: number
	updatedAtMs: number
	observedAtMs: number
	deliveryAttempts?: number
	lastDeliveredAtMs?: number
	revision?: number
}

export interface ClosedPrNoticeRecord extends Omit<PendingPrNoticeRecord, "status"> {
	status: "closed"
	closedAtMs: number
	reason: "nothing-to-do" | "disappeared"
	evidence: PrObservationEvidence
}

export interface ResolvedPrNoticeRecord extends Omit<PendingPrNoticeRecord, "status"> {
	status: "resolved"
	closedAtMs: number
	decision: Record<string, unknown>
}

export interface DeadLetterPrEvidence extends PrObservationEvidence {
	attempts: number
}

export interface DeadLetteredPrNoticeRecord extends Omit<PendingPrNoticeRecord, "status"> {
	status: "dead-letter"
	closedAtMs: number
	reason: "retry-cap"
	escalatedToHuman: true
	evidence: DeadLetterPrEvidence
}

export type ClosedPrRecord = ClosedPrNoticeRecord | ResolvedPrNoticeRecord | DeadLetteredPrNoticeRecord
export type StoredPrRecord = PendingPrNoticeRecord | ClosedPrRecord

export interface PrNoticeFailure {
	scope: string
	cause: string
}

export interface PrNoticeScan {
	records: PendingPrNoticeRecord[]
	failures: PrNoticeFailure[]
}

export interface PrSyncResult extends PrNoticeScan {
	closed: number
}

/** Resolves the PR notice store: `GS_MONITOR_PR_NOTICES_DIR`, else `<notices root>/prs`. */
export function resolvePrNoticeRoot(options: { env?: MonitorEnv; sessionsRoot?: string; homeDir?: string } = {}): string {
	const override = options.env?.[PR_NOTICE_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return override
	return join(resolveNoticeRoot(options), "prs")
}

/** Builds the observation of a parsed pull request from `prs.ts`. */
export function prObservationOf(summary: {
	number: number
	title: string
	branch?: string
	head?: string
	checks: CheckSummary
	changedLines?: number
	reviewRequested?: boolean
	rddConsentPending?: boolean
	conflict?: boolean
}, repo: string): PrObservation {
	return {
		pr: summary.number,
		title: firstLine(summary.title) || "(sin título)",
		repo,
		branch: summary.branch ?? "no disponible",
		head: summary.head ?? "no disponible",
		checks: summary.checks,
		changedLines: typeof summary.changedLines === "number" ? Math.max(0, Math.floor(summary.changedLines)) : 0,
		reviewRequested: summary.reviewRequested === true,
		rddConsentPending: summary.rddConsentPending === true,
		conflict: summary.conflict === true,
	}
}

/** Classifies one PR observation by the S23 rubric, in priority order. */
export function classifyPullRequest(observation: PrObservation): PrRubricResult {
	const signature = signatureOf(observation)
	const actReasons: string[] = []
	if (observation.checks === "falla") actReasons.push("checks rojos")
	if (observation.conflict) actReasons.push("conflicto")
	if (actReasons.length > 0) {
		return {
			category: "act",
			actionable: true,
			step: 1,
			reason: `paso 1 · ${actReasons.join(" y ")}: actuar`,
			signature,
		}
	}
	if (observation.changedLines > PR_SPLIT_LINES) {
		return {
			category: "split",
			actionable: true,
			step: 2,
			reason: `paso 2 · PR de ${observation.changedLines} líneas (más de ${PR_SPLIT_LINES}): dividir en PRs encadenados`,
			signature,
		}
	}
	const escalateReasons: string[] = []
	if (observation.reviewRequested) escalateReasons.push("revisión pedida")
	if (observation.rddConsentPending) escalateReasons.push("consentimiento de review RDD pendiente")
	if (escalateReasons.length > 0) {
		return {
			category: "escalate",
			actionable: true,
			step: 3,
			reason: `paso 3 · ${escalateReasons.join(" y ")}: escalar al humano`,
			signature,
		}
	}
	if (observation.checks === "pendiente") {
		return {
			category: "wait",
			actionable: false,
			step: 4,
			reason: "paso 4 · checks corriendo: esperar sin bucle con la observación renovada",
			signature,
		}
	}
	return {
		category: "close",
		actionable: false,
		step: 5,
		reason: "paso 5 · nada que hacer: cerrar el registro con la evidencia observada",
		signature,
	}
}

function signatureOf(observation: PrObservation): string {
	return [
		observation.pr,
		observation.repo,
		observation.branch,
		observation.head,
		observation.checks,
		observation.changedLines,
		observation.reviewRequested ? "review" : "",
		observation.rddConsentPending ? "rdd" : "",
		observation.conflict ? "conflict" : "",
	].join("|")
}

function observationEvidence(record: {
	pr: number
	repo: string
	branch: string
	head: string
	checks: CheckSummary
	changedLines: number
	reviewRequested: boolean
	rddConsentPending: boolean
	conflict: boolean
}, reason: string, state = "pending"): PrObservationEvidence {
	return {
		state,
		pr: record.pr,
		repo: record.repo,
		branch: record.branch,
		head: record.head,
		checks: record.checks,
		changedLines: record.changedLines,
		reviewRequested: record.reviewRequested,
		rddConsentPending: record.rddConsentPending,
		conflict: record.conflict,
		reason,
	}
}

interface PrWriteOptions {
	expectedRevision?: number
	writer?: NoticeWriterLease
	nowMs?: number
}

function prRecordBase(
	observation: PrObservation,
	orchestratorSessionId: string,
	rubric: PrRubricResult,
	nowMs: number,
	firstSeenAtMs: number,
	previous?: StoredPrRecord,
): PendingPrNoticeRecord {
	const record: PendingPrNoticeRecord = {
		schema: PR_NOTICE_SCHEMA,
		status: "pending",
		pr: observation.pr,
		title: observation.title,
		repo: observation.repo,
		branch: observation.branch,
		head: observation.head,
		checks: observation.checks,
		changedLines: observation.changedLines,
		reviewRequested: observation.reviewRequested,
		rddConsentPending: observation.rddConsentPending,
		conflict: observation.conflict,
		category: rubric.category,
		actionable: rubric.actionable,
		step: rubric.step,
		reason: rubric.reason,
		signature: rubric.signature,
		orchestratorSessionId,
		firstSeenAtMs,
		updatedAtMs: nowMs,
		observedAtMs: nowMs,
	}
	if (previous?.status === "pending") {
		if (previous.deliveryAttempts !== undefined) record.deliveryAttempts = previous.deliveryAttempts
		if (previous.lastDeliveredAtMs !== undefined) record.lastDeliveredAtMs = previous.lastDeliveredAtMs
	}
	return record
}
interface StoredPrRead {
	all: StoredPrRecord[]
	failures: PrNoticeFailure[]
}

function readStoredPrRecords(root: string): StoredPrRead {
	const failures: PrNoticeFailure[] = []
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { all: [], failures }
		throw error
	}
	const all: StoredPrRecord[] = []
	for (const name of names.filter((entry) => entry.endsWith(LOG_SUFFIX)).sort()) {
		const file = join(root, name)
		try {
			const entries = loadPrLog(file)
			const latest = entries.at(-1)
			if (latest === undefined) throw new Error("log de PR vacío")
			all.push(latest)
		} catch (error) {
			failures.push({ scope: name, cause: causeOf(error) })
		}
	}
	return { all, failures }
}

function appendPrEntry(root: string, record: StoredPrRecord, options: PrWriteOptions): boolean {
	mkdirSync(root, { recursive: true, mode: 0o700 })
	if (options.writer !== undefined) {
		const nowMs = options.nowMs ?? options.writer.heartbeatAtMs
		if (!verifyNoticeWriter(root, options.writer, nowMs)) {
			throw new Error("escritura rechazada: fencing del almacén de avisos de PR vencido o reemplazado")
		}
	}
	const file = prNoticePath(root, record.pr)
	let entries: StoredPrRecord[] = []
	try {
		entries = loadPrLog(file)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
	}
	const current = entries.at(-1)
	const currentRevision = current?.revision ?? 0
	if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) return false
	const next = { ...record, revision: currentRevision + 1 } as StoredPrRecord
	entries.push(next)
	if (entries.length > MAX_LOG_ENTRIES) entries = entries.slice(-KEEP_LOG_ENTRIES)
	const content = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`
	writeFileAtomicSync(file, content, 0o600)
	return true
}

function prNoticeFileName(pr: number): string {
	return `pr-${pr}${LOG_SUFFIX}`
}

function prNoticePath(root: string, pr: number): string {
	return join(root, prNoticeFileName(pr))
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}
