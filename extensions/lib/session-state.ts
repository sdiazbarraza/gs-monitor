/**
 * Read-only view of the Pi session store, and the report of what each session is doing.
 *
 * ## Only persona sessions (S14)
 *
 * The store carries every Pi session, but the report is not a census of it: it lists only the sessions that chose a
 * persona with the `pi-session-personas-gs` package, identified by that persona. The choice is a custom session entry,
 * `{type: "custom", customType: "pi-session-personas-gs.persona", data: { id }}`
 * (`extensions/session-persona.ts:16` in that package: appended at `:207` when a persona is chosen, `:199` appends
 * `{ id: null }` to clear it, and `pi.setSessionName(persona.name)` at `:208` makes the persona name the session
 * name). Only the last such entry on the active branch counts, so a persona the session navigated away from — or one
 * it cleared — does not count. A session without that entry is not listed and not counted anywhere; when no persona
 * session is left the report is one neutral line. The scan itself still walks the whole store (every project folder,
 * every worktree): the persona narrows what is reported, never where it looks.
 *
 * The entry persists the persona `id` (the lowercased persona file stem: `dona`, `orquestador`), so that is what the
 * line shows; the persona's display name is the session name the same command sets, which the task field already
 * carries.
 *
 * ## The store this reads
 *
 * Every session is one JSONL file under `<sessions root>/<project folder>/*.jsonl`, where the project folder is the
 * cwd with its separators turned into dashes (`--home-dona-Proyectos-koru--`). The first line is the session header
 * (`{type: "session", version, id, timestamp, cwd}`); every other line is one entry appended to the active branch
 * (`{type, id, parentId, timestamp, …}`). The store is global: it holds every project and every worktree, so the
 * scan walks all of them and never narrows itself to the reporting session's own repository. `readdirSync` order is
 * not meaningful, and a session's own folder says nothing about which worktree it belongs to, so each session is
 * identified by its header `cwd` — two worktrees of one repository are two different `cwd` values.
 *
 * Readers reused from `sessions.ts`: `resolveSessionsRoot` for the root (`GS_MONITOR_SESSIONS_DIR`, else the whole
 * `~/.gentle-shell/agent/sessions`) and `projectFromSessionsDir` for the project label. That module's scan throws
 * away an unreadable project folder; this one keeps it as its own "no disponible" line and keeps going (S13(d)),
 * which is why the directory walk lives here.
 *
 * ## Where a pending question lives (the evidence)
 *
 * The store *does* record a question with its alternatives, and the record is complete before the session blocks:
 *
 * - Pi persists the assistant message on `message_end`, before the tool runs (`dist/core/agent-session.js:843`,
 *   `sessionManager.appendMessage(event.message)`), and that append is an immediate `appendFileSync`
 *   (`dist/core/session-manager.js:842`). So while a question tool is blocked on the terminal, the file already
 *   holds its call and no result for it.
 * - The call is an ordinary content item: `{"type":"toolCall","id":"call_…","arguments":{…}}` inside a
 *   `message`/`assistant` entry, and its answer is a later `message`/`toolResult` entry whose `toolCallId` is that
 *   same id.
 * - The two asking tools and their argument shapes: `ask_user_choice` takes
 *   `{question, options:[{label, description, value}], allowCustomResponse?}` (`extensions/ask-user-choice.ts:14-41`
 *   in Gentle Shell); `ask_user_question` takes
 *   `{questions:[{question, header, options:[{label, description, preview?}], multiSelect?}]}`
 *   (`lib/questionnaire/schema.ts:40-72`). The alternatives are the `label`s; the `value` is an opaque token the ask
 *   tool returns only after a selection, so this report repeats the labels and not the token.
 *
 * A question is *pending* when an ask call on the active branch has no tool result for its id; an answerable one
 * carries at least two labelled alternatives per question. Anything less is a session defect
 * (`pregunta sin alternativas`), reported and never answered (S9).
 *
 * ## Answering is not this module's, and cannot be an extension's
 *
 * The answer handle of an open ask list is a process-wide registry keyed by tool call id
 * (`lib/desktop-feed-answers.ts:12-14` `Symbol.for("gentle-pi.desktop.ask-answer-handles/v1")` on `globalThis`,
 * looked up by `askAnswerHandle()` at `:34-42`), fed by the desktop feed inside the session's own process
 * (`extensions/gentle-desktop-feed.ts:593`). Each Pi session is its own process, so no extension can reach another
 * session's handle, and no tool injects an answer into a blocked list: the extension surface has no such method (see
 * `subagent-watch.ts` for that evidence). The only cross-session call available is `orchestrator_send_message`
 * (`extensions/gentle-agents.ts:3367`, "Acceptance means enqueued, not read or completed"). So the report carries
 * the question, its alternatives and that exact call, and the choice itself stays with the orchestrator and, for a
 * big-impact answer, with the human (S10, S11).
 *
 * ## Phases, and what the store cannot prove
 *
 * `advancing` (a change inside the threshold), `idle` (no change past it, no call open), `stalled` (no change past
 * it, with a tool call the file left open — the session is inside that call), `pending` (a question with concrete
 * alternatives) and `defect` (a question that cannot be answered). The clock is the file mtime: as with the
 * subagent store, a quiet file cannot tell a session thinking hard from one that was closed, and the report says
 * `en idle` rather than claiming either.
 */

import { readdirSync, readFileSync, statSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import type { HerdrActivityTracker, HerdrPaneSession, HerdrReadResult } from "./herdr-socket.ts"
import { parseHerdrTitle } from "./herdr-socket.ts"
import { firstLine } from "./monitor.ts"
import { createSessionScanCache, presenceSessionHash, projectFromSessionsDir } from "./sessions.ts"

/** How often the report is refreshed by default. */
export const SESSION_STATE_INTERVAL_MS = 30_000

/** Five minutes without an observable change: the default threshold between `advancing` and `idle`. */
export const SESSION_STATE_STALL_MS = 5 * 60_000

export const SESSION_STATE_INTERVAL_ENV = "GS_MONITOR_SESSION_STATE_INTERVAL_MS"
export const SESSION_STATE_STALL_ENV = "GS_MONITOR_SESSION_STATE_STALL_MS"

/**
 * The custom session entry the `pi-session-personas-gs` package appends when a persona is chosen
 * (`extensions/session-persona.ts:16` there): `data.id` names the persona, and `{ id: null }` clears it.
 */
export const PERSONA_ENTRY = "pi-session-personas-gs.persona"

const SESSION_FILE_SUFFIX = ".jsonl"
/** The tools that ask a human; their calls are the ones that can be pending. */
const ASK_TOOL = /^ask_user/
/** Reasons a question is a defect instead of an answerable item. */
export const DEFECT_NO_OPTIONS = "pregunta sin alternativas"
const LONGEST_TASK = 80
/** The report never paints more than this many live session lines; the rest are counted in the omitted line. */
export const MAX_REPORTED_SESSIONS = 5

/**
 * The phases of a live session: `waiting` is a live session that ended its turn with assistant text and no open
 * call, so it is waiting for human input even while its file is still fresh.
 */
export type SessionPhase = "advancing" | "idle" | "stalled" | "pending" | "defect" | "waiting"

export interface SessionChoice {
	label: string
	/**
	 * The description the ask tool recorded with the label. `ask_user_choice` requires one per option
	 * (`gentle-pi/extensions/ask-user-choice.ts:17-24`) and it is part of what the prompt offers: it is where the
	 * risk of an option is usually named, so it travels with the alternative (S17).
	 */
	description?: string
}

export interface SessionQuestion {
	/** The asking tool, as the transcript records it. */
	tool: string
	/** The tool call id: the opaque request id of this question. */
	requestId: string
	/** One item per question; `ask_user_choice` always has exactly one. */
	items: { text: string; options: SessionChoice[] }[]
}

export interface SessionState {
	/** The persona of the session, as the persona package persisted it: the persona `id`. */
	persona: string
	/** The herdr pane this session was read from, when the socket snapshot was the source (S1). */
	paneId?: string
	/** The project label: the session folder without its dashes. */
	project: string
	/** The project folder name as it appears in the store. */
	folder: string
	file: string
	sessionId: string
	/** The cwd recorded in the session header: the worktree the session runs in. */
	cwd: string | undefined
	/** The worktree root a session entry recorded, when it differs from the header cwd. */
	worktree: string | undefined
	/** The current task, when the session recorded one. */
	task: string | undefined
	/** The tool call a `stalled` session is inside, if the record names one. */
	openTool: string | undefined
	/** The last tool call the active branch records, open or already answered: the last observed step. */
	lastStep: string | undefined
	/** The last non-empty line of assistant text on the active branch, when the session produced one. */
	lastAssistant: string | undefined
	/** S6: the assistant text of the current turn (since the last active user message, joined), when it produced one. */
	lastTurnText?: string
	/** S6: whether the last turn called `orchestrator_send_message`, so the reply already reached the orchestrator. */
	turnUsedOrchestratorSend?: boolean
	/** S6: identity of the entry carrying the last assistant text of the turn, to dedupe the reply notice. */
	lastAssistantEntryKey?: string
	/** The asking tool of a `pending` or `defect` session. */
	questionTool: string | undefined
	lastActivityMs: number
	idleMs: number
	minutes: number
	phase: SessionPhase
	question: SessionQuestion | undefined
	defect: string | undefined
	defectQuestion: string | undefined
}

/**
 * The worktree/cwd a session belongs to: its recorded worktree root when it has one, else its header cwd. Two
 * session files in the same worktree are two sessions of one checkout, and only the newest one is still live.
 */
export function tabWorktreeOf(session: Pick<SessionState, "worktree" | "cwd">): string {
	return session.worktree ?? session.cwd ?? "desconocido"
}

/**
 * The worktree identity used to decide which session of a checkout is live: the header `cwd` when recorded (each
 * worktree of a repository has its own cwd), else the recorded worktree root. Unlike `tabWorktreeOf`, it does not
 * let a recorded worktree root override a differing cwd, so a session that lacks the worktree custom entry is still
 * grouped with the newer live session of the same worktree.
 */
export function worktreeKeyOf(session: Pick<SessionState, "worktree" | "cwd" | "paneId">): string {
	const paneId = session.paneId?.trim()
	if (paneId !== undefined && paneId.length > 0) return `pane:${paneId}`
	const cwd = session.cwd?.trim()
	if (cwd !== undefined && cwd.length > 0) return cwd
	const worktree = session.worktree?.trim()
	if (worktree !== undefined && worktree.length > 0) return worktree
	return "desconocido"
}

/**
 * The live sessions of a scan: one per worktree/cwd, the one with the newest session id (session ids order by
 * creation time, as `orchestratorOf` already relies on). Older files in the same worktree are closed or
 * relaunched ghosts, so they never count as unresolved stuck sessions or current progress records.
 */
export function liveSessionIds(sessions: readonly SessionState[]): Set<string> {
	const newestByWorktree = new Map<string, SessionState>()
	for (const session of sessions) {
		const key = worktreeKeyOf(session)
		const current = newestByWorktree.get(key)
		if (current === undefined || session.sessionId > current.sessionId) newestByWorktree.set(key, session)
	}
	return new Set([...newestByWorktree.values()].map((session) => session.sessionId))
}

/**
 * The sessions a report may list: one per worktree/cwd, the newest session id (session ids order by creation
 * time), and only those whose live presence heartbeat is fresh when presence information is available. Older files
 * in the same worktree are superseded ghosts and never appear in the report.
 */
export function liveReportSessions(
	sessions: readonly SessionState[],
	liveHashes?: ReadonlySet<string>,
): SessionState[] {
	const candidates =
		liveHashes === undefined
			? sessions
			: sessions.filter((session) => liveHashes.has(presenceSessionHash(session.sessionId)))
	const newestByWorktree = new Map<string, SessionState>()
	for (const session of candidates) {
		const key = session.paneId !== undefined ? worktreeKeyOf(session) : (session.cwd ?? session.worktree ?? session.folder ?? "desconocido")
		const current = newestByWorktree.get(key)
		if (
			current === undefined ||
			session.sessionId > current.sessionId ||
			(session.sessionId === current.sessionId && session.file > current.file)
		) {
			newestByWorktree.set(key, session)
		}
	}
	return sortSessions([...newestByWorktree.values()])
}

export interface SessionStoreFailure {
	/** What could not be read: a project folder, a session file, or `folder/file`. */
	scope: string
	cause: string
}

export interface SessionStateScan {
	sessions: SessionState[]
	failures: SessionStoreFailure[]
}

export interface SessionStateOptions {
	nowMs?: number
	thresholdMs?: number
	/** When given, only sessions whose id is in this set are returned (herdr workspace scope). */
	sessionIds?: ReadonlySet<string>
}

export interface SessionStateFormatOptions extends SessionStateOptions {
	command?: string
	/** Hashes (`sha256(sessionId)`) of live sessions from Gentle Shell's presence, when available. */
	liveSessionHashes?: ReadonlySet<string>
}

export interface SessionStateReader {
	/** Read the whole store, reusing the previous parse of every file that did not change. */
	scan(root: string, options?: SessionStateOptions): SessionStateScan
}

/**
 * What the session file of the *current* process leaves open, for the session's own prompt announcement (S15): the
 * persona persisted by the persona package, the ask call with the alternatives it offered, and the non-ask call that
 * is still open (`gentle_review`, whose consent UI is a human decision).
 */
export interface OpenSessionPrompt {
	sessionId: string
	persona: string | undefined
	openTool: string | undefined
	openAsk:
		| { tool: string; items: { text: string; options: SessionChoice[] }[]; defect: string | undefined; questionText: string }
		| undefined
}

/** What one session file says, once parsed. */
interface ParsedSession {
	sessionId: string
	cwd: string | undefined
	worktree: string | undefined
	publishedTask: string | undefined
	/** The last persona entry of the active branch; `undefined` when the session never chose one or cleared it. */
	personaId: string | undefined
	name: string | undefined
	firstUserText: string | undefined
	/** The last ask call on the active branch that has no result yet. */
	openAsk:
		| { callId: string; tool: string; items: { text: string; options: SessionChoice[] }[]; defect: string | undefined; questionText: string }
		| undefined
	/** The last non-ask tool call on the active branch that has no result yet. */
	openTool: string | undefined
	/** The name of the last tool call on the active branch, whether or not a result answered it. */
	lastStep: string | undefined
	/** The last non-empty line of assistant text on the active branch. */
	lastAssistant: string | undefined
	/** S6: the assistant text of the current turn (since the last active user message, joined). */
	lastTurnText: string | undefined
	/** S6: whether that turn called `orchestrator_send_message`. */
	turnUsedOrchestratorSend: boolean
	/** S6: identity of the entry carrying that turn's last assistant text. */
	lastAssistantEntryKey: string | undefined
	/** The last active message is assistant text with no open call: the session is waiting for input. */
	waitingForInput: boolean
}

const RANK: Record<SessionPhase, number> = { pending: 0, defect: 1, waiting: 2, stalled: 3, idle: 4, advancing: 5 }

export interface SessionStateReaderOptions {
	/** TTL of the whole-scan cache; `0` or absent keeps the per-file cache only. */
	scanCacheTtlMs?: number
	/** Clock used by the scan cache when a scan does not supply `nowMs`. */
	now?: () => number
}

interface SessionScanEntry {
	folder: string
	file: string
	mtimeMs: number
	parsed: ParsedSession
}

interface SessionScanSnapshot {
	entries: SessionScanEntry[]
	failures: SessionStoreFailure[]
}

/**
 * A reader with a per-file cache and an optional whole-scan TTL cache: within the TTL (and while the store directory
 * mtime does not change) the previous walk is reused, so turn boundaries and monitor refreshes do not walk and stat
 * the whole store again; a session file is parsed again only when its size or mtime changed.
 */
export function createSessionStateReader(readerOptions: SessionStateReaderOptions = {}): SessionStateReader {
	const cache = new Map<string, { size: number; mtimeMs: number; parsed: ParsedSession }>()
	const scanCache =
		readerOptions.scanCacheTtlMs !== undefined && readerOptions.scanCacheTtlMs > 0
			? createSessionScanCache<SessionScanSnapshot>({ ttlMs: readerOptions.scanCacheTtlMs, now: readerOptions.now })
			: undefined
	return {
		scan(root, options = {}) {
			const nowMs = options.nowMs ?? readerOptions.now?.() ?? Date.now()
			const thresholdMs = options.thresholdMs ?? SESSION_STATE_STALL_MS
			const cached = scanCache?.get(root, nowMs)
			if (cached !== undefined) return materialize(cached, nowMs, thresholdMs, options.sessionIds)
			const snapshot = readSnapshot(root, cache)
			scanCache?.set(root, snapshot, nowMs)
			return materialize(snapshot, nowMs, thresholdMs, options.sessionIds)
		},
	}
}

/** Walks the store and parses every changed file, keeping the result as one reusable snapshot. */
function readSnapshot(
	root: string,
	cache: Map<string, { size: number; mtimeMs: number; parsed: ParsedSession }>,
): SessionScanSnapshot {
	const failures: SessionStoreFailure[] = []
	const entries: SessionScanEntry[] = []
	for (const group of listProjectGroups(root, failures)) {
		for (const file of group.files) {
			let stats: { size: number; mtimeMs: number }
			try {
				const stat = statSync(file)
				stats = { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) }
			} catch (error) {
				failures.push({ scope: scopeOf(group.folder, file), cause: causeOf(error) })
				continue
			}
			let parsed = cache.get(file)
			if (parsed === undefined || parsed.size !== stats.size || parsed.mtimeMs !== stats.mtimeMs) {
				try {
					const entry = parseSessionFile(file)
					parsed = { ...stats, parsed: entry }
					cache.set(file, parsed)
				} catch (error) {
					cache.delete(file)
					failures.push({ scope: scopeOf(group.folder, file), cause: causeOf(error) })
					continue
				}
			}
			entries.push({ folder: group.folder, file, mtimeMs: stats.mtimeMs, parsed: parsed.parsed })
		}
	}
	return { entries, failures }
}

/** Computes the session states of one snapshot at the requested moment and threshold. */
function materialize(
	snapshot: SessionScanSnapshot,
	nowMs: number,
	thresholdMs: number,
	sessionIds?: ReadonlySet<string>,
): SessionStateScan {
	const sessions: SessionState[] = []
	for (const entry of snapshot.entries) {
		const state = stateOf(entry.folder, entry.file, entry.mtimeMs, entry.parsed, { nowMs, thresholdMs })
		// S14: a session without a persona entry is not listed and not counted anywhere.
		if (state === undefined) continue
		if (sessionIds !== undefined && !sessionIds.has(state.sessionId)) continue
		sessions.push(state)
	}
	return { sessions: sortSessions(sessions), failures: snapshot.failures.map((failure) => ({ ...failure })) }
}

/** One scan with no cache: the pure reading of a store at a moment. */
export function scanSessionStates(root: string, options: SessionStateOptions = {}): SessionStateScan {
	return createSessionStateReader().scan(root, options)
}

export interface HerdrSessionStatesOptions {
	panes: readonly HerdrPaneSession[]
	/** Store sessions still read for the last assistant text, pending questions and notice records (S5). */
	storeSessions: readonly SessionState[]
	activity: HerdrActivityTracker
	nowMs: number
	thresholdMs: number
}

/**
 * The live sessions as herdr's socket snapshot describes them: one entry per pane, joined by cwd to its Gentle Shell
 * store session so the last assistant text, pending question and notice identity stay available (S1, S2, S5).
 */
export function sessionStatesFromHerdr(options: HerdrSessionStatesOptions): SessionState[] {
	// S4: pane_id order makes the assignment deterministic regardless of the snapshot order.
	const panes = [...options.panes].sort((left, right) =>
		left.pane_id < right.pane_id ? -1 : left.pane_id > right.pane_id ? 1 : 0,
	)
	const titles = panes.map((pane) => parseHerdrTitle(pane.terminal_title))
	const matchedByPane: (SessionState | undefined)[] = panes.map(() => undefined)
	const usedStoreSessions = new Set<string>()
	// Pass 1: panes whose title names a persona claim the newest unused store session of that persona at their cwd.
	panes.forEach((pane, index) => {
		const persona = titles[index].persona
		if (persona === undefined) return
		const matched = storeSessionForPane(pane, options.storeSessions, usedStoreSessions, persona)
		if (matched === undefined) return
		usedStoreSessions.add(matched.sessionId)
		matchedByPane[index] = matched
	})
	// Pass 2: a persona-less pane joins a store session at its cwd only when exactly one unused candidate remains.
	panes.forEach((pane, index) => {
		if (titles[index].persona !== undefined) return
		const matched = uniqueStoreSessionForPane(pane, options.storeSessions, usedStoreSessions)
		if (matched === undefined) return
		usedStoreSessions.add(matched.sessionId)
		matchedByPane[index] = matched
	})
	const states: SessionState[] = panes.map((pane, index) => {
		const title = titles[index]
		const matched = matchedByPane[index]
		const lastActivityMs = options.activity.observe(pane, matched?.lastActivityMs, options.nowMs)
		const idleMs = Math.max(0, options.nowMs - lastActivityMs)
		const phase = herdrPhase(pane, matched, idleMs, options.thresholdMs)
		const cwd = pane.foreground_cwd ?? pane.cwd ?? matched?.cwd
		const question = phase === "pending" ? matched?.question : undefined
		const defect = phase === "defect" ? matched?.defect : undefined
		return {
			persona: title.persona ?? matched?.persona ?? "sin persona",
			paneId: pane.pane_id,
			project: title.topic ?? matched?.project ?? (cwd === undefined ? "sin proyecto" : basename(cwd) || "sin proyecto"),
			folder: matched?.folder ?? "",
			file: matched?.file ?? `herdr:${pane.pane_id}`,
			sessionId: matched?.sessionId ?? `herdr:${pane.pane_id}`,
			cwd,
			worktree: matched?.worktree,
			task: matched?.task ?? title.topic,
			openTool: matched?.openTool,
			lastStep: matched?.lastStep,
			lastAssistant: matched?.lastAssistant,
			lastTurnText: matched?.lastTurnText,
			turnUsedOrchestratorSend: matched?.turnUsedOrchestratorSend,
			lastAssistantEntryKey: matched?.lastAssistantEntryKey,
			questionTool: question === undefined && defect === undefined ? undefined : matched?.questionTool,
			lastActivityMs,
			idleMs,
			minutes: Math.floor(idleMs / 60_000),
			phase,
			question,
			defect,
			defectQuestion: phase === "defect" ? matched?.defectQuestion : undefined,
		}
	})
	return sortSessions(states)
}

function paneWantedCwds(pane: HerdrPaneSession): Set<string> {
	const wanted = new Set<string>()
	for (const raw of [pane.foreground_cwd, pane.cwd]) {
		const path = canonicalCwd(raw)
		if (path !== undefined) wanted.add(path)
	}
	return wanted
}

function storeSessionForPane(
	pane: HerdrPaneSession,
	sessions: readonly SessionState[],
	used: ReadonlySet<string>,
	persona: string | undefined,
): SessionState | undefined {
	const wanted = paneWantedCwds(pane)
	if (wanted.size === 0) return undefined
	let newest: SessionState | undefined
	for (const session of sessions) {
		if (used.has(session.sessionId)) continue
		const cwd = canonicalCwd(session.cwd)
		if (cwd === undefined || !wanted.has(cwd)) continue
		// A pane whose title names a persona never borrows the store session of another persona.
		if (persona !== undefined && session.persona.toLowerCase() !== persona.toLowerCase()) continue
		if (newest === undefined || session.sessionId > newest.sessionId) newest = session
	}
	return newest
}

function uniqueStoreSessionForPane(
	pane: HerdrPaneSession,
	sessions: readonly SessionState[],
	used: ReadonlySet<string>,
): SessionState | undefined {
	const wanted = paneWantedCwds(pane)
	if (wanted.size === 0) return undefined
	let found: SessionState | undefined
	for (const session of sessions) {
		if (used.has(session.sessionId)) continue
		const cwd = canonicalCwd(session.cwd)
		if (cwd === undefined || !wanted.has(cwd)) continue
		if (found !== undefined) return undefined
		found = session
	}
	return found
}

function canonicalCwd(value: string | undefined): string | undefined {
	const trimmed = value?.trim()
	if (trimmed === undefined || trimmed.length === 0) return undefined
	try {
		return resolve(trimmed)
	} catch {
		return trimmed
	}
}

function herdrPhase(
	pane: HerdrPaneSession,
	matched: SessionState | undefined,
	idleMs: number,
	thresholdMs: number,
): SessionPhase {
	// The store keeps priority for the pending question (text and alternatives) and its defect; otherwise herdr's
	// `agent_status` reports whether it recognized an approval or question UI: `blocked` is its waiting-for-input state.
	if (matched?.phase === "pending" || matched?.phase === "defect") return matched.phase
	const status = pane.agent_status?.toLowerCase()
	if (status === "blocked") return "waiting"
	if (status === "working") return "advancing"
	if (status === "idle" || status === "done") return "idle"
	if (idleMs < thresholdMs) return "advancing"
	return matched?.openTool === undefined ? "idle" : "stalled"
}

/**
 * Applies one herdr socket read to the store scan the monitors already have: the socket panes replace the session
 * list when the snapshot answers, the store scan stays unchanged outside herdr, and an unavailable socket keeps the
 * store scan plus one `socket de herdr` failure with its cause (S4, S6).
 */
export function applyHerdrSessions(options: {
	herdr: HerdrReadResult
	storeScan: SessionStateScan
	nowMs: number
	thresholdMs: number
	activity: HerdrActivityTracker
}): { scan: SessionStateScan; herdrActive: boolean; failure?: SessionStoreFailure } {
	const herdr = options.herdr
	if (herdr.status === "outside") return { scan: options.storeScan, herdrActive: false }
	if (herdr.status === "unavailable") {
		return {
			scan: options.storeScan,
			herdrActive: false,
			failure: { scope: "socket de herdr", cause: herdr.cause },
		}
	}
	return {
		scan: {
			sessions: sessionStatesFromHerdr({
				panes: herdr.panes,
				storeSessions: options.storeScan.sessions,
				activity: options.activity,
				nowMs: options.nowMs,
				thresholdMs: options.thresholdMs,
			}),
			failures: options.storeScan.failures,
		},
		herdrActive: true,
	}
}

/**
 * The report: a header plus one line per persona session, with the question and the alternatives of a pending one and
 * the defect of one that cannot be answered. With no persona session at all the whole report is one neutral line
 * saying so — never an empty report, never a degraded line. Failures are appended as their own "no disponible" lines,
 * so a broken folder never hides the readable sessions.
 */
export function formatSessionStateLines(
	scan: SessionStateScan,
	options: SessionStateFormatOptions = {},
): string[] {
	const command = options.command ?? "session-state"
	const sessions = liveReportSessions(scan.sessions, options.liveSessionHashes)
	const shown = sessions.slice(0, MAX_REPORTED_SESSIONS)
	const count = (phase: SessionPhase): number => sessions.filter((session) => session.phase === phase).length
	const stopped = count("idle") + count("stalled")
	const header =
		sessions.length === 0
			? `${command} · sin sesiones con persona · ninguna sesión del store tiene la entrada ${PERSONA_ENTRY}`
			: `${command} · ${sessions.length} ${sessions.length === 1 ? "sesión" : "sesiones"} · pendientes ${count("pending")} · defectos ${count("defect")} · detenidas ${stopped}`
	const lines = [scan.failures.length === 0 ? header : `${header} · no disponible ${scan.failures.length}`]
	for (const session of shown) {
		lines.push(sessionLine(session))
		if (session.phase === "pending" && session.question !== undefined) {
			lines.push(questionLine(session), orchestratorLine(session))
		}
		if (session.phase === "defect") lines.push(defectLine(session))
	}
	const omitted = sessions.length - shown.length
	if (omitted > 0) lines.push(`… ${omitted} ${omitted === 1 ? "sesión" : "sesiones"} más`)
	for (const failure of scan.failures) lines.push(`${command} · no disponible: ${failure.scope}: ${failure.cause}`)
	return lines
}

/** Stable key of the report: the minutes without progress are left out, so only a real state change delivers. */
export function sessionStateReportKey(scan: SessionStateScan, options: SessionStateFormatOptions = {}): string {
	const command = options.command ?? "session-state"
	const sessions = liveReportSessions(scan.sessions, options.liveSessionHashes)
	const shown = sessions.slice(0, MAX_REPORTED_SESSIONS)
	const count = (phase: SessionPhase): number => sessions.filter((session) => session.phase === phase).length
	return JSON.stringify([
		command,
		sessions.length,
		count("pending"),
		count("defect"),
		count("idle") + count("stalled"),
		shown.map((session) => [
			session.sessionId,
			session.persona,
			session.project,
			session.task ?? null,
			session.phase,
			session.openTool ?? null,
			session.cwd ?? null,
			session.worktree ?? null,
			session.question?.tool ?? null,
			session.question?.requestId ?? null,
			session.question?.items.map((item) => [item.text, item.options.map((option) => [option.label, option.description ?? null])]) ?? null,
			session.defect ?? null,
			session.defectQuestion ?? null,
		]),
		Math.max(0, sessions.length - shown.length),
		scan.failures.map((failure) => [failure.scope, failure.cause]),
	])
}

/** `persona <id> · <project> · <task> · <phase> · <N> min sin avance · cwd <cwd>[ · worktree <root>]`. */
function sessionLine(session: SessionState): string {
	const task = session.task ?? "sin tarea registrada"
	const phase =
		session.phase === "stalled" ? `pegado dentro de la llamada «${openToolOf(session)}»` : PHASE_LABEL[session.phase]
	const cwd = session.cwd ?? "desconocido"
	const worktree = session.worktree === undefined ? "" : ` · worktree ${session.worktree}`
	return `persona ${session.persona} · ${session.project} · ${task} · ${phase} · ${session.minutes} min sin avance · cwd ${cwd}${worktree}`
}

const PHASE_LABEL: Record<Exclude<SessionPhase, "stalled">, string> = {
	advancing: "avanzando",
	waiting: "esperando input",
	idle: "en idle",
	pending: "pendiente",
	defect: "defecto",
}

/** The open call a `stalled` session is inside; recorded on the state so the line can name it. */
function openToolOf(session: SessionState): string {
	return session.openTool ?? "una herramienta"
}

/** `⇒ pregunta de <id> (<tool>): <text> · alternativas: 1 a · 2 b` per question. */
function questionLine(session: SessionState): string {
	const question = session.question
	if (question === undefined) return ""
	const items = question.items
		.map((item) => `${item.text} · alternativas: ${alternativesOf(item.options)}`)
		.join(" | ")
	return `⇒ pregunta de ${session.sessionId} (${question.tool}): ${items}`
}

function alternativesOf(options: SessionChoice[]): string {
	return options.map((option, index) => `${index + 1} ${option.label}`).join(" · ")
}

/** What the orchestrator must do: choose inside the offered set, or hand a big-impact answer to the human. */
function orchestratorLine(session: SessionState): string {
	return `⇒ elegí una de esas alternativas, nunca fuera de ellas (S10); con impacto grande —datos irreversibles, seguridad, contratos que otros consumen, concurrencia, entrega o entorno, o sin prueba que detecte la regresión— presentá las alternativas al humano y esperá (S11). gs-monitor no responde: el aviso exacto es orchestrator_send_message({recipient_session_id:"${session.sessionId}", message:"…", reason:"…"})`
}

/** A question that cannot be answered is a defect of the session, and it is reported as such. */
function defectLine(session: SessionState): string {
	const reason = session.defect ?? DEFECT_NO_OPTIONS
	const text = session.defectQuestion === undefined || session.defectQuestion.length === 0 ? "" : ` · ${session.defectQuestion}`
	return `⇒ defecto en ${session.sessionId} (${session.questionTool ?? "ask"}): ${reason}${text} · no se responde: vuelve a pedir la decisión con 2-4 alternativas concretas`
}

interface ProjectGroup {
	folder: string
	files: string[]
}

/**
 * Every `*.jsonl` of every project folder, plus any directly under the root (a custom session directory). An
 * unreadable folder becomes its own failure and the walk continues.
 */
function listProjectGroups(root: string, failures: SessionStoreFailure[]): ProjectGroup[] {
	const groups: ProjectGroup[] = []
	const direct: string[] = []
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name)
		if (entry.isFile()) {
			if (entry.name.endsWith(SESSION_FILE_SUFFIX)) direct.push(full)
			continue
		}
		if (!entry.isDirectory()) continue
		let names: string[]
		try {
			names = readdirSync(full)
		} catch (error) {
			failures.push({ scope: entry.name, cause: causeOf(error) })
			continue
		}
		const files = names.filter((name) => name.endsWith(SESSION_FILE_SUFFIX)).map((name) => join(full, name))
		if (files.length > 0) groups.push({ folder: entry.name, files })
	}
	if (direct.length > 0) groups.push({ folder: "", files: direct })
	return groups
}

/** One session's state from its parsed record and its mtime. */
function stateOf(
	folder: string,
	file: string,
	fileMtimeMs: number,
	parsed: ParsedSession,
	options: { nowMs: number; thresholdMs: number },
): SessionState | undefined {
	// S14: the persona entry is the gate — without it the session is not reported at all.
	if (parsed.personaId === undefined) return undefined
	const idleMs = Math.max(0, options.nowMs - fileMtimeMs)
	const ask = parsed.openAsk
	const phase: SessionPhase =
		ask !== undefined
			? ask.defect === undefined
				? "pending"
				: "defect"
			: parsed.waitingForInput
				? "waiting"
				: idleMs < options.thresholdMs
					? "advancing"
					: parsed.openTool === undefined
						? "idle"
						: "stalled"
	const state: SessionState = {
		persona: parsed.personaId,
		project: folder.length === 0 ? "sin proyecto" : projectFromSessionsDir(folder),
		folder,
		file,
		sessionId: parsed.sessionId,
		cwd: parsed.cwd,
		worktree: parsed.worktree !== undefined && parsed.worktree !== parsed.cwd ? parsed.worktree : undefined,
		task: parsed.publishedTask ?? parsed.name ?? parsed.firstUserText,
		lastActivityMs: fileMtimeMs,
		idleMs,
		minutes: Math.floor(idleMs / 60_000),
		phase,
		question: ask !== undefined && ask.defect === undefined ? { tool: ask.tool, requestId: ask.callId, items: ask.items } : undefined,
		defect: ask?.defect,
		defectQuestion: ask?.defect === undefined ? undefined : ask.questionText,
		openTool: parsed.openTool,
		lastStep: parsed.lastStep,
		lastAssistant: parsed.lastAssistant,
		lastTurnText: parsed.lastTurnText,
		turnUsedOrchestratorSend: parsed.turnUsedOrchestratorSend,
		lastAssistantEntryKey: parsed.lastAssistantEntryKey,
		questionTool: ask?.tool,
	}
	return state
}

function sortSessions(sessions: SessionState[]): SessionState[] {
	return sessions.sort(
		(left, right) =>
			RANK[left.phase] - RANK[right.phase] || right.idleMs - left.idleMs || left.file.localeCompare(right.file),
	)
}

/**
 * The prompt the given session file leaves open, or the reason the file cannot be read. This is the same parse the
 * report runs — a session's own file is read by the session that announces its prompt — so the alternatives it
 * returns are the ones the prompt is showing.
 */
export function readOpenSessionPrompt(file: string | undefined): { prompt?: OpenSessionPrompt; cause?: string } {
	if (file === undefined || file.length === 0) return { cause: "sin archivo de sesión" }
	let parsed: ParsedSession
	try {
		parsed = parseSessionFile(file)
	} catch (error) {
		return { cause: causeOf(error) }
	}
	return {
		prompt: {
			sessionId: parsed.sessionId,
			persona: parsed.personaId,
			openTool: parsed.openTool,
			openAsk:
				parsed.openAsk === undefined
					? undefined
					: {
							tool: parsed.openAsk.tool,
							items: parsed.openAsk.items,
							defect: parsed.openAsk.defect,
							questionText: parsed.openAsk.questionText,
						},
		},
	}
}

/** The scope a failure is attributed to: the folder, or `folder/file`. */
function scopeOf(folder: string, file: string): string {
	const name = file.slice(file.lastIndexOf("/") + 1)
	return folder.length === 0 ? name : `${folder}/${name}`
}

/** One complete session file: its header, its recorded task, and the calls of its active branch that stay open. */
function parseSessionFile(file: string): ParsedSession {
	const text = readFileSync(file, "utf8")
	const lines = text.split("\n")
	const entries: Record<string, unknown>[] = []
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index].trim()
		if (line.length === 0) continue
		try {
			const parsed = JSON.parse(line) as unknown
			if (parsed !== null && typeof parsed === "object") entries.push(parsed as Record<string, unknown>)
		} catch (error) {
			// A write in flight leaves the last line unfinished; anything before it is a broken store.
			if (index === lines.length - 1) continue
			throw new Error(causeOf(error))
		}
	}
	const header = entries.find((entry) => entry.type === "session")
	if (header === undefined) throw new Error("sin cabecera de sesión")

	const parentOf = new Map<string, string | undefined>()
	let leaf: string | undefined
	for (const entry of entries) {
		const id = typeof entry.id === "string" ? entry.id : undefined
		if (id === undefined) continue
		parentOf.set(id, typeof entry.parentId === "string" ? entry.parentId : undefined)
		leaf = id
	}
	const active = new Set<string>()
	for (let id = leaf; id !== undefined && !active.has(id); id = parentOf.get(id)) active.add(id)

	const parsed: ParsedSession = {
		sessionId: typeof header.id === "string" ? header.id : "sesión sin id",
		cwd: textOf(header.cwd),
		worktree: undefined,
		publishedTask: undefined,
		personaId: undefined,
		name: undefined,
		firstUserText: undefined,
		openAsk: undefined,
		openTool: undefined,
		lastStep: undefined,
		lastAssistant: undefined,
		lastTurnText: undefined,
		turnUsedOrchestratorSend: false,
		lastAssistantEntryKey: undefined,
		waitingForInput: false,
	}
	const results = new Set<string>()
	for (const entry of entries) {
		const message = entry.message as Record<string, unknown> | undefined
		if (message !== undefined && typeof message === "object" && message.role === "toolResult" && typeof message.toolCallId === "string") {
			results.add(message.toolCallId)
		}
	}
	// S6: the assistant text of the current turn and whether that turn already reached the orchestrator.
	let turnTexts: string[] = []
	let turnUsedSend = false
	let turnEndedAtAssistant = false
	const calls: { entryId: string; callId: string; tool: string; args: unknown }[] = []
	for (const entry of entries) {
		const id = typeof entry.id === "string" ? entry.id : undefined
		const onActive = id === undefined || active.has(id)
		if (entry.type === "custom") {
			const data = entry.data as Record<string, unknown> | undefined
			// Only the active branch decides the persona: `{ id: null }` is the package's "clear", so a later entry wins
			// like any other, and an entry the session navigated away from is not the current one.
			if (entry.customType === PERSONA_ENTRY && onActive) {
				const id = data?.id
				parsed.personaId = typeof id === "string" && id.trim().length > 0 ? id.trim() : undefined
			}
			if (entry.customType === "gentle-pi.session-worktree/v1") {
				const root = textOf(data?.root)
				if (root !== undefined) parsed.worktree = root
			}
			if (entry.customType === "gentle-agents.published-state") {
				const task = publishedTaskOf(data)
				if (task !== undefined) parsed.publishedTask = task
			}
			continue
		}
		if (entry.type === "session_info") {
			const name = textOf(entry.name)
			if (name !== undefined) parsed.name = name
			continue
		}
		if (!onActive || entry.type !== "message") continue
		const message = entry.message as Record<string, unknown> | undefined
		if (message === undefined || typeof message !== "object") continue
		if (message.role === "user") {
			if (parsed.firstUserText === undefined) parsed.firstUserText = cap(firstLine(messageText(message.content)))
			// A new user message opens a new turn: the previous reply is no longer the turn's answer.
			turnTexts = []
			turnUsedSend = false
			turnEndedAtAssistant = false
			parsed.lastAssistantEntryKey = undefined
			continue
		}
		if (message.role === "toolResult") {
			// A tool result keeps the agent working: the session is not waiting for human input.
			turnEndedAtAssistant = false
			continue
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue
		let assistantHasText = false
		let assistantHasToolCall = false
		for (const part of message.content as Record<string, unknown>[]) {
			if (part === null || typeof part !== "object") continue
			if (part.type === "text") {
				const raw = typeof part.text === "string" ? part.text.trim() : ""
				if (raw.length > 0) {
					assistantHasText = true
					turnTexts.push(raw)
					parsed.lastAssistantEntryKey = id
				}
				const line = lastNonEmptyLine(part.text)
				if (line !== undefined) parsed.lastAssistant = line
				continue
			}
			if (part.type !== "toolCall") continue
			assistantHasToolCall = true
			const callId = typeof part.id === "string" ? part.id : undefined
			const tool = typeof part.name === "string" ? part.name : undefined
			if (callId === undefined || tool === undefined) continue
			if (tool === "orchestrator_send_message") turnUsedSend = true
			// The last call of the branch is the last observed step, answered or not.
			parsed.lastStep = tool
			if (results.has(callId)) continue
			calls.push({ entryId: id ?? "", callId, tool, args: part.arguments })
		}
		// Only an assistant message that closes its turn with text and no tool call waits for human input.
		turnEndedAtAssistant = assistantHasText && !assistantHasToolCall
	}
	const last = calls.at(-1)
	if (last !== undefined) {
		if (ASK_TOOL.test(last.tool)) parsed.openAsk = askOf(last)
		else parsed.openTool = last.tool
	}
	parsed.lastTurnText = turnTexts.length === 0 ? undefined : turnTexts.join(" ")
	parsed.turnUsedOrchestratorSend = turnUsedSend
	parsed.waitingForInput = turnEndedAtAssistant && parsed.openAsk === undefined && parsed.openTool === undefined
	return parsed
}

/** The question an open ask records, with its alternatives or its defect. */
function askOf(call: { callId: string; tool: string; args: unknown }): ParsedSession["openAsk"] {
	const args = parseArgs(call.args)
	if (call.tool === "ask_user_choice") {
		const questionText = textOf((args as Record<string, unknown>)?.question) ?? ""
		const options = optionsOf((args as Record<string, unknown>)?.options)
		if (options.length < 2) return { callId: call.callId, tool: call.tool, items: [], defect: DEFECT_NO_OPTIONS, questionText }
		return { callId: call.callId, tool: call.tool, items: [{ text: questionText, options }], defect: undefined, questionText }
	}
	if (call.tool === "ask_user_question") {
		const questions = (args as Record<string, unknown>)?.questions
		const items = Array.isArray(questions)
			? questions.map((question) => {
					const record = question as Record<string, unknown>
					return { text: textOf(record?.question) ?? "", options: optionsOf(record?.options) }
				})
			: []
		const questionText = items.map((item) => item.text).filter((text) => text.length > 0).join(" | ")
		if (items.length === 0 || items.some((item) => item.options.length < 2)) {
			return { callId: call.callId, tool: call.tool, items: [], defect: DEFECT_NO_OPTIONS, questionText }
		}
		return { callId: call.callId, tool: call.tool, items, defect: undefined, questionText }
	}
	return {
		callId: call.callId,
		tool: call.tool,
		items: [],
		defect: `pregunta de un ask no reconocido (${call.tool})`,
		questionText: "",
	}
}

/**
 * The labelled alternatives of a question, each with the description the ask recorded; anything without a usable
 * label is not an alternative. The description is kept whole (first line) and never truncated: it is what the
 * high-risk gate reads, and an ellipsis could hide the very term that makes an alternative the human's decision.
 */
function optionsOf(value: unknown): SessionChoice[] {
	if (!Array.isArray(value)) return []
	const options: SessionChoice[] = []
	for (const option of value) {
		const record = option as Record<string, unknown> | null
		const label = textOf(record?.label)
		if (label === undefined) continue
		const choice: SessionChoice = { label: cap(label) }
		const description = textOf(record?.description)
		if (description !== undefined) choice.description = description
		options.push(choice)
	}
	return options
}

/** `objective`, then `work.area/topic`, then the harness's current alias. */
function publishedTaskOf(data: Record<string, unknown> | undefined): string | undefined {
	const state = data?.state as Record<string, unknown> | undefined
	const objective = textOf(state?.objective)
	if (objective !== undefined) return cap(objective)
	const work = state?.work as Record<string, unknown> | undefined
	const area = textOf(work?.area)
	const topic = textOf(work?.topic)
	if (area !== undefined && topic !== undefined) return cap(`${area}: ${topic}`)
	if (topic !== undefined) return cap(topic)
	const aliases = data?.aliases as Record<string, unknown> | undefined
	return textOf(aliases?.currentAlias) === undefined ? undefined : cap(textOf(aliases?.currentAlias) as string)
}

function parseArgs(value: unknown): unknown {
	if (typeof value !== "string") return value
	try {
		return JSON.parse(value)
	} catch {
		return {}
	}
}

function messageText(content: unknown): string {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return ""
	return (content as Record<string, unknown>[])
		.map((part) => (part !== null && typeof part === "object" && part.type === "text" ? textOf(part.text) ?? "" : ""))
		.filter((text) => text.length > 0)
		.join("\n")
}

function textOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const line = firstLine(value)
	return line.length === 0 ? undefined : line
}

function lastNonEmptyLine(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const lines = value
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0)
	return lines.at(-1)
}

function cap(text: string): string {
	return text.length <= LONGEST_TASK ? text : `${text.slice(0, LONGEST_TASK - 1)}…`
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}
