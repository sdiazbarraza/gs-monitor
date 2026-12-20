/**
 * The orchestrator's recorded decision about one pending idle notice (S5-S7, S12).
 *
 * ## What a decision is
 *
 * A pending notice is closed only by an `auto-resolved` observation (the session advanced, was relaunched or
 * disappeared) or by a valid call to the `resolveNotice` tool. The tool does not perform the action itself: the
 * orchestrator already executed it — `herdr tab close <tab>`, `gs-tab <persona>` from the worktree,
 * `subagent_send_message`, `orchestrator_send_message` or an escalation to the human — and records the chosen
 * action, why it is the best continuation, the next step, the observed evidence of the call and the timestamp.
 *
 * ## Validation (S6)
 *
 * A decision is rejected with a validation error when the reason is empty, the target notice is not pending (unknown
 * or already closed), or the action carries no evidence of what was already executed. Validation runs before any
 * write, so a rejected call leaves the stored notice, its clocks and the progress counters byte-for-byte untouched.
 *
 * ## Escalation (S7)
 *
 * When the best continuation is a human decision (the six high-risk items, the RDD review consent, a question without
 * alternatives), the decision type is `escalate`. It is a valid action, not an exemption from evidence, and it keeps
 * the question and the alternatives exactly as they arrived so the human receives them unmodified.
 *
 * ## Rubric (S12)
 *
 * The quality gate is the rubric, not the runtime: the reason must name which step applied, in priority order:
 * (1) pending consent or human decision → escalate; (2) blocked on a question with alternatives → answer the
 * least-risky alternative that unblocks; (3) idle with pending work → relaunch with `gs-tab <persona>` from its
 * worktree; (4) finished or obsolete → close its tab and return the pending unit to another session; (5) none of the
 * above → escalate to the human. This module validates the record's shape and evidence only; it never judges whether
 * the chosen continuation is the best one.
 */

import type { MonitorEnv } from "./env.ts"
import {
	acquireNoticeWriterForAck,
	closeNoticeRecord,
	readNoticeRecords,
	resolvedClosure,
	type IdleNoticeRecord,
	type ResolvedNoticeRecord,
} from "./idle-notice.ts"

/** The tool the orchestrator calls to close a pending notice with its decision (S5). */
export const RESOLVE_NOTICE_TOOL = "resolveNotice"

/** Schema of the decision object stored inside the closed notice record. */
export const DECISION_RECORD_SCHEMA = "gs-monitor.decision/v1"

/** The best-continuation rubric the recorded reason has to name (S12), in priority order. */
export const DECISION_RUBRIC = [
	"1 · consentimiento o decisión humana pendiente: escalar al humano (type escalate)",
	"2 · bloqueada en una pregunta con alternativas: responder la alternativa de menor riesgo que desbloquea",
	"3 · inactiva con trabajo pendiente: relanzar con gs-tab <persona> desde su worktree",
	"4 · terminada u obsoleta: cerrar su tab y devolver la unidad pendiente a otra sesión",
	"5 · ninguna de las anteriores: escalar al humano (type escalate)",
] as const

/** A rejected call: the notice, its counters and the store are never touched. */
export class NoticeDecisionValidationError extends Error {
	readonly validation = true

	constructor(detail: string) {
		super(`${RESOLVE_NOTICE_TOOL} · error de validación: ${detail}`)
		this.name = "NoticeDecisionValidationError"
	}
}

export interface ResolveNoticeOptions {
	nowMs: number
	/** The orchestrator session that made the call, when the runtime names it. */
	orchestratorSessionId?: string
	/** Environment for the bounded ack lease retries (S26); defaults to `process.env`. */
	env?: MonitorEnv
}

export interface ResolvedNoticeOutcome {
	record: ResolvedNoticeRecord
	decision: Record<string, unknown>
}

interface NormalizedDecision {
	sessionId: string
	type: string
	action: string
	reason: string
	nextStep: string
	evidence: string
	question?: unknown
	alternatives?: unknown[]
}

/**
 * Validates one `resolveNotice` call and closes its pending notice as `resolved`, keeping the full decision. Throws
 * `NoticeDecisionValidationError` on an empty reason, an unknown/closed notice or an action without evidence, before
 * writing anything; structural or IO errors surface as their own error so callers can report `no disponible`.
 */
export function resolveNoticeDecision(
	root: string,
	rawParams: unknown,
	options: ResolveNoticeOptions,
): ResolvedNoticeOutcome {
	const params = normalizeDecision(rawParams)
	const scan = readNoticeRecords(root)
	const notice = scan.records.find((record) => record.sessionId === params.sessionId)
	if (notice === undefined) {
		const corrupt = scan.failures.find((failure) => failure.scope.startsWith(params.sessionId))
		if (corrupt !== undefined) throw new Error(`${corrupt.scope}: ${corrupt.cause}`)
		throw new NoticeDecisionValidationError(
			`aviso desconocido: no hay un aviso pendiente para la sesión «${params.sessionId}»`,
		)
	}
	// S14: a notice created for an issue whose subagents are all stopped only closes with subdivision evidence:
	// the explicit TODO list of remaining subtasks and the workers relaunched with subagent_run.
	if (notice.subdivide === true && !hasSubdivisionEvidence(params.evidence)) {
		throw new NoticeDecisionValidationError(
			"el aviso exige subdividir: la evidencia debe nombrar el listado TODO explícito de las subtareas restantes y los workers relanzados con subagent_run",
		)
	}
	const decision: Record<string, unknown> = {
		schema: DECISION_RECORD_SCHEMA,
		type: params.type,
		sessionId: notice.sessionId,
		notice: notice.sessionId,
		orchestratorSessionId: options.orchestratorSessionId ?? notice.orchestratorSessionId,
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
	const closure = resolvedClosure(decision, options.nowMs)
	const writer = acquireNoticeWriterForAck(root, options.nowMs, { env: options.env })
	if (writer === undefined) {
		throw new Error(
			`${RESOLVE_NOTICE_TOOL} · error de contención: otro escritor mantiene el lease del almacén de avisos`,
		)
	}
	const closed = closeNoticeRecord(root, notice, closure, {
		expectedRevision: notice.revision,
		writer,
		nowMs: options.nowMs,
	})
	if (!closed) {
		throw new NoticeDecisionValidationError("el aviso cambió mientras se registraba la decisión; leelo de nuevo e intentá otra vez")
	}
	const record: ResolvedNoticeRecord = {
		...notice,
		status: "resolved",
		closedAtMs: options.nowMs,
		decision,
	}
	return { record, decision }
}

/** Validates the call's shape without touching the store, so a bad call can never mutate anything (S6). */
function normalizeDecision(rawParams: unknown): NormalizedDecision {
	if (rawParams === null || typeof rawParams !== "object" || Array.isArray(rawParams)) {
		throw new NoticeDecisionValidationError("los parámetros deben ser un objeto")
	}
	const params = rawParams as Record<string, unknown>
	const sessionId = trimmedString(params.sessionId) ?? trimmedString(params.notice) ?? trimmedString(params.noticeId)
	if (sessionId === undefined) {
		throw new NoticeDecisionValidationError("falta la sesión del aviso (sessionId)")
	}
	const explicitType =
		trimmedString(params.type) ??
		trimmedString(params.decisionType) ??
		trimmedString(params.kind) ??
		trimmedString(params.decision)
	const rawAction = trimmedString(params.action) ?? trimmedString(params.chosenAction) ?? trimmedString(params.accion)
	const type = explicitType ?? (rawAction === "escalate" ? "escalate" : "action")
	const escalate = type === "escalate" || rawAction === "escalate"
	const action = rawAction ?? (escalate ? "escalate" : undefined)
	if (action === undefined) {
		throw new NoticeDecisionValidationError("falta la acción elegida (action)")
	}
	const reason = trimmedString(params.reason) ?? trimmedString(params.motivo)
	if (reason === undefined) {
		throw new NoticeDecisionValidationError("el motivo no puede estar vacío")
	}
	const evidence =
		evidenceText(params.evidence) ?? evidenceText(params.observedEvidence) ?? evidenceText(params.evidencia)
	if (evidence === undefined) {
		throw new NoticeDecisionValidationError("la acción no se puede registrar sin evidencia de lo que ya se ejecutó")
	}
	const nextStep =
		trimmedString(params.nextStep) ??
		trimmedString(params.next_step) ??
		trimmedString(params.siguientePaso) ??
		""
	if (escalate) {
		const question = presentString(params.question) ?? presentString(params.pregunta)
		if (question === undefined) {
			throw new NoticeDecisionValidationError("una decisión escalate exige la pregunta tal como llegó")
		}
		const alternatives = alternativesList(params.alternatives) ?? alternativesList(params.alternativas)
		if (alternatives === undefined) {
			throw new NoticeDecisionValidationError("una decisión escalate exige las alternativas tal como llegaron")
		}
		return { sessionId, type: "escalate", action, reason, nextStep, evidence, question, alternatives }
	}
	return { sessionId, type, action, reason, nextStep, evidence }
}

/** Evidence proves both halves of S14: an explicit TODO list and workers relaunched with subagent_run. */
function hasSubdivisionEvidence(evidence: string): boolean {
	return /\bTODO\b/.test(evidence) && /\bsubagent_run\b/.test(evidence)
}

function trimmedString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

/** Stores the question as it arrived: only emptiness is validated, never rewritten. */
function presentString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	return value.trim().length > 0 ? value : undefined
}

/** Stores the alternatives as they arrived, preserving order and text, and rejects an empty list. */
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

/** Re-exported so callers of this module can describe the pending notice the same way the store does. */
export type { IdleNoticeRecord }
