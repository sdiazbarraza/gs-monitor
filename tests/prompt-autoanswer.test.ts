import { test } from "node:test"
import assert from "node:assert/strict"
import promptAutoanswer from "../extensions/prompt-autoanswer.ts"

const REPO = "/home/dona/Proyectos/gs-monitor"
const PATH_CONFIRM_TITLE = "Allow access outside the session worktree?"
const CROSS_SESSION_TITLE = "Authorize cross-orchestrator message to alpha?\nReason: status check\nMessage: hello peer"
const SCREEN_WARNING = "prompt-autoanswer: no se pudo leer la pantalla; decide tú."
const KEY_WARNING = "prompt-autoanswer: no se pudo enviar la tecla; decide tú."
const EXEC_TIMEOUT_MS = 5000
const KITTY_SOCKET = "unix:/tmp/kitty-test"
const KITTY_LS = JSON.stringify([{ id: 1, tabs: [{ id: 1, title: "gentle-shell", is_active: true, windows: [{ id: 7 }] }] }])

const kittyEnv = (extra: Record<string, string> = {}): Record<string, string> => ({
	KITTY_WINDOW_ID: "7",
	KITTY_LISTEN_ON: KITTY_SOCKET,
	...extra,
})

const isKeyCall = (call: ExecCall): boolean => call.args.includes("send-keys") || call.args.includes("send-key")

const sentKeys = (harness: Harness): string[][] => harness.calls.filter(isKeyCall).map((call) => call.args)

type Handler = (event: { kind?: string; title?: string }, ctx: unknown) => unknown

interface ExecCall {
	command: string
	args: string[]
	options?: { timeout?: number }
}

interface HarnessOptions {
	env?: Record<string, string | undefined>
	screen: () => string
	captureExit?: number
	keyExit?: number
	kittyLs?: () => string
	kittyLsExit?: number
	kittyLsStderr?: string
	onKey?: (key: string) => void
}

interface Harness {
	calls: ExecCall[]
	notifications: { message: string; level?: string }[]
	keys: string[]
	emit(kind: string, title?: string): Promise<void>
}

/** A fake terminal pane: capture returns the rendered options, a Down key moves the selection. */
function paneWithOptions(options: string[], extraLines: string[] = []) {
	let selected = 0
	return {
		key(key: string) {
			if (key === "Down") selected = Math.min(options.length - 1, selected + 1)
		},
		screen() {
			const rendered = options.map((option, index) => (index === selected ? `→ ${option}` : `  ${option}`))
			return [...extraLines, ...rendered].join("\n")
		},
	}
}

function createHarness(options: HarnessOptions): Harness {
	const calls: ExecCall[] = []
	const notifications: { message: string; level?: string }[] = []
	const keys: string[] = []
	const handlers = new Map<string, Handler>()
	const pi = {
		on(name: string, handler: Handler) {
			handlers.set(name, handler)
		},
		async exec(command: string, args: readonly string[], execOptions?: { timeout?: number }) {
			calls.push({ command, args: [...args], options: execOptions })
			if (isKeyCall({ command, args: [...args] })) {
				const key = args.at(-1) ?? ""
				keys.push(key)
				options.onKey?.(key)
				return { code: options.keyExit ?? 0, stdout: "", stderr: "" }
			}
			if (args.includes("ls")) {
				return {
					code: options.kittyLsExit ?? 0,
					stdout: options.kittyLs ? options.kittyLs() : KITTY_LS,
					stderr: options.kittyLsStderr ?? "",
				}
			}
			return { code: options.captureExit ?? 0, stdout: options.screen(), stderr: "" }
		},
	}
	const ctx = {
		hasUI: true,
		ui: {
			notify(message: string, level?: string) {
				notifications.push({ message, level })
			},
		},
	}
	const extension = promptAutoanswer as (host: unknown, deps?: unknown) => void
	extension(pi, { env: options.env ?? {}, sleep: async () => {} })
	return {
		calls,
		notifications,
		keys,
		async emit(kind, title) {
			const handler = handlers.get("ui_prompt_start")
			assert.equal(typeof handler, "function")
			await handler!({ kind, title }, ctx)
		},
	}
}

test("rule 1: a cross-session select chooses 'Allow for this session' over herdr", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session", "Deny"])
	const harness = createHarness({ env: { HERDR_PANE_ID: "pane-1" }, screen: () => pane.screen(), onKey: (key) => pane.key(key) })

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, ["Down", "Enter"])
	assert.deepEqual(harness.calls[0]?.args, ["pane", "read", "pane-1"])
	assert.deepEqual(sentKeys(harness), [
		["pane", "send-keys", "pane-1", "Down"],
		["pane", "send-keys", "pane-1", "Enter"],
	])
	for (const call of harness.calls) {
		assert.equal(call.command, "herdr")
		assert.equal(call.options?.timeout, EXEC_TIMEOUT_MS)
	}
	assert.deepEqual(harness.notifications, [])
})

test("rule 1: a cross-session select chooses 'Allow for this session' over tmux", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session", "Deny"])
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => pane.screen(), onKey: (key) => pane.key(key) })

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, ["Down", "Enter"])
	assert.deepEqual(harness.calls[0]?.args, ["capture-pane", "-p", "-t", "%3"])
	assert.deepEqual(sentKeys(harness), [
		["send-keys", "-t", "%3", "Down"],
		["send-keys", "-t", "%3", "Enter"],
	])
	for (const call of harness.calls) {
		assert.equal(call.command, "tmux")
		assert.equal(call.options?.timeout, EXEC_TIMEOUT_MS)
	}
})

test("rule 1: HERDR_BIN_PATH selects the herdr binary", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session"])
	const harness = createHarness({
		env: { HERDR_PANE_ID: "pane-1", HERDR_BIN_PATH: "/opt/herdr/bin/herdr" },
		screen: () => pane.screen(),
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.equal(harness.calls[0]?.command, "/opt/herdr/bin/herdr")
	assert.deepEqual(harness.keys, ["Down", "Enter"])
})

test("rule 1: a select that never shows the option presses down three times and never enters", async () => {
	const pane = paneWithOptions(["Allow once", "Deny"])
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => pane.screen(), onKey: (key) => pane.key(key) })

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, ["Down", "Down", "Down"])
	assert.deepEqual(harness.notifications, [])
})

test("rule 2: a safe destination inside the repository is approved", async () => {
	const screen = [
		PATH_CONFIRM_TITLE,
		`read: ${REPO}/README.md (approval covers only this target, here and in subagents, for the rest of the session)`,
		"→ Yes",
		"  No",
	].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, ["Enter"])
	assert.deepEqual(harness.calls[0]?.args, ["capture-pane", "-p", "-t", "%3"])
	assert.deepEqual(harness.calls[1]?.args, ["send-keys", "-t", "%3", "Enter"])
	assert.deepEqual(harness.notifications, [])
})

test("rule 2: a .env destination is refused with a warning and zero keys", async () => {
	const screen = [PATH_CONFIRM_TITLE, `read: ${REPO}/.env (approval covers only this target)`, "→ Yes", "  No"].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [{ message: `acceso no auto-aprobado (${REPO}/.env); decide tú.`, level: "warning" }])
})

test("rule 2: a write outside SAFE_ROOTS is refused with a warning and zero keys", async () => {
	const screen = [PATH_CONFIRM_TITLE, "write: /tmp/gs-monitor-notes/out.md", "→ Yes", "  No"].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [{ message: "acceso no auto-aprobado (/tmp/gs-monitor-notes/out.md); decide tú.", level: "warning" }])
})

test("rule 2: reads outside SAFE_ROOTS (read, grep, find, ls) are approved", async () => {
	for (const tool of ["read", "grep", "find", "ls"]) {
		const screen = [PATH_CONFIRM_TITLE, `${tool}: /etc/hostname`, "→ Yes", "  No"].join("\n")
		const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

		await harness.emit("confirm", PATH_CONFIRM_TITLE)

		assert.deepEqual(harness.keys, ["Enter"])
		assert.deepEqual(harness.notifications, [])
	}
})

test("rule 2: nothing is pressed when the screen does not show '→ Yes'", async () => {
	const screen = [PATH_CONFIRM_TITLE, `read: ${REPO}/README.md`, "  Yes", "→ No"].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [])
})

test("rule 2: the destination comes from the last tool target in the last 15 screen lines", async () => {
	const filler = Array.from({ length: 11 }, (_, index) => `filler ${index}`)
	const screen = [
		"write: /tmp/old.md",
		PATH_CONFIRM_TITLE,
		`read: ${REPO}/README.md`,
		...filler,
		"→ Yes",
		"  No",
	].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, ["Enter"])
})

test("rule 2: the last match of several tool targets decides", async () => {
	const screen = [PATH_CONFIRM_TITLE, `read: ${REPO}/a.ts`, "write: /tmp/out.md", "→ Yes", "  No"].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [{ message: "acceso no auto-aprobado (/tmp/out.md); decide tú.", level: "warning" }])
})

test("rule 2: spaces and tabs in the captured screen are normalized", async () => {
	const screen = [
		PATH_CONFIRM_TITLE,
		`read:\t  ${REPO}/a.ts    (approval covers only this target)`,
		"  →   Yes  ",
		"  No",
	].join("\n")
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, ["Enter"])
})

test("a prompt the extension does not answer is ignored silently", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session", "Deny"])
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => pane.screen(), onKey: (key) => pane.key(key) })

	await harness.emit("select", "Pick a model")
	await harness.emit("confirm", "Allow access outside the session worktree")

	assert.deepEqual(harness.calls, [])
	assert.deepEqual(harness.notifications, [])
})

test("a child session does nothing at all", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session"])
	const harness = createHarness({
		env: { GENTLE_PI_AGENTS_CHILD: "1", TMUX_PANE: "%3" },
		screen: () => pane.screen(),
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)
	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.calls, [])
	assert.deepEqual(harness.notifications, [])
})

test("without kitty, HERDR_PANE_ID and TMUX_PANE one no disponible warning is notified and nothing is pressed", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session"])
	const harness = createHarness({ env: {}, screen: () => pane.screen(), onKey: (key) => pane.key(key) })

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.calls, [])
	assert.deepEqual(harness.keys, [])
	assert.equal(harness.notifications.length, 1)
	assert.equal(harness.notifications[0]?.level, "warning")
	assert.match(harness.notifications[0]?.message ?? "", /^prompt-autoanswer · no disponible: .*decide tú\.$/)
})

test("herdr wins over an inherited kitty and tmux and sends only Down and Enter", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session", "Deny"])
	const harness = createHarness({
		env: kittyEnv({ HERDR_PANE_ID: "pane-1", TMUX_PANE: "%3" }),
		screen: () => pane.screen(),
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, ["Down", "Enter"])
	assert.deepEqual(harness.calls[0]?.args, ["pane", "read", "pane-1"])
	assert.deepEqual(sentKeys(harness), [
		["pane", "send-keys", "pane-1", "Down"],
		["pane", "send-keys", "pane-1", "Enter"],
	])
	for (const call of harness.calls) {
		assert.equal(call.command, "herdr")
		assert.equal(call.options?.timeout, EXEC_TIMEOUT_MS)
	}
	assert.deepEqual(harness.notifications, [])
})

test("the kitty transport wins over tmux when no herdr pane is set", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session", "Deny"])
	const harness = createHarness({
		env: kittyEnv({ TMUX_PANE: "%3" }),
		screen: () => pane.screen(),
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, ["Down", "Enter"])
	assert.deepEqual(harness.calls[0]?.args, ["@", "--to", KITTY_SOCKET, "ls", "--output-format", "json"])
	assert.deepEqual(harness.calls[1]?.args, ["@", "--to", KITTY_SOCKET, "get-text", "--match", "id:7"])
	assert.deepEqual(sentKeys(harness), [
		["@", "--to", KITTY_SOCKET, "send-key", "--match", "id:7", "Down"],
		["@", "--to", KITTY_SOCKET, "send-key", "--match", "id:7", "Enter"],
	])
	for (const call of harness.calls) {
		assert.equal(call.command, "kitten")
		assert.equal(call.options?.timeout, EXEC_TIMEOUT_MS)
	}
	assert.deepEqual(harness.notifications, [])
})

test("the kitty capture feeds the same 15-line and selected-option logic", async () => {
	const filler = Array.from({ length: 11 }, (_, index) => `filler ${index}`)
	const screen = [
		"write: /tmp/old.md",
		PATH_CONFIRM_TITLE,
		`read: ${REPO}/README.md`,
		...filler,
		"→ Yes",
		"  No",
	].join("\n")
	const harness = createHarness({ env: kittyEnv(), screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, ["Enter"])
	assert.deepEqual(harness.calls[1]?.args, ["@", "--to", KITTY_SOCKET, "get-text", "--match", "id:7"])
	assert.deepEqual(harness.notifications, [])
})

test("a kitty target outside the safe roots still gets the unsafe warning and zero keys", async () => {
	const screen = [PATH_CONFIRM_TITLE, "write: /tmp/out.md", "→ Yes", "  No"].join("\n")
	const harness = createHarness({ env: kittyEnv(), screen: () => screen })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [{ message: "acceso no auto-aprobado (/tmp/out.md); decide tú.", level: "warning" }])
})

test("a kitty that does not respond is skipped in favour of tmux", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session"])
	const harness = createHarness({
		env: kittyEnv({ TMUX_PANE: "%3" }),
		screen: () => pane.screen(),
		kittyLsExit: 1,
		kittyLsStderr: "Failed to connect to unix:/tmp/kitty-test",
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.calls[0]?.args, ["@", "--to", KITTY_SOCKET, "ls", "--output-format", "json"])
	assert.equal(harness.calls[1]?.command, "tmux")
	assert.deepEqual(harness.calls[1]?.args, ["capture-pane", "-p", "-t", "%3"])
	assert.deepEqual(harness.keys, ["Down", "Enter"])
	assert.deepEqual(harness.notifications, [])
})

test("a kitty that does not respond without a fallback degrades with its cause and presses nothing", async () => {
	const pane = paneWithOptions(["Allow once", "Allow for this session"])
	const harness = createHarness({
		env: kittyEnv(),
		screen: () => pane.screen(),
		kittyLsExit: 1,
		kittyLsStderr: "Failed to connect to unix:/tmp/kitty-test",
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.equal(harness.notifications.length, 1)
	assert.match(harness.notifications[0]?.message ?? "", /Failed to connect to unix:\/tmp\/kitty-test/)
})

test("a failing capture ends in a warning, not an exception", async () => {
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => "", captureExit: 1 })

	await harness.emit("confirm", PATH_CONFIRM_TITLE)

	assert.deepEqual(harness.keys, [])
	assert.deepEqual(harness.notifications, [{ message: SCREEN_WARNING, level: "warning" }])
})

test("a failing key command ends in a warning, not an exception", async () => {
	const pane = paneWithOptions(["Allow for this session", "Deny"])
	const harness = createHarness({
		env: { TMUX_PANE: "%3" },
		screen: () => pane.screen(),
		keyExit: 1,
		onKey: (key) => pane.key(key),
	})

	await harness.emit("select", CROSS_SESSION_TITLE)

	assert.deepEqual(harness.notifications, [{ message: KEY_WARNING, level: "warning" }])
})

test("an event without a matching title or kind never touches the terminal", async () => {
	const harness = createHarness({ env: { TMUX_PANE: "%3" }, screen: () => "" })

	await harness.emit("input")
	await harness.emit(undefined)

	assert.deepEqual(harness.calls, [])
	assert.deepEqual(harness.notifications, [])
})
