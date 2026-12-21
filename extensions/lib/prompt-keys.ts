/**
 * The keyboard transport a pending prompt is answered with: read the screen, move the highlight to the chosen
 * alternative, press Enter.
 *
 * The transports and their precedence are the ones `prompt-autoanswer.ts` already uses, and the kitty prefix comes
 * from `kitty.ts`: herdr first when `HERDR_PANE_ID` is set (its pane identity is explicit, while kitty env is often
 * inherited from the outer terminal a herdr pane lives in), then kitty (`kitten @`) — but only after `kitten @ ls`
 * answers, so a kitty without remote control falls through instead of swallowing the keys — then tmux when
 * `TMUX_PANE` is set. Every command is bounded by `PROMPT_TIMEOUT_MS`, and every failure is returned as a cause:
 * nothing here throws into the session (S19).
 *
 * Selecting is deliberately narrow. The screen is read before every key, the target is pressed only when a line
 * starts with the prompt's selection arrow and carries the label, and `Down` is pressed at most `MAX_DOWNS` times. If
 * the label is not on the screen at all, nothing is pressed and the cause says so — a prompt that is not the one that
 * was announced is never typed into.
 */

import type { MonitorEnv } from "./env.ts"
import type { Exec, ExecResult } from "./exec.ts"
import { kittyBaseArgs, KITTY_COMMAND, KITTY_TIMEOUT_MS } from "./kitty.ts"
import { firstLine } from "./monitor.ts"
import type { PromptAlternative } from "./prompt-watch.ts"

/** One terminal that owns the session: how to read it and how to send it a key. */
export interface PromptTransport {
	/** The transport name, for the report line: `kitty`, `herdr` or `tmux`. */
	name: string
	command: string
	capture: string[]
	send(key: string): string[]
	/** The availability probe, run before this transport is chosen. */
	probe?: string[]
}

export interface PromptTransportResolution {
	transport?: PromptTransport
	/** Why no transport is available, or why kitty was skipped; always one line. */
	cause: string
}

export interface PromptSelection {
	ok: boolean
	/** Why the alternative could not be applied; present only when `ok` is false. */
	cause?: string
}

export const ENTER_KEY = "Enter"
export const DOWN_KEY = "Down"
export const POLL_INTERVAL_MS = 150
/** Twenty reads of 150 ms: the alternative is looked for during three seconds. */
export const MAX_POLLS = 20
export const MAX_DOWNS = 3
export const SCREEN_LINES = 15
export const PROMPT_TIMEOUT_MS = KITTY_TIMEOUT_MS

/** The arrow the prompt paints on the selected line. */
const SELECTED_PREFIX = "→"

/**
 * The first transport that answers, in the order herdr, kitty, tmux. Without any of them the resolution carries the
 * cause of each missing one, so the caller can report one "no disponible" line (S19).
 */
export async function resolvePromptTransport(options: {
	env: MonitorEnv
	exec: Exec
	cwd: string
	timeoutMs?: number
}): Promise<PromptTransportResolution> {
	const timeoutMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS
	const herdrPane = options.env.HERDR_PANE_ID?.trim()
	if (herdrPane !== undefined && herdrPane.length > 0) {
		return {
			transport: {
				name: "herdr",
				command: options.env.HERDR_BIN_PATH?.trim() || "herdr",
				capture: ["pane", "read", herdrPane],
				send: (key) => ["pane", "send-keys", herdrPane, key],
			},
			cause: "HERDR_PANE_ID presente",
		}
	}

	const kitty = kittyTransport(options.env)
	let cause = "sin KITTY_LISTEN_ON ni KITTY_WINDOW_ID"
	if (kitty !== undefined) {
		const probe = await runCommand(options, kitty.command, kitty.probe ?? [], timeoutMs)
		if (probe.ok && probe.stdout.trim().length > 0) return { transport: kitty, cause }
		cause = `kitty no responde (${probe.cause ?? "sin salida"})`
	}

	const tmuxPane = options.env.TMUX_PANE?.trim()
	if (tmuxPane !== undefined && tmuxPane.length > 0) {
		return {
			transport: {
				name: "tmux",
				command: "tmux",
				capture: ["capture-pane", "-p", "-t", tmuxPane],
				send: (key) => ["send-keys", "-t", tmuxPane, key],
			},
			cause,
		}
	}

	return { cause: `${cause}, sin HERDR_PANE_ID ni TMUX_PANE` }
}

/** `kitten @` capture and keys for this window; undefined outside a kitty with remote control. */
function kittyTransport(env: MonitorEnv): PromptTransport | undefined {
	const base = kittyBaseArgs(env)
	if (base === undefined) return undefined
	const windowId = env.KITTY_WINDOW_ID?.trim()
	const match = windowId !== undefined && windowId.length > 0 ? ["--match", `id:${windowId}`] : []
	return {
		name: "kitty",
		command: KITTY_COMMAND,
		probe: [...base, "ls", "--output-format", "json"],
		capture: [...base, "get-text", ...match],
		send: (key) => [...base, "send-key", ...match, key],
	}
}

/**
 * Moves the highlight to the chosen alternative and presses Enter, reading the screen before every key. Nothing is
 * pressed when the label is not on the screen, and the first unreadable screen ends the attempt with its cause.
 */
export async function selectAlternative(options: {
	transport: PromptTransport
	alternative: PromptAlternative
	exec: Exec
	cwd: string
	sleep: (ms: number) => Promise<void>
	timeoutMs?: number
}): Promise<PromptSelection> {
	const timeoutMs = options.timeoutMs ?? PROMPT_TIMEOUT_MS
	const label = options.alternative.label
	let downs = 0
	for (let poll = 0; poll < MAX_POLLS; poll += 1) {
		const screen = await readScreen(options, timeoutMs)
		if ("cause" in screen) return { ok: false, cause: screen.cause }
		const lines = screen.lines
		if (lines.some((line) => isSelected(line, label))) {
			const pressed = await sendKey(options, ENTER_KEY, timeoutMs)
			return pressed.ok ? { ok: true } : { ok: false, cause: pressed.cause }
		}
		if (!lines.some((line) => line.includes(label))) {
			return {
				ok: false,
				cause: `la alternativa «${label}» no está en el prompt de ${options.transport.name}`,
			}
		}
		if (downs >= MAX_DOWNS) break
		downs += 1
		const pressed = await sendKey(options, DOWN_KEY, timeoutMs)
		if (!pressed.ok) return { ok: false, cause: pressed.cause }
		await options.sleep(POLL_INTERVAL_MS)
	}
	return { ok: false, cause: `no se pudo seleccionar «${label}» en ${MAX_POLLS} lecturas de ${options.transport.name}` }
}

/** Whether one normalized screen line is the prompt's selection arrow followed by the label. */
export function isSelected(line: string, label: string): boolean {
	const trimmed = line.trim()
	if (!trimmed.startsWith(SELECTED_PREFIX)) return false
	return trimmed.slice(SELECTED_PREFIX.length).trim().includes(label)
}

/** The last `SCREEN_LINES` non-empty lines of the pane, each with its runs of whitespace collapsed. */
async function readScreen(
	options: { transport: PromptTransport; exec: Exec; cwd: string },
	timeoutMs: number,
): Promise<{ lines: string[] } | { cause: string }> {
	const result = await runCommand(options, options.transport.command, options.transport.capture, timeoutMs)
	if (!result.ok) return { cause: `no se pudo leer el prompt de ${options.transport.name}: ${result.cause ?? "sin salida"}` }
	return {
		lines: result.stdout
			.split("\n")
			.map((line) => line.replace(/\s+/g, " ").trim())
			.filter((line) => line.length > 0)
			.slice(-SCREEN_LINES),
	}
}

async function sendKey(
	options: { transport: PromptTransport; exec: Exec; cwd: string },
	key: string,
	timeoutMs: number,
): Promise<{ ok: boolean; cause?: string }> {
	const result = await runCommand(options, options.transport.command, options.transport.send(key), timeoutMs)
	return result.ok
		? { ok: true }
		: { ok: false, cause: `no se pudo enviar ${key} con ${options.transport.name}: ${result.cause ?? "sin salida"}` }
}

/** Runs one command with the prompt timeout and reports success instead of throwing. */
async function runCommand(
	options: { exec: Exec; cwd: string },
	command: string,
	args: readonly string[],
	timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; cause?: string }> {
	let result: ExecResult
	try {
		result = await options.exec(command, [...args], { cwd: options.cwd, timeoutMs })
	} catch (error) {
		return { ok: false, stdout: "", cause: firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida" }
	}
	const code = result.status
	const failed = result.error?.timedOut === true || result.error?.code === "ENOENT" || code !== 0
	const stdout = typeof result.stdout === "string" ? result.stdout : ""
	const stderr = typeof result.stderr === "string" ? result.stderr : ""
	const cause =
		result.error?.code === "ENOENT"
			? `${command} no está instalado`
			: result.error?.timedOut === true
				? `${command} no respondió en ${timeoutMs} ms`
				: firstLine(stderr) || firstLine(result.error?.message ?? "") || firstLine(stdout) || `exit ${String(code)}`
	return { ok: !failed, stdout, cause }
}
