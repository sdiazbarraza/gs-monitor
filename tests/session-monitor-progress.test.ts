import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import { PROGRESS_MESSAGE_TYPE } from "../extensions/lib/session-progress.ts"
import { PROMPT_MESSAGE_TYPE } from "../extensions/lib/prompt-watch.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const CHILD_CWD = "/home/dona/Proyectos/alfa"
const WORKTREE_CWD = "/home/dona/Proyectos/alfa-worktrees/feature-x"
const WORKTREE_ROOT = "/home/dona/Proyectos/alfa"
const PROJECT_FOLDER = "--home-dona-Proyectos-alfa--"
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CHILD = "01a27171-0000-7000-8000-0000000000bb"
const SOCKET = "unix:/tmp/kitty-test"

const KITTY_TABS = JSON.stringify([
	{ id: 1, is_active: true, tabs: [{ id: 1, title: "gentle-shell", is_active: true }, { id: 2, title: "logs", is_active: false }] },
])

interface ExecCall {
	command: string
	args: string[]
	timeoutMs?: number
}

function kittyExec(calls: ExecCall[]): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs })
		if (command === "kitten" && args.includes("ls")) return { status: 0, stdout: KITTY_TABS, stderr: "" }
		return { status: 1, stdout: "", stderr: "sin transporte" }
	}
}

function failingExec(calls: ExecCall[]): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs })
		return { status: 1, stdout: "", stderr: "sin transporte" }
	}
}

interface SentMessage {
	message: { customType?: string; content?: unknown; display?: boolean; details?: unknown }
	options?: unknown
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
		painted(key) {
			const texts = statuses.filter((entry) => entry.key === key).map((entry) => entry.text)
			const lines = widgets.filter((entry) => entry.key === key).flatMap((entry) => entry.lines ?? [])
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

/** The stub Pi API: the command surface, the prompt events and `sendMessage` (the delivery into this session). */
function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const sent: SentMessage[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			commands.set(name, options)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const registered = handlers.get(event) ?? []
			registered.push(handler)
			handlers.set(event, registered)
		},
		sendMessage(message: SentMessage["message"], options?: unknown) {
			sent.push({ message, options })
		},
	}
	return {
		api,
		commands,
		sent,
		async run(name: string, args: string, ctx: unknown) {
			await commands.get(name)?.handler(args, ctx)
		},
		async emit(event: string, payload: unknown, ctx: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx)
			await flush()
		},
	}
}

interface Store {
	base: string
	sessions: string
	tasks: string
	prompts: string
	progress: string
	/** The session file of one persona session, with the entries the report reads. */
	writeSession(options: {
		sessionId: string
		cwd?: string
		persona?: string | null
		name?: string
		worktree?: string
		openTool?: string
		ask?: { question: string; options: { label: string }[] }
		mtimeMs?: number
	}): string
	/** One subagent task record: the delegation that names the orchestrator of a child session. */
	writeTask(options: {
		id: string
		parentSessionId: string
		sessionPath: string
		lastStep?: string
		status?: string
	}): string
	appendEntry(file: string, entry: unknown): void
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-progress-"))
	const sessions = join(base, "sessions")
	const tasks = join(base, "tasks")
	const prompts = join(base, "prompts")
	const progress = join(base, "progress")
	mkdirSync(join(sessions, PROJECT_FOLDER), { recursive: true })
	mkdirSync(tasks, { recursive: true })
	return {
		base,
		sessions,
		tasks,
		prompts,
		progress,
		writeSession(options) {
			const cwd = options.cwd ?? CHILD_CWD
			const file = join(sessions, PROJECT_FOLDER, `${CHILD}.jsonl`)
			const entries: Record<string, unknown>[] = []
			let parentId: string | null = null
			const add = (entry: Record<string, unknown>): void => {
				const id = `e${entries.length}`
				entries.push({ ...entry, id, parentId })
				parentId = id
			}
			entries.push({ type: "session", version: 3, id: options.sessionId, timestamp: new Date(NOW).toISOString(), cwd })
			add({ type: "message", timestamp: new Date(NOW).toISOString(), message: { role: "user", content: "tarea" } })
			if (options.persona !== null) {
				add({ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: options.persona ?? "ada" } })
				if (options.name !== undefined) add({ type: "session_info", name: options.name })
				if (options.worktree !== undefined) {
					add({ type: "custom", customType: "gentle-pi.session-worktree/v1", data: { root: options.worktree } })
				}
			}
			if (options.ask !== undefined) {
				add({
					type: "message",
					timestamp: new Date(NOW).toISOString(),
					message: { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "ask_user_choice", arguments: options.ask }] },
				})
			} else if (options.openTool !== undefined) {
				add({
					type: "message",
					timestamp: new Date(NOW).toISOString(),
					message: { role: "assistant", content: [{ type: "toolCall", id: "call_2", name: options.openTool, arguments: {} }] },
				})
			}
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
			const date = new Date(options.mtimeMs ?? NOW - 60_000)
			utimesSync(file, date, date)
			return file
		},
		writeTask(options) {
			const file = join(tasks, `${options.id}.json`)
			const record = {
				task: {
					id: options.id,
					agent: "gentle-ai-worker",
					label: "report",
					cwd: CHILD_CWD,
					parentSessionId: options.parentSessionId,
					status: options.status ?? "running",
					createdAt: NOW - 120_000,
					startedAt: NOW - 120_000,
					endedAt: null,
					model: "m",
					thinking: undefined,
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
			}
			writeFileSync(file, JSON.stringify(record))
			return file
		},
		appendEntry(file, entry) {
			const previous = readFileSync(file, "utf8")
			writeFileSync(file, `${previous}${JSON.stringify(entry)}\n`)
		},
	}
}

function makeContext(ui: FakeUI, options: { sessionId: string; file?: string | undefined }) {
	return {
		cwd: CHILD_CWD,
		ui: ui.ui,
		sessionManager: {
			getCwd: () => CHILD_CWD,
			getSessionDir: () => options.file ?? "",
			getSessionId: () => options.sessionId,
			getSessionFile: () => options.file,
		},
	}
}

interface Activation {
	pi: ReturnType<typeof makePi>
	ui: FakeUI
	timers: ReturnType<typeof makeTimers>
	calls: ExecCall[]
	ctx: ReturnType<typeof makeContext>
	/** The activation's clock: advance it to move from one prompt to the next. */
	clock: { now: number }
}

async function activate(
	store: Store,
	options: { sessionId?: string; file?: string | undefined; extraEnv?: Record<string, string | undefined> } = {},
): Promise<Activation> {
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	const calls: ExecCall[] = []
	const clock = { now: NOW }
	sessionMonitor(pi.api as never, {
		env: {
			GS_MONITOR_SESSIONS_DIR: store.sessions,
			GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks,
			GS_MONITOR_PROMPTS_DIR: store.prompts,
			GS_MONITOR_PROGRESS_DIR: store.progress,
			...options.extraEnv,
		},
		exec: kittyExec(calls),
		timers: timers.timers,
		now: () => clock.now,
		sleep: async () => {},
	})
	const ctx = makeContext(ui, { sessionId: options.sessionId ?? ORCHESTRATOR, file: options.file })
	await pi.run("session-monitor", "on", ctx)
	return { pi, ui, timers, calls, ctx, clock }
}

function reports(pi: ReturnType<typeof makePi>): string[] {
	return pi.sent.filter((entry) => entry.message.customType === PROGRESS_MESSAGE_TYPE).map((entry) => String(entry.message.content))
}

function promptMessages(pi: ReturnType<typeof makePi>): string[] {
	return pi.sent.filter((entry) => entry.message.customType === PROMPT_MESSAGE_TYPE).map((entry) => String(entry.message.content))
}

// ---------------------------------------------------------------- S21: the raw report leaves the session

test("an active session-monitor paints no session line and no kitty tab line", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, openTool: "edit" })
		const harness = await activate(store, {
			extraEnv: { KITTY_LISTEN_ON: SOCKET, KITTY_WINDOW_ID: "8" },
		})

		// Nothing to show: no prompt pending and no failure, so nothing is painted at all.
		assert.equal(harness.ui.painted("session-monitor").length, 0)
		assert.equal(harness.ui.lastStatus("session-monitor"), undefined)
		assert.equal(harness.ui.lastWidget("session-monitor"), undefined)

		// Whatever a later cycle paints, the rejected shapes never appear.
		await harness.timers.tick()
		for (const text of harness.ui.painted("session-monitor")) {
			assert.ok(!/ · \d\d:\d\d$/.test(text), `raw session line painted: ${text}`)
			assert.ok(!text.startsWith("kitty · "), `kitty tab line painted: ${text}`)
		}
		assert.equal(harness.timers.live().length, 1)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the pending-prompt mark of this session still renders while the raw report does not", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, ask: { question: "¿Cómo publico?", options: [{ label: "Push" }, { label: "PR" }] } })
		const harness = await activate(store, {
			sessionId: CHILD,
			file,
			extraEnv: { KITTY_LISTEN_ON: SOCKET, KITTY_WINDOW_ID: "8" },
		})
		await harness.pi.emit("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "custom", title: "¿Cómo publico?" }, harness.ctx)

		const status = harness.ui.lastStatus("session-monitor") ?? ""
		assert.match(status, /^session-monitor · prompt pendiente: custom · ¿Cómo publico\? · alternativas: 1 Push · 2 PR$/)
		assert.equal(harness.ui.lastWidget("session-monitor"), undefined)
		for (const text of harness.ui.painted("session-monitor")) {
			assert.ok(!/ · \d\d:\d\d$/.test(text), `raw session line painted: ${text}`)
			assert.ok(!text.startsWith("kitty · "), `kitty tab line painted: ${text}`)
		}
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a degradation still renders as its one no disponible line and nothing else", async () => {
	const store = makeStore()
	try {
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_SESSIONS_DIR: join(store.sessions, "missing"), GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks },
		})

		const status = harness.ui.lastStatus("session-monitor") ?? ""
		assert.match(status, /^session-monitor · no disponible: .*ENOENT/)
		assert.equal(harness.ui.lastWidget("session-monitor"), undefined)
		assert.equal(harness.timers.live().length, 1)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S22: one report per state change

test("a state change delivers exactly one progress report with the task, the last step and the decision flag", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "arreglar el login", openTool: "edit" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, lastStep: "edit" })
		const harness = await activate(store)

		const first = reports(harness.pi)
		assert.equal(first.length, 1, `expected one report, got ${JSON.stringify(first)}`)
		const report = first[0] ?? ""
		assert.match(report, /^\[session-ada\]\n\nsession-monitor · avance de ada · /)
		assert.match(report, /arreglar el login/)
		assert.match(report, /último paso: edit/)
		assert.match(report, /espera decisión: no/)
		assert.match(report, /cwd \/home\/dona\/Proyectos\/alfa/)
		assert.match(report, new RegExp(`sesión ${CHILD}`))

		// Same state on the next cycle: no second report.
		await harness.timers.tick()
		assert.equal(reports(harness.pi).length, 1)

		// A new observed step is a state change: exactly one more report.
		store.appendEntry(file, {
			type: "message",
			id: "e7",
			parentId: "e4",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "assistant", content: [{ type: "toolCall", id: "call_3", name: "bash", arguments: {} }] },
		})
		await harness.timers.tick()
		const after = reports(harness.pi)
		assert.equal(after.length, 2)
		assert.match(after[1] ?? "", /último paso: bash/)

		// And an unchanged state after that adds nothing.
		await harness.timers.tick()
		assert.equal(reports(harness.pi).length, 2)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the report says the session waits for a decision while a question is pending", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			name: "publicar",
			ask: { question: "¿Cómo publico?", options: [{ label: "Push" }, { label: "PR" }] },
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const first = reports(harness.pi)
		assert.equal(first.length, 1)
		assert.match(first[0] ?? "", /espera decisión: sí/)
		assert.match(first[0] ?? "", /pendiente/)

		// The answer records a tool result: the decision is no longer pending, so the state changed once.
		store.appendEntry(file, {
			type: "message",
			id: "e9",
			parentId: "e3",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "toolResult", toolCallId: "call_1", content: "ok" },
		})
		await harness.timers.tick()
		const after = reports(harness.pi)
		assert.equal(after.length, 2)
		assert.match(after[1] ?? "", /espera decisión: no/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the report carries the persona, the project, the minutes and the worktree of the session", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			cwd: WORKTREE_CWD,
			persona: "orquestador",
			name: "trabajo en el worktree",
			worktree: WORKTREE_ROOT,
			openTool: "grep",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const report = reports(harness.pi)[0] ?? ""
		assert.match(report, /avance de orquestador/)
		assert.match(report, /home-dona-Proyectos-alfa/)
		assert.match(report, /8 min sin avance/)
		assert.match(report, new RegExp(`cwd ${WORKTREE_CWD}`))
		assert.match(report, new RegExp(`worktree ${WORKTREE_ROOT}`))
		assert.match(report, /último paso: grep/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session with no delegation has no orchestrator to report to", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, name: "sin delegación", openTool: "edit" })
		const harness = await activate(store)

		assert.deepEqual(reports(harness.pi), [])
		assert.deepEqual(promptMessages(harness.pi), [])
		assert.equal(existsSync(join(store.progress, `${CHILD}.json`)), false)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a tab session with no delegation reports to the orchestrator persona session of its project", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, persona: "polar", name: "noticias", openTool: "edit" })
		const orchestratorFile = join(store.sessions, PROJECT_FOLDER, `${ORCHESTRATOR}.jsonl`)
		const orchestrator = [
			{ type: "session", version: 3, id: ORCHESTRATOR, timestamp: new Date(NOW).toISOString(), cwd: CHILD_CWD },
			{ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: "orquestador" }, id: "e1", parentId: null },
		]
		writeFileSync(orchestratorFile, `${orchestrator.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
		utimesSync(orchestratorFile, new Date(NOW - 30_000), new Date(NOW - 30_000))
		const harness = await activate(store)

		const report = reports(harness.pi)[0] ?? ""
		assert.match(report, /^\[session-polar\]\n\n/)
		assert.match(report, /avance de polar/)
		assert.match(report, new RegExp(`sesión ${CHILD}`))
		assert.equal(existsSync(join(store.progress, `${CHILD}.json`)), true)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session idle past five minutes is still reported as stuck and asks whether to interrupt it", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, persona: "polar", name: "tarea vieja", mtimeMs: NOW - 8 * 60_000 })
		const orchestratorFile = join(store.sessions, PROJECT_FOLDER, `${ORCHESTRATOR}.jsonl`)
		const orchestrator = [
			{ type: "session", version: 3, id: ORCHESTRATOR, timestamp: new Date(NOW).toISOString(), cwd: CHILD_CWD },
			{ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: "orquestador" }, id: "e1", parentId: null },
		]
		writeFileSync(orchestratorFile, `${orchestrator.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
		utimesSync(orchestratorFile, new Date(NOW - 30_000), new Date(NOW - 30_000))
		const harness = await activate(store)

		const first = reports(harness.pi)
		assert.equal(first.length, 1, `expected the idle session to still be reported, got ${JSON.stringify(first)}`)
		const report = first[0] ?? ""
		assert.match(report, /avance de polar/)
		assert.match(report, /evento: detenida/)
		assert.match(report, /en idle/)
		assert.match(report, /8 min sin avance/)
		assert.match(report, /interrumpir/)
		assert.equal(existsSync(join(store.progress, `${CHILD}.json`)), true)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session stuck inside a call past the threshold is still reported and asks whether to interrupt it", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "build largo", openTool: "bash", mtimeMs: NOW - 8 * 60_000 })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const first = reports(harness.pi)
		assert.equal(first.length, 1, `expected the stuck session to still be reported, got ${JSON.stringify(first)}`)
		const report = first[0] ?? ""
		assert.match(report, /evento: detenida/)
		assert.match(report, /pegado dentro de una llamada/)
		assert.match(report, /interrumpir/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("an open gentle_review consent prompt reports the session as waiting for a decision and presses no key", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "revisión", openTool: "gentle_review" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const first = reports(harness.pi)
		assert.equal(first.length, 1)
		assert.match(first[0] ?? "", /espera decisión: sí/)
		assert.deepEqual(
			harness.calls.filter((call) => call.args.includes("send-key") || call.args.includes("send-keys")),
			[],
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("orchestrator-answerable blocking prompts are reported as waiting and never answered by the monitor", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "fuera del worktree", openTool: "read" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const child = await activate(store, { sessionId: CHILD, file, extraEnv: { KITTY_WINDOW_ID: "8" } })
		await child.pi.emit(
			"ui_prompt_start",
			{ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm", title: "Allow access outside the session worktree?" },
			child.ctx,
		)
		const keyCalls = (): ExecCall[] =>
			child.calls.filter((call) => call.args.includes("send-key") || call.args.includes("send-keys"))
		assert.deepEqual(keyCalls(), [])

		const orchestrator = await activate(store)
		const delivered = promptMessages(orchestrator.pi)
		assert.equal(delivered.length, 1)
		assert.match(delivered[0] ?? "", /Allow access outside the session worktree\?/)
		assert.match(delivered[0] ?? "", /alternativas: 1 Yes · 2 No/)
		assert.match(reports(orchestrator.pi).at(-1) ?? "", /espera decisión: sí/)

		await child.pi.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt" }, child.ctx)
		child.clock.now = NOW + 30_000
		await child.pi.emit(
			"ui_prompt_start",
			{ type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm", title: "Authorize foreign clone subagent" },
			child.ctx,
		)
		const waiting = JSON.parse(readFileSync(join(store.progress, `${CHILD}.json`), "utf8")) as { waiting?: boolean }
		assert.equal(waiting.waiting, true)
		await orchestrator.timers.tick()
		assert.match(promptMessages(orchestrator.pi).at(-1) ?? "", /Authorize foreign clone subagent/)
		assert.deepEqual(keyCalls(), [])
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the last observed step falls back to the task record when the session file records none", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "sin llamadas" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, lastStep: "compilando" })
		const harness = await activate(store)

		const report = reports(harness.pi)[0] ?? ""
		assert.match(report, /último paso: compilando/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a broken task record degrades to one no disponible line and the monitor keeps running", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, name: "sin delegación", openTool: "edit" })
		writeFileSync(join(store.tasks, "broken.json"), "{not json")
		const harness = await activate(store)

		const status = harness.ui.lastStatus("session-monitor") ?? ""
		assert.match(status, /^session-monitor · no disponible: broken\.json: /)
		assert.equal(harness.timers.live().length, 1)
		assert.deepEqual(reports(harness.pi), [])
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S15 through the S22 channel

test("a blocking prompt is delivered to the orchestrator once, and the child keeps its mark", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			ask: { question: "¿Cómo publico?", options: [{ label: "Push" }, { label: "PR" }] },
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const child = await activate(store, { sessionId: CHILD, file, extraEnv: { KITTY_WINDOW_ID: "8" } })

		await child.pi.emit(
			"ui_prompt_start",
			{ type: "ui_prompt_start", reason: "ui_prompt", kind: "custom", title: "¿Cómo publico?" },
			child.ctx,
		)
		assert.match(child.ui.lastStatus("session-monitor") ?? "", /^session-monitor · prompt pendiente: custom · ¿Cómo publico\?/)

		// The orchestrator's own monitor delivers the announcement into its session, once.
		const orchestrator = await activate(store)
		const delivered = promptMessages(orchestrator.pi)
		assert.equal(delivered.length, 1, `expected one prompt message, got ${JSON.stringify(delivered)}`)
		assert.match(delivered[0] ?? "", new RegExp(`prompt de ${CHILD}`))
		assert.match(delivered[0] ?? "", /custom/)
		assert.match(delivered[0] ?? "", /¿Cómo publico\?/)
		assert.match(delivered[0] ?? "", /alternativas: 1 Push · 2 PR/)

		await orchestrator.timers.tick()
		assert.equal(promptMessages(orchestrator.pi).length, 1)

		// A second announcement from the same session (its prompt ended and another began) is a second delivery.
		await child.pi.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt" }, child.ctx)
		child.clock.now = NOW + 30_000
		const second = store.writeSession({
			sessionId: CHILD,
			ask: { question: "¿Reintento?", options: [{ label: "Sí" }, { label: "No" }] },
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: second })
		await child.pi.emit(
			"ui_prompt_start",
			{ type: "ui_prompt_start", reason: "ui_prompt", kind: "custom", title: "¿Reintento?" },
			child.ctx,
		)
		await orchestrator.timers.tick()
		assert.equal(promptMessages(orchestrator.pi).length, 2)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("delivery into another session's context is a custom message that never forces a turn", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "arreglar el login", openTool: "edit" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const sent = harness.pi.sent.filter((entry) => entry.message.customType === PROGRESS_MESSAGE_TYPE)
		assert.equal(sent.length, 1)
		// S13: delivered as hidden context, never painted in the orchestrator window.
		assert.equal(sent[0]?.message.display, false)
		const details = sent[0]?.message.details as { gsMonitor?: { sessionId?: string; orchestratorSessionId?: string } } | undefined
		assert.equal(details?.gsMonitor?.sessionId, CHILD)
		assert.equal(details?.gsMonitor?.orchestratorSessionId, ORCHESTRATOR)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})
