/**
 * Automatic herdr workspace scope.
 *
 * Gentle Shell exports `HERDR_WORKSPACE_ID` in every pane of a workspace. When it is present, gs-monitor derives
 * its own stores under `<sessions root>/.gs-monitor/workspaces/<safe id>/<kind>` and keeps a per-session registry at
 * `<sessions root>/.gs-monitor/workspaces/<safe id>/sessions/<session id>.json` with `sessionId`, `cwd` and
 * `workspace`. With the variable missing or empty every resolver keeps the legacy global roots and no registry file
 * is written.
 */

import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { writeFileAtomicSync } from "./atomic.ts"
import type { MonitorEnv } from "./env.ts"
import { resolveSessionsRoot } from "./sessions.ts"

/** The workspace variable Gentle Shell exports in every pane. */
export const WORKSPACE_ENV = "HERDR_WORKSPACE_ID"

/** The directory inside the sessions root that holds every gs-monitor private store. */
export const MONITOR_STORE_DIR = ".gs-monitor"

/** The workspace id, trimmed, or undefined when the variable is absent or empty. */
export function readWorkspaceId(env?: MonitorEnv): string | undefined {
	const raw = env?.[WORKSPACE_ENV]?.trim()
	return raw !== undefined && raw.length > 0 ? raw : undefined
}

/**
 * One id as a safe single path segment: no separators, no traversal. An id that sanitizes to the same text as
 * another keeps its own identity through a short stable hash of the original id; ids already valid keep their
 * plain name so the existing layout stays unchanged for them.
 */
function scopedName(value: string): string {
	const safe = value.replace(/[^A-Za-z0-9._-]/g, "_")
	const fallback = safe.length === 0 || safe === "." || safe === ".."
	const base = fallback ? "sin-id" : safe
	return safe !== value || fallback ? `${base}-${stableHash(value)}` : base
}

/** A short stable hash of the original id, used only to keep sanitized names collision-free. */
function stableHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 12)
}

/** A workspace id as a safe single directory name: no separators, no traversal, never colliding with another id. */
export function workspaceDirectoryName(workspace: string): string {
	return scopedName(workspace)
}

/** `<sessions root>/.gs-monitor/workspaces/<safe id>`, or undefined outside herdr. */
export function workspaceStoreRoot(options: { env?: MonitorEnv; sessionsRoot: string }): string | undefined {
	const workspace = readWorkspaceId(options.env)
	if (workspace === undefined) return undefined
	return join(options.sessionsRoot, MONITOR_STORE_DIR, "workspaces", workspaceDirectoryName(workspace))
}

/**
 * One `.gs-monitor` store root: the explicit `GS_MONITOR_*_DIR` override wins; otherwise the workspace root when
 * `HERDR_WORKSPACE_ID` is present, else the legacy global `<sessions root>/.gs-monitor/<kind>`.
 */
export function resolveWorkspaceStoreRoot(options: {
	env?: MonitorEnv
	sessionsRoot: string
	kind: string
	overrideEnv: string
}): string {
	const override = options.env?.[options.overrideEnv]?.trim()
	if (override !== undefined && override.length > 0) return override
	const workspaceRoot = workspaceStoreRoot({ env: options.env, sessionsRoot: options.sessionsRoot })
	if (workspaceRoot !== undefined) return join(workspaceRoot, options.kind)
	return join(options.sessionsRoot, MONITOR_STORE_DIR, options.kind)
}

export interface WorkspaceSessionRecord {
	sessionId: string
	cwd: string
	workspace: string
}

export interface WorkspaceRegistryFailure {
	scope: string
	cause: string
}

export interface WorkspaceSessionScope {
	/** Whether a workspace id was present in the environment. */
	active: boolean
	workspace?: string
	root?: string
	sessions: WorkspaceSessionRecord[]
	sessionIds: ReadonlySet<string>
	failures: WorkspaceRegistryFailure[]
}

export interface WorkspaceSessionContext {
	cwd?: string
	sessionManager?: {
		getSessionId?(): string
		getCwd?(): string
		getSessionDir?(): string
	}
}

/** The file name of one session record: safe, single-level, never empty and never shared by another id. */
export function workspaceSessionFileName(sessionId: string): string {
	return `${scopedName(sessionId)}.json`
}

/** Writes the workspace registry record of this session; a no-op outside herdr or without a session id. */
export function registerWorkspaceSession(options: {
	env?: MonitorEnv
	ctx: WorkspaceSessionContext
	sessionsRoot?: string
	homeDir?: string
}): string | undefined {
	const workspace = readWorkspaceId(options.env)
	if (workspace === undefined) return undefined
	const sessionId = options.ctx.sessionManager?.getSessionId?.()?.trim()
	if (sessionId === undefined || sessionId.length === 0) return undefined
	const sessionsRoot =
		options.sessionsRoot ??
		resolveSessionsRoot({
			env: options.env,
			sessionDir: options.ctx.sessionManager?.getSessionDir?.(),
			homeDir: options.homeDir ?? options.env?.HOME,
		})
	const root = workspaceStoreRoot({ env: options.env, sessionsRoot })
	if (root === undefined) return undefined
	const directory = join(root, "sessions")
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	const file = join(directory, workspaceSessionFileName(sessionId))
	const record: WorkspaceSessionRecord = {
		sessionId,
		cwd: options.ctx.sessionManager?.getCwd?.() ?? options.ctx.cwd ?? "",
		workspace,
	}
	writeFileAtomicSync(file, `${JSON.stringify(record)}\n`, 0o600)
	return file
}

/** Marks the extension `session_start` hook that registers every Gentle Shell session in its workspace. */
export function registerWorkspaceSessionStart(
	pi: { on(event: string, handler: (event: unknown, ctx: WorkspaceSessionContext) => unknown): unknown },
	env?: MonitorEnv,
): void {
	pi.on("session_start", (_event, ctx) => {
		try {
			registerWorkspaceSession({ env, ctx })
		} catch {
			// A registry write that fails must never break the session; monitors report the unreadable store.
		}
	})
}

/** Reads the session registry of the current workspace; corrupt records become failures and readable ones survive. */
export function workspaceSessionScope(options: { env?: MonitorEnv; sessionsRoot: string }): WorkspaceSessionScope {
	const workspace = readWorkspaceId(options.env)
	if (workspace === undefined) {
		return { active: false, sessions: [], sessionIds: new Set(), failures: [] }
	}
	const root = workspaceStoreRoot({ env: options.env, sessionsRoot: options.sessionsRoot })
	if (root === undefined) {
		return { active: false, sessions: [], sessionIds: new Set(), failures: [] }
	}
	const safeWorkspace = workspaceDirectoryName(workspace)
	const directory = join(root, "sessions")
	const failures: WorkspaceRegistryFailure[] = []
	const sessions: WorkspaceSessionRecord[] = []
	const sessionIds = new Set<string>()
	let names: string[]
	try {
		names = readdirSync(directory)
	} catch (error) {
		// A missing directory is as loud as an unreadable one: an empty registry must never filter sessions silently.
		failures.push({
			scope: `workspaces/${safeWorkspace}/sessions`,
			cause: causeOf(error),
		})
		return { active: true, workspace, root, sessions, sessionIds, failures }
	}
	for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
		const scope = `workspaces/${safeWorkspace}/sessions/${name}`
		try {
			const parsed = JSON.parse(readFileSync(join(directory, name), "utf8")) as unknown
			const record = recordOf(parsed, workspace)
			if (sessionIds.has(record.sessionId)) continue
			sessionIds.add(record.sessionId)
			sessions.push(record)
		} catch (error) {
			failures.push({ scope, cause: causeOf(error) })
		}
	}
	return { active: true, workspace, root, sessions, sessionIds, failures }
}

function recordOf(value: unknown, workspace: string): WorkspaceSessionRecord {
	if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("el registro no es un objeto")
	const record = value as Record<string, unknown>
	const sessionId = stringField(record.sessionId)
	if (sessionId === undefined) throw new Error("sin sessionId")
	const cwd = stringField(record.cwd, { allowEmpty: true })
	if (cwd === undefined) throw new Error("sin cwd")
	const recordedWorkspace = stringField(record.workspace)
	if (recordedWorkspace === undefined) throw new Error("sin workspace")
	if (recordedWorkspace !== workspace) {
		throw new Error(`el registro pertenece al workspace «${recordedWorkspace}», no a «${workspace}»`)
	}
	return { sessionId, cwd, workspace: recordedWorkspace }
}

function stringField(value: unknown, options: { allowEmpty?: boolean } = {}): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	if (!options.allowEmpty && trimmed.length === 0) return undefined
	return trimmed
}

function causeOf(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error)
	return (
		message
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? "causa desconocida"
	)
}

/**
 * The session-id filter for a workspace scan: outside a workspace there is no filter (undefined); inside one the
 * registered ids are kept and the current session's own id is always included, so a missing or corrupt own record
 * can never make the session disappear from its own report.
 */
export function workspaceSessionFilterIds(
	scope: WorkspaceSessionScope,
	ownSessionId?: string,
): ReadonlySet<string> | undefined {
	if (!scope.active) return undefined
	const own = ownSessionId?.trim()
	if (own === undefined || own.length === 0 || scope.sessionIds.has(own)) return scope.sessionIds
	return new Set([...scope.sessionIds, own])
}

/**
 * Tasks of the current workspace: a task belongs to it when its parent session or its child session is in the
 * workspace registry, or its cwd matches a registered session cwd. Outside herdr every task is kept unchanged.
 * The current session's own id always counts as inside its workspace.
 */
export function filterTasksForWorkspace<
	T extends { parentSessionId?: string; sessionPath?: string; cwd?: string },
>(tasks: readonly T[], scope: WorkspaceSessionScope, ownSessionId?: string): T[] {
	if (!scope.active) return [...tasks]
	const own = ownSessionId?.trim()
	const inWorkspace = (id: string | undefined): boolean =>
		id !== undefined && id.length > 0 && (scope.sessionIds.has(id) || (own !== undefined && own.length > 0 && id === own))
	const cwds = new Set<string>()
	for (const session of scope.sessions) {
		const cwd = canonicalPath(session.cwd)
		if (cwd !== undefined) cwds.add(cwd)
	}
	return tasks.filter((task) => {
		if (inWorkspace(task.parentSessionId)) return true
		const childId = sessionIdFromPath(task.sessionPath)
		if (inWorkspace(childId)) return true
		const cwd = canonicalPath(task.cwd)
		return cwd !== undefined && cwds.has(cwd)
	})
}

function sessionIdFromPath(path: string | undefined): string | undefined {
	if (path === undefined || path.length === 0) return undefined
	const name = path.slice(path.lastIndexOf("/") + 1)
	if (!name.endsWith(".jsonl")) return undefined
	const stem = name.slice(0, -".jsonl".length)
	const separator = stem.lastIndexOf("_")
	const id = separator >= 0 ? stem.slice(separator + 1) : stem
	return id.length > 0 ? id : undefined
}

function canonicalPath(value: string | undefined): string | undefined {
	const trimmed = value?.trim()
	return trimmed === undefined || trimmed.length === 0 ? undefined : resolve(trimmed)
}
