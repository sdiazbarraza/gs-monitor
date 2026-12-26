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
	acquireNoticeWriterForAck,
	writeFileAtomicSync,
	verifyNoticeWriter,
	type NoticeWriterLease,
} from "./idle-notice.ts"
import { firstLine } from "./monitor.ts"
import { resolveNoticeRoot } from "./idle-notice.ts"
import type { CheckSummary } from "./prs.ts"
import { resolveSessionsRoot } from "./sessions.ts"
import { workspaceStoreRoot } from "./workspace.ts"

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
	const sessionsRoot = options.sessionsRoot ?? resolveSessionsRoot({ env: options.env, homeDir: options.homeDir })
	const workspaceRoot = workspaceStoreRoot({ env: options.env, sessionsRoot })
	if (workspaceRoot !== undefined) return join(workspaceRoot, "prs")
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

/**
 * Reconciles the PR store with one observation round: publishes or renews pending records, closes records whose PR
 * disappeared or has nothing to do with the observed evidence, and never reopens a resolved observation unchanged.
 */
export function syncPrNoticeRecords(
	root: string,
	observations: readonly PrObservation[],
	orchestratorSessionId: string,
	nowMs: number,
): PrSyncResult {
	const writer = acquireMonitorNoticeWriter(root, nowMs)
	if (writer === undefined) {
		const current = readPrNoticeRecords(root)
		return {
			records: current.records,
			failures: [...current.failures, { scope: ".writer.json", cause: "otro escritor mantiene el almacén de avisos de PR" }],
			closed: 0,
		}
	}
	const stored = readStoredPrRecords(root)
	const failures = [...stored.failures]
	const latestByPr = new Map<number, StoredPrRecord>()
	for (const record of stored.all) latestByPr.set(record.pr, record)
	const observationByPr = new Map<number, PrObservation>()
	for (const observation of observations) observationByPr.set(observation.pr, observation)
	let closed = 0

	// A pending PR that vanished from `gh pr list` closed (merged/closed) with its last observed evidence.
	for (const [pr, latest] of latestByPr) {
		if (latest.status !== "pending") continue
		if (observationByPr.has(pr)) continue
		const evidence = observationEvidence(latest, "desapareció de gh pr list: PR cerrado o fusionado", "disappeared")
		try {
			const ok = appendPrEntry(
				root,
				{
					...latest,
					status: "closed",
					closedAtMs: nowMs,
					reason: "disappeared",
					evidence,
				},
				{ expectedRevision: latest.revision, writer, nowMs },
			)
			if (ok) {
				closed += 1
				latestByPr.set(pr, { ...latest, status: "closed", closedAtMs: nowMs, reason: "disappeared", evidence })
			}
		} catch (error) {
			failures.push({ scope: prNoticeFileName(pr), cause: causeOf(error) })
		}
	}

	const ordered = [...observationByPr.values()].sort((left, right) => left.pr - right.pr)
	for (const observation of ordered) {
		const rubric = classifyPullRequest(observation)
		const previous = latestByPr.get(observation.pr)
		const firstSeenAtMs = previous?.firstSeenAtMs ?? nowMs
		if (rubric.category === "close") {
			const evidence = observationEvidence(observation, rubric.reason, "closed")
			try {
				if (previous?.status === "pending") {
					const closure: ClosedPrNoticeRecord = {
						...prRecordBase(observation, orchestratorSessionId, rubric, nowMs, firstSeenAtMs, previous),
						status: "closed",
						closedAtMs: nowMs,
						reason: "nothing-to-do",
						evidence,
					}
					const ok = appendPrEntry(root, closure, { expectedRevision: previous.revision, writer, nowMs })
					if (ok) {
						closed += 1
						latestByPr.set(observation.pr, closure)
					}
				} else if (
					previous?.status === "closed" &&
					previous.signature === rubric.signature &&
					previous.reason === "nothing-to-do" &&
					previous.orchestratorSessionId === orchestratorSessionId
				) {
					// Already closed with the same observed state: keep the closure without rewriting the log.
				} else {
					const closure: ClosedPrNoticeRecord = {
						...prRecordBase(observation, orchestratorSessionId, rubric, nowMs, firstSeenAtMs, previous),
						status: "closed",
						closedAtMs: nowMs,
						reason: "nothing-to-do",
						evidence,
					}
					const ok = appendPrEntry(root, closure, { expectedRevision: previous?.revision ?? 0, writer, nowMs })
					if (ok) latestByPr.set(observation.pr, closure)
				}
			} catch (error) {
				failures.push({ scope: prNoticeFileName(observation.pr), cause: causeOf(error) })
			}
			continue
		}

		// S8/S22: an observation already resolved (or dead-lettered) does not block again until the PR changes.
		if (
			previous !== undefined &&
			(previous.status === "resolved" || previous.status === "dead-letter") &&
			previous.signature === rubric.signature
		) {
			continue
		}

		const pending = prRecordBase(observation, orchestratorSessionId, rubric, nowMs, firstSeenAtMs, previous)
		try {
			const expectedRevision = previous?.revision ?? 0
			const ok = appendPrEntry(root, pending, { expectedRevision, writer, nowMs })
			if (ok) latestByPr.set(observation.pr, { ...pending, revision: expectedRevision + 1 })
		} catch (error) {
			failures.push({ scope: prNoticeFileName(observation.pr), cause: causeOf(error) })
		}
	}

	const after = readPrNoticeRecords(root)
	return { records: after.records, failures: [...failures, ...after.failures], closed }
}

/** Every pending PR notice in the store, plus the unreadable logs as failures. */
export function readPrNoticeRecords(root: string): PrNoticeScan {
	const stored = readStoredPrRecords(root)
	const records = stored.all
		.filter((record): record is PendingPrNoticeRecord => record.status === "pending")
		.sort((left, right) => left.pr - right.pr)
	return { records, failures: stored.failures }
}

/** The pending actionable PR notices addressed to one orchestrator session. */
export function actionablePrNoticesFor(records: readonly PendingPrNoticeRecord[], orchestratorSessionId: string): PendingPrNoticeRecord[] {
	return records
		.filter((record) => record.actionable && record.orchestratorSessionId === orchestratorSessionId)
		.sort((left, right) => left.pr - right.pr)
}

/** A rejected `resolvePrDecision` call: the record and its counters are never touched. */
export class PrDecisionValidationError extends Error {
	readonly validation = true

	constructor(detail: string) {
		super(`${RESOLVE_PR_DECISION_TOOL} · error de validación: ${detail}`)
		this.name = "PrDecisionValidationError"
	}
}

export interface ResolvePrDecisionOptions {
	nowMs: number
	orchestratorSessionId?: string
	/** Environment for the bounded ack lease retries (S26); defaults to `process.env`. */
	env?: MonitorEnv
}

export interface ResolvedPrOutcome {
	record: ResolvedPrNoticeRecord
	decision: Record<string, unknown>
}

interface NormalizedPrDecision {
	pr: number
	type: string
	action: string
	reason: string
	nextStep: string
	evidence: string
	question?: unknown
	alternatives?: unknown[]
}

/**
 * Validates one `resolvePrDecision` call and closes its pending PR record as `resolved`, keeping the full decision
 * and the observed PR evidence. Validation runs before any write; a rejected call leaves the store untouched (S22).
 */
export function resolvePrDecisionDecision(
	root: string,
	rawParams: unknown,
	options: ResolvePrDecisionOptions,
): ResolvedPrOutcome {
	const params = normalizePrDecision(rawParams)
	const scan = readPrNoticeRecords(root)
	const record = scan.records.find((entry) => entry.pr === params.pr)
	if (record === undefined) {
		const corrupt = scan.failures.find((failure) => failure.scope.includes(`pr-${params.pr}.jsonl`))
		if (corrupt !== undefined) throw new Error(`${corrupt.scope}: ${corrupt.cause}`)
		throw new PrDecisionValidationError(`PR desconocido: no hay un aviso pendiente para el PR #${params.pr}`)
	}
	const decision: Record<string, unknown> = {
		schema: PR_DECISION_SCHEMA,
		type: params.type,
		pr: record.pr,
		repo: record.repo,
		branch: record.branch,
		head: record.head,
		checks: record.checks,
		changedLines: record.changedLines,
		reviewRequested: record.reviewRequested,
		rddConsentPending: record.rddConsentPending,
		conflict: record.conflict,
		rubric: record.reason,
		orchestratorSessionId: options.orchestratorSessionId ?? record.orchestratorSessionId,
		action: params.action,
		reason: params.reason,
		nextStep: params.nextStep,
		evidence: params.evidence,
		recordedAtMs: options.nowMs,
		timestamp: new Date(options.nowMs).toISOString(),
	}
	if (params.type === "escalate") {
		decision.question = params.question
		decision.alternatives = params.alternatives
	}
	const writer = acquireNoticeWriterForAck(root, options.nowMs, { env: options.env })
	if (writer === undefined) {
		throw new Error(
			`${RESOLVE_PR_DECISION_TOOL} · error de contención: otro escritor mantiene el lease del almacén de avisos de PR`,
		)
	}
	const resolved: ResolvedPrNoticeRecord = {
		...record,
		status: "resolved",
		closedAtMs: options.nowMs,
		decision,
	}
	const closed = appendPrEntry(root, resolved, {
		expectedRevision: record.revision,
		writer,
		nowMs: options.nowMs,
	})
	if (!closed) {
		throw new PrDecisionValidationError("el PR cambió mientras se registraba la decisión; leelo de nuevo e intentá otra vez")
	}
	return { record: { ...resolved, revision: (record.revision ?? 0) + 1 }, decision }
}

function normalizePrDecision(rawParams: unknown): NormalizedPrDecision {
	if (rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new PrDecisionValidationError("los parámetros deben ser un objeto")
	}
	const params = rawParams as Record<string, unknown>
	const pr = prNumberOf(params.pr ?? params.prNumber ?? params.number ?? params.pullRequest)
	if (pr === undefined) throw new PrDecisionValidationError("falta el número del PR (pr)")
	const explicitType =
		trimmedString(params.type) ??
		trimmedString(params.decisionType) ??
		trimmedString(params.kind) ??
		trimmedString(params.decision)
	const rawAction = trimmedString(params.action) ?? trimmedString(params.chosenAction) ?? trimmedString(params.accion)
	const type = explicitType ?? (rawAction === "escalate" ? "escalate" : "action")
	const escalate = type === "escalate" || rawAction === "escalate"
	const action = rawAction ?? (escalate ? "escalate" : undefined)
	if (action === undefined) throw new PrDecisionValidationError("falta la acción elegida (action)")
	const reason = trimmedString(params.reason) ?? trimmedString(params.motivo)
	if (reason === undefined) throw new PrDecisionValidationError("el motivo no puede estar vacío")
	const evidence =
		evidenceText(params.evidence) ?? evidenceText(params.observedEvidence) ?? evidenceText(params.evidencia)
	if (evidence === undefined) {
		throw new PrDecisionValidationError("la acción no se puede registrar sin evidencia de lo que ya se ejecutó")
	}
	const nextStep =
		trimmedString(params.nextStep) ??
		trimmedString(params.next_step) ??
		trimmedString(params.siguientePaso) ??
		""
	if (escalate) {
		const question = presentString(params.question) ?? presentString(params.pregunta)
		if (question === undefined) {
			throw new PrDecisionValidationError("una decisión escalate exige la pregunta tal como llegó")
		}
		const alternatives = alternativesList(params.alternatives) ?? alternativesList(params.alternativas)
		if (alternatives === undefined) {
			throw new PrDecisionValidationError("una decisión escalate exige las alternativas tal como llegaron")
		}
		return { pr, type: "escalate", action, reason, nextStep, evidence, question, alternatives }
	}
	return { pr, type, action, reason, nextStep, evidence }
}

function prNumberOf(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value
	if (typeof value === "string") {
		const match = /^#?(\d+)$/.exec(value.trim())
		if (match !== null) {
			const parsed = Number(match[1])
			if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
		}
	}
	return undefined
}

function trimmedString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

function presentString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	return value.trim().length > 0 ? value : undefined
}

function alternativesList(value: unknown): unknown[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined
	for (const item of value) {
		if (typeof item === "string") {
			if (item.trim().length === 0) return undefined
			continue
		}
		if (item !== null && typeof item === "object") {
			const label = (item as Record<string, unknown>).label
			if (typeof label === "string" && label.trim().length === 0) return undefined
			continue
		}
		return undefined
	}
	return [...value]
}

function evidenceText(value: unknown): string | undefined {
	if (typeof value === "string") return trimmedString(value)
	if (Array.isArray(value)) {
		const parts = value.flatMap((item) => {
			if (typeof item === "string") {
				const trimmed = item.trim()
				return trimmed.length > 0 ? [trimmed] : []
			}
			if (item !== null && typeof item === "object") {
				try {
					return [JSON.stringify(item)]
				} catch {
					return []
				}
			}
			return []
		})
		return parts.length > 0 ? parts.join("; ") : undefined
	}
	if (value !== null && typeof value === "object") {
		try {
			const serialized = JSON.stringify(value)
			return serialized !== undefined && serialized !== "{}" ? serialized : undefined
		} catch {
			return undefined
		}
	}
	return undefined
}

/** Records one delivery round and dead-letters any PR notice past the retry cap (S19). */
export function deliverPrNoticeRecords(
	root: string,
	notices: readonly PendingPrNoticeRecord[],
	nowMs: number,
	maxRetries: number,
): { delivered: PendingPrNoticeRecord[]; deadLettered: DeadLetteredPrNoticeRecord[] } {
	const delivered: PendingPrNoticeRecord[] = []
	const deadLettered: DeadLetteredPrNoticeRecord[] = []
	const writer = acquireMonitorNoticeWriter(root, nowMs)
	if (writer === undefined) return { delivered, deadLettered }
	for (const notice of notices) {
		const attempts = notice.deliveryAttempts ?? 0
		if (attempts > maxRetries) {
			const evidence: DeadLetterPrEvidence = {
				...observationEvidence(notice, notice.reason, "dead-letter"),
				attempts,
			}
			const closure: DeadLetteredPrNoticeRecord = {
				...notice,
				status: "dead-letter",
				closedAtMs: nowMs,
				reason: "retry-cap",
				escalatedToHuman: true,
				evidence,
			}
			try {
				const closed = appendPrEntry(root, closure, {
					expectedRevision: notice.revision,
					writer,
					nowMs,
				})
				if (closed) deadLettered.push({ ...closure, revision: (notice.revision ?? 0) + 1 })
			} catch {
				// The store failure is reported by the caller's read path; the turn is never hung here.
			}
			continue
		}
		const updated: PendingPrNoticeRecord = { ...notice, deliveryAttempts: attempts + 1, lastDeliveredAtMs: nowMs }
		try {
			const written = appendPrEntry(root, updated, {
				expectedRevision: notice.revision,
				writer,
				nowMs,
			})
			if (written) delivered.push({ ...updated, revision: (notice.revision ?? 0) + 1 })
		} catch {
			// Same as above: never throw out of the turn boundary.
		}
	}
	return { delivered, deadLettered }
}

/** The exact required action repeated to the orchestrator while an actionable PR notice is pending (S22). */
export function formatPrNoticeReminder(notices: readonly PendingPrNoticeRecord[], command = "pr-monitor"): string {
	return notices
		.slice()
		.sort((left, right) => left.pr - right.pr)
		.map((notice) => {
			const review = notice.reviewRequested ? "sí" : "no"
			const rdd = notice.rddConsentPending ? "sí" : "no"
			const conflict = notice.conflict ? "sí" : "no"
			const actionText =
				notice.category === "act"
					? `acción obligatoria: actuar sobre ${notice.reason.replace(/^paso 1 · /, "").replace(/: actuar$/, "")} del PR #${notice.pr}; registrá la decisión con resolvePrDecision({ pr: ${notice.pr}, action: "...", reason: "...", nextStep: "...", evidence: "..." })`
					: notice.category === "split"
						? `acción obligatoria: dividir el PR #${notice.pr} en PRs encadenados; registrá la decisión con resolvePrDecision({ pr: ${notice.pr}, action: "dividir en PRs encadenados", reason: "...", nextStep: "...", evidence: "..." })`
						: `acción obligatoria: escalar al humano la revisión del PR #${notice.pr} con la pregunta y las alternativas tal como llegaron; registrá la decisión con resolvePrDecision({ pr: ${notice.pr}, type: "escalate", action: "escalate", reason: "...", nextStep: "...", evidence: "...", question: "...", alternatives: ["..."] })`
			const body = [
				`${command} · aviso PENDIENTE del PR #${notice.pr} en ${notice.repo} · ${notice.title}`,
				`rama ${notice.branch} · head ${notice.head} · checks: ${notice.checks} · líneas cambiadas: ${notice.changedLines} · revisión pedida: ${review} · consentimiento RDD: ${rdd} · conflicto: ${conflict}`,
				`rúbrica: ${notice.reason}`,
				actionText,
			].join("\n")
			return body
		})
		.join("\n\n")
}

/** One visible line that escalates a dead-lettered PR notice to the human with its observed evidence (S19). */
export function formatPrDeadLetterEscalation(record: DeadLetteredPrNoticeRecord, command = "pr-monitor"): string {
	const evidence = record.evidence
	return [
		`${command} · aviso de PR en dead-letter: PR #${record.pr} · ${record.title} · ${record.repo}`,
		`escalado al humano tras ${evidence.attempts} intentos sin ack`,
		`evidencia: rama ${evidence.branch} · head ${evidence.head} · checks ${evidence.checks} · líneas cambiadas ${evidence.changedLines} · revisión pedida ${evidence.reviewRequested ? "sí" : "no"} · conflicto ${evidence.conflict ? "sí" : "no"} · rúbrica ${evidence.reason}`,
	]
		.join(" · ")
		.replace(/\s*\r?\n\s*/g, " ")
		.trim()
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

function loadPrLog(file: string): StoredPrRecord[] {
	const entries: StoredPrRecord[] = []
	for (const line of readFileSync(file, "utf8").split("\n")) {
		const trimmed = line.trim()
		if (trimmed.length === 0) continue
		const raw = JSON.parse(trimmed) as unknown
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new Error("entrada ilegible")
		const record = parseStoredPrRecord(raw as Record<string, unknown>)
		if (record === undefined) throw new Error("entrada ilegible")
		entries.push(record)
	}
	if (entries.length === 0) throw new Error("log de PR vacío")
	return entries
}

function parseStoredPrRecord(record: Record<string, unknown>): StoredPrRecord | undefined {
	if (record.schema !== PR_NOTICE_SCHEMA) return undefined
	const status = record.status
	if (status !== "pending" && status !== "closed" && status !== "resolved" && status !== "dead-letter") return undefined
	const pr = record.pr
	if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr <= 0) return undefined
	const textField = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined)
	const branch = textField(record.branch)
	const head = textField(record.head)
	const repo = textField(record.repo)
	const orchestratorSessionId = textField(record.orchestratorSessionId)
	const signature = textField(record.signature)
	const category = record.category
	const checks = record.checks
	const title = textField(record.title) ?? ""
	if (
		branch === undefined ||
		head === undefined ||
		repo === undefined ||
		orchestratorSessionId === undefined ||
		signature === undefined ||
		(category !== "act" && category !== "split" && category !== "escalate" && category !== "wait" && category !== "close") ||
		(checks !== "ok" && checks !== "pendiente" && checks !== "falla" && checks !== "sin checks")
	) {
		return undefined
	}
	const changedLines = record.changedLines
	if (typeof changedLines !== "number" || !Number.isFinite(changedLines) || changedLines < 0) return undefined
	const firstSeenAtMs = record.firstSeenAtMs
	const updatedAtMs = record.updatedAtMs
	const observedAtMs = record.observedAtMs
	if (
		typeof firstSeenAtMs !== "number" ||
		typeof updatedAtMs !== "number" ||
		typeof observedAtMs !== "number" ||
		!Number.isFinite(firstSeenAtMs) ||
		!Number.isFinite(updatedAtMs) ||
		!Number.isFinite(observedAtMs)
	) {
		return undefined
	}
	const base = {
		schema: PR_NOTICE_SCHEMA,
		pr,
		title,
		repo,
		branch,
		head,
		checks,
		changedLines: Math.floor(changedLines),
		reviewRequested: record.reviewRequested === true,
		rddConsentPending: record.rddConsentPending === true,
		conflict: record.conflict === true,
		category,
		actionable: record.actionable === true,
		step: typeof record.step === "number" && Number.isFinite(record.step) ? Math.floor(record.step) : 5,
		reason: textField(record.reason) ?? "",
		signature,
		orchestratorSessionId,
		firstSeenAtMs,
		updatedAtMs,
		observedAtMs,
	} as Omit<PendingPrNoticeRecord, "status">
	if (typeof record.deliveryAttempts === "number" && Number.isFinite(record.deliveryAttempts)) {
		base.deliveryAttempts = Math.max(0, Math.floor(record.deliveryAttempts))
	}
	if (typeof record.lastDeliveredAtMs === "number" && Number.isFinite(record.lastDeliveredAtMs)) {
		base.lastDeliveredAtMs = record.lastDeliveredAtMs
	}
	if (typeof record.revision === "number" && Number.isSafeInteger(record.revision) && record.revision > 0) {
		base.revision = record.revision
	}
	if (status === "pending") return { ...base, status: "pending" }
	const closedAtMs = record.closedAtMs
	if (typeof closedAtMs !== "number" || !Number.isFinite(closedAtMs)) return undefined
	if (status === "resolved") {
		const decision = record.decision
		if (decision === null || typeof decision !== "object" || Array.isArray(decision)) return undefined
		return { ...base, status: "resolved", closedAtMs, decision: decision as Record<string, unknown> }
	}
	const evidence = record.evidence
	if (evidence === null || typeof evidence !== "object" || Array.isArray(evidence)) return undefined
	if (status === "closed") {
		const reason = record.reason
		if (reason !== "nothing-to-do" && reason !== "disappeared") return undefined
		return {
			...base,
			status: "closed",
			closedAtMs,
			reason,
			evidence: evidence as PrObservationEvidence,
		}
	}
	if (record.reason !== "retry-cap" || record.escalatedToHuman !== true) return undefined
	return {
		...base,
		status: "dead-letter",
		closedAtMs,
		reason: "retry-cap",
		escalatedToHuman: true,
		evidence: evidence as DeadLetterPrEvidence,
	}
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
