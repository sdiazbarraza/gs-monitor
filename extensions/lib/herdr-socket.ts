/**
 * Read-only view of herdr's live panes over its socket API.
 *
 * herdr already knows the live panes: `herdr api snapshot` (and `herdr pane list`) answer over the socket with one
 * record per pane. Reading that snapshot replaces scanning Gentle Shell's session store as the source of live
 * sessions. The socket is only read, never written: the monitor only runs the read-only `api snapshot` command of
 * the herdr binary, and the binary and socket path come from the environment herdr exports to every pane.
 *
 * Detection is explicit: `HERDR_SOCKET_PATH` (or `HERDR_ENV=1` with the default socket location) signals that the
 * socket is the session source. Outside herdr none of that is present and the caller keeps its store-scan path
 * unchanged. Inside herdr a missing or unreadable socket degrades to an unavailable result with its cause so the
 * caller reports one `no disponible` line and never breaks the session.
 */

import { accessSync, constants, statSync } from "node:fs"
import { homedir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { readIntervalMs, type MonitorEnv } from "./env.ts"
import type { Exec } from "./exec.ts"

/** Socket path herdr exports to every pane. */
export const HERDR_SOCKET_ENV = "HERDR_SOCKET_PATH"
/** herdr binary override; defaults to `herdr` on PATH. */
export const HERDR_BIN_ENV = "HERDR_BIN_PATH"
/** Timeout of the read-only `herdr api snapshot` call. */
export const HERDR_SNAPSHOT_TIMEOUT_ENV = "GS_MONITOR_HERDR_TIMEOUT_MS"
export const HERDR_SNAPSHOT_TIMEOUT_MS = 5_000
/** Bounded wait of the snapshot read on the turn-end notice refresh path (S3). */
export const HERDR_TURN_END_TIMEOUT_ENV = "GS_MONITOR_HERDR_TURN_END_TIMEOUT_MS"
export const HERDR_TURN_END_TIMEOUT_MS = 1_500

/** Per-pane fields the herdr snapshot exposes (S2). */
export interface HerdrPaneSession {
	pane_id: string
	tab_id: string | undefined
	workspace_id: string | undefined
	agent: string | undefined
	agent_status: string | undefined
	cwd: string | undefined
	foreground_cwd: string | undefined
	terminal_title: string | undefined
	revision: number | undefined
	state_change_seq: number | undefined
}

export type HerdrReadResult =
	| { status: "outside" }
	| { status: "ok"; panes: HerdrPaneSession[]; socketPath: string; workspace: string | undefined }
	| { status: "unavailable"; cause: string; socketPath: string }

/** The socket path herdr exports, or undefined outside herdr's socket environment. */
export function herdrSocketPath(options: { env?: MonitorEnv; homeDir?: string } = {}): string | undefined {
	const raw = options.env?.[HERDR_SOCKET_ENV]?.trim()
	if (raw !== undefined && raw.length > 0) return resolve(raw)
	if (options.env?.HERDR_ENV?.trim() === "1") {
		return join(options.homeDir ?? options.env?.HOME?.trim() ?? homedir(), ".config", "herdr", "herdr.sock")
	}
	return undefined
}

/** The herdr binary: `HERDR_BIN_PATH` when set, else `herdr` from PATH. */
export function herdrBinary(env?: MonitorEnv): string {
	const raw = env?.[HERDR_BIN_ENV]?.trim()
	return raw !== undefined && raw.length > 0 ? raw : "herdr"
}

/** The resolved, executable herdr binary, or the cause explaining why it cannot be run (S5). */
export type HerdrBinaryResolution = { binary: string } | { cause: string }

/**
 * Resolves the herdr binary before executing it: a bare `HERDR_BIN_PATH` command name is searched in PATH, an
 * explicit path must be an existing executable regular file, and unset searches `herdr` in PATH; an
 * unresolvable binary is reported instead of executed (S5).
 */
export function resolveHerdrBinary(env?: MonitorEnv): HerdrBinaryResolution {
	const raw = env?.[HERDR_BIN_ENV]?.trim()
	const rawPath = env?.PATH ?? ""
	if (raw !== undefined && raw.length > 0) {
		if (raw.includes("/") || raw.includes("\\")) {
			const candidate = resolve(raw)
			const problem = executableProblem(candidate)
			if (problem !== undefined) return { cause: `binario de herdr no ejecutable: ${candidate}: ${problem}` }
			return { binary: candidate }
		}
		const found = findOnPath(raw, rawPath)
		if (found !== undefined) return { binary: found }
		return { cause: `binario ${raw} no encontrado en PATH (${shownPath(rawPath)})` }
	}
	const found = findOnPath("herdr", rawPath)
	if (found !== undefined) return { binary: found }
	return { cause: `binario herdr no encontrado en PATH (${shownPath(rawPath)})` }
}

function findOnPath(command: string, rawPath: string): string | undefined {
	const entries = rawPath
		.split(delimiter)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0)
	for (const entry of entries) {
		const candidate = resolve(join(entry, command))
		if (executableProblem(candidate) === undefined) return candidate
	}
	return undefined
}

function shownPath(rawPath: string): string {
	return rawPath.trim().length === 0 ? "vacío" : rawPath
}

function executableProblem(candidate: string): string | undefined {
	try {
		const stats = statSync(candidate)
		if (!stats.isFile()) return "no es un archivo regular"
		accessSync(candidate, constants.X_OK)
		return undefined
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

/** The workspace scope already derived from `HERDR_WORKSPACE_ID`; undefined outside a workspace. */
export function herdrWorkspaceId(env?: MonitorEnv): string | undefined {
	const raw = env?.HERDR_WORKSPACE_ID?.trim()
	return raw !== undefined && raw.length > 0 ? raw : undefined
}

/** `herdr api snapshot`: the snapshot carries `agents` and `panes`; fields are merged per `pane_id`. */
export function parseHerdrSnapshot(stdout: string): HerdrPaneSession[] {
	const payload = parseEnvelope(stdout)
	const snapshot = payload.snapshot === undefined ? payload : payload.snapshot
	if (!isRecord(snapshot)) throw new Error("herdr respondió un snapshot inválido: no es un objeto")
	const agentsRaw = snapshot.agents
	const panesRaw = snapshot.panes
	if (agentsRaw !== undefined && !Array.isArray(agentsRaw)) {
		throw new Error("herdr respondió un snapshot inválido: agents no es un arreglo")
	}
	if (panesRaw !== undefined && !Array.isArray(panesRaw)) {
		throw new Error("herdr respondió un snapshot inválido: panes no es un arreglo")
	}
	if (!Array.isArray(agentsRaw) && !Array.isArray(panesRaw)) {
		throw new Error("herdr respondió un snapshot inválido: faltan los arreglos agents o panes")
	}
	return mergePanes(arrayOf(panesRaw), arrayOf(agentsRaw))
}

/** `herdr pane list`: the panes array directly under `result` (or `result.snapshot`). */
export function parseHerdrPaneList(stdout: string): HerdrPaneSession[] {
	const payload = parseEnvelope(stdout)
	let panesRaw: unknown
	if (payload.panes !== undefined) {
		panesRaw = payload.panes
	} else if (payload.snapshot !== undefined) {
		if (!isRecord(payload.snapshot)) {
			throw new Error("herdr respondió una lista de paneles inválida: snapshot no es un objeto")
		}
		panesRaw = payload.snapshot.panes
	}
	if (!Array.isArray(panesRaw)) {
		throw new Error("herdr respondió una lista de paneles inválida: falta el arreglo panes")
	}
	return mergePanes(arrayOf(panesRaw), [])
}

/**
 * Reads the live panes once over the socket API. It never throws: a socket that is absent inside herdr or a call
 * that fails comes back as `unavailable` with its cause, and outside herdr as `outside`.
 */
export async function readHerdrSessions(options: {
	env?: MonitorEnv
	exec: Exec
	cwd?: string
	homeDir?: string
	/** Overrides the env/default timeout of this snapshot read. */
	timeoutMs?: number
}): Promise<HerdrReadResult> {
	const socketPath = herdrSocketPath({ env: options.env, homeDir: options.homeDir })
	if (socketPath === undefined) return { status: "outside" }
	try {
		statSync(socketPath)
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error)
		return { status: "unavailable", cause: `${socketPath}: ${cause}`, socketPath }
	}
	const resolvedBinary = resolveHerdrBinary(options.env)
	if ("cause" in resolvedBinary) {
		return { status: "unavailable", cause: `${socketPath}: ${resolvedBinary.cause}`, socketPath }
	}
	const timeoutMs = options.timeoutMs ?? readIntervalMs(options.env, HERDR_SNAPSHOT_TIMEOUT_ENV, HERDR_SNAPSHOT_TIMEOUT_MS)
	let result
	try {
		result = await options.exec(resolvedBinary.binary, ["api", "snapshot"], {
			cwd: options.cwd ?? process.cwd(),
			timeoutMs,
		})
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error)
		return { status: "unavailable", cause: `${socketPath}: ${cause}`, socketPath }
	}
	const failure =
		result.error?.timedOut === true
			? `herdr api snapshot agotó el tiempo (${timeoutMs} ms)`
			: result.status !== 0
				? firstLineOf(result.stderr) ?? result.error?.message ?? `herdr api snapshot terminó con código ${String(result.status)}`
				: undefined
	if (failure !== undefined) return { status: "unavailable", cause: `${socketPath}: ${failure}`, socketPath }
	let panes: HerdrPaneSession[]
	try {
		panes = parseHerdrSnapshot(result.stdout)
	} catch (error) {
		const cause = error instanceof Error ? error.message : String(error)
		return { status: "unavailable", cause: `${socketPath}: ${cause}`, socketPath }
	}
	const workspace = herdrWorkspaceId(options.env)
	const scoped = workspace === undefined ? panes : panes.filter((pane) => pane.workspace_id === workspace)
	return { status: "ok", panes: scoped, socketPath, workspace }
}

/** Persona and topic from a `terminal_title` such as `π - Dona - alfa` (S2). */
export function parseHerdrTitle(title: string | undefined): { persona?: string; topic?: string } {
	const raw = title?.trim()
	if (raw === undefined || raw.length === 0) return {}
	let rest = raw.startsWith("π") ? raw.slice(1).trim() : raw
	rest = rest.replace(/^[-–—|:]\s*/, "").trim()
	const parts = rest
		.split(/\s+[-–—|]\s+/)
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
	if (parts.length === 0) return {}
	if (parts.length === 1) return { topic: parts[0] }
	return { persona: parts[0].toLowerCase(), topic: parts.slice(1).join(" - ") }
}

/** Tracks `revision`/`state_change_seq` per pane to derive the last activity moment across refreshes (S2). */
export interface HerdrActivityTracker {
	observe(pane: HerdrPaneSession, fallbackMs: number | undefined, nowMs: number): number
}

export function createHerdrActivityTracker(): HerdrActivityTracker {
	const seen = new Map<string, { signature: string; lastActivityMs: number }>()
	return {
		observe(pane, fallbackMs, nowMs) {
			const signature = `${pane.revision ?? ""}:${pane.state_change_seq ?? ""}`
			const previous = seen.get(pane.pane_id)
			if (previous === undefined) {
				const lastActivityMs = fallbackMs ?? nowMs
				seen.set(pane.pane_id, { signature, lastActivityMs })
				return lastActivityMs
			}
			if (previous.signature !== signature) {
				previous.signature = signature
				previous.lastActivityMs = nowMs
			}
			return previous.lastActivityMs
		},
	}
}

function parseEnvelope(stdout: string): Record<string, unknown> {
	const parsed = JSON.parse(stdout) as unknown
	if (!isRecord(parsed)) throw new Error("herdr respondió un sobre inválido: no es un objeto JSON")
	const record = parsed
	const error = record.error
	if (error !== undefined && error !== null) {
		if (!isRecord(error)) {
			const detail = typeof error === "string" ? error : JSON.stringify(error)
			throw new Error(`herdr respondió error: ${detail ?? String(error)}`)
		}
		if (typeof error.message !== "string") throw new Error("herdr respondió error: error sin mensaje")
		throw new Error(`herdr respondió error: ${error.message}`)
	}
	if (record.result !== undefined) {
		if (!isRecord(record.result)) throw new Error("herdr respondió un sobre inválido: result no es un objeto")
		return record.result
	}
	return record
}

function mergePanes(
	panes: Record<string, unknown>[],
	agents: Record<string, unknown>[],
): HerdrPaneSession[] {
	const byPane = new Map<string, Record<string, unknown>>()
	for (const entry of [...panes, ...agents]) {
		const paneId = textOf(entry.pane_id)
		if (paneId === undefined) continue
		const current = byPane.get(paneId) ?? {}
		const merged: Record<string, unknown> = { ...current }
		for (const [key, value] of Object.entries(entry)) {
			if (value !== undefined && value !== null) merged[key] = value
		}
		byPane.set(paneId, merged)
	}
	const sessions: HerdrPaneSession[] = []
	for (const [paneId, entry] of byPane) {
		sessions.push({
			pane_id: paneId,
			tab_id: textOf(entry.tab_id),
			workspace_id: textOf(entry.workspace_id),
			agent: textOf(entry.agent),
			agent_status: textOf(entry.agent_status),
			cwd: textOf(entry.cwd),
			foreground_cwd: textOf(entry.foreground_cwd),
			terminal_title: textOf(entry.terminal_title),
			revision: numberOrUndefined(entry.revision),
			state_change_seq: numberOrUndefined(entry.state_change_seq),
		})
	}
	return sessions
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function arrayOf(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return []
	return value
		.filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object" && !Array.isArray(entry))
}

function textOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

function numberOrUndefined(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function firstLineOf(text: string): string | undefined {
	const line = text
		.split("\n")
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0)
	return line
}
