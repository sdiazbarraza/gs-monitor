/**
 * Pull Request Monitor extension
 *
 * `/pr-monitor on` watches the open pull requests of the Git repository of the current directory. It announces the
 * list as a session message headed `[pr-monitor]` whenever the text changes, and — since S21 — keeps one durable
 * record per watched PR with its branch, head, check state, changed line count, requested review and conflict state.
 * The observation is renewable and the closure keeps the observed evidence.
 *
 * ## Forced obligation for actionable PRs (S22-S23)
 *
 * Each record is classified by the PR rubric in priority order: red checks or conflict (`act`), more than 400 changed
 * lines (`split`), requested review or pending RDD consent (`escalate`), running checks (`wait`, observation renewed
 * without blocking), or nothing to do (the record closes with the observed evidence). While an actionable record
 * addressed to this orchestrator session is pending, `before_agent_start` injects the reminder as hidden context
 * (`display: false`) and `turn_end` continues the turn once with the same hidden reminder. The obligation ends with a
 * valid `resolvePrDecision` call (action, reason, next step and evidence, or `type: "escalate"` with the question and
 * alternatives as they arrived) or when the record dead-letters after the retry cap, which escalates visibly to the
 * human. A rejected decision leaves the record untouched.
 *
 * ## Reading `gh` (S24)
 *
 * `gh pr list` state is cached in process memory for a TTL (`GS_MONITOR_GH_CACHE_TTL_MS`, default 60 s). The
 * monitor only reads with `git` and `gh`; it never merges, comments, pushes or edits labels. A missing `gh`, an
 * unauthenticated `gh`, a directory that is not a Git repository or an unexpected payload degrades to a single
 * "no disponible" line carrying the cause, keeps existing PR records untouched and never breaks the session.
 * Activation is per session and never persisted.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { defaultExec, type Exec } from "./lib/exec.ts"
import { readNoticeMaxRetries } from "./lib/idle-notice.ts"
import {
	createMonitor,
	degradedLine,
	errorCause,
	type MonitorContext,
	type MonitorTimers,
} from "./lib/monitor.ts"
import {
	actionablePrNoticesFor,
	deliverPrNoticeRecords,
	formatPrDeadLetterEscalation,
	formatPrNoticeReminder,
	PR_NOTICE_MESSAGE_TYPE,
	PR_RUBRIC,
	PrDecisionValidationError,
	prObservationOf,
	readPrNoticeRecords,
	resolvePrDecisionDecision,
	resolvePrNoticeRoot,
	RESOLVE_PR_DECISION_TOOL,
	syncPrNoticeRecords,
} from "./lib/pr-notice.ts"
import {
	createGhStateCache,
	GH_CACHE_TTL_ENV,
	GH_CACHE_TTL_MS,
	loadPullRequestReport,
	PR_INTERVAL_MS,
} from "./lib/prs.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"
import { createSessionStateReader } from "./lib/session-state.ts"
import { resolveSessionsRoot } from "./lib/sessions.ts"
import {
	registerWorkspaceSessionStart,
	workspaceSessionFilterIds,
	workspaceSessionScope,
} from "./lib/workspace.ts"

export const COMMAND = "pr-monitor"
export const INTERVAL_ENV = "GS_MONITOR_PR_INTERVAL_MS"
export const MESSAGE_TYPE = "gs-monitor.pr-monitor"
/** First line of every announcement, the same shape as the runtime notices. */
export const HEADER = `[${COMMAND}]`
const ORCHESTRATOR_PERSONA = "orquestador"

export interface PrMonitorDeps {
	env?: MonitorEnv
	exec?: Exec
	timers?: MonitorTimers
	now?: () => number
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

interface PrSessionContext {
	cwd?: string
	ui?: { notify?: (message: string, level?: string) => void }
	sessionManager?: {
		getCwd?(): string
		getSessionDir?(): string
		getSessionId?(): string
		getSessionFile?(): string | undefined
	}
}

interface DeliveredMessage {
	customType: string
	content: string
	display: boolean
	details?: unknown
}

export function prMonitor(pi: ExtensionAPI, deps: PrMonitorDeps = {}): void {
	const env = deps.env ?? process.env
	const exec = deps.exec ?? defaultExec
	const now = deps.now ?? (() => Date.now())
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, PR_INTERVAL_MS)
	const noticeMaxRetries = readNoticeMaxRetries(env)
	const registry = deps.registry ?? monitorRegistry
	const sessionsRoot = resolveSessionsRoot({ env, homeDir: env.HOME })
	const prNoticeRoot = resolvePrNoticeRoot({ env, sessionsRoot })
	// S24: the gh state cache lives in process memory only, never written to disk.
	const ghCache = createGhStateCache(readIntervalMs(env, GH_CACHE_TTL_ENV, GH_CACHE_TTL_MS))
	const reader = createSessionStateReader()
	registerWorkspaceSessionStart(pi, env)

	// The last text announced; a refresh that repeats it sends nothing.
	let announced: string | undefined
	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		refresh: async (ctx) => {
			const nowMs = now()
			try {
				const report = await loadPullRequestReport({
					cwd: ctx.cwd,
					exec,
					command: COMMAND,
					cache: ghCache,
					nowMs,
				})
				const lines = [...report.lines]
				const scope = workspaceSessionScope({ env, sessionsRoot })
				for (const failure of scope.failures) {
					lines.push(degradedLine(COMMAND, `${failure.scope}: ${failure.cause}`))
				}
				// S24: a degraded read keeps existing records untouched; only a complete read reconciles them.
				if (!report.degraded) {
					const orchestratorId = orchestratorIdFor(ctx as unknown as PrSessionContext, nowMs, scope)
					if (orchestratorId !== undefined) {
						const observations = report.pullRequests.map((pullRequest) =>
							prObservationOf(pullRequest, report.repoRoot ?? ctx.cwd),
						)
						try {
							const synced = syncPrNoticeRecords(prNoticeRoot, observations, orchestratorId, nowMs)
							for (const failure of synced.failures) {
								lines.push(`${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`)
							}
						} catch (error) {
							lines.push(degradedLine(COMMAND, errorCause(error)))
						}
					}
				}
				return lines
			} catch (error) {
				return [degradedLine(COMMAND, errorCause(error))]
			}
		},
		deliver: (_ctx, lines) => {
			const text = lines.join("\n")
			if (text === announced) return
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: `${HEADER}\n\n${text}`, display: true },
				{ deliverAs: "steer" },
			)
			announced = text
		},
	})

	/** The orchestrator session this activation reports to, or undefined when the session has no id yet. */
	function orchestratorIdFor(ctx: PrSessionContext, nowMs: number, scope: ReturnType<typeof workspaceSessionScope>): string | undefined {
		const own = ownSessionId(ctx)
		if (own === undefined) return undefined
		let sessions
		try {
			sessions = reader.scan(sessionsRoot, {
				nowMs,
				sessionIds: workspaceSessionFilterIds(scope, own),
			}).sessions
		} catch {
			return own
		}
		const self = sessions.find((session) => session.sessionId === own)
		if (self?.persona === ORCHESTRATOR_PERSONA) return own
		let chosen: (typeof sessions)[number] | undefined
		for (const candidate of sessions) {
			if (candidate.persona !== ORCHESTRATOR_PERSONA) continue
			if (candidate.sessionId === own) continue
			if (chosen === undefined || candidate.sessionId > chosen.sessionId) chosen = candidate
		}
		return chosen?.sessionId ?? own
	}

	function ownSessionId(ctx: PrSessionContext): string | undefined {
		const id = ctx.sessionManager?.getSessionId?.()
		return id === undefined || id.length === 0 ? undefined : id
	}

	function notify(ctx: PrSessionContext, message: string, level: "info" | "warning"): void {
		try {
			ctx.ui?.notify?.(message, level)
		} catch {
			// A broken UI is never worth breaking the session over.
		}
	}

	/** The actionable pending PR notices addressed to this session, with the read failures as degradation lines. */
	function pendingPrNoticesFor(own: string): {
		notices: ReturnType<typeof actionablePrNoticesFor>
		failures: string[]
	} {
		const scan = readPrNoticeRecords(prNoticeRoot)
		return {
			notices: actionablePrNoticesFor(scan.records, own),
			failures: scan.failures.map((failure) => `${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`),
		}
	}

	/** Records one delivery round and escalates any dead-lettered PR notice visibly to the human (S19). */
	function deliverPendingPrNotices(
		notices: ReturnType<typeof actionablePrNoticesFor>,
		ctx: PrSessionContext,
	) {
		const outcome = deliverPrNoticeRecords(prNoticeRoot, notices, now(), noticeMaxRetries)
		for (const record of outcome.deadLettered) {
			notify(ctx, formatPrDeadLetterEscalation(record, COMMAND), "warning")
		}
		return outcome.delivered
	}

	// S5-S7 analogue for PRs: the orchestrator records its PR decision with a tool (S22).
	if (typeof pi.registerTool === "function") {
		pi.registerTool({
			name: RESOLVE_PR_DECISION_TOOL,
			label: "Resolver aviso de PR",
			description:
				"Registra la decisión del orquestador sobre un PR con aviso PENDIENTE y cierra su registro como resolved. " +
				"Guarda PR, rama, head, checks, líneas cambiadas, revisión pedida, acción elegida, motivo (nombrando el paso de la rúbrica S23), " +
				"siguiente paso, evidencia observada de lo ya ejecutado y marca de tiempo. Para una decisión humana usa type \"escalate\" " +
				"con la pregunta y las alternativas tal como llegaron. Rechaza con error de validación un motivo vacío, un PR desconocido " +
				"o una acción sin evidencia. Rúbrica de PR, en orden: " +
				PR_RUBRIC.join("; ") +
				".",
			promptSnippet: "resolvePrDecision: registra la decisión que cierra un aviso pendiente de pull request",
			promptGuidelines: [
				"Llamá resolvePrDecision solo después de ejecutar la acción o de escalar al humano; incluí la evidencia exacta de la llamada hecha.",
				"El motivo debe nombrar el paso de la rúbrica S23 que aplicó (1 actuar, 2 dividir, 3 escalar, 4 esperar, 5 cerrar).",
				"Para escalar al humano usá type: \"escalate\" con question y alternatives tal como llegaron.",
			],
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["pr", "reason", "evidence"],
				properties: {
					pr: { type: "number", description: "Número del pull request cuyo aviso pendiente se resuelve." },
					type: {
						type: "string",
						enum: ["action", "escalate"],
						description: "Tipo de decisión: action (acción ejecutada) o escalate (decisión humana).",
					},
					action: {
						type: "string",
						description: "Acción elegida y ya ejecutada sobre el PR: actuar, dividir en PRs encadenados, escalate u otra.",
					},
					reason: {
						type: "string",
						description: "Motivo de por qué es la mejor continuación; nombra el paso de la rúbrica S23 que aplicó.",
					},
					nextStep: { type: "string", description: "Siguiente paso concreto." },
					evidence: {
						type: "string",
						description: "Evidencia observada de la llamada ya ejecutada o de la observación del PR.",
					},
					question: { type: "string", description: "Para type escalate: la pregunta tal como llegó." },
					alternatives: {
						type: "array",
						items: { type: "string" },
						description: "Para type escalate: las alternativas tal como llegaron.",
					},
				},
			} as never,
			async execute(_toolCallId, rawParams, _signal, _onUpdate, toolCtx) {
				const own = ownSessionId((toolCtx ?? {}) as PrSessionContext)
				try {
					const outcome = resolvePrDecisionDecision(prNoticeRoot, rawParams, {
						nowMs: now(),
						orchestratorSessionId: own,
					})
					const decision = outcome.decision
					return {
						content: [
							{
								type: "text" as const,
								text: `${RESOLVE_PR_DECISION_TOOL} · aviso del PR #${outcome.record.pr} resuelto como ${String(decision.type)} · acción: ${String(decision.action)}`,
							},
						],
						details: { gsMonitor: { resolvedPr: outcome.record.pr, decision } },
					}
				} catch (error) {
					if (error instanceof PrDecisionValidationError) throw error
					throw new Error(`${COMMAND} · no disponible: ${RESOLVE_PR_DECISION_TOOL}: ${errorCause(error)}`)
				}
			},
		})
	}

	// One code path per monitor: `/pr-monitor` and `/gs-monitor` drive this same pair.
	registry.register({ name: COMMAND, start: (ctx) => monitor.start(ctx), stop: () => monitor.stop() })

	pi.registerCommand(COMMAND, {
		description:
			"Vigila los pull requests abiertos del repositorio del directorio actual: anuncia la lista cuando cambia y mantiene un registro por PR con rama, head, checks, líneas cambiadas y revisión pedida; mientras un PR esté accionable (checks rojos o conflicto, más de 400 líneas, revisión pedida o consentimiento RDD) re-inyecta el recordatorio oculto en cada turno y bloquea el cierre hasta resolvePrDecision o escalate; checks corriendo esperan sin bucle y nada que hacer cierra con evidencia. Uso: /pr-monitor on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				announced = undefined
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(`pr-monitor activado (refresco cada ${seconds(intervalMs)}).`, "info")
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("pr-monitor desactivado.", "info")
		},
	})

	// S22: while an actionable PR notice is addressed to this orchestrator, re-inject it as hidden context.
	pi.on("before_agent_start", async (_event: unknown, ctx: PrSessionContext) => {
		try {
			if (!monitor.isActive()) return undefined
			const own = ownSessionId(ctx)
			if (own === undefined) return undefined
			const pending = pendingPrNoticesFor(own)
			for (const line of pending.failures) notify(ctx, line, "warning")
			const notices = deliverPendingPrNotices(pending.notices, ctx)
			if (notices.length === 0) return undefined
			return {
				message: {
					customType: PR_NOTICE_MESSAGE_TYPE,
					content: formatPrNoticeReminder(notices, COMMAND),
					display: false,
					details: { gsMonitor: { pendingPrs: notices.map((notice) => notice.pr), orchestratorSessionId: own } },
				} satisfies DeliveredMessage,
			}
		} catch (error) {
			notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
			return undefined
		}
	})

	// S22: the turn_end guard for actionable PRs. It is unconditional and its failure never hangs the turn (S3).
	pi.on(
		"turn_end",
		async (
			event: { outcome?: string; toolResults?: unknown[]; entries?: unknown[] } | undefined,
			ctx: PrSessionContext,
		) => {
			try {
				if (!monitor.isActive()) return undefined
				const own = ownSessionId(ctx)
				if (own === undefined) return undefined
				const pending = pendingPrNoticesFor(own)
				for (const line of pending.failures) notify(ctx, line, "warning")
				const notices = deliverPendingPrNotices(pending.notices, ctx)
				if (notices.length === 0) return undefined
				const entries = Array.isArray(event?.entries) ? [...event.entries] : []
				entries.push({
					type: "custom_message",
					customType: PR_NOTICE_MESSAGE_TYPE,
					content: formatPrNoticeReminder(notices, COMMAND),
					display: false,
					details: { gsMonitor: { pendingPrs: notices.map((notice) => notice.pr), orchestratorSessionId: own } },
				})
				return { entries, continue: true }
			} catch (error) {
				notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
				return undefined
			}
		},
	)

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
	})
}

export default prMonitor

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}
