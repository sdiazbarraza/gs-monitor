/**
 * Prompt Auto-answer extension
 *
 * Answers two of the three blocking prompts Gentle Shell asks the human, and nothing else:
 *
 * 1. Cross-session message authorization: a `select` whose title starts with
 *    "Authorize cross-orchestrator message to" is answered with "Allow for this session".
 * 2. File access outside the session worktree: a `confirm` titled exactly
 *    "Allow access outside the session worktree?" is approved with Enter only when the screen
 *    shows "→ Yes" and the destination is safe (see SAFE_ROOTS / SAFE_TARGET / SENSITIVE_TARGET).
 *
 * Decision date: 2026-12-11.
 *
 * It deliberately does NOT answer the RDD review-consent select: that decision belongs to the human
 * and an extension must not sign it. A prompt that matches neither rule is ignored silently.
 *
 * SAFE_ROOTS lists the repository root and its worktrees directory; edit the array to add the
 * directories this machine may read and write without asking (one absolute path per entry).
 *
 * Keys go through `pi.exec` to the terminal that owns the session. herdr (HERDR_PANE_ID, binary in
 * HERDR_BIN_PATH, else `herdr`) is chosen first because its pane identity is explicit while kitty env is
 * often inherited from the outer terminal; then the kitty transport (`kitten @`) but only when its remote
 * control answers; then tmux when TMUX_PANE is set. Everything is bounded by
 * COMMAND_TIMEOUT_MS, and every failure ends in one "no disponible" warning, never in an exception. In a
 * child session (GENTLE_PI_AGENTS_CHILD=1) the extension does nothing.
 */

import { registerWorkspaceSessionStart } from "./lib/workspace.ts"

/** Roots whose targets may be auto-approved for any tool. Add this machine's directories here. */
const SAFE_ROOTS: readonly string[] = [
	"/home/dona/Proyectos/gs-monitor",
	"/home/dona/Proyectos/gs-monitor.worktrees",
]

/** Tools this extension may auto-approve at all, inside SAFE_ROOTS or outside them. */
const SAFE_TARGET: readonly string[] = ["read", "write", "edit", "grep", "find", "ls"]

/** Tools allowed outside SAFE_ROOTS; a write or edit outside the roots is never auto-approved. */
const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"]

/** File and directory names never auto-approved, even inside SAFE_ROOTS. */
const SENSITIVE_TARGET: readonly string[] = [
	".env",
	".netrc",
	".npmrc",
	".pypirc",
	".git-credentials",
	"credentials",
	"id_rsa",
	"id_ed25519",
	".ssh",
	".aws",
	".gnupg",
]

/** Extensions of files never auto-approved, even inside SAFE_ROOTS. */
const SENSITIVE_TARGET_EXTENSIONS: readonly string[] = [".pem", ".key", ".p12", ".pfx"]

/** Title prefix of the cross-session message select. */
const CROSS_SESSION_TITLE_PREFIX = "Authorize cross-orchestrator message to"

/** Exact title of the outside-worktree confirmation. */
const PATH_CONFIRM_TITLE = "Allow access outside the session worktree?"

/** Option the cross-session select is answered with. */
const ALLOW_SESSION_LABEL = "Allow for this session"

/** Option the confirmation is approved with. */
const CONFIRM_APPROVE_LABEL = "Yes"

/** Tool target line printed by the confirmation, e.g. "read: /some/path (approval …)". */
const TARGET_PATTERN_SOURCE = "(read|write|edit|grep|find|ls): \\/[^ ]+"

const ENTER_KEY = "Enter"
const DOWN_KEY = "Down"
const COMMAND_TIMEOUT_MS = 5000
const POLL_INTERVAL_MS = 150
/** 20 polls of 150 ms: the option is looked for during three seconds. */
const MAX_POLLS = 20
const MAX_DOWNS = 3
const SCREEN_LINES = 15

const NO_TRANSPORT_PREFIX = "prompt-autoanswer · no disponible: "
const SCREEN_WARNING = "prompt-autoanswer: no se pudo leer la pantalla; decide tú."
const KEY_WARNING = "prompt-autoanswer: no se pudo enviar la tecla; decide tú."
const ERROR_WARNING_PREFIX = "prompt-autoanswer: "

export interface PromptEvent {
	kind?: string
	title?: string
}

export interface PromptContext {
	cwd?: string
	ui?: { notify?: (message: string, level?: string) => void }
	sessionManager?: {
		getSessionId?(): string
		getCwd?(): string
		getSessionDir?(): string
	}
}

export interface ExecResult {
	code?: number | null
	killed?: boolean
	stdout?: string
	stderr?: string
}

export interface ExtensionHost {
	on(event: string, handler: (event: PromptEvent, ctx: PromptContext) => unknown): void
	exec(command: string, args: readonly string[], options?: { timeout?: number }): Promise<ExecResult>
}

export interface PromptAutoanswerDeps {
	env?: Record<string, string | undefined>
	sleep?: (ms: number) => Promise<void>
}

interface Transport {
	command: string
	capture: string[]
	send: (key: string) => string[]
	probe?: string[]
}

interface ToolTarget {
	tool: string
	path: string
}

type Rule = "cross-session" | "path-confirm"

/** Registers the only handler: `ui_prompt_start`, which fires around blocking extension prompts. */
export function promptAutoanswer(pi: ExtensionHost, deps: PromptAutoanswerDeps = {}): void {
	const env = deps.env ?? process.env
	const sleep = deps.sleep ?? defaultSleep
	registerWorkspaceSessionStart(pi as { on(event: string, handler: (event: unknown, ctx: PromptContext) => unknown): unknown }, env)
	pi.on("ui_prompt_start", (event, ctx) => handlePrompt(pi, event, ctx, env, sleep))
}

export default promptAutoanswer

async function handlePrompt(
	pi: ExtensionHost,
	event: PromptEvent,
	ctx: PromptContext,
	env: Record<string, string | undefined>,
	sleep: (ms: number) => Promise<void>,
): Promise<void> {
	try {
		if (env.GENTLE_PI_AGENTS_CHILD === "1") return
		const rule = matchRule(event)
		if (!rule) return
		const resolved = await resolveTransport(pi, env)
		if (resolved.transport === undefined) {
			notify(ctx, `${NO_TRANSPORT_PREFIX}${resolved.cause}; decide tú.`)
			return
		}
		if (rule === "cross-session") await chooseSessionOption(pi, resolved.transport, ctx, sleep)
		else await approvePathConfirm(pi, resolved.transport, ctx, sleep)
	} catch (error) {
		notify(ctx, `${ERROR_WARNING_PREFIX}${errorMessage(error)}; decide tú.`)
	}
}

function matchRule(event: PromptEvent): Rule | undefined {
	const title = typeof event.title === "string" ? event.title : ""
	if (event.kind === "select" && title.startsWith(CROSS_SESSION_TITLE_PREFIX)) return "cross-session"
	if (event.kind === "confirm" && title === PATH_CONFIRM_TITLE) return "path-confirm"
	return undefined
}

/**
 * herdr is preferred when HERDR_PANE_ID is set: the pane identity is explicit, while kitty env is often
 * inherited from the outer terminal a herdr pane lives in. Then kitty, but only after `kitten @ ls` answers: a
 * kitty without remote control must fall through to tmux instead of swallowing the key presses. Without any
 * transport the cause of each unavailable one is reported in a single warning.
 */
async function resolveTransport(
	pi: ExtensionHost,
	env: Record<string, string | undefined>,
): Promise<{ transport?: Transport; cause: string }> {
	const herdrPane = env.HERDR_PANE_ID?.trim()
	if (herdrPane) {
		return {
			transport: {
				command: env.HERDR_BIN_PATH?.trim() || "herdr",
				capture: ["pane", "read", herdrPane],
				send: (key) => ["pane", "send-keys", herdrPane, key],
			},
			cause: "HERDR_PANE_ID presente",
		}
	}

	const kitty = kittyTransport(env)
	let cause = "sin KITTY_LISTEN_ON ni KITTY_WINDOW_ID"
	if (kitty !== undefined) {
		const probe = await runCommand(pi, kitty.command, kitty.probe ?? [])
		if (probe.ok && probe.stdout.trim().length > 0) return { transport: kitty, cause }
		cause = `kitty no responde (${probe.cause ?? "sin salida"})`
	}

	const tmuxPane = env.TMUX_PANE?.trim()
	if (tmuxPane) {
		return {
			transport: {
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
function kittyTransport(env: Record<string, string | undefined>): Transport | undefined {
	const listenOn = env.KITTY_LISTEN_ON?.trim()
	const windowId = env.KITTY_WINDOW_ID?.trim()
	if ((listenOn === undefined || listenOn.length === 0) && (windowId === undefined || windowId.length === 0)) {
		return undefined
	}
	const base = ["@", ...(listenOn !== undefined && listenOn.length > 0 ? ["--to", listenOn] : [])]
	const match = windowId !== undefined && windowId.length > 0 ? ["--match", `id:${windowId}`] : []
	return {
		command: "kitten",
		probe: [...base, "ls", "--output-format", "json"],
		capture: [...base, "get-text", ...match],
		send: (key) => [...base, "send-key", ...match, key],
	}
}

/** Polls the pane until the given option is the selected line, then presses Enter once. */
async function chooseSessionOption(
	pi: ExtensionHost,
	transport: Transport,
	ctx: PromptContext,
	sleep: (ms: number) => Promise<void>,
): Promise<void> {
	let downs = 0
	for (let poll = 0; poll < MAX_POLLS; poll += 1) {
		const lines = await readScreen(pi, transport)
		if (!lines) return notify(ctx, SCREEN_WARNING)
		if (hasSelected(lines, ALLOW_SESSION_LABEL)) {
			if (!(await sendKey(pi, transport, ENTER_KEY))) notify(ctx, KEY_WARNING)
			return
		}
		if (downs < MAX_DOWNS) {
			downs += 1
			if (!(await sendKey(pi, transport, DOWN_KEY))) return notify(ctx, KEY_WARNING)
		}
		await sleep(POLL_INTERVAL_MS)
	}
}

/** Approves the outside-worktree confirmation only with "→ Yes" and a safe tool target. */
async function approvePathConfirm(
	pi: ExtensionHost,
	transport: Transport,
	ctx: PromptContext,
	sleep: (ms: number) => Promise<void>,
): Promise<void> {
	for (let poll = 0; poll < MAX_POLLS; poll += 1) {
		const lines = await readScreen(pi, transport)
		if (!lines) return notify(ctx, SCREEN_WARNING)
		if (!hasSelected(lines, CONFIRM_APPROVE_LABEL)) {
			await sleep(POLL_INTERVAL_MS)
			continue
		}
		const target = lastToolTarget(lines)
		if (!target) return
		if (!isSafeTarget(target.tool, target.path)) return notify(ctx, unsafeWarning(target.path))
		if (!(await sendKey(pi, transport, ENTER_KEY))) notify(ctx, KEY_WARNING)
		return
	}
}

/** Last SCREEN_LINES non-empty screen lines, each with runs of whitespace collapsed. */
async function readScreen(pi: ExtensionHost, transport: Transport): Promise<string[] | undefined> {
	const result = await runCommand(pi, transport.command, transport.capture)
	if (!result.ok) return undefined
	return result.stdout
		.split("\n")
		.map(normalizeLine)
		.filter((line) => line.length > 0)
		.slice(-SCREEN_LINES)
}

async function sendKey(pi: ExtensionHost, transport: Transport, key: string): Promise<boolean> {
	const result = await runCommand(pi, transport.command, transport.send(key))
	return result.ok
}

/** Runs one command with the 5 s timeout and reports success instead of throwing. */
async function runCommand(
	pi: ExtensionHost,
	command: string,
	args: readonly string[],
): Promise<{ ok: boolean; stdout: string; cause?: string }> {
	try {
		const result = await pi.exec(command, args, { timeout: COMMAND_TIMEOUT_MS })
		const code = typeof result?.code === "number" ? result.code : 0
		const failed = result?.killed === true || code !== 0
		const stdout = typeof result?.stdout === "string" ? result.stdout : ""
		const stderr = typeof result?.stderr === "string" ? result.stderr : ""
		return { ok: !failed, stdout, cause: firstLine(stderr) || firstLine(stdout) || `exit ${code}` }
	} catch (error) {
		return { ok: false, stdout: "", cause: errorMessage(error) }
	}
}

/** First non-empty line of a command output, so a warning stays on one line. */
function firstLine(text: string): string {
	return (
		text
			.split("\n")
			.map((line) => line.trim())
			.find((line) => line.length > 0) ?? ""
	)
}

function normalizeLine(line: string): string {
	return line.replace(/\s+/g, " ").trim()
}

function hasSelected(lines: readonly string[], label: string): boolean {
	return lines.includes(`→ ${label}`)
}

/** The last "tool: /path" match of the captured lines; the confirmation prints exactly one. */
function lastToolTarget(lines: readonly string[]): ToolTarget | undefined {
	const pattern = new RegExp(TARGET_PATTERN_SOURCE, "g")
	let found: ToolTarget | undefined
	for (const line of lines) {
		for (const match of line.matchAll(pattern)) {
			const tool = match[1] ?? ""
			found = { tool, path: match[0].slice(tool.length + 2) }
		}
	}
	return found
}

function isSafeTarget(tool: string, target: string): boolean {
	if (!SAFE_TARGET.includes(tool)) return false
	if (isSensitiveTarget(target)) return false
	if (isInsideSafeRoot(target)) return true
	return READ_ONLY_TOOLS.includes(tool)
}

function isSensitiveTarget(target: string): boolean {
	return target.split("/").some(isSensitiveName)
}

function isSensitiveName(name: string): boolean {
	const lower = name.toLowerCase()
	if (!lower) return false
	if (SENSITIVE_TARGET.includes(lower)) return true
	if (lower.startsWith(".env.")) return true
	return SENSITIVE_TARGET_EXTENSIONS.some((extension) => lower.endsWith(extension))
}

function isInsideSafeRoot(target: string): boolean {
	const normalized = normalizePath(target)
	return SAFE_ROOTS.some((root) => {
		const safe = normalizePath(root)
		return normalized === safe || normalized.startsWith(`${safe}/`)
	})
}

/** Collapses "." and ".." segments without importing a path module. Targets are absolute POSIX paths. */
function normalizePath(path: string): string {
	const segments: string[] = []
	for (const segment of path.split("/")) {
		if (segment === "" || segment === ".") continue
		if (segment === "..") segments.pop()
		else segments.push(segment)
	}
	return `/${segments.join("/")}`
}

function unsafeWarning(target: string): string {
	return `acceso no auto-aprobado (${target}); decide tú.`
}

function notify(ctx: PromptContext, message: string): void {
	ctx.ui?.notify?.(message, "warning")
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function defaultSleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, ms)
	})
}
