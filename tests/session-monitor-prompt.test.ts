import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import { highRiskItem, matchAlternative, parsePromptAnnouncements, PROMPT_MESSAGE_TYPE } from "../extensions/lib/prompt-watch.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const PROJECT_FOLDER = "--home-dona-Proyectos-koru--"
const SESSION_ID = "01a27171-0000-7000-8000-0000000000aa"
const PEER_SESSION_ID = "01a27171-0000-7000-8000-0000000000bb"
const KITTY_TIMEOUT_MS = 5000

const CHOICE_QUESTION = {
	question: "¿Cómo publico?",
	options: [{ label: "Hacer push a main" }, { label: "Abrir PR" }, { label: "Cancelar" }],
}

interface ExecCall {
	command: string
	args: string[]
	timeoutMs?: number
}

type ExecScript = (command: string, args: string[]) => Partial<ExecResult> | Promise<Partial<ExecResult>>

function makeExec(script: ExecScript, calls: ExecCall[]): Exec {
	return async (command, args, options) => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs })
		const result = await script(command, args)
		return { status: result.status ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error }
	}
}

/** A kitten that answers the probe, prints `screen()` and records every key it is sent. */
function kittenExec(screen: (keys: string[]) => string, keys: string[], calls: ExecCall[]): Exec {
	return makeExec((command, args) => {
		if (command !== "kitten") return { status: 1, stderr: `${command} no se usa en esta prueba` }
		const verb = args.find((arg) => arg === "ls" || arg === "get-text" || arg === "send-key")
		if (verb === "ls") return { stdout: "[]" }
		if (verb === "get-text") return { stdout: screen(keys) }
		if (verb === "send-key") {
			keys.push(args.at(-1) ?? "")
			return { stdout: "" }
		}
		return { status: 1, stderr: "argumentos inesperados" }
	}, calls)
}

interface FakeUI {
	ui: {
		notify(message: string, level?: string): void
		setStatus(key: string, text: string | undefined): void
		setWidget(key: string, lines: string[] | undefined): void
	}
	statuses: { key: string; text: string | undefined }[]
	widgets: { key: string; lines: string[] | undefined }[]
	notices: { message: string; level?: string }[]
	lastStatus(key: string): string | undefined
	lastWidget(key: string): string[] | undefined
	/** Every text this session's UI ever painted for one key, statuses and widget lines alike. */
	painted(key: string): string[]
}

function makeUI(): FakeUI {
	const statuses: FakeUI["statuses"] = []
	const widgets: FakeUI["widgets"] = []
	const notices: FakeUI["notices"] = []
	const ui = {
		notify(message: string, level?: string) {
			notices.push({ message, level })
		},
		setStatus(key: string, text: string | undefined) {
			statuses.push({ key, text })
		},
		setWidget(key: string, lines: string[] | undefined) {
			widgets.push({ key, lines })
		},
	}
	return {
		ui,
		statuses,
		widgets,
		notices,
		lastStatus(key) {
			return statuses.filter((entry) => entry.key === key).at(-1)?.text
		},
		lastWidget(key) {
			return widgets.filter((entry) => entry.key === key).at(-1)?.lines
		},
		painted(target) {
			const texts = statuses.filter((item) => item.key === target).map((item) => item.text)
			const lines = widgets.filter((item) => item.key === target).flatMap((item) => item.lines ?? [])
			return [...texts, ...lines].filter((text): text is string => typeof text === "string")
		},
	}
}

interface FakeTimerHandle {
	fn: () => void
	ms: number
	cleared: boolean
	unref(): void
}

function makeTimers() {
	const list: FakeTimerHandle[] = []
	const timers = {
		setInterval(fn: () => void, ms: number): FakeTimerHandle {
			const handle: FakeTimerHandle = { fn, ms, cleared: false, unref() {} }
			list.push(handle)
			return handle
		},
		clearInterval(handle: unknown) {
			;(handle as FakeTimerHandle).cleared = true
		},
	}
	return {
		timers: timers as unknown as MonitorTimers,
		list,
		live: () => list.filter((handle) => !handle.cleared),
		async tick() {
			for (const handle of list.filter((entry) => !entry.cleared)) handle.fn()
			await flush()
		},
	}
}

async function flush(): Promise<void> {
	for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

interface RegisteredCommand {
	description?: string
	handler(args: string, ctx: unknown): Promise<void> | void
}

/**
 * The stub Pi API. It exposes the command surface and the events a session runtime emits: `ui_prompt_start`,
 * `ui_prompt_end`, `message_start` and `session_shutdown`. There is no terminal: every key goes through the
 * injected fake `exec`.
 */
function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const used: string[] = []
	const sent: { message: { customType?: string; content?: unknown }; options?: unknown }[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			used.push(`registerCommand:${name}`)
			commands.set(name, options)
		},
		sendMessage(message: { customType?: string; content?: unknown }, options?: unknown) {
			sent.push({ message, options })
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			used.push(`on:${event}`)
			const registered = handlers.get(event) ?? []
			registered.push(handler)
			handlers.set(event, registered)
		},
	}
	return {
		api,
		commands,
		used,
		sent,
		async run(name: string, args: string, ctx: unknown) {
			const command = commands.get(name)
			assert.ok(command, `${name} was not registered`)
			await command.handler(args, ctx)
		},
		async emit(event: string, payload: unknown, ctx: unknown) {
			const registered = handlers.get(event) ?? []
			assert.ok(registered.length > 0, `${event} has no handler`)
			for (const handler of registered) await handler(payload, ctx)
			await flush()
		},
	}
}

interface Store {
	root: string
	prompts: string
	tasks: string
	projectDir: string
	/** One subagent task record: the delegation that names the orchestrator of this session. */
	writeTask(options: { id: string; parentSessionId: string; sessionPath: string; lastStep?: string }): void
	writeSession(options: { sessionId?: string; cwd?: string; ask?: unknown; tool?: string }): string
	record(sessionId?: string): Record<string, unknown>
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-prompt-"))
	const root = join(base, "sessions")
	const prompts = join(base, "prompts")
	const projectDir = join(root, PROJECT_FOLDER)
	const tasks = join(base, "tasks")
	mkdirSync(projectDir, { recursive: true })
	mkdirSync(tasks, { recursive: true })
	return {
		root,
		prompts,
		tasks,
		projectDir,
		writeTask(options) {
			writeFileSync(
				join(tasks, `${options.id}.json`),
				JSON.stringify({
					task: {
						id: options.id,
						agent: "gentle-ai-worker",
						label: "report",
						cwd: KORU_CWD,
						parentSessionId: options.parentSessionId,
						status: "running",
						createdAt: NOW - 120_000,
						startedAt: NOW - 120_000,
						endedAt: null,
						model: "m",
						sessionPath: options.sessionPath,
						error: null,
						result: null,
						lastStep: options.lastStep ?? "starting",
						lastActivityAt: NOW - 60_000,
						turns: 0,
						toolCalls: 0,
						tokens: 0,
						cost: 0,
					},
					thread: { items: [] },
				}),
			)
		},
		writeSession(options) {
			const sessionId = options.sessionId ?? SESSION_ID
			const cwd = options.cwd ?? KORU_CWD
			const tool = options.tool ?? "ask_user_choice"
			const file = join(projectDir, `${sessionId}.jsonl`)
			const header = { type: "session", version: 3, id: sessionId, timestamp: new Date(NOW).toISOString(), cwd }
			const lines = [JSON.stringify(header)]
			if (options.ask !== undefined) {
				lines.push(
					JSON.stringify({
						type: "message",
						id: "e1",
						parentId: null,
						timestamp: new Date(NOW).toISOString(),
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "call_1", name: tool, arguments: options.ask }],
						},
					}),
				)
			}
			writeFileSync(file, `${lines.join("\n")}\n`)
			return file
		},
		record(sessionId = SESSION_ID) {
			return JSON.parse(readFileSync(join(this.prompts, `${sessionId}.json`), "utf8")) as Record<string, unknown>
		},
	}
}

function makeContext(ui: FakeUI, options: { sessionId?: string; file?: string | undefined; dir?: string }) {
	const sessionId = options.sessionId ?? SESSION_ID
	return {
		cwd: KORU_CWD,
		ui: ui.ui,
		sessionManager: {
			getCwd: () => KORU_CWD,
			getSessionDir: () => options.dir ?? "",
			getSessionId: () => sessionId,
			getSessionFile: () => options.file,
		},
	}
}

function promptStart(kind: string, title: string) {
	return { type: "ui_prompt_start", reason: "ui_prompt", kind, title }
}

function promptEnd(kind: string, title: string) {
	return { type: "ui_prompt_end", reason: "ui_prompt", kind, title }
}

/** An inbound cross-session message exactly as Gentle Shell hands it to `message_start`. */
function orchestratorMessage(text: string, senderSessionId = PEER_SESSION_ID) {
	return {
		type: "message_start",
		message: {
			role: "custom",
			customType: "gentle-agents.orchestrator-message",
			content: `Session message from ${senderSessionId} (correlation m-1): ${text}`,
			display: true,
			details: {
				gentleAgents: {
					direction: "incoming",
					message: text,
					senderSessionId,
					recipientSessionId: SESSION_ID,
					correlationId: "m-1",
				},
			},
			timestamp: NOW,
		},
	}
}

/** One activation of the monitor with a pending question already recorded in the session file. */
async function activate(
	store: Store,
	ui: FakeUI,
	options: {
		exec?: Exec
		extraEnv?: Record<string, string | undefined>
		sessionId?: string
		tool?: string
		ask?: unknown
	} = {},
) {
	const timers = makeTimers()
	const pi = makePi()
	const file = store.writeSession({
		sessionId: options.sessionId,
		tool: options.tool,
		ask: "ask" in options ? options.ask : CHOICE_QUESTION,
	})
	const calls: ExecCall[] = []
	const exec = options.exec ?? makeExec(() => ({ status: 1, stderr: "sin transporte" }), calls)
	const clock = { now: NOW }
	sessionMonitor(pi.api as never, {
		env: {
			GS_MONITOR_SESSIONS_DIR: store.root,
			GS_MONITOR_PROMPTS_DIR: store.prompts,
			GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks,
			GS_MONITOR_PROGRESS_DIR: join(store.root, "progress"),
			...options.extraEnv,
		},
		exec,
		timers: timers.timers,
		now: () => clock.now,
		sleep: async () => {},
	})
	const ctx = makeContext(ui, { sessionId: options.sessionId, file, dir: store.projectDir })
	await pi.run("session-monitor", "on", ctx)
	return { pi, ctx, timers, calls, clock }
}

function keysOf(calls: ExecCall[]): string[] {
	return calls.filter((call) => call.args.includes("send-key") || call.args.includes("send-keys")).map((call) => call.args.at(-1) ?? "")
}

// ---------------------------------------------------------------- PRESERVE: the ordinary lines are unchanged

test("with no prompt pending the monitor paints nothing, and `off` keeps it that way", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const { pi, ctx, timers } = await activate(store, ui)

		// S21: no count line, no session line, no kitty line.
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(ui.painted("session-monitor").length, 0)
		assert.equal(timers.live().length, 1)

		await pi.run("session-monitor", "off", ctx)
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(timers.live().length, 0)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a blocking prompt is announced once with its type, title and alternatives, and marks the status line", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const { pi, ctx, clock } = await activate(store, ui)

		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		await flush()
		assert.equal(
			ui.lastStatus("session-monitor"),
			"session-monitor · prompt pendiente: custom · ¿Cómo publico? · alternativas: 1 Hacer push a main · 2 Abrir PR · 3 Cancelar",
		)

		// The same prompt announced twice is still one announcement: the coalesced span keeps the first record.
		clock.now = NOW + 60_000
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		const record = store.record()
		assert.equal(record.announcedAtMs, NOW)
		assert.equal(record.sessionId, SESSION_ID)
		assert.equal(record.kind, "custom")
		assert.equal(record.title, "¿Cómo publico?")
		assert.deepEqual(record.alternatives, [
			{ label: "Hacer push a main" },
			{ label: "Abrir PR" },
			{ label: "Cancelar" },
		])
		assert.equal(record.humanOnly, false)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("the status mark disappears and the announcement is withdrawn when the prompt ends", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const { pi, ctx } = await activate(store, ui)
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		assert.ok(existsSync(join(store.prompts, `${SESSION_ID}.json`)))

		await pi.emit("ui_prompt_end", promptEnd("custom", "¿Cómo publico?"), ctx)

		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(existsSync(join(store.prompts, `${SESSION_ID}.json`)), false)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("another watched session receives the announcement in its own context (S15, S22)", async () => {
	const store = makeStore()
	try {
		// The announcing session is the child of the peer: the delegation names the orchestrator.
		store.writeTask({ id: "t1", parentSessionId: PEER_SESSION_ID, sessionPath: join(store.projectDir, `${SESSION_ID}.jsonl`) })
		const first = makeUI()
		const announced = await activate(store, first)
		await announced.pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), announced.ctx)

		// The orchestrator session runs the same monitor over the same store: the announcement is delivered to it.
		const second = makeUI()
		const observer = await activate(store, second, { sessionId: PEER_SESSION_ID })
		const delivered = observer.pi.sent.filter((entry) => entry.message.customType === PROMPT_MESSAGE_TYPE)
		assert.equal(delivered.length, 1, `expected one delivered announcement, got ${JSON.stringify(delivered)}`)
		assert.equal(delivered[0]?.message.display, false, "S13: the prompt announcement is hidden context")
		const content = String(delivered[0]?.message.content)
		// Every delivered monitor message starts with the session header, then the body.
		assert.match(content, /^\[session-[^\]]+\]\n\n/)
		assert.match(content, new RegExp(`prompt de ${SESSION_ID}`))
		assert.match(content, /alternativas: 1 Hacer push a main · 2 Abrir PR · 3 Cancelar/)
		// S21: the announcement is not painted in either session.
		assert.equal(second.lastWidget("session-monitor"), undefined)
		assert.ok(!second.painted("session-monitor").some((line) => line.includes("prompt de ")))
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a prompt without readable alternatives is announced as such and is never answered", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const { pi, ctx, calls } = await activate(store, ui, {
			ask: undefined,
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec: makeExec(() => ({ stdout: "" }), []),
		})
		await pi.emit("ui_prompt_start", promptStart("select", "Select recipient orchestrator"), ctx)

		const record = store.record()
		assert.deepEqual(record.alternatives, [])
		assert.equal(record.humanOnly, false)

		await pi.emit("message_start", orchestratorMessage("1"), ctx)
		assert.deepEqual(keysOf(calls), [])
		assert.match(ui.notices.at(-1)?.message ?? "", /respuesta no aplicable/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("with the monitor off a prompt is not announced and a reply presses nothing", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		const file = store.writeSession({ ask: CHOICE_QUESTION })
		const keys: string[] = []
		const calls: ExecCall[] = []
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_PROMPTS_DIR: store.prompts, KITTY_WINDOW_ID: "8" },
			exec: kittenExec(() => "→ Abrir PR", keys, calls),
			timers: timers.timers,
			now: () => NOW,
			sleep: async () => {},
		})
		const ctx = makeContext(ui, { file, dir: store.projectDir })

		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		await pi.emit("message_start", orchestratorMessage("2"), ctx)

		assert.equal(existsSync(join(store.prompts, `${SESSION_ID}.json`)), false)
		assert.deepEqual(keys, [])
		assert.equal(ui.statuses.length, 0)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S16: applying the orchestrator reply

test("a reply naming an alternative by number is applied with the key that selects it", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		// Option 2 is already highlighted: one Enter applies it.
		const exec = kittenExec(() => "  Hacer push a main\n→ Abrir PR\n  Cancelar", keys, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_LISTEN_ON: "unix:/tmp/kitty-test" },
			exec,
		})
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		calls.length = 0

		await pi.emit("message_start", orchestratorMessage("2"), ctx)

		assert.deepEqual(keys, ["Enter"])
		const keyCall = calls.find((call) => call.args.includes("send-key"))
		assert.deepEqual(keyCall?.args, ["@", "--to", "unix:/tmp/kitty-test", "send-key", "Enter"])
		assert.equal(keyCall?.timeoutMs, KITTY_TIMEOUT_MS)
		assert.match(ui.notices.at(-1)?.message ?? "", /alternativa aplicada.*Abrir PR/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a reply naming an alternative by label moves the highlight and then applies it", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		// The prompt starts on the first option; one Down reaches the third one.
		const exec = kittenExec((sent) => (sent.includes("Down") ? "  Hacer push a main\n  Abrir PR\n→ Cancelar" : "→ Hacer push a main\n  Abrir PR\n  Cancelar"), keys, calls)
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec })
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		calls.length = 0
		keys.length = 0

		await pi.emit("message_start", orchestratorMessage("Cancelar, por favor"), ctx)

		assert.deepEqual(keys, ["Down", "Enter"])
		const sendKeys = calls.filter((call) => call.args.includes("send-key"))
		assert.deepEqual(
			sendKeys.map((call) => call.args),
			[
				["@", "send-key", "--match", "id:8", "Down"],
				["@", "send-key", "--match", "id:8", "Enter"],
			],
		)
		assert.match(ui.notices.at(-1)?.message ?? "", /alternativa aplicada.*Cancelar/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a reply that names the number and the label applies that alternative", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "  Hacer push a main\n→ Abrir PR\n  Cancelar", keys, calls)
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec })
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		calls.length = 0

		await pi.emit("message_start", orchestratorMessage("2 Abrir PR"), ctx)

		assert.deepEqual(keys, ["Enter"])
		assert.match(ui.notices.at(-1)?.message ?? "", /alternativa aplicada.*Abrir PR/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a reply that names no offered alternative sends no key and is reported as not applicable", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Hacer push a main", keys, calls)
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec })
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)

		await pi.emit("message_start", orchestratorMessage("hacé lo que te parezca mejor"), ctx)

		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
		assert.match(ui.notices.at(-1)?.message ?? "", /respuesta no aplicable.*hacé lo que te parezca mejor/)
		assert.match(ui.notices.at(-1)?.message ?? "", /1 Hacer push a main · 2 Abrir PR · 3 Cancelar/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("kitty is preferred, and tmux answers only when kitty does not", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const calls: ExecCall[] = []
		const exec = makeExec((command, args) => {
			if (command === "kitten") return { status: 1, stderr: "Failed to connect to unix:/tmp/kitty-test" }
			if (command === "tmux" && args[0] === "capture-pane") return { stdout: "→ Abrir PR" }
			if (command === "tmux" && args[0] === "send-keys") return { stdout: "" }
			return { status: 1, stderr: "inesperado" }
		}, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_LISTEN_ON: "unix:/tmp/kitty-test", TMUX_PANE: "%3" },
			exec,
		})
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		calls.length = 0

		await pi.emit("message_start", orchestratorMessage("2"), ctx)

		assert.deepEqual(
			calls.map((call) => [call.command, ...call.args]),
			[
				["kitten", "@", "--to", "unix:/tmp/kitty-test", "ls", "--output-format", "json"],
				["tmux", "capture-pane", "-p", "-t", "%3"],
				["tmux", "send-keys", "-t", "%3", "Enter"],
			],
		)
		assert.match(ui.notices.at(-1)?.message ?? "", /alternativa aplicada/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S17: the high-risk gate wins

test("an alternative that touches a high-risk item is not applied and waits for the human", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Deploy to production", keys, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec,
			ask: { question: "¿Publico?", options: [{ label: "Deploy to production" }, { label: "Keep local" }] },
		})
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Publico?"), ctx)

		await pi.emit("message_start", orchestratorMessage("1"), ctx)

		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
		const notice = ui.notices.at(-1)?.message ?? ""
		assert.match(notice, /respuesta no aplicada/)
		assert.match(notice, /riesgo alto 5 \(entrega o entorno\)/)
		assert.match(notice, /1 Deploy to production · 2 Keep local/)
		assert.match(notice, /esperá/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("an alternative that names the risk only in its description is never applied (S17)", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		// The real ask_user_choice schema carries a short label plus the description that explains it.
		const exec = kittenExec(() => "→ Aplicar\n  Saltar", keys, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec,
			ask: {
				question: "¿Limpio?",
				options: [
					{ label: "Aplicar", description: "borra la tabla users" },
					{ label: "Saltar", description: "no toca nada" },
				],
			},
		})
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Limpio?"), ctx)

		await pi.emit("message_start", orchestratorMessage("1"), ctx)

		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
		const notice = ui.notices.at(-1)?.message ?? ""
		assert.match(notice, /respuesta no aplicada/)
		assert.match(notice, /riesgo alto 1 \(datos irreversibles\)/)
		assert.match(notice, /borra la tabla users/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a description that names an irreversible action is never applied (S17)", async () => {
	// The verifier's probes: destroy verbs the wording list missed. None of them may press a key.
	const descriptions = [
		"vacía la tabla users",
		"trunca la tabla de eventos",
		"limpia la tabla users",
		"wipe the users table",
		"sobrescribe el archivo de configuración",
	]
	for (const description of descriptions) {
		const store = makeStore()
		try {
			const ui = makeUI()
			const keys: string[] = []
			const calls: ExecCall[] = []
			const exec = kittenExec(() => "→ Aplicar", keys, calls)
			const { pi, ctx } = await activate(store, ui, {
				extraEnv: { KITTY_WINDOW_ID: "8" },
				exec,
				ask: {
					question: "¿Aplico?",
					options: [
						{ label: "Aplicar", description },
						{ label: "Saltar", description: "no toca nada" },
					],
				},
			})
			await pi.emit("ui_prompt_start", promptStart("custom", "¿Aplico?"), ctx)

			await pi.emit("message_start", orchestratorMessage("1"), ctx)

			assert.deepEqual(keys, [], `a key was pressed for description: ${description}`)
			assert.deepEqual(keysOf(calls), [], `a key was pressed for description: ${description}`)
			assert.match(ui.notices.at(-1)?.message ?? "", /respuesta no aplicada/, `no refusal for: ${description}`)
			assert.match(ui.notices.at(-1)?.message ?? "", /riesgo alto 1 \(datos irreversibles\)/, `wrong item for: ${description}`)
		} finally {
			rmSync(join(store.root, ".."), { recursive: true, force: true })
		}
	}
})

test("a description with no destructive verb and no persisted surface is still applied (S17)", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Aplicar", keys, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec,
			ask: {
				question: "¿Aplico?",
				options: [
					{ label: "Aplicar", description: "muestra el resumen del reporte" },
					{ label: "Saltar", description: "no toca nada" },
				],
			},
		})
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Aplico?"), ctx)

		await pi.emit("message_start", orchestratorMessage("1"), ctx)

		assert.deepEqual(keys, ["Enter"])
		assert.match(ui.notices.at(-1)?.message ?? "", /alternativa aplicada.*Aplicar/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a reply that numbers one alternative and names another presses no key (S16)", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Hacer push a main\n  Abrir PR\n  Cancelar", keys, calls)
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec })
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)

		await pi.emit("message_start", orchestratorMessage("1 Abrir PR"), ctx)

		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
		assert.match(ui.notices.at(-1)?.message ?? "", /respuesta no aplicable/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S18: RDD review consent is human-only

test("an RDD review consent prompt is reported as an exclusive human decision and is never answered", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Grant", keys, calls)
		const { pi, ctx } = await activate(store, ui, {
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec,
			ask: { consent: { schema: "gentle-ai.review-integration.consent/v3" } },
			tool: "ask_user_choice",
		})
		await pi.emit("ui_prompt_start", promptStart("select", "gentle-ai.review-integration.consent/v3"), ctx)

		const record = store.record()
		assert.equal(record.humanOnly, true)
		assert.deepEqual(record.alternatives, [])
		assert.match(ui.lastStatus("session-monitor") ?? "", /decisión humana exclusiva de revisión RDD/)

		await pi.emit("message_start", orchestratorMessage("1"), ctx)
		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
		assert.match(ui.notices.at(-1)?.message ?? "", /decisión humana exclusiva/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a gentle_review call left open marks the consent prompt as a human decision too", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const { pi, ctx } = await activate(store, ui, {
			tool: "gentle_review",
			ask: { lineageId: "review-1c5ba5309c373505" },
			extraEnv: { KITTY_WINDOW_ID: "8" },
			exec: makeExec(() => ({ stdout: "→ Grant" }), []),
		})
		await pi.emit("ui_prompt_start", promptStart("select", "Review this candidate?"), ctx)

		assert.equal(store.record().humanOnly, true)
		await pi.emit("message_start", orchestratorMessage("1"), ctx)
		assert.match(ui.notices.at(-1)?.message ?? "", /decisión humana exclusiva/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S19: degradation

test("without remote control the reply degrades to one no disponible line and the monitor keeps running", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const calls: ExecCall[] = []
		const timers = makeTimers()
		const pi = makePi()
		const file = store.writeSession({ ask: CHOICE_QUESTION })
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_PROMPTS_DIR: store.prompts },
			exec: makeExec(() => ({ status: 1, stderr: "sin transporte" }), calls),
			timers: timers.timers,
			now: () => NOW,
			sleep: async () => {},
		})
		const ctx = makeContext(ui, { file, dir: store.projectDir })
		await pi.run("session-monitor", "on", ctx)
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		calls.length = 0

		await pi.emit("message_start", orchestratorMessage("2"), ctx)

		assert.deepEqual(calls, [])
		const notice = ui.notices.at(-1)?.message ?? ""
		assert.match(notice, /^session-monitor · no disponible: /)
		assert.match(notice, /sin KITTY_LISTEN_ON ni KITTY_WINDOW_ID/)

		// Still active: the next refresh renders the ordinary count with the pending mark.
		await timers.tick()
		assert.match(ui.lastStatus("session-monitor") ?? "", /prompt pendiente/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a prompt read error degrades to one no disponible line carrying the cause", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "", keys, calls)
		const failing: Exec = async (command, args, options) => {
			calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs })
			if (args.includes("get-text")) return { status: 1, stdout: "", stderr: "no such window id:8" }
			return exec(command, args, options)
		}
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec: failing })
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)

		await pi.emit("message_start", orchestratorMessage("2"), ctx)

		assert.deepEqual(keys, [])
		assert.match(ui.notices.at(-1)?.message ?? "", /^session-monitor · no disponible: .*no such window id:8/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("an unreadable session file still announces the prompt and reports the cause", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		// A file without a session header cannot be parsed: no alternatives, but the prompt is still pending.
		const file = join(store.projectDir, "broken.jsonl")
		writeFileSync(file, `${JSON.stringify({ type: "message", id: "e1", message: { role: "user", content: "hola" } })}\n`)
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_PROMPTS_DIR: store.prompts },
			exec: makeExec(() => ({ status: 1, stderr: "sin transporte" }), []),
			timers: timers.timers,
			now: () => NOW,
			sleep: async () => {},
		})
		const ctx = makeContext(ui, { file, dir: store.projectDir })
		await pi.run("session-monitor", "on", ctx)

		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)

		assert.match(ui.notices.at(-1)?.message ?? "", /^session-monitor · no disponible: sin cabecera de sesión$/)
		assert.equal(store.record().alternatives ? (store.record().alternatives as unknown[]).length : -1, 0)
		assert.match(ui.lastStatus("session-monitor") ?? "", /^session-monitor · prompt pendiente: custom · ¿Cómo publico\? · sin alternativas legibles$/)
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

test("a prompt store that cannot be written degrades to one line and never breaks the session", async () => {
	const store = makeStore()
	try {
		// A regular file where the prompt directory should be: creating the directory fails.
		writeFileSync(store.prompts, "not a directory")
		const ui = makeUI()
		const { pi, ctx, timers } = await activate(store, ui)

		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)

		assert.match(ui.notices.at(-1)?.message ?? "", /^session-monitor · no disponible: /)
		// The prompt is still pending, so the mark stays; the monitor keeps refreshing and never throws into the session.
		assert.match(ui.lastStatus("session-monitor") ?? "", /^session-monitor · prompt pendiente: /)
		await timers.tick()
		assert.match(ui.lastStatus("session-monitor") ?? "", /^session-monitor · prompt pendiente: /)
		assert.ok((ui.lastWidget("session-monitor") ?? []).some((line) => /^session-monitor · no disponible: /.test(line)))
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S20: simulated inputs only

test("unrelated messages and a reply with no pending prompt send no key", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const keys: string[] = []
		const calls: ExecCall[] = []
		const exec = kittenExec(() => "→ Abrir PR", keys, calls)
		const { pi, ctx } = await activate(store, ui, { extraEnv: { KITTY_WINDOW_ID: "8" }, exec })

		// No pending prompt yet.
		await pi.emit("message_start", orchestratorMessage("2"), ctx)
		// A prompt is pending, but the message is not a cross-session orchestrator message.
		await pi.emit("ui_prompt_start", promptStart("custom", "¿Cómo publico?"), ctx)
		await pi.emit(
			"message_start",
			{ type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "2" }] } },
			ctx,
		)

		assert.deepEqual(keys, [])
		assert.deepEqual(keysOf(calls), [])
	} finally {
		rmSync(join(store.root, ".."), { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- the pure helpers the replies rely on

test("an alternative is matched by number or by label, and ambiguity stays unmatched", () => {
	const alternatives = [{ label: "Hacer push a main" }, { label: "Abrir PR" }, { label: "Cancelar" }]
	assert.equal(matchAlternative("2", alternatives)?.label, "Abrir PR")
	assert.equal(matchAlternative("opción 3", alternatives)?.label, "Cancelar")
	// A reply that names the number and the label together still resolves to that alternative.
	assert.equal(matchAlternative("1 Hacer push a main", alternatives)?.label, "Hacer push a main")
	assert.equal(matchAlternative("opción 2: Abrir PR", alternatives)?.label, "Abrir PR")
	// A reply that numbers one alternative and names another is ambiguous, so nothing is applied.
	assert.equal(matchAlternative("1 Abrir PR", alternatives), undefined)
	assert.equal(matchAlternative("Cancelar", alternatives)?.label, "Cancelar")
	assert.equal(matchAlternative("aplicá  abrir pr", alternatives)?.label, "Abrir PR")
	assert.equal(matchAlternative("9", alternatives), undefined)
	assert.equal(matchAlternative("hacé lo que quieras", alternatives), undefined)
	assert.equal(
		matchAlternative("Cancelar", [{ label: "Cancelar todo" }, { label: "Cancelar" }])?.label,
		"Cancelar",
	)
})

test("the high-risk table names the six harness items", () => {
	assert.equal(highRiskItem({ label: "Delete the migration files" })?.item, 1)
	assert.equal(highRiskItem({ label: "Rotate the API token" })?.item, 2)
	assert.equal(highRiskItem({ label: "Change the public schema" })?.item, 3)
	assert.equal(highRiskItem({ label: "Fix the lock race" })?.item, 4)
	assert.equal(highRiskItem({ label: "Deploy to production" })?.item, 5)
	assert.equal(highRiskItem({ label: "Ship it without test coverage" })?.item, 6)
	assert.equal(highRiskItem({ label: "Abrir PR" }, "Open the pull request for review"), undefined)
	// The description is where the risk is usually named ("ask_user_choice" requires one per option).
	assert.equal(highRiskItem({ label: "Aplicar", description: "borra la tabla users" })?.item, 1)
	assert.equal(highRiskItem({ label: "Aplicar", description: "publica el paquete" })?.item, 5)

	// Class (a), the destructive verbs: wording the flat list missed, Spanish and English.
	for (const description of ["vacía la tabla users", "trunca la tabla de eventos", "limpia la tabla users", "wipe the users table", "sobrescribe el archivo de configuración"]) {
		assert.equal(highRiskItem({ label: "Aplicar", description })?.item, 1, `not destructive: ${description}`)
	}
	// The probes the verifier already saw caught stay caught, with their item.
	assert.equal(highRiskItem({ label: "Aplicar", description: "borra la tabla users" })?.item, 1)
	assert.equal(highRiskItem({ label: "Aplicar", description: "elimina las filas huérfanas" })?.item, 1)
	assert.equal(highRiskItem({ label: "Aplicar", description: "deshace el último despliegue" })?.item, 5)
	assert.equal(highRiskItem({ label: "Aplicar", description: "rota las credenciales" })?.item, 2)
	assert.equal(highRiskItem({ label: "Aplicar", description: "revoca los permisos" })?.item, 2)
	assert.equal(highRiskItem({ label: "Aplicar", description: "cambia la rama publicada" })?.item, 3)
	assert.equal(highRiskItem({ label: "Aplicar", description: "instala las dependencias" })?.item, 5)

	// Class (b), the persisted or consumed surfaces: a bare surface already fails closed.
	assert.equal(highRiskItem({ label: "Ver", description: "la tabla de eventos" })?.item, 1)
	assert.equal(highRiskItem({ label: "Ver", description: "las credenciales del perfil" })?.item, 2)
	assert.equal(highRiskItem({ label: "Ver", description: "el contrato publicado" })?.item, 3)
	assert.equal(highRiskItem({ label: "Ver", description: "el despliegue de producción" })?.item, 5)

	// A benign action names neither class and is left to S16.
	assert.equal(highRiskItem({ label: "Aplicar", description: "muestra el resumen del reporte" }), undefined)
	assert.equal(highRiskItem({ label: "Seguir", description: "continúa con el siguiente paso" }), undefined)
})

test("an announcement record that cannot be parsed is a failure, not a crash", () => {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-prompt-parse-"))
	try {
		writeFileSync(join(base, `${SESSION_ID}.json`), "{not json")
		writeFileSync(
			join(base, `${PEER_SESSION_ID}.json`),
			JSON.stringify({
				schema: "gs-monitor.prompt/v1",
				sessionId: PEER_SESSION_ID,
				kind: "select",
				title: "Select recipient orchestrator",
				alternatives: [{ label: "dona" }],
				humanOnly: false,
				announcedAtMs: NOW,
			}),
		)
		const scan = parsePromptAnnouncements(base)
		assert.equal(scan.announcements.length, 1)
		assert.equal(scan.announcements[0]?.sessionId, PEER_SESSION_ID)
		assert.equal(scan.failures.length, 1)
		assert.match(scan.failures[0]?.scope ?? "", new RegExp(SESSION_ID))
	} finally {
		rmSync(base, { recursive: true, force: true })
	}
})
