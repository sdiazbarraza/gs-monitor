/**
 * Session Monitor extension
 *
 * `/session-monitor on` watches the Pi session store of this machine and reports, to the orchestrator of each
 * delegated session, how that session is advancing. `/session-monitor off` stops the timer and clears what it painted.
 *
 * ## What it paints, and what it stopped painting (S21)
 *
 * The screen of the session that runs the monitor carries exactly two things:
 *
 * 1. the mark of *this* session's pending blocking prompt (`session-monitor · prompt pendiente: …`, S15), and
 * 2. the one-line `no disponible` degradations of every read that failed (S19, S7).
 *
 * Nothing else. The raw report this monitor used to paint — the `<project> · <hh:mm>` session lines of
 * `lib/sessions.ts` and the `kitty · <tab> · activa|inactiva` lines of `lib/kitty.ts` — is gone: the orchestrator
 * gets the report itself (S22) and translates it for the human (S21), so painting the same list here only duplicated
 * a report nobody acted on. With nothing pending and no failure the monitor paints nothing at all, so `off` and an
 * idle cycle are indistinguishable on screen — which is what S21 asks for.
 *
 * ## What it delivers, and to whom (S22)
 *
 * Every cycle the monitor publishes, for each persona session of the store (S14) that a session delegated, one
 * progress record — the S8/S13/S14 fields (persona, project, current task, phase, minutes without progress,
 * cwd/worktree), the last observed step and whether the session waits for a decision — into a shared store
 * (`lib/session-progress.ts`). The record is rewritten only when that state changes, so one state change is one
 * report. A session idle or stuck past the threshold is never silently dropped: it stays in the report as `detenida`
 * and the report asks the orchestrator whether to interrupt it. The monitor never closes, kills or respawns a
 * session; it only reports and asks. The monitor running inside the orchestrator session delivers the records addressed to it with
 * `pi.sendMessage`, the one message-injection API `ExtensionAPI` gives an extension
 * (`dist/core/extensions/types.d.ts:1312`); the type is `gs-monitor.progress` and it never forces a turn. Pending
 * prompt announcements (S15) travel the same way, addressed to the same orchestrator.
 *
 * Who the orchestrator is comes from the package's own stores: the subagent task record of the child session carries
 * `parentSessionId` next to its `sessionPath` (`lib/agents-protocol.ts:158,170`). A session nobody delegated has no
 * orchestrator — the human is — so nothing is delivered for it.
 *
 * ## Forced obligation for stuck sessions (wardog)
 *
 * Past the threshold a live stuck session keeps one pending notice record under `.gs-monitor/notices` (schema
 * `gs-monitor.notice/v1`, one per session, closed by a recorded decision, as `auto-resolved` when the session
 * advances/relaunches/disappears, or as `dead-letter` after the retry cap). Ghost sessions superseded by a newer
 * session in the same worktree/cwd are pruned. When the session works on an issue and all its running subagents are
 * idle or stopped, the notice orders subdivision (explicit TODO list plus `subagent_run`, S14). While a notice is
 * addressed to this orchestrator session, `before_agent_start` re-injects the exact required action (`herdr tab
 * close <tab>`, `gs-tab <persona>` from that worktree, `orchestrator_send_message` with the pending work, or the
 * subdivision order) at the start of every turn, and the actionable `turn_end` boundary continues the turn with the
 * same reminder until it is resolved or dead-letters and escalates to the human (S19). The monitor itself never
 * closes, kills, respawns or answers anything.
 *
 * ## Full-delegation guard (S1-S7)
 *
 * When the session's real Gentle Shell profile is in `full-delegation` (env `GENTLE_PI_ORCHESTRATOR_MODE` first, else
 * the session profile's `workflow[profile].orchestratorMode` in `profiles.json`, resolved from the real session
 * profile binding and shared defaults; never from the prompt text), real Pi `tool_execution_start` events of the
 * turn are classified by tool and command: writes/edits count for `gentle-ai-worker`, tests/builds/container commands
 * for `gentle-ai-runner`, reads/searches never count. If the orchestrator did delegable work itself, `turn_end`
 * appends one hidden `custom_message` (`gs-monitor.delegation`, `display: false`) naming the exact `subagent_run` with
 * profile, task and edit surfaces plus the observed tools/paths/commands, and returns `continue: true`. A turn that
 * launched `subagent_run` or `subagent_continue` in that same turn never blocks, even with older non-finished children
 * still running. Older non-finished children (`queued`, `running`, `waiting`) no longer suppress the block; a quiet
 * `running` child only carries a non-blocking `subagent_send_message(... urgent: true)` suggestion with its concrete
 * id inside the blocked message. Finished children demand executable `subagent_continue` with the concrete id.
 * Organic mode, an undeterminable mode, a child session (`GENTLE_PI_AGENTS_CHILD=1`) or a turn with no delegable
 * observations never blocks; every mode/store read failure degrades to one `no disponible` line with its cause and
 * lets the turn close. The guard never launches delegation by itself.
 *
 * ## The blocking prompt (S15-S20)
 *
 * `pi.on("ui_prompt_start")` is the event Pi emits when it starts waiting on a blocking prompt (kind, title;
 * `docs/extensions.md` "ui_prompt_start / ui_prompt_end", `UIPromptStartEvent` in
 * `dist/core/extensions/types.d.ts:832-844`). The prompt is announced once, its alternatives read from the ask call
 * the session file already recorded, and the mark appears on this session's status line until `ui_prompt_end`.
 * An orchestrator reply that names an alternative arrives through the inbound cross-session channel
 * (`custom`/`gentle-agents.orchestrator-message`, `extensions/gentle-agents.ts:1102`) and is applied with the
 * available keyboard transport — herdr, kitty, tmux, in that order (`lib/prompt-keys.ts`). A reply naming no offered
 * alternative presses nothing (S16); an alternative touching one of the six high-risk items is never applied and
 * waits for the human (S17); an RDD review-consent prompt is a human decision and is never answered (S18); no
 * transport, an unreadable prompt, an unreadable store or an unwritable record store each degrade to one line with
 * the cause and the monitor keeps running (S19). Any other blocking prompt — including the outside-worktree
 * confirmation and the foreign clone subagent authorization — is reported to the orchestrator as `espera decisión:
 * sí` and never answered by the monitor on its own; the orchestrator decides, and a key is pressed only when its reply
 * names an alternative.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"
import { parseMonitorArgument } from "./lib/command.ts"
import {
	DECISION_RUBRIC,
	NoticeDecisionValidationError,
	resolveNoticeDecision,
	RESOLVE_NOTICE_TOOL,
} from "./lib/decision.ts"
import {
	DELEGATION_MESSAGE_TYPE,
	delegationGuardDecision,
	isDelegationLaunchEvent,
	observeToolEvent,
	resolveOrchestratorMode,
	type DelegationObservation,
} from "./lib/delegation-guard.ts"
import { readIntervalMs, type MonitorEnv } from "./lib/env.ts"
import { defaultExec, type Exec } from "./lib/exec.ts"
import {
	createHerdrActivityTracker,
	HERDR_TURN_END_TIMEOUT_ENV,
	HERDR_TURN_END_TIMEOUT_MS,
	readHerdrSessions,
} from "./lib/herdr-socket.ts"
import {
	createMonitor,
	degradedLine,
	errorCause,
	firstLine,
	type MonitorContext,
	type MonitorTimers,
} from "./lib/monitor.ts"
import {
	collectNoticeEvidence,
	createGitEvidenceCache,
	deliverNoticeRecords,
	formatDeadLetterEscalation,
	formatNoticeReminder,
	heartbeatSessionLease,
	isBlockingNotice,
	isLeaseLive,
	issueNumberOf,
	NOTICE_GIT_CACHE_TTL_ENV,
	NOTICE_GIT_CACHE_TTL_MS,
	NOTICE_LEASE_TTL_ENV,
	NOTICE_LEASE_TTL_MS,
	NOTICE_MESSAGE_TYPE,
	noticesFor,
	pruneExpiredSessionLeases,
	readNoticeMaxRetries,
	readNoticeRecords,
	readSessionLeases,
	resolveNoticeRoot,
	syncNoticeRecords,
	type IdleNoticeRecord,
	type NoticeCandidate,
} from "./lib/idle-notice.ts"
import { resolvePromptTransport, selectAlternative } from "./lib/prompt-keys.ts"
import {
	alternativesText,
	announcementOf,
	clearPromptAnnouncement,
	formatPromptMessage,
	highRiskItem,
	humanOnlyReason,
	matchAlternative,
	orchestratorReplyText,
	parsePromptAnnouncements,
	pendingMarkLine,
	PROMPT_ANNOUNCEMENT_MAX_AGE_MS,
	PROMPT_MESSAGE_TYPE,
	promptRecordsFor,
	resolvePromptWatchRoot,
	writePromptAnnouncement,
	type PromptAnnouncement,
} from "./lib/prompt-watch.ts"
import { monitorRegistry, type MonitorRegistry } from "./lib/registry.ts"
import {
	delegationIndex,
	delegationOf,
	formatProgressMessage,
	formatSessionReport,
	progressRecordOf,
	progressStateOf,
	PROGRESS_MESSAGE_TYPE,
	pruneProgressRecords,
	publishProgressRecord,
	readProgressRecords,
	readProgressRepeatMs,
	recordsFor,
	resolveProgressRoot,
	SESSION_REPORT_HEADER,
	SESSION_REPORT_MESSAGE_TYPE,
	type Delegation,
} from "./lib/session-progress.ts"
import {
	applyHerdrSessions,
	createSessionStateReader,
	liveSessionIds,
	readOpenSessionPrompt,
	SESSION_STATE_INTERVAL_MS,
	SESSION_STATE_STALL_ENV,
	SESSION_STATE_STALL_MS,
	type SessionState,
	type SessionStateScan,
} from "./lib/session-state.ts"
import {
	presenceSessionHash,
	readLivePresence,
	readSessionScanCacheTtlMs,
	resolvePresenceRoot,
	resolveSessionsRoot,
} from "./lib/sessions.ts"
import {
	readSubagentTasks,
	resolveSubagentTasksRoot,
	SUBAGENT_STALL_ENV,
	SUBAGENT_STALL_MS,
	watchSubagentTasks,
	type SubagentTask,
} from "./lib/subagent-tasks.ts"
import {
	filterTasksForWorkspace,
	registerWorkspaceSessionStart,
	workspaceSessionFilterIds,
	workspaceSessionScope,
} from "./lib/workspace.ts"

export const COMMAND = "session-monitor"
export const INTERVAL_ENV = "GS_MONITOR_SESSIONS_INTERVAL_MS"

/** S8: how often a delegated session refreshes and re-injects its progress heartbeat while it works. */
export const HEARTBEAT_INTERVAL_ENV = "GS_MONITOR_HEARTBEAT_MS"
export const HEARTBEAT_INTERVAL_MS = 2 * 60_000

/** Subagent task statuses that mean the delegated work ended (final heartbeat). */
const FINISHED_TASK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "timed_out"])

/** The persona whose session orchestrates the team: the reports of the other personas of its project go to it. */
export const ORCHESTRATOR_PERSONA = "orquestador"

/**
 * The recipient of a session that no subagent delegation names: the orchestrating persona session of the same
 * project folder, the most recently active one when several exist. Sessions opened from a terminal tab are never
 * subagent children, so this is their route to the orchestrator; the orchestrator's own session reports to nobody.
 */
/**
 * The recipient of a session that no subagent delegation names: the most recently active live session carrying the
 * orchestrating persona. Sessions opened from a terminal tab (gs-tab) are never subagent children, so this is their
 * route to the orchestrator, whichever checkout they run in; the orchestrator's own session reports to nobody. When
 * `live` is given, only sessions whose liveness lease is unexpired are eligible (R3-6/R4-route), so a report is never
 * routed to a closed session.
 */
export function orchestratorOf(
	sessions: SessionState[],
	session: SessionState,
	live?: ReadonlySet<string>,
): string | undefined {
	if (session.persona === ORCHESTRATOR_PERSONA) return undefined
	let chosen: SessionState | undefined
	for (const candidate of sessions) {
		if (candidate.persona !== ORCHESTRATOR_PERSONA) continue
		if (candidate.sessionId === session.sessionId) continue
		if (live !== undefined && !live.has(candidate.sessionId)) continue
		// Session ids order by creation time: the newest live orchestrator session is the one the human opened last.
		if (chosen === undefined || candidate.sessionId > chosen.sessionId) chosen = candidate
	}
	return chosen?.sessionId
}

/** The sessions whose liveness lease is still live, plus this process's own session, used for routing (S15, R4-route). */
function liveRoutingIds(
	sessions: readonly SessionState[],
	own: string | undefined,
	nowMs: number,
	noticeRoot: string,
): Set<string> {
	const leases = readSessionLeases(noticeRoot)
	const live = new Set<string>()
	for (const session of sessions) {
		if (isLeaseLive(leases.get(session.sessionId), nowMs)) live.add(session.sessionId)
	}
	if (own !== undefined) live.add(own)
	return live
}

/** Whether a session has any orchestrator persona candidate at all, live or not, so a missing route can degrade visibly. */
function hasOrchestratorCandidate(sessions: readonly SessionState[], session: SessionState): boolean {
	return sessions.some(
		(candidate) =>
			candidate.persona === ORCHESTRATOR_PERSONA && candidate.sessionId !== session.sessionId,
	)
}

/** The visible degradation line when a session has orchestrator candidates but none of them is live. */
function noLiveOrchestratorLine(session: SessionState): string {
	return degradedLine(COMMAND, `sin sesión orquestadora viva para ${session.persona} (${session.sessionId})`)
}

export interface SessionMonitorDeps {
	env?: MonitorEnv
	exec?: Exec
	timers?: MonitorTimers
	now?: () => number
	/** The pause between two reads of the prompt screen; tests inject a no-op. */
	sleep?: (ms: number) => Promise<void>
	/** The registry `/gs-monitor` drives; defaults to the process-wide one. */
	registry?: MonitorRegistry
}

interface PromptEvent {
	kind?: string
	title?: string
}

interface SessionContext {
	cwd?: string
	ui?: { notify?: (message: string, level?: string) => void }
	sessionManager?: {
		getSessionDir?(): string
		getSessionId?(): string
		getSessionFile?(): string | undefined
	}
}

/** One injected message: the shape `pi.sendMessage` accepts. */
interface DeliveredMessage {
	customType: string
	content: string
	display: boolean
	details?: unknown
}

export function sessionMonitor(pi: ExtensionAPI, deps: SessionMonitorDeps = {}): void {
	const env = deps.env ?? process.env
	const exec = deps.exec ?? defaultExec
	const now = deps.now ?? (() => Date.now())
	const sleep = deps.sleep ?? defaultSleep
	const intervalMs = readIntervalMs(env, INTERVAL_ENV, SESSION_STATE_INTERVAL_MS)
	const thresholdMs = readIntervalMs(env, SESSION_STATE_STALL_ENV, SESSION_STATE_STALL_MS)
	const subagentThresholdMs = readIntervalMs(env, SUBAGENT_STALL_ENV, SUBAGENT_STALL_MS)
	const heartbeatMs = readIntervalMs(env, HEARTBEAT_INTERVAL_ENV, HEARTBEAT_INTERVAL_MS)
	const noticeMaxRetries = readNoticeMaxRetries(env)
	const registry = deps.registry ?? monitorRegistry
	registerWorkspaceSessionStart(pi, env)
	const sessionsRoot = resolveSessionsRoot({ env, homeDir: env.HOME })
	const presenceRoot = resolvePresenceRoot({ env, homeDir: env.HOME, sessionsRoot })
	const promptRoot = resolvePromptWatchRoot({ env, sessionsRoot })
	const progressRoot = resolveProgressRoot({ env, sessionsRoot })
	const noticeRoot = resolveNoticeRoot({ env, sessionsRoot })
	const tasksRoot = resolveSubagentTasksRoot({ env, homeDir: env.HOME })
	const leaseTtlMs = readIntervalMs(env, NOTICE_LEASE_TTL_ENV, NOTICE_LEASE_TTL_MS)
	// S20: git evidence cache lives in this process's memory only, keyed by session and worktree.
	const gitEvidenceCache = createGitEvidenceCache(readIntervalMs(env, NOTICE_GIT_CACHE_TTL_ENV, NOTICE_GIT_CACHE_TTL_MS))
	/** Last activity observed per session, so lease heartbeats renew only on a real heartbeat/change (S15). */
	const observedActivity = new Map<string, number>()
	// One reader per activation: a session file is parsed again only when it changed, and the whole scan is reused
	// inside the short scan-cache TTL (GS_MONITOR_SESSION_SCAN_TTL_MS) unless the store directory mtime changes.
	const reader = createSessionStateReader({ scanCacheTtlMs: readSessionScanCacheTtlMs(env), now })
	const herdrActivity = createHerdrActivityTracker()
	/** The prompt of this session that is open right now, announced once (S15). */
	let pending: PromptAnnouncement | undefined
	/** One-shot deliveries of this activation: each state change and prompt announcement travels exactly once (S15/S22). */
	const delivered = new Set<string>()
	/** Real Pi tool events of the current turn that count as delegable work (full-delegation guard, S1-S5). */
	const delegableObservations: DelegationObservation[] = []
	/** Whether the current turn launched `subagent_run`/`subagent_continue` (full-delegation guard, S2). */
	let delegatedInTurn = false
	/** S9: the last periodic `[session-monitor]` list and when it was delivered, so it refreshes every N minutes. */
	let lastSessionReport: { text: string; atMs: number } | undefined
	const progressRepeatMs = readProgressRepeatMs(env)

	const monitor = createMonitor<MonitorContext>({
		key: COMMAND,
		intervalMs,
		timers: deps.timers,
		// S21: nothing to say paints nothing — no invented line, no raw report.
		emptyMode: "clear",
		refresh: async (ctx) => {
			const lines: string[] = []
			const nowMs = now()
			const own = ownSessionId(ctx as SessionContext)
			const scope = workspaceSessionScope({ env, sessionsRoot })
			for (const failure of scope.failures) lines.push(degradedLine(COMMAND, `${failure.scope}: ${failure.cause}`))
			const herdr = await readHerdrSessions({ env, exec, cwd: ctx.cwd })
			let scan
			try {
				scan = reader.scan(sessionsRoot, {
					nowMs,
					thresholdMs,
					sessionIds: workspaceSessionFilterIds(scope, own),
				})
			} catch (error) {
				return [degradedLine(COMMAND, errorCause(error))]
			}
			const applied = applyHerdrSessions({ herdr, storeScan: scan, nowMs, thresholdMs, activity: herdrActivity })
			scan = applied.scan
			if (applied.failure !== undefined) lines.push(degradedLine(COMMAND, `${applied.failure.scope}: ${applied.failure.cause}`))

			// The orchestrator of each delegated session, so the report can be addressed (S22).
			let tasks: SubagentTask[] = []
			let delegations: Map<string, Delegation>
			try {
				tasks = filterTasksForWorkspace(readSubagentTasks(tasksRoot), scope, own)
				delegations = delegationIndex(tasks)
			} catch (error) {
				// A store that was never created only means no session was delegated; anything else is reported.
				delegations = new Map()
				if (!isMissing(error)) lines.push(degradedLine(COMMAND, errorCause(error)))
			}

			// Every open blocking prompt, announced by its own session, makes that session wait for a decision.
			const openPrompts = new Set<string>()
			try {
				for (const announcement of parsePromptAnnouncements(promptRoot).announcements) {
					if (nowMs - announcement.announcedAtMs < PROMPT_ANNOUNCEMENT_MAX_AGE_MS) openPrompts.add(announcement.sessionId)
				}
			} catch {
				// An unreadable prompt store degrades through the delivery path; it never stops the progress report.
			}

			const routingLive = liveRoutingIds(scan.sessions, own, nowMs, noticeRoot)
			const liveIds = liveSessionIds(scan.sessions)
			try {
				pruneProgressRecords(progressRoot, liveIds)
			} catch (error) {
				lines.push(degradedLine(COMMAND, errorCause(error)))
			}
			try {
				for (const session of scan.sessions) {
					// A closed/relaunched session in a worktree that already has a newer live session is a ghost.
					if (!liveIds.has(session.sessionId)) continue
					const delegation = delegationOf(session, delegations)
					let orchestratorSessionId = delegation?.orchestratorSessionId
					if (orchestratorSessionId === undefined) {
						orchestratorSessionId = orchestratorOf(scan.sessions, session, routingLive)
						if (
							orchestratorSessionId === undefined &&
							session.persona !== ORCHESTRATOR_PERSONA &&
							hasOrchestratorCandidate(scan.sessions, session)
						) {
							lines.push(noLiveOrchestratorLine(session))
						}
					}
					if (orchestratorSessionId === undefined) continue
					const recipient: Delegation = delegation === undefined ? { orchestratorSessionId } : { ...delegation, orchestratorSessionId }
					const evidence = await collectNoticeEvidence(session, exec, gitEvidenceCache, nowMs)
					const state = progressStateOf(session, recipient, {
						openPrompt: openPrompts.has(session.sessionId),
						...(evidence.branch === undefined ? {} : { branch: evidence.branch }),
					})
					publishProgressRecord(progressRoot, progressRecordOf(state, recipient, nowMs), { repeatMs: progressRepeatMs })
				}
			} catch (error) {
				lines.push(degradedLine(COMMAND, errorCause(error)))
			}
			await syncNotices(scan, delegations, tasks, nowMs, lines, own)

			for (const failure of scan.failures) lines.push(`${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`)

			if (own !== undefined) {
				try {
					lines.push(...deliverToOrchestrator(own))
				} catch (error) {
					lines.push(degradedLine(COMMAND, errorCause(error)))
				}
			}

			// While this session's prompt is open its own status line carries the mark; nothing else is painted.
			return pending === undefined ? lines : [pendingMarkLine(pending, COMMAND), ...lines]
		},
	})

	/**
	 * Resolves the delegation guard for the real tool observations of one turn. A read failure of the mode or of
	 * the subagent task store returns its degradation line and no entry, so the turn closes (S6).
	 */
	async function delegationGuardForTurn(
		observations: readonly DelegationObservation[],
		ctx: SessionContext,
		own: string,
		delegatedInTurn: boolean,
	): Promise<{ entry?: DeliveredMessage & { type: "custom_message" }; block?: boolean; failure?: string }> {
		if (observations.length === 0) return {}
		// Only an orchestrating session is guarded; a subagent child doing its own work is normal.
		if (env.GENTLE_PI_AGENTS_CHILD === "1") return {}
		if (delegatedInTurn) return {}
		const mode = resolveOrchestratorMode({
			env,
			cwd: ctx.cwd,
			homeDir: env.HOME,
			sessionId: own,
			sessionFile: ctx.sessionManager?.getSessionFile?.(),
		})
		if (!mode.available) return { failure: degradedLine(COMMAND, `modo del perfil: ${mode.cause}`) }
		if (mode.mode !== "full-delegation") return {}
		let tasks: SubagentTask[] = []
		try {
			tasks = readSubagentTasks(tasksRoot).filter((task) => task.parentSessionId === own)
		} catch (error) {
			if (!isMissing(error)) return { failure: degradedLine(COMMAND, `store de subagentes: ${errorCause(error)}`) }
		}
		const decision = delegationGuardDecision({
			observations,
			mode,
			tasks,
			delegatedInTurn,
			nowMs: now(),
			thresholdMs: subagentThresholdMs,
			command: COMMAND,
		})
		if (decision === undefined) return {}
		return {
			entry: {
				type: "custom_message",
				customType: DELEGATION_MESSAGE_TYPE,
				content: decision.content,
				display: false,
				details: decision.details,
			},
			block: decision.block,
		}
	}

	/** Renews the lease heartbeats this monitor owns, those of presence-live sessions and those still unexpired (S15). */
	function touchObservedLeases(scan: SessionStateScan, own: string | undefined, nowMs: number, lines: string[]): void {
		try {
			const presence = presenceRoot === undefined ? undefined : readLivePresence(presenceRoot, { nowMs })
			const observedIds = new Set(scan.sessions.map((session) => session.sessionId))
			if (own !== undefined) observedIds.add(own)
			pruneExpiredSessionLeases(noticeRoot, observedIds, nowMs)
			const leases = readSessionLeases(noticeRoot)
			for (const session of scan.sessions) {
				const id = session.sessionId
				const lease = leases.get(id)
				const previous = observedActivity.get(id)
				const activityChanged = previous !== undefined && previous !== session.lastActivityMs
				const stuck = session.phase === "idle" || session.phase === "stalled"
				// S1: a session blocked on an open question also needs a notice, so a live lease keeps its heartbeat while
				// it waits for the answer; a session waiting for input keeps its lease alive too.
				const blocked = session.phase === "pending" || session.phase === "defect"
				const waitingInput = session.phase === "waiting"
				const needsNotice = stuck || blocked || waitingInput
				const fresh = nowMs - session.lastActivityMs <= leaseTtlMs
				const presenceLive = presence?.sessionHashes.has(presenceSessionHash(id)) === true
				// With Gentle Shell's presence store available, a fresh presence heartbeat is real process liveness and
				// keeps the lease alive even when it had expired while the session was quiet; a session absent from
				// presence is a ghost and never gets its lease revived. Without presence, a still-unexpired lease is
				// renewed while the session stays observed, so a quiet session survives the stall threshold. An expired
				// lease is never revived by observation alone (R1-002/R3-002): only its own monitor, a real activity change,
				// presence liveness, or a first-time lease for a session that is fresh or needs a notice (stuck or blocked
				// on an open question, S1) renews it.
				const shouldHeartbeat =
					id === own ||
					activityChanged ||
					(presence !== undefined
						? presenceLive || (lease === undefined && fresh)
						: isLeaseLive(lease, nowMs) || (lease === undefined && (needsNotice || fresh)))
				if (shouldHeartbeat) {
					heartbeatSessionLease(noticeRoot, id, nowMs, leaseTtlMs)
					observedActivity.set(id, session.lastActivityMs)
				} else if (previous === undefined) {
					observedActivity.set(id, session.lastActivityMs)
				}
			}
			if (own !== undefined && !scan.sessions.some((session) => session.sessionId === own)) {
				heartbeatSessionLease(noticeRoot, own, nowMs, leaseTtlMs)
			}
		} catch (error) {
			lines.push(degradedLine(COMMAND, errorCause(error)))
		}
	}

	/** Keeps one pending notice per live stuck session and clears every resolved, replaced or ghost record. */
	async function syncNotices(
		scan: SessionStateScan,
		delegations: Map<string, Delegation>,
		tasks: readonly SubagentTask[],
		nowMs: number,
		lines: string[],
		own?: string,
	): Promise<void> {
		touchObservedLeases(scan, own, nowMs, lines)
		const routingLive = liveRoutingIds(scan.sessions, own, nowMs, noticeRoot)
		// S1: an open blocking prompt makes its session blocked even when the session file kept no ask call open.
		const openPrompts = new Map<string, PromptAnnouncement>()
		try {
			for (const announcement of parsePromptAnnouncements(promptRoot).announcements) {
				if (nowMs - announcement.announcedAtMs < PROMPT_ANNOUNCEMENT_MAX_AGE_MS) openPrompts.set(announcement.sessionId, announcement)
			}
		} catch {
			// An unreadable prompt store degrades through the delivery path; it never stops the notice reconciliation.
		}
		const candidates: NoticeCandidate[] = []
		const heartbeatBucket = Math.floor(nowMs / heartbeatMs) * heartbeatMs
		for (const session of scan.sessions) {
			const promptAnnouncement = openPrompts.get(session.sessionId)
			const blocked = session.phase === "pending" || session.phase === "defect" || promptAnnouncement !== undefined
			const stuck = session.phase === "idle" || session.phase === "stalled"
			const delegation = delegationOf(session, delegations)
			let orchestratorSessionId = delegation?.orchestratorSessionId
			if (orchestratorSessionId === undefined) {
				orchestratorSessionId = orchestratorOf(scan.sessions, session, routingLive)
				if (
					orchestratorSessionId === undefined &&
					session.persona !== ORCHESTRATOR_PERSONA &&
					hasOrchestratorCandidate(scan.sessions, session)
				) {
					lines.push(noLiveOrchestratorLine(session))
				}
			}
			if (orchestratorSessionId === undefined) continue
			if (blocked) {
				const candidate: NoticeCandidate = { session, orchestratorSessionId, kind: "question" }
				const question = questionOf(session, promptAnnouncement)
				if (question !== undefined) candidate.question = question
				const alternatives = alternativesOf(session, promptAnnouncement)
				if (alternatives.length > 0) candidate.alternatives = alternatives
				candidates.push(candidate)
				continue
			}
			// S8: a session working on a delegated or orchestrated task reports a progress heartbeat every N minutes;
			// when the delegated task finished, that heartbeat is final and becomes a blocking obligation.
			const taskFinished = delegation?.task !== undefined && FINISHED_TASK_STATUSES.has(delegation.task.status)
			const waitingInput = session.phase === "waiting"
			// S1-S3/S7: a live session that ended its turn with assistant text and no open call is waiting for input;
			// its notice carries that final text and takes precedence over the periodic heartbeat. A finished delegated
			// task keeps its final blocking heartbeat (S8) and preserves the final assistant text as replyText.
			if (waitingInput && !taskFinished && session.lastTurnText !== undefined && session.turnUsedOrchestratorSend !== true) {
				const waitingNotice: NoticeCandidate = {
					session,
					orchestratorSessionId,
					kind: "reply",
					replyText: session.lastTurnText,
				}
				if (session.lastAssistantEntryKey !== undefined) waitingNotice.replyKey = session.lastAssistantEntryKey
				candidates.push(waitingNotice)
				continue
			}
			if (stuck && !waitingInput) {
				// S6: an idle session that ended its turn without orchestrator_send_message carries its last reply.
				if (session.phase === "idle" && session.lastTurnText !== undefined && session.turnUsedOrchestratorSend !== true) {
					const reply: NoticeCandidate = { session, orchestratorSessionId, kind: "reply", replyText: session.lastTurnText }
					if (session.lastAssistantEntryKey !== undefined) reply.replyKey = session.lastAssistantEntryKey
					candidates.push(reply)
					continue
				}
				const subdivide = subdivideRuleApplies(session, tasks, nowMs, subagentThresholdMs)
				candidates.push(subdivide ? { session, orchestratorSessionId, subdivide: true } : { session, orchestratorSessionId })
				continue
			}
			const heartbeat: NoticeCandidate = {
				session,
				orchestratorSessionId,
				kind: "heartbeat",
				heartbeatAtMs: heartbeatBucket,
			}
			if (waitingInput && session.lastTurnText !== undefined) heartbeat.replyText = session.lastTurnText
			if (taskFinished) heartbeat.finished = true
			candidates.push(heartbeat)
		}
		try {
			const synced = await syncNoticeRecords(noticeRoot, candidates, scan.sessions, nowMs, (session) =>
				collectNoticeEvidence(session, exec, gitEvidenceCache, nowMs),
			)
			for (const failure of synced.failures) lines.push(`${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`)
		} catch (error) {
			lines.push(degradedLine(COMMAND, errorCause(error)))
		}
	}

	/**
	 * Reconciles the notice store with the current session store before re-injecting, so a notice that resolved on
	 * the session side is not repeated one extra turn. A scan failure is thrown so the caller reports the single
	 * "no disponible" line and lets the turn close (S3); a sync failure is returned as a degradation line.
	 */
	async function refreshNoticesForTurn(own: string | undefined, cwd?: string): Promise<string[]> {
		const lines: string[] = []
		const nowMs = now()
		const scope = workspaceSessionScope({ env, sessionsRoot })
		for (const failure of scope.failures) lines.push(degradedLine(COMMAND, `${failure.scope}: ${failure.cause}`))
		const herdr = await readHerdrSessions({
			env,
			exec,
			cwd,
			timeoutMs: readIntervalMs(env, HERDR_TURN_END_TIMEOUT_ENV, HERDR_TURN_END_TIMEOUT_MS),
		})
		const storeScan = reader.scan(sessionsRoot, {
			nowMs,
			thresholdMs,
			sessionIds: workspaceSessionFilterIds(scope, own),
		})
		const applied = applyHerdrSessions({ herdr, storeScan, nowMs, thresholdMs, activity: herdrActivity })
		if (applied.failure !== undefined) lines.push(degradedLine(COMMAND, `${applied.failure.scope}: ${applied.failure.cause}`))
		const scan = applied.scan
		let tasks: SubagentTask[] = []
		let delegations: Map<string, Delegation>
		try {
			tasks = filterTasksForWorkspace(readSubagentTasks(tasksRoot), scope, own)
			delegations = delegationIndex(tasks)
		} catch (error) {
			delegations = new Map()
			if (!isMissing(error)) lines.push(degradedLine(COMMAND, errorCause(error)))
		}
		await syncNotices(scan, delegations, tasks, nowMs, lines, own)
		return lines
	}

	/**
	 * Records one delivery round and escalates any notice that exceeded its retry cap to the human (S19).
	 * S8: a working progress heartbeat is informational: it is carried into the reminder without spending attempts
	 * (and never dead-letters); a finished heartbeat is a blocking obligation like any other notice.
	 */
	function deliverPendingNotices(notices: IdleNoticeRecord[], ctx: SessionContext): IdleNoticeRecord[] {
		const blocking = notices.filter((notice) => isBlockingNotice(notice))
		const carried = notices.filter((notice) => !isBlockingNotice(notice))
		if (blocking.length === 0) return carried
		const outcome = deliverNoticeRecords(noticeRoot, blocking, now(), noticeMaxRetries)
		for (const failure of outcome.failures) {
			notify(ctx, degradedLine(COMMAND, `${failure.scope}: ${failure.cause}`), "warning")
		}
		for (const record of outcome.deadLettered) {
			notify(ctx, formatDeadLetterEscalation(record, COMMAND), "warning")
		}
		return [...outcome.delivered, ...carried]
	}

	/** The pending notices addressed to this session, with the degradation lines of unreadable records. */
	function pendingNoticesFor(own: string): { notices: IdleNoticeRecord[]; failures: string[] } {
		const scan = readNoticeRecords(noticeRoot)
		return {
			notices: noticesFor(scan, own),
			failures: scan.failures.map((failure) => `${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`),
		}
	}

	/**
	 * Delivers into *this* session the reports and prompt announcements addressed to it, once per state change.
	 * This is the delivery half of S22: the recipient's own extension injects the message, the same way Gentle Shell
	 * delivers an inter-session notification (`extensions/gentle-agents.ts:1102,1827`).
	 */
	function deliverToOrchestrator(own: string): string[] {
		const lines: string[] = []
		const nowMs = now()

		let reports
		try {
			reports = readProgressRecords(progressRoot)
		} catch (error) {
			return [degradedLine(COMMAND, errorCause(error))]
		}
		for (const failure of reports.failures) lines.push(`${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`)
		const ownRecords = recordsFor(reports, own, nowMs)
		for (const record of ownRecords) {
			const key = `progress:${record.sessionId}:${record.signature}`
			if (delivered.has(key)) continue
			const failure = send({
				customType: PROGRESS_MESSAGE_TYPE,
				content: formatProgressMessage(record, COMMAND),
				display: false,
				details: { gsMonitor: { sessionId: record.sessionId, orchestratorSessionId: own, signature: record.signature } },
			})
			if (failure !== undefined) {
				lines.push(degradedLine(COMMAND, failure))
				continue
			}
			delivered.add(key)
		}
		// S9: the periodic state report is one `[session-monitor]` message listing every session of the orchestrator
		// with its structured fields, refreshed every repeat interval even when nothing changed.
		if (ownRecords.length > 0) {
			const text = formatSessionReport(ownRecords, COMMAND)
			const due = lastSessionReport === undefined || text !== lastSessionReport.text || nowMs - lastSessionReport.atMs >= progressRepeatMs
			if (due) {
				const failure = send({
					customType: SESSION_REPORT_MESSAGE_TYPE,
					content: `${SESSION_REPORT_HEADER}\n\n${text}`,
					display: false,
					details: { gsMonitor: { orchestratorSessionId: own, sessions: ownRecords.map((record) => record.sessionId) } },
				})
				if (failure !== undefined) lines.push(degradedLine(COMMAND, failure))
				else lastSessionReport = { text, atMs: nowMs }
			}
		}

		let announcements
		try {
			announcements = parsePromptAnnouncements(promptRoot)
		} catch (error) {
			return [...lines, degradedLine(COMMAND, errorCause(error))]
		}
		for (const failure of announcements.failures) lines.push(`${COMMAND} · no disponible: ${failure.scope}: ${failure.cause}`)
		for (const announcement of promptRecordsFor(announcements, own, nowMs)) {
			const key = `prompt:${announcement.sessionId}:${announcement.announcedAtMs}`
			if (delivered.has(key)) continue
			const failure = send({
				customType: PROMPT_MESSAGE_TYPE,
				content: formatPromptMessage(announcement, COMMAND),
				display: false,
				details: { gsMonitor: { sessionId: announcement.sessionId, orchestratorSessionId: own } },
			})
			if (failure !== undefined) {
				lines.push(degradedLine(COMMAND, failure))
				continue
			}
			delivered.add(key)
		}
		return lines
	}

	/** Injects one message into this session, and answers the cause instead of throwing when it cannot. */
	function send(message: DeliveredMessage): string | undefined {
		try {
			pi.sendMessage(message, { deliverAs: "steer" })
			return undefined
		} catch (error) {
			return errorCause(error)
		}
	}

	function ownSessionId(ctx: SessionContext): string | undefined {
		const id = ctx.sessionManager?.getSessionId?.()
		return id === undefined || id.length === 0 ? undefined : id
	}

	/** The delegation of one session, so its prompt announcement reaches its orchestrator. */
	function delegationOfSession(ctx: SessionContext): Delegation | undefined {
		try {
			const scope = workspaceSessionScope({ env, sessionsRoot })
			const id = ownSessionId(ctx)
			const index = delegationIndex(filterTasksForWorkspace(readSubagentTasks(tasksRoot), scope, id))
			const file = ctx.sessionManager?.getSessionFile?.()
			if (file !== undefined && file.length > 0) {
				const byFile = index.get(file)
				if (byFile !== undefined) return byFile
			}
			return id === undefined ? undefined : index.get(id)
		} catch {
			// Without the task store there is no recipient: the prompt is still marked and can still be answered.
			return undefined
		}
	}

	// S5-S7: the orchestrator records its decision with a tool; a valid call closes the pending notice as `resolved`.
	// Validation happens before any write, so a rejected call leaves the notice and its counters untouched (S6).
	if (typeof pi.registerTool === "function") {
		pi.registerTool({
			name: RESOLVE_NOTICE_TOOL,
			label: "Resolver aviso pendiente",
			description:
				"Registra la decisión del orquestador sobre un aviso PENDIENTE del monitor y lo cierra como resolved. " +
				"Guarda sesión, aviso, acción elegida, motivo (nombrando el paso de la rúbrica S12 que aplicó), siguiente paso, " +
				"evidencia observada de lo que ya se ejecutó y marca de tiempo. Para una decisión humana usa type \"escalate\" " +
				"con la pregunta y las alternativas tal como llegaron. Rechaza con error de validación un motivo vacío, un aviso " +
				"desconocido o una acción sin evidencia. Rúbrica de mejor continuación, en orden: " +
				DECISION_RUBRIC.join("; ") +
				".",
			promptSnippet: "resolveNotice: registra la decisión que cierra un aviso pendiente de sesión inactiva o bloqueada",
			promptGuidelines: [
				"Llamá resolveNotice solo después de ejecutar la acción elegida o de escalar al humano; incluí la evidencia exacta de la llamada hecha.",
				"El motivo debe nombrar el paso de la rúbrica S12 que aplicó (1 escalar, 2 responder alternativa, 3 relanzar con gs-tab, 4 cerrar tab y devolver unidad, 5 escalar).",
				"Para escalar al humano usá type: \"escalate\" con question y alternatives tal como llegaron.",
			],
			parameters: {
				type: "object",
				additionalProperties: false,
				required: ["sessionId", "reason", "evidence"],
				properties: {
					sessionId: { type: "string", description: "Id de la sesión cuyo aviso pendiente se resuelve." },
					type: {
						type: "string",
						enum: ["action", "escalate"],
						description: "Tipo de decisión: action (acción ejecutada) o escalate (decisión humana).",
					},
					action: {
						type: "string",
						description:
							"Acción elegida y ya ejecutada: gs-tab <persona>, herdr tab close <tab>, subagent_send_message, orchestrator_send_message, escalate u otra.",
					},
					reason: {
						type: "string",
						description: "Motivo de por qué es la mejor continuación; nombra el paso de la rúbrica S12 que aplicó.",
					},
					nextStep: { type: "string", description: "Siguiente paso concreto." },
					evidence: {
						type: "string",
						description: "Evidencia observada de la llamada ya ejecutada (por ejemplo, gs-tab polar desde <worktree>).",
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
				const own = ownSessionId((toolCtx ?? {}) as SessionContext)
				let outcome
				try {
					outcome = resolveNoticeDecision(noticeRoot, rawParams, {
						nowMs: now(),
						orchestratorSessionId: own,
						env,
					})
				} catch (error) {
					if (error instanceof NoticeDecisionValidationError) throw error
					throw new Error(`${COMMAND} · no disponible: ${RESOLVE_NOTICE_TOOL}: ${errorCause(error)}`)
				}
				const decision = outcome.decision
				return {
					content: [
						{
							type: "text" as const,
							text: `${RESOLVE_NOTICE_TOOL} · aviso de ${outcome.record.persona} (${outcome.record.sessionId}) resuelto como ${String(decision.type)} · acción: ${String(decision.action)}`,
						},
					],
					details: { gsMonitor: { resolvedNotice: outcome.record.sessionId, decision } },
				}
			},
		})
	}

	// One code path per monitor: `/session-monitor` and `/gs-monitor` drive this same pair.
	registry.register({ name: COMMAND, start: (ctx) => monitor.start(ctx), stop: () => monitor.stop() })

	/**
	 * The recipient of a prompt announcement: the delegated orchestrator, or the orchestrating session of this
	 * session's project when no subagent delegation names one (a session opened from a tab).
	 */
	function orchestratorFor(ctx: SessionContext, ownId: string | undefined): string | undefined {
		const delegation = delegationOfSession(ctx)
		if (delegation !== undefined) return delegation.orchestratorSessionId
		if (ownId === undefined) return undefined
		try {
			const nowMs = now()
			const scope = workspaceSessionScope({ env, sessionsRoot })
			const scan = reader.scan(sessionsRoot, {
				nowMs,
				thresholdMs,
				sessionIds: workspaceSessionFilterIds(scope, ownId),
			})
			const self = scan.sessions.find((session) => session.sessionId === ownId)
			if (self === undefined) return undefined
			return orchestratorOf(scan.sessions, self, liveRoutingIds(scan.sessions, ownId, nowMs, noticeRoot))
		} catch {
			return undefined
		}
	}

	pi.on("ui_prompt_start", async (event: PromptEvent, ctx: SessionContext) => {
		try {
			// The prompt watch is part of the activation: `/session-monitor off` announces nothing and presses nothing.
			if (!monitor.isActive()) return
			const sessionId = ownSessionId(ctx)
			// Pi coalesces nested prompts into one span, so a second start is the same prompt: announce it once.
			if (pending !== undefined && pending.sessionId === sessionId) return
			const open = readOpenSessionPrompt(ctx.sessionManager?.getSessionFile?.())
			// S19: an unreadable session file costs the alternatives, never the announcement, the mark or the session.
			if (open.cause !== undefined) notify(ctx, degradedLine(COMMAND, open.cause), "warning")
			const announcement = announcementOf({
				sessionId: sessionId ?? open.prompt?.sessionId ?? "sesión sin id",
				persona: open.prompt?.persona,
				kind: typeof event.kind === "string" ? event.kind : "prompt",
				title: typeof event.title === "string" ? event.title : "",
				openTool: open.prompt?.openTool,
				openAsk: open.prompt?.openAsk,
				orchestratorSessionId: orchestratorFor(ctx, sessionId),
				nowMs: now(),
			})
			pending = announcement
			try {
				writePromptAnnouncement(promptRoot, announcement)
			} catch (error) {
				notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
			}
			await monitor.renderNow()
		} catch (error) {
			notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
		}
	})

	pi.on("ui_prompt_end", async (_event: PromptEvent, ctx: SessionContext) => {
		try {
			if (pending === undefined) return
			const sessionId = pending.sessionId
			pending = undefined
			try {
				clearPromptAnnouncement(promptRoot, sessionId)
			} catch (error) {
				notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
			}
			await monitor.renderNow()
		} catch (error) {
			notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
		}
	})

	// Wardog: at the start of every orchestrator turn, re-inject every pending notice as an obligation. Deterministic
	// and idempotent: the same stored notices produce the same reminder, and no notice means no injection.
	pi.on("before_agent_start", async (_event: unknown, ctx: SessionContext) => {
		try {
			if (!monitor.isActive()) return undefined
			const own = ownSessionId(ctx)
			if (own === undefined) return undefined
			for (const line of await refreshNoticesForTurn(own, ctx.cwd)) notify(ctx, line, "warning")
			const pendingRead = pendingNoticesFor(own)
			for (const line of pendingRead.failures) notify(ctx, line, "warning")
			const notices = deliverPendingNotices(pendingRead.notices, ctx)
			if (notices.length === 0) return undefined
			return {
				message: {
					customType: NOTICE_MESSAGE_TYPE,
					content: formatNoticeReminder(notices, COMMAND),
					display: false,
					details: { gsMonitor: { pendingNotices: notices.map((notice) => notice.sessionId), orchestratorSessionId: own } },
				},
			}
		} catch (error) {
			notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
			return undefined
		}
	})

	// Turn-end guard (S2): while any blocking pending notice is addressed to this orchestrator, Pi's `turn_end`
	// boundary continues the run with exactly one hidden re-injection. A working progress heartbeat (S8) is
	// informational and never blocks the turn. The guard never skips on outcome, tool results or its own failure; a
	// failure is reported as a "no disponible" line and lets the turn close (S3).
	pi.on(
		"turn_end",
		async (
			event:
				| { outcome?: string; toolResults?: unknown[]; entries?: unknown[] }
				| undefined,
			ctx: SessionContext,
		) => {
			const observed = delegableObservations.splice(0, delegableObservations.length)
			const delegatedThisTurn = delegatedInTurn
			delegatedInTurn = false
			try {
				if (!monitor.isActive()) return undefined
				const own = ownSessionId(ctx)
				if (own === undefined) return undefined
				for (const line of await refreshNoticesForTurn(own, ctx.cwd)) notify(ctx, line, "warning")
				const pendingRead = pendingNoticesFor(own)
				for (const line of pendingRead.failures) notify(ctx, line, "warning")
				const notices = deliverPendingNotices(pendingRead.notices, ctx)
				const blockingNotices = notices.some((notice) => isBlockingNotice(notice))
				// S1-S6: block a full-delegation orchestrator that did delegable work itself and re-inject the exact call.
				const guard = await delegationGuardForTurn(observed, ctx, own, delegatedThisTurn)
				if (guard.failure !== undefined) notify(ctx, guard.failure, "warning")
				if (!blockingNotices && guard.entry === undefined) return undefined
				const entries = Array.isArray(event?.entries) ? [...event.entries] : []
				if (blockingNotices) {
					entries.push({
						type: "custom_message",
						customType: NOTICE_MESSAGE_TYPE,
						content: formatNoticeReminder(notices, COMMAND),
						display: false,
						details: { gsMonitor: { pendingNotices: notices.map((notice) => notice.sessionId), orchestratorSessionId: own } },
					})
				}
				if (guard.entry !== undefined) entries.push(guard.entry)
				const guardBlocks = guard.entry !== undefined && guard.block !== false
				return blockingNotices || guardBlocks ? { entries, continue: true } : { entries }
			} catch (error) {
				notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
				return undefined
			}
		},
	)

	// S3: delegable work is read from Pi's real tool execution events, never from assistant prose.
	pi.on("tool_execution_start", (event: { toolName?: unknown; args?: unknown; toolCallId?: unknown }, ctx: SessionContext) => {
		try {
			if (!monitor.isActive()) return
			if (isDelegationLaunchEvent(event)) delegatedInTurn = true
			const observation = observeToolEvent(event, ctx.cwd)
			if (observation !== undefined) delegableObservations.push(observation)
		} catch {
			// Observing a tool never breaks the tool call itself.
		}
	})

	pi.on("turn_start", () => {
		delegableObservations.length = 0
		delegatedInTurn = false
	})

	pi.on("message_start", async (event: { message?: unknown }, ctx: SessionContext) => {
		try {
			if (!monitor.isActive()) return
			await answerPendingPrompt(event?.message, ctx)
		} catch (error) {
			notify(ctx, degradedLine(COMMAND, errorCause(error)), "warning")
		}
	})

	/** S16-S19: apply a reply that names an offered alternative, or say why nothing was pressed. */
	async function answerPendingPrompt(message: unknown, ctx: SessionContext): Promise<void> {
		const reply = orchestratorReplyText(message)
		const current = pending
		if (reply === undefined || current === undefined) return
		// S18: the RDD consent is never announced as decidable and is never answered, whoever asks.
		if (current.humanOnly) {
			notify(ctx, `${COMMAND} · ${humanOnlyReason()}: el prompt «${current.title}» no se contesta; no se envía ninguna tecla`, "warning")
			return
		}
		const alternative = matchAlternative(reply, current.alternatives)
		if (alternative === undefined) {
			// S16: without a recognizable alternative no key is sent, and the reply is reported as not applicable.
			notify(
				ctx,
				`${COMMAND} · respuesta no aplicable: «${firstLine(reply)}» no nombra ninguna alternativa ofrecida (${alternativesText(current.alternatives).replace(/^alternativas: /, "")}); no se envía ninguna tecla`,
				"warning",
			)
			return
		}
		// S17: the six high-risk items decide before any key is pressed; the human gets the alternatives as they arrived,
		// so the refusal repeats each label with the description that explains it.
		const risk = highRiskItem(alternative)
		if (risk !== undefined) {
			notify(
				ctx,
				`${COMMAND} · respuesta no aplicada: la alternativa «${alternative.label}» toca el riesgo alto ${risk.item} (${risk.name}); ${alternativesText(current.alternatives, { descriptions: true })} — presentalas al humano tal como llegaron y esperá su respuesta; no se envía ninguna tecla`,
				"warning",
			)
			return
		}
		const resolved = await resolvePromptTransport({ env, exec, cwd: ctx.cwd ?? "" })
		if (resolved.transport === undefined) {
			// S19: no remote control is a single line with the cause; the monitor keeps running.
			notify(ctx, degradedLine(COMMAND, resolved.cause), "warning")
			return
		}
		const selection = await selectAlternative({
			transport: resolved.transport,
			alternative,
			exec,
			cwd: ctx.cwd ?? "",
			sleep,
		})
		if (!selection.ok) {
			notify(ctx, degradedLine(COMMAND, selection.cause ?? "la alternativa no se pudo aplicar"), "warning")
			return
		}
		notify(ctx, `${COMMAND} · alternativa aplicada en el prompt pendiente: ${alternative.label}`, "info")
	}

	pi.registerCommand(COMMAND, {
		description:
			"Entrega al orquestador el reporte de avance de cada sesión (tarea, último paso y si espera una decisión, una vez por cambio de estado), deriva el estado inactivo/atascado de la última actividad de cada sesión en el store (no del registro de avance), mantiene un aviso PENDIENTE por cada sesión detenida pasada el umbral —con persona, sesión, worktree, tab, minutos, último paso, número de issue del worktree, rama, último commit, cantidad de cambios sin commitear y la última línea del asistente, acotado y con no disponible si una lectura falla— y lo re-inyecta al orquestador en cada turno (y al intentar cerrar el turno) con la acción obligatoria —herdr tab close <tab>, gs-tab <persona> desde su worktree, orchestrator_send_message con el trabajo pendiente, o subdividir con listado TODO y subagent_run cuando trabaja en una issue con todos sus subagentes en idle o detenidos— hasta que la sesión avanza, se relanza, se resuelve o pasa el tope de reintentos y escala al humano en dead-letter, y aplica por teclado (herdr, kitty, tmux) la respuesta a un prompt bloqueante; en pantalla solo quedan la marca del prompt pendiente de esta sesión y las líneas no disponible. Uso: /session-monitor on|off.",
		handler: async (args, ctx) => {
			const parsed = parseMonitorArgument(COMMAND, args)
			if ("usage" in parsed) {
				ctx.ui.notify(parsed.usage, "warning")
				return
			}
			if (parsed.action === "on") {
				await registry.start(COMMAND, ctx)
				ctx.ui.notify(`session-monitor activado (refresco cada ${seconds(intervalMs)}).`, "info")
				return
			}
			registry.stop(COMMAND)
			ctx.ui.notify("session-monitor desactivado.", "info")
		},
	})

	// The session runtime is torn down on quit, /reload, /new and /resume: never leave a timer or an announcement behind.
	pi.on("session_shutdown", () => {
		registry.stop(COMMAND)
		withdrawAnnouncement()
	})

	function withdrawAnnouncement(): void {
		const current = pending
		pending = undefined
		if (current === undefined) return
		try {
			clearPromptAnnouncement(promptRoot, current.sessionId)
		} catch {
			// A record that cannot be withdrawn is a ghost the readers age out; never throw out of a shutdown.
		}
	}
}

export default sessionMonitor

/**
 * S14: a session working on an issue whose running subagents are all idle or stopped must subdivide. The issue comes
 * from the worktree/cwd path, and every running child task read from the subagent store must be past its threshold.
 */
function subdivideRuleApplies(
	session: SessionState,
	tasks: readonly SubagentTask[],
	nowMs: number,
	thresholdMs: number,
): boolean {
	if ((issueNumberOf(session.worktree) ?? issueNumberOf(session.cwd)) === undefined) return false
	const children = tasks.filter((task) => task.parentSessionId === session.sessionId)
	const watches = watchSubagentTasks(children, { nowMs, thresholdMs })
	if (watches.length === 0) return false
	return watches.every((watch) => watch.phase !== "advancing")
}

/** A missing store is not a failure: a machine with no delegated session simply has no delegation record. */
/** S1: the open question of a blocked session, from its recorded ask or the open prompt announcement. */
function questionOf(session: SessionState, announcement: PromptAnnouncement | undefined): string | undefined {
	if (session.question !== undefined) {
		const text = session.question.items
			.map((item) => item.text.trim())
			.filter((item) => item.length > 0)
			.join(" | ")
		if (text.length > 0) return text
	}
	const defectQuestion = session.defectQuestion?.trim()
	if (defectQuestion !== undefined && defectQuestion.length > 0) return defectQuestion
	if (session.defect !== undefined && session.defect.trim().length > 0) return session.defect.trim()
	const title = announcement?.title.trim()
	return title !== undefined && title.length > 0 ? title : undefined
}

/** S1: the alternatives the open question offers, from the recorded ask or the prompt announcement. */
function alternativesOf(session: SessionState, announcement: PromptAnnouncement | undefined): string[] {
	if (session.question !== undefined) {
		const labels = session.question.items
			.flatMap((item) => item.options.map((option) => option.label.trim()))
			.filter((label) => label.length > 0)
		if (labels.length > 0) return labels
	}
	if (announcement !== undefined) {
		return announcement.alternatives.map((alternative) => alternative.label.trim()).filter((label) => label.length > 0)
	}
	return []
}

function isMissing(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code
	if (code === "ENOENT") return true
	return errorCause(error).includes("ENOENT")
}

function notify(ctx: SessionContext, message: string, level: "info" | "warning"): void {
	try {
		ctx.ui?.notify?.(message, level)
	} catch {
		// A broken UI is not worth breaking the session over.
	}
}

function seconds(ms: number): string {
	return `${Math.round(ms / 1000)} s`
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms)
	})
}
