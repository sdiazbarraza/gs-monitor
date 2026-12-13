/**
 * Read-only view of the kitty tabs through the remote-control CLI.
 *
 * `kitten @ ls --output-format json` reports every OS window, and each OS window its tabs: id, title,
 * whether the tab is the active one, and the windows it holds. The monitor only needs the tab title and
 * its active flag, so the payload is parsed defensively and every failure (no remote control, kitten
 * missing or timing out, an unexpected payload) becomes a single "no disponible" line with the cause.
 *
 * The socket comes from `KITTY_LISTEN_ON` (kitty exports it to the processes it starts when `listen_on`
 * is configured); `KITTY_WINDOW_ID` lets `kitten` find the socket on its own. Without either variable the
 * session is not running under a controllable kitty and there is nothing to report.
 */

import type { MonitorEnv } from "./env.ts"
import type { Exec, ExecResult } from "./exec.ts"
import { degradedLine, errorCause, firstLine } from "./monitor.ts"

export const KITTY_COMMAND = "kitten"
export const KITTY_TIMEOUT_MS = 5000

export interface KittyWindow {
	id?: number
	title?: string
	cmdline?: string[]
}

export interface KittyTab {
	id?: number
	title?: string
	is_active?: boolean
	is_focused?: boolean
	windows?: KittyWindow[]
}

export interface KittyOsWindow {
	id?: number
	is_active?: boolean
	tabs?: KittyTab[]
}

/** The `kitten @` prefix for this session, or undefined when no kitty remote control is configured. */
export function kittyBaseArgs(env: MonitorEnv | undefined): string[] | undefined {
	const listenOn = env?.KITTY_LISTEN_ON?.trim()
	const windowId = env?.KITTY_WINDOW_ID?.trim()
	if ((listenOn === undefined || listenOn.length === 0) && (windowId === undefined || windowId.length === 0)) {
		return undefined
	}
	return ["@", ...(listenOn !== undefined && listenOn.length > 0 ? ["--to", listenOn] : [])]
}

export function kittyLsArgs(env: MonitorEnv | undefined): string[] | undefined {
	const base = kittyBaseArgs(env)
	if (base === undefined) return undefined
	return [...base, "ls", "--output-format", "json"]
}

/** The JSON tree, or the reason it cannot be used. Entries that are not objects are skipped. */
export function parseKittyLs(stdout: string): KittyOsWindow[] | { error: string } {
	let value: unknown
	try {
		value = JSON.parse(stdout)
	} catch (error) {
		return { error: `no es JSON (${errorCause(error)})` }
	}
	if (!Array.isArray(value)) return { error: "se esperaba una lista de ventanas" }
	return value.filter(isRecord) as KittyOsWindow[]
}

/** One line per tab, in the same `prefix · detail` shape as the other monitor lines. */
export function kittyTabLines(osWindows: readonly KittyOsWindow[], command = "kitty"): string[] {
	const tabs = osWindows.flatMap((osWindow) => (Array.isArray(osWindow.tabs) ? osWindow.tabs : []))
	if (tabs.length === 0) return [`${command} · sin pestañas`]
	return tabs.map((tab) => `${command} · ${tabTitle(tab)} · ${tab.is_active === true ? "activa" : "inactiva"}`)
}

export interface LoadKittyTabLinesOptions {
	env?: MonitorEnv
	exec: Exec
	cwd: string
	command?: string
	timeoutMs?: number
}

/**
 * Lists the kitty tabs as monitor lines. When kitty's remote control is not configured at all this
 * returns no lines (the session is not under a controllable kitty); every configured-but-failing case
 * returns one "no disponible" line carrying the cause.
 */
export async function loadKittyTabLines(options: LoadKittyTabLinesOptions): Promise<string[]> {
	const command = options.command ?? "kitty"
	const args = kittyLsArgs(options.env)
	if (args === undefined) return [degradedLine(command, "sin control remoto (KITTY_LISTEN_ON ni KITTY_WINDOW_ID)")]

	const timeoutMs = options.timeoutMs ?? KITTY_TIMEOUT_MS
	let result: ExecResult
	try {
		result = await options.exec(KITTY_COMMAND, args, { cwd: options.cwd, timeoutMs })
	} catch (error) {
		return [degradedLine(command, errorCause(error))]
	}

	if (result.error?.code === "ENOENT") return [degradedLine(command, "kitten no está instalado")]
	if (result.error?.timedOut === true) return [degradedLine(command, `kitten ls no respondió en ${timeoutMs} ms`)]
	if (result.status !== 0) {
		const cause =
			firstLine(result.stderr) || firstLine(result.error?.message ?? "") || `kitten exit ${result.status ?? "sin código"}`
		return [degradedLine(command, cause)]
	}

	const parsed = parseKittyLs(result.stdout)
	if ("error" in parsed) return [degradedLine(command, `kitten ls devolvió una respuesta inesperada: ${parsed.error}`)]
	return kittyTabLines(parsed, command)
}

function tabTitle(tab: KittyTab): string {
	const title = typeof tab.title === "string" ? tab.title.trim() : ""
	return title.length > 0 ? title : "sin título"
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null
}
