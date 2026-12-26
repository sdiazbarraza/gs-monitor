/**
 * Read-only view of the Pi session store: how many sessions had activity during the last refresh
 * interval, and the identity of each one (project and last-activity time).
 *
 * Sessions live at `<sessions root>/--<path>--/<timestamp>_<id>.jsonl`. The last activity is the file
 * mtime, so watching the store never parses megabytes of a session: only the first line of a recently
 * touched file is read, and only to learn the `cwd` recorded by the session header.
 */

import { createHash } from "node:crypto"
import { closeSync, openSync, readFileSync, readdirSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { readIntervalMs, type MonitorEnv } from "./env.ts"

/** Default refresh interval, and therefore the default activity window, of the session monitor. */
export const SESSIONS_INTERVAL_MS = 30_000

/** Short default TTL of the in-memory session-store scan cache. */
export const SESSION_SCAN_CACHE_TTL_MS = 5_000
/** Environment override of the session-store scan cache TTL. */
export const SESSION_SCAN_CACHE_TTL_ENV = "GS_MONITOR_SESSION_SCAN_TTL_MS"

/** TTL of the session-store scan cache, from the environment when it is a positive number, else the short default. */
export function readSessionScanCacheTtlMs(env?: MonitorEnv): number {
	return readIntervalMs(env, SESSION_SCAN_CACHE_TTL_ENV, SESSION_SCAN_CACHE_TTL_MS)
}

export interface SessionScanCacheOptions {
	ttlMs: number
	/** Clock used when a caller does not supply `nowMs`; defaults to `Date.now`. */
	now?: () => number
}

export interface SessionScanCache<T> {
	/** The cached scan for `root` if it is within the TTL and the store directory mtime did not change. */
	get(root: string, nowMs?: number): T | undefined
	/** Store one scan result, stamped with the current time and the store directory mtime. */
	set(root: string, value: T, nowMs?: number): void
	clear(root?: string): void
}

interface CachedSessionScan<T> {
	atMs: number
	dirMtimeMs: number
	value: T
}

/**
 * In-memory TTL cache of a session-store scan, keyed by root. A hit is served only while the TTL has not elapsed
 * and the store directory mtime is unchanged; a missing or unreadable root invalidates the entry so the caller's
 * next scan reports the real failure instead of stale data.
 */
export function createSessionScanCache<T>(options: SessionScanCacheOptions): SessionScanCache<T> {
	const entries = new Map<string, CachedSessionScan<T>>()
	const clock = (nowMs?: number): number => nowMs ?? options.now?.() ?? Date.now()
	const dirMtimeOf = (root: string): number | undefined => {
		try {
			return statSync(root).mtimeMs
		} catch {
			return undefined
		}
	}
	return {
		get(root, nowMs) {
			const entry = entries.get(root)
			if (entry === undefined) return undefined
			if (options.ttlMs <= 0 || clock(nowMs) - entry.atMs >= options.ttlMs) {
				entries.delete(root)
				return undefined
			}
			if (dirMtimeOf(root) !== entry.dirMtimeMs) {
				entries.delete(root)
				return undefined
			}
			return entry.value
		},
		set(root, value, nowMs) {
			if (options.ttlMs <= 0) return
			const dirMtimeMs = dirMtimeOf(root)
			if (dirMtimeMs === undefined) return
			entries.set(root, { atMs: clock(nowMs), dirMtimeMs, value })
		},
		clear(root) {
			if (root === undefined) entries.clear()
			else entries.delete(root)
		},
	}
}

/** Enough to hold a session header; the rest of the file is never read. */
const HEADER_BYTES = 8 * 1024

export const SESSIONS_DIR_ENV = "GS_MONITOR_SESSIONS_DIR"
/** Override of Gentle Shell's presence directory (live session and task heartbeats). */
export const PRESENCE_DIR_ENV = "GS_MONITOR_PRESENCE_DIR"
/** A presence heartbeat older than this belongs to a dead process and is never live. */
export const PRESENCE_STALE_MS = 2 * 60_000
const DEFAULT_AGENT_DIR = ".gentle-shell"
const PROJECT_DIR_PATTERN = /^--.*--$/

export interface SessionActivity {
	project: string
	lastActivityMs: number
	file: string
}

export interface ScanSessionOptions {
	/** The moment the window ends; defaults to now. */
	nowMs?: number
	/** How far back activity counts; defaults to one refresh interval. */
	windowMs?: number
}

/**
 * The directory that holds every project's session folder:
 *
 * 1. `GS_MONITOR_SESSIONS_DIR` when set (the test and power-user override).
 * 2. The parent of `ctx.sessionManager.getSessionDir()`: Pi answers with the cwd's own project folder
 *    (`.../sessions/--home-dona-Proyectos-koru--`), and the monitor watches the whole store.
 * 3. `~/.gentle-shell/agent/sessions`.
 */
export function resolveSessionsRoot(options: {
	env?: MonitorEnv
	sessionDir?: string
	homeDir?: string
}): string {
	const override = options.env?.[SESSIONS_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return resolve(override)

	const sessionDir = options.sessionDir?.trim()
	if (sessionDir !== undefined && sessionDir.length > 0) {
		return PROJECT_DIR_PATTERN.test(basename(sessionDir)) ? dirname(sessionDir) : sessionDir
	}

	return join(options.homeDir ?? homedir(), DEFAULT_AGENT_DIR, "agent", "sessions")
}

/**
 * Sessions whose last activity falls inside `[now - window, now]`, most recent first.
 *
 * The sessions root itself must be readable: an unreadable root throws, so the caller reports
 * "no disponible" with the cause. An unreadable subdirectory is skipped, and a file whose header cannot
 * be parsed still counts, labelled by the folder it lives in.
 */
export function scanSessionActivity(root: string, options: ScanSessionOptions = {}): SessionActivity[] {
	const nowMs = options.nowMs ?? Date.now()
	const windowMs = options.windowMs ?? SESSIONS_INTERVAL_MS
	const since = nowMs - windowMs
	const sessions: SessionActivity[] = []

	for (const file of sessionFiles(root)) {
		let lastActivityMs: number
		try {
			lastActivityMs = Math.round(statSync(file).mtimeMs)
		} catch {
			continue
		}
		if (lastActivityMs < since) continue
		sessions.push({ project: projectOf(file, root), lastActivityMs, file })
	}

	return sessions.sort((left, right) => right.lastActivityMs - left.lastActivityMs)
}



export interface LivePresence {
	/** Hashes (`sha256(sessionId)`) of sessions whose presence heartbeat is fresh. */
	sessionHashes: Set<string>
	/** Task ids a fresh presence record still tracks as `running`. */
	runningTaskIds: Set<string>
}

export interface LivePresenceOptions {
	nowMs?: number
	staleMs?: number
}

/** `sha256(sessionId)`, the session hash Gentle Shell writes in its presence files. */
export function presenceSessionHash(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex")
}

/**
 * The presence directory that tracks live sessions and their running tasks, or undefined when the store is a
 * custom directory that has no presence sibling. `GS_MONITOR_PRESENCE_DIR` overrides it for tests and power users.
 */
export function resolvePresenceRoot(options: {
	env?: MonitorEnv
	homeDir?: string
	sessionsRoot?: string
}): string | undefined {
	const override = options.env?.[PRESENCE_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return resolve(override)
	if (options.sessionsRoot !== undefined) {
		if (basename(options.sessionsRoot) !== "sessions") return undefined
		return join(dirname(options.sessionsRoot), "gentle-agents", "presence")
	}
	const home = options.homeDir?.trim() || options.env?.HOME?.trim() || homedir()
	return join(home, DEFAULT_AGENT_DIR, "agent", "gentle-agents", "presence")
}

/**
 * Reads Gentle Shell's presence directory: one `*.header.json` per incarnation with a heartbeat and a
 * `*.activity.json` listing the tasks that incarnation still tracks. A missing directory means no presence
 * information (the caller falls back to the store's own records); malformed individual files are skipped because
 * presence is rewritten live by another process.
 */
export function readLivePresence(root: string, options: LivePresenceOptions = {}): LivePresence | undefined {
	const nowMs = options.nowMs ?? Date.now()
	const staleMs = options.staleMs ?? PRESENCE_STALE_MS
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
	const sessionHashes = new Set<string>()
	const runningTaskIds = new Set<string>()
	for (const name of names.filter((entry) => entry.endsWith(".header.json")).sort()) {
		let header: Record<string, unknown>
		try {
			header = JSON.parse(readFileSync(join(root, name), "utf8")) as Record<string, unknown>
		} catch {
			continue
		}
		const sessionHash = typeof header?.sessionHash === "string" ? header.sessionHash : undefined
		const heartbeat = typeof header?.heartbeat === "number" ? header.heartbeat : undefined
		if (sessionHash === undefined || heartbeat === undefined || !Number.isFinite(heartbeat)) continue
		if (nowMs - heartbeat > staleMs) continue
		sessionHashes.add(sessionHash)
		const activityName = `${name.slice(0, -".header.json".length)}.activity.json`
		let activity: Record<string, unknown>
		try {
			activity = JSON.parse(readFileSync(join(root, activityName), "utf8")) as Record<string, unknown>
		} catch {
			continue
		}
		const tasks = (activity?.activity as { tasks?: unknown } | undefined)?.tasks
		if (!Array.isArray(tasks)) continue
		for (const entry of tasks) {
			const summary = (entry as { summary?: Record<string, unknown> } | null)?.summary
			const id = typeof summary?.id === "string" ? summary.id : undefined
			if (id !== undefined && id.length > 0 && summary?.status === "running") runningTaskIds.add(id)
		}
	}
	return { sessionHashes, runningTaskIds }
}

/** The status line (count) plus one line per session (project and last-activity clock time). */
export function formatSessionLines(sessions: SessionActivity[], command = "session-monitor"): string[] {
	const header =
		sessions.length === 0
			? `${command} · sin actividad en el último intervalo`
			: `${command} · ${sessions.length} ${sessions.length === 1 ? "sesión" : "sesiones"} con actividad`
	return [header, ...sessions.map((session) => `${session.project} · ${clockLabel(session.lastActivityMs)}`)]
}

/** Local wall clock, `HH:MM`. */
export function clockLabel(ms: number): string {
	const date = new Date(ms)
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

/** Every `*.jsonl` one level under the root, plus any directly inside it (a custom session directory). */
function sessionFiles(root: string): string[] {
	const files: string[] = []
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name)
		if (entry.isFile()) {
			if (entry.name.endsWith(".jsonl")) files.push(full)
			continue
		}
		if (!entry.isDirectory()) continue
		let children
		try {
			children = readdirSync(full, { withFileTypes: true })
		} catch {
			continue
		}
		for (const child of children) {
			if (child.isFile() && child.name.endsWith(".jsonl")) files.push(join(full, child.name))
		}
	}
	return files
}

/** The project label: the `cwd` of the session header, or else the folder the session lives in. */
function projectOf(file: string, root: string): string {
	const cwd = readHeaderCwd(file)
	if (cwd !== undefined) {
		const name = basename(cwd)
		if (name.length > 0) return name
		return cwd
	}
	const folder = basename(dirname(file))
	if (dirname(file) === root) return folder || "sin proyecto"
	return projectFromSessionsDir(folder)
}

/** `--home-dona-Proyectos-koru--` cannot be decoded back into a path, so it stays verbatim inside the dashes. */
export function projectFromSessionsDir(folder: string): string {
	return folder.replace(/^-+|-+$/g, "") || "sin proyecto"
}

/** The `cwd` of a session header, read from the first line only. */
function readHeaderCwd(file: string): string | undefined {
	let descriptor: number | undefined
	try {
		descriptor = openSync(file, "r")
		const buffer = Buffer.alloc(HEADER_BYTES)
		const read = readSync(descriptor, buffer, 0, HEADER_BYTES, 0)
		const line = buffer.subarray(0, read).toString("utf8").split("\n")[0] ?? ""
		const header = JSON.parse(line) as { cwd?: unknown }
		const cwd = typeof header?.cwd === "string" ? header.cwd.trim() : ""
		return cwd.length > 0 ? cwd : undefined
	} catch {
		return undefined
	} finally {
		if (descriptor !== undefined) {
			try {
				closeSync(descriptor)
			} catch {
				// Nothing left to do with a handle that cannot be closed.
			}
		}
	}
}
