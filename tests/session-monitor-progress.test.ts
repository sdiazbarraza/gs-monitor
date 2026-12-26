import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import { PROGRESS_MESSAGE_TYPE, SESSION_REPORT_MESSAGE_TYPE } from "../extensions/lib/session-progress.ts"
import { PROMPT_MESSAGE_TYPE } from "../extensions/lib/prompt-watch.ts"
import { presenceSessionHash, SESSION_SCAN_CACHE_TTL_MS } from "../extensions/lib/sessions.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

function noticeLogPath(store: Store, sessionId: string): string {
	return join(store.notices, `${sessionId}.jsonl`)
}

function readNoticeLatest(file: string): Record<string, unknown> {
	const lines = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0)
	return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>
}

function readNoticeEntries(file: string): Record<string, unknown>[] {
	return readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.map((line) => JSON.parse(line) as Record<string, unknown>)
}

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const CHILD_CWD = "/home/dona/Proyectos/alfa"
const WORKTREE_CWD = "/home/dona/Proyectos/alfa-worktrees/feature-x"
const WORKTREE_ROOT = "/home/dona/Proyectos/alfa"
const ISSUE_WORKTREE = "/home/dona/Proyectos/alfa-worktrees/issue-42-arreglo"
const ISSUE_CWD = "/home/dona/Proyectos/alfa-worktrees/issue-42-arreglo/extensions"
const PROJECT_FOLDER = "--home-dona-Proyectos-alfa--"
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CHILD = "01a27171-0000-7000-8000-0000000000bb"
const NEW_CHILD = "01a27171-0000-7000-8000-0000000000cc"
const NOTICE_SCHEMA = "gs-monitor.notice/v1"
const NOTICE_MESSAGE_TYPE = "gs-monitor.notice"
const SOCKET = "unix:/tmp/kitty-test"

const KITTY_TABS = JSON.stringify([
	{ id: 1, is_active: true, tabs: [{ id: 1, title: "gentle-shell", is_active: true }, { id: 2, title: "logs", is_active: false }] },
])

interface ExecCall {
	command: string
	args: string[]
	timeoutMs?: number
	cwd?: string
}

function kittyExec(calls: ExecCall[]): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs, cwd: options?.cwd })
		if (command === "kitten" && args.includes("ls")) return { status: 0, stdout: KITTY_TABS, stderr: "" }
		return { status: 1, stdout: "", stderr: "sin transporte" }
	}
}

function failingExec(calls: ExecCall[]): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs, cwd: options?.cwd })
		return { status: 1, stdout: "", stderr: "sin transporte" }
	}
}

function gitExec(
	calls: ExecCall[],
	responses: { branch?: string; commit?: string; status?: string } = {},
): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs, cwd: options?.cwd })
		if (command === "git" && args[0] === "rev-parse" && args.includes("--abbrev-ref")) {
			return { status: 0, stdout: `${responses.branch ?? "main"}\n`, stderr: "" }
		}
		if (command === "git" && args[0] === "log") {
			return { status: 0, stdout: `${responses.commit ?? "último commit"}\n`, stderr: "" }
		}
		if (command === "git" && args[0] === "status") {
			return { status: 0, stdout: responses.status ?? "", stderr: "" }
		}
		return { status: 1, stdout: "", stderr: "sin transporte" }
	}
}

/** The monitor never closes, answers, kills or respawns anything; the only external calls are read-only git reads. */
function assertNoActions(calls: ExecCall[]): void {
	for (const call of calls) {
		assert.equal(call.command, "git", `unexpected external command: ${call.command}`)
		assert.ok(
			["rev-parse", "log", "status"].includes(call.args[0] ?? ""),
			`unexpected git command: ${call.args.join(" ")}`,
		)
		assert.ok(
			typeof call.timeoutMs === "number" && call.timeoutMs > 0 && call.timeoutMs <= 5000,
			`git read must be bounded by a timeout, got ${String(call.timeoutMs)}`,
		)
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

interface RegisteredTool {
	name: string
	description?: string
	parameters?: unknown
	execute(
		toolCallId: string,
		params: unknown,
		signal?: unknown,
		onUpdate?: unknown,
		ctx?: unknown,
	): Promise<{ content: { type?: string; text?: string }[]; details?: unknown }>
}

/** The stub Pi API: the command surface, the prompt events and `sendMessage` (the delivery into this session). */
function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const tools = new Map<string, RegisteredTool>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const sent: SentMessage[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			commands.set(name, options)
		},
		registerTool(tool: RegisteredTool) {
			tools.set(tool.name, tool)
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
		tools,
		sent,
		async run(name: string, args: string, ctx: unknown) {
			await commands.get(name)?.handler(args, ctx)
		},
		async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
			const results: unknown[] = []
			for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx))
			await flush()
			return results
		},
	}
}

interface Store {
	base: string
	sessions: string
	tasks: string
	prompts: string
	progress: string
	notices: string
	/** The session file of one persona session, with the entries the report reads. */
	writeSession(options: {
		sessionId: string
		cwd?: string
		persona?: string | null
		name?: string
		worktree?: string
		openTool?: string
		assistantText?: string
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
		lastActivityAt?: number
		mtimeMs?: number
	}): string
	appendEntry(file: string, entry: unknown): void
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-progress-"))
	const sessions = join(base, "sessions")
	const tasks = join(base, "tasks")
	const prompts = join(base, "prompts")
	const progress = join(base, "progress")
	const notices = join(base, "notices")
	mkdirSync(join(sessions, PROJECT_FOLDER), { recursive: true })
	mkdirSync(tasks, { recursive: true })
	return {
		base,
		sessions,
		tasks,
		prompts,
		progress,
		notices,
		writeSession(options) {
			const cwd = options.cwd ?? CHILD_CWD
			const file = join(sessions, PROJECT_FOLDER, `${options.sessionId}.jsonl`)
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
			if (options.assistantText !== undefined) {
				add({
					type: "message",
					timestamp: new Date(NOW).toISOString(),
					message: { role: "assistant", content: [{ type: "text", text: options.assistantText }] },
				})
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
					lastActivityAt: options.lastActivityAt ?? NOW - 60_000,
					turns: 0,
					toolCalls: 0,
					tokens: 0,
					cost: 0,
				},
				thread: { items: [] },
			}
			writeFileSync(file, JSON.stringify(record))
			const date = new Date(options.mtimeMs ?? NOW - 60_000)
			utimesSync(file, date, date)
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
	options: {
		sessionId?: string
		file?: string | undefined
		extraEnv?: Record<string, string | undefined>
		exec?: (calls: ExecCall[]) => Exec
	} = {},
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
			GS_MONITOR_NOTICES_DIR: store.notices,
			...options.extraEnv,
		},
		exec: (options.exec ?? kittyExec)(calls),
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

function sessionReports(pi: ReturnType<typeof makePi>): string[] {
	return pi.sent
		.filter((entry) => entry.message.customType === SESSION_REPORT_MESSAGE_TYPE)
		.map((entry) => String(entry.message.content))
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
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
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

test("the session scan cache honors GS_MONITOR_SESSION_SCAN_TTL_MS in session-monitor", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, name: "cache", openTool: "edit" })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, lastStep: "edit" })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_SESSION_SCAN_TTL_MS: "1234" } })
		assert.equal(reports(harness.pi).length, 1)

		store.appendEntry(file, {
			type: "message",
			id: "e7",
			parentId: "e4",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "assistant", content: [{ type: "toolCall", id: "call_3", name: "bash", arguments: {} }] },
		})
		harness.clock.now += 1233
		await harness.timers.tick()
		assert.equal(reports(harness.pi).length, 1, "inside the configured TTL the previous scan is reused")

		harness.clock.now += 1
		await harness.timers.tick()
		const after = reports(harness.pi)
		assert.equal(after.length, 2)
		assert.match(after[1] ?? "", /último paso: bash/)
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
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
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


// ---------------------------------------------------------------- wardog: pending idle notices

test("a stuck session keeps one pending notice record with sessionId, persona, tab/worktree and minutes idle", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "tarea vieja",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)

		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(existsSync(noticePath), true, "expected a pending notice record for the stuck session")
		const record = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(record.schema, NOTICE_SCHEMA)
		assert.equal(record.status, "pending")
		assert.equal(record.sessionId, CHILD)
		assert.equal(record.persona, "polar")
		assert.equal(record.tab, WORKTREE_ROOT)
		assert.equal(record.worktree, WORKTREE_ROOT)
		assert.equal(record.cwd, WORKTREE_CWD)
		assert.equal(record.orchestratorSessionId, ORCHESTRATOR)
		assert.ok(Number(record.minutes) >= 8, `expected minutes idle, got ${String(record.minutes)}`)

		// It is not a one-shot notice message: the reminder waits for the next orchestrator turn.
		assert.deepEqual(
			harness.pi.sent.filter((entry) => entry.message.customType === NOTICE_MESSAGE_TYPE),
			[],
		)
		// Existing progress report behaviour is preserved.
		assert.equal(reports(harness.pi).length, 1)
		// The monitor never closes, kills, respawns or answers anything.
		assertNoActions(harness.calls)

		// Bounded: one record per stuck session, unchanged across cycles.
		await harness.timers.tick()
		assert.deepEqual(readdirSync(store.notices).filter((name) => name.endsWith(".jsonl")), [`${CHILD}.jsonl`])
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice is re-injected on every orchestrator turn and blocks ending the turn until resolved", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "10" } })

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const first = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string; display?: boolean } }
			| undefined
		assert.equal(first?.message?.customType, NOTICE_MESSAGE_TYPE)
		// S13: the obligation reaches the model as hidden context, never painted in the window.
		assert.equal(first?.message?.display, false)
		const content = String(first?.message?.content ?? "")
		assert.match(content, new RegExp(CHILD))
		assert.match(content, /polar/)
		assert.match(content, /herdr tab close <tab>/)
		assert.match(content, /gs-tab polar/)
		assert.match(content, new RegExp(WORKTREE_ROOT))
		assert.match(content, /orchestrator_send_message/)
		// S8: the reminder names the exact missing tool call once.
		assert.equal(content.split("resolveNotice").length - 1, 1, `expected resolveNotice once in: ${content}`)

		// Deterministic and repeated: every orchestrator turn gets the same reminder while pending.
		const second = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.equal(second?.message?.content, content)

		// A turn that tries to end while the notice is still pending is continued with the reminder.
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const ended = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0] as
			| { continue?: boolean; entries?: { type?: string; customType?: string; content?: string; display?: boolean }[] }
			| undefined
		assert.equal(ended?.continue, true)
		assert.equal(ended?.entries?.length, 1)
		const added = ended?.entries?.at(-1)
		assert.equal(added?.type, "custom_message")
		assert.equal(added?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(added?.display, false)
		assert.match(String(added?.content ?? ""), /herdr tab close <tab>/)
		assert.equal(String(added?.content ?? "").split("resolveNotice").length - 1, 1)

		// S2: tool results no longer skip the guard; every block re-injects exactly once.
		const mid = (await harness.pi.emit("turn_end", { ...turnEnd, toolResults: [{ toolCallId: "call_1" }] }, harness.ctx))[0] as
			| { continue?: boolean; entries?: { type?: string; customType?: string; display?: boolean }[] }
			| undefined
		assert.equal(mid?.continue, true)
		assert.equal(mid?.entries?.length, 1)
		assert.equal(mid?.entries?.at(-1)?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(mid?.entries?.at(-1)?.display, false)

		// S2: a non-completed outcome no longer skips the guard either.
		for (const outcome of ["aborted", "error", "max_turns"]) {
			const other = (await harness.pi.emit("turn_end", { ...turnEnd, outcome }, harness.ctx))[0] as
				| { continue?: boolean; entries?: unknown[] }
				| undefined
			assert.equal(other?.continue, true, `outcome ${outcome} must not skip the guard`)
			assert.equal(other?.entries?.length, 1)
		}

		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice clears when the session advances or is relaunched and nothing closes or keys anything", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(existsSync(noticePath), true)

		// The session advances again: the notice closes as auto-resolved with observed evidence (S4).
		utimesSync(file, new Date(NOW - 30_000), new Date(NOW - 30_000))
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()
		assert.equal(existsSync(noticePath), true, "a closed notice keeps its record")
		const advanced = readNoticeEntries(noticePath)
			.filter((entry) => entry.status === "auto-resolved")
			.at(-1) as {
			status?: string
			reason?: string
			evidence?: { state?: string; minutes?: number; lastStep?: string }
		}
		assert.equal(advanced.status, "auto-resolved")
		assert.equal(advanced.reason, "advanced")
		assert.equal(advanced.evidence?.state, "advancing")
		assert.equal(typeof advanced.evidence?.minutes, "number")
		assert.equal(advanced.evidence?.lastStep, "edit")
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const afterAdvance = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		// S8: the advancing delegated session now reports a progress heartbeat instead of the idle obligation.
		const afterAdvanceContent = String(afterAdvance?.message?.content ?? "")
		assert.match(afterAdvanceContent, /heartbeat de progreso/)
		assert.doesNotMatch(afterAdvanceContent, /herdr tab close <tab>/) 

		// It becomes stuck again, then is replaced by a newer session in the same worktree.
		utimesSync(file, new Date(NOW - 8 * 60_000), new Date(NOW - 8 * 60_000))
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		const relaunched = store.writeSession({
			sessionId: NEW_CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 60_000,
		})
		store.writeTask({ id: "t2", parentSessionId: ORCHESTRATOR, sessionPath: relaunched })
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()
		const relaunchedRecord = readNoticeLatest(noticePath) as {
			status?: string
			reason?: string
			evidence?: { state?: string; minutes?: number; lastStep?: string }
		}
		assert.equal(relaunchedRecord.status, "auto-resolved")
		assert.equal(relaunchedRecord.reason, "relaunched")
		assert.equal(relaunchedRecord.evidence?.state, "relaunched")
		assert.equal(typeof relaunchedRecord.evidence?.minutes, "number")
		assert.equal(relaunchedRecord.evidence?.lastStep, "edit")

		// S8: the newer live session is advancing and delegated, so it has its own progress heartbeat, never an
		// idle obligation nor a ghost record for the replaced session.
		const relaunchedLatest = readNoticeLatest(noticeLogPath(store, NEW_CHILD)) as Record<string, unknown>
		assert.equal(relaunchedLatest.status, "pending")
		assert.equal(relaunchedLatest.kind, "heartbeat")
		const afterRelaunch = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const afterRelaunchContent = String(afterRelaunch?.message?.content ?? "")
		assert.match(afterRelaunchContent, /heartbeat de progreso/)
		assert.match(afterRelaunchContent, new RegExp(NEW_CHILD))
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice and progress record for a closed session are pruned when its worktree has a newer live session", async () => {
	const store = makeStore()
	try {
		const oldFile = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "sesión cerrada",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: oldFile })
		const harness = await activate(store)
		const oldNotice = noticeLogPath(store, CHILD)
		const oldProgress = join(store.progress, `${CHILD}.json`)
		assert.equal(existsSync(oldNotice), true)
		assert.equal(existsSync(oldProgress), true)

		// A newer live session already exists in that worktree: the old one is a ghost and never unresolved.
		store.writeSession({
			sessionId: NEW_CHILD,
			persona: "ada",
			name: "sesión viva",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 60_000,
		})
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()

		assert.equal(existsSync(oldNotice), true, "a ghost notice closes with a record instead of vanishing")
		const closed = readNoticeLatest(oldNotice) as { status?: string; reason?: string }
		assert.equal(closed.status, "auto-resolved")
		assert.equal(closed.reason, "relaunched")
		assert.equal(existsSync(oldProgress), false, "ghost progress record must be pruned")
		assert.equal(existsSync(noticeLogPath(store, NEW_CHILD)), false)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const result = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0]
		assert.equal(result, undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice for a superseded session is pruned when a newer live session shares its worktree cwd without the same worktree entry", async () => {
	const store = makeStore()
	try {
		const oldFile = store.writeSession({
			sessionId: CHILD,
			persona: "yoly",
			name: "sesión vieja",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: oldFile })
		const harness = await activate(store)
		const oldNotice = noticeLogPath(store, CHILD)
		const oldProgress = join(store.progress, `${CHILD}.json`)
		assert.equal(readNoticeLatest(oldNotice).status, "pending")
		assert.equal(existsSync(oldProgress), true)

		// The live Yoly session is newer and runs in the same worktree/cwd, without the worktree custom entry.
		store.writeSession({
			sessionId: NEW_CHILD,
			persona: "yoly",
			name: "sesión viva",
			cwd: WORKTREE_CWD,
			mtimeMs: NOW - 60_000,
		})
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()

		const closed = readNoticeLatest(oldNotice) as { status?: string; reason?: string; sessionId?: string }
		assert.equal(closed.status, "auto-resolved")
		assert.equal(closed.reason, "relaunched")
		assert.equal(closed.sessionId, CHILD)
		assert.equal(existsSync(oldProgress), false, "ghost progress record must be pruned")
		assert.equal(existsSync(noticeLogPath(store, NEW_CHILD)), false)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const result = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0]
		assert.equal(result, undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice for a closed session is pruned even when its progress record and live lease remain and its worktree has a newer live session", async () => {
	const store = makeStore()
	try {
		const oldFile = store.writeSession({
			sessionId: CHILD,
			persona: "yoly",
			name: "sesión cerrada",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: oldFile })
		const harness = await activate(store)
		const oldNotice = noticeLogPath(store, CHILD)
		const oldProgress = join(store.progress, `${CHILD}.json`)
		assert.equal(readNoticeLatest(oldNotice).status, "pending")
		assert.equal(existsSync(oldProgress), true)

		// The old session file is gone (touchObservedLeases no longer sees it), while its notice, progress record
		// and still-unexpired lease remain. A newer live session in the same worktree supersedes it.
		rmSync(oldFile)
		store.writeSession({
			sessionId: NEW_CHILD,
			persona: "yoly",
			name: "sesión viva",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 60_000,
		})
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()

		const closed = readNoticeLatest(oldNotice) as { status?: string; reason?: string }
		assert.equal(closed.status, "auto-resolved")
		assert.equal(closed.reason, "relaunched")
		assert.equal(existsSync(oldProgress), false, "ghost progress record must be pruned")

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice carries issue number, branch, last commit, dirty count, last step and last assistant line", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			assistantText: "Listo: corregí el aviso\nrevisé el último commit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			exec: (calls) =>
				gitExec(calls, {
					branch: "feature/issue-42-arreglo",
					commit: "fix: enrich pending idle notice",
					status: " M extensions/lib/idle-notice.ts\n?? tests/extra.txt\n",
				}),
		})

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.issue, 42)
		assert.equal(record.branch, "feature/issue-42-arreglo")
		assert.equal(record.lastCommit, "fix: enrich pending idle notice")
		assert.equal(record.dirty, 2)
		assert.equal(record.lastStep, "edit")
		assert.equal(record.lastAssistant, "revisé el último commit")
		assertNoActions(harness.calls)
		assert.ok(
			harness.calls.some((call) => call.command === "git" && call.cwd === ISSUE_WORKTREE),
			"git evidence must be read from the stuck session's worktree",
		)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string } }
			| undefined
		assert.equal(injected?.message?.customType, NOTICE_MESSAGE_TYPE)
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /polar/)
		assert.match(content, new RegExp(CHILD))
		assert.match(content, new RegExp(ISSUE_WORKTREE))
		assert.match(content, /issue #42/)
		assert.match(content, /rama feature\/issue-42-arreglo/)
		assert.match(content, /último commit fix: enrich pending idle notice/)
		assert.match(content, /dirty 2/)
		assert.match(content, /último paso edit/)
		assert.match(content, /revisé el último commit/)
		assert.match(content, /herdr tab close <tab>/)
		// Bounded: a few lines, never a long dump.
		assert.ok(content.split("\n").length <= 10, `notice grew beyond a few lines: ${content.split("\n").length}`)
		for (const line of content.split("\n")) assert.ok(line.length <= 400, `unbounded notice line: ${line.length}`)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("failed git reads and a missing assistant line degrade to no disponible and still keep the notice", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "bash",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { exec: (calls) => failingExec(calls) })

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.branch, undefined)
		assert.equal(record.lastCommit, undefined)
		assert.equal(record.dirty, undefined)
		assert.equal(record.lastAssistant, undefined)
		assert.equal(record.issue, 42)
		assert.equal(record.lastStep, "bash")
		assertNoActions(harness.calls)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /polar/)
		assert.match(content, /issue #42/)
		assert.match(content, /último paso bash/)
		assert.match(content, /rama no disponible/)
		assert.match(content, /último commit no disponible/)
		assert.match(content, /dirty no disponible/)
		assert.match(content, /último texto de polar: no disponible/)
		assert.match(content, /herdr tab close <tab>/)
		assert.ok(content.split("\n").length <= 10)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the last assistant line is bounded and obvious tokens are redacted in the notice", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			assistantText: `Listo con token=supersecreto_123 ${"x".repeat(400)}`,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			exec: (calls) => gitExec(calls, { branch: "main", commit: "c", status: "" }),
		})

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		const stored = String(record.lastAssistant ?? "")
		assert.ok(stored.length <= 120, `lastAssistant must be bounded, got ${stored.length}`)
		assert.doesNotMatch(stored, /supersecreto_123/)
		assert.match(stored, /redactado/)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.doesNotMatch(content, /supersecreto_123/)
		assert.doesNotMatch(content, new RegExp("x{200}"))
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("turn_end never hangs the session when enforcement fails: a no disponible line is reported and the notice stays pending (S3, S9)", async () => {
	const store = makeStore()
	try {
		const brokenSessions = join(store.base, "broken-sessions")
		writeFileSync(brokenSessions, "no es un directorio")
		mkdirSync(store.notices, { recursive: true })
		const noticePath = noticeLogPath(store, CHILD)
		writeFileSync(
			noticePath,
			JSON.stringify({
				schema: NOTICE_SCHEMA,
				status: "pending",
				sessionId: CHILD,
				persona: "polar",
				project: "home-dona-Proyectos-alfa",
				tab: CHILD_CWD,
				cwd: CHILD_CWD,
				minutes: 8,
				phase: "idle",
				lastStep: "edit",
				orchestratorSessionId: ORCHESTRATOR,
				firstSeenAtMs: NOW - 8 * 60_000,
				updatedAtMs: NOW - 60_000,
			}),
		)
		const harness = await activate(store, { extraEnv: { GS_MONITOR_SESSIONS_DIR: brokenSessions } })
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const result = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0]
		assert.equal(result, undefined, "the turn may close when enforcement fails")
		assert.match(harness.ui.notices.at(-1)?.message ?? "", /^session-monitor · no disponible: /)
		assert.match(harness.ui.notices.at(-1)?.message ?? "", /broken-sessions/)
		assert.equal(readNoticeLatest(noticePath).status, "pending", "the notice stays pending")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("an unreadable notice JSON degrades to a no disponible line and never breaks the turn (S9)", async () => {
	const store = makeStore()
	try {
		// No session is stuck, so the corrupt notice is not healed by the sync; it stays as evidence of the failure.
		store.writeSession({ sessionId: CHILD, persona: "polar", cwd: WORKTREE_CWD, worktree: WORKTREE_ROOT, mtimeMs: NOW - 30_000 })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		mkdirSync(store.notices, { recursive: true })
		writeFileSync(noticePath, "{not json")
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const result = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0]
		assert.equal(result, undefined)
		assert.match(harness.ui.notices.at(-1)?.message ?? "", new RegExp(`^session-monitor · no disponible: .*${CHILD}\\.json`))
		assert.equal(readFileSync(noticePath, "utf8"), "{not json")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S5-S7: resolveNotice

function resolveNoticeTool(harness: Activation): RegisteredTool {
	const tool = harness.pi.tools.get("resolveNotice")
	assert.ok(tool, "session-monitor must register the resolveNotice tool")
	return tool
}

function snapshotDirectory(dir: string, prefix = ""): Map<string, string> {
	const snapshot = new Map<string, string>()
	if (!existsSync(dir)) return snapshot
	for (const entry of readdirSync(dir, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
		const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			for (const [name, content] of snapshotDirectory(full, relative)) snapshot.set(name, content)
		} else {
			snapshot.set(relative, readFileSync(full, "utf8"))
		}
	}
	return snapshot
}

test("resolveNotice records session, notice, action, reason, next step, evidence and timestamp and closes the notice as resolved (S5)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const before = readNoticeLatest(noticePath) as Record<string, unknown>
		const tool = resolveNoticeTool(harness)
		assert.equal(typeof tool.description, "string")
		assert.ok(tool.description.length > 0, "the tool must describe itself")

		const reason = "paso 3: está inactiva con trabajo pendiente, relanzar con gs-tab"
		const nextStep = "relanzar polar desde su worktree y devolverle la unidad pendiente"
		const evidence = `gs-tab polar desde ${WORKTREE_ROOT}`
		const result = await tool.execute(
			"call_1",
			{
				sessionId: CHILD,
				type: "action",
				action: "gs-tab polar",
				reason,
				nextStep,
				evidence,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(result.content.map((item) => item.text ?? "").join("\n")), new RegExp(CHILD))

		const closed = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(closed.status, "resolved")
		assert.equal(closed.closedAtMs, NOW)
		// The notice keeps its original identity and counters; only the closure is added.
		assert.equal(closed.sessionId, CHILD)
		assert.equal(closed.persona, "polar")
		assert.equal(closed.firstSeenAtMs, before.firstSeenAtMs)
		assert.equal(closed.minutes, before.minutes)
		assert.equal(closed.orchestratorSessionId, ORCHESTRATOR)
		const decision = closed.decision as Record<string, unknown>
		assert.equal(decision.sessionId, CHILD)
		assert.equal(decision.notice, CHILD)
		assert.equal(decision.action, "gs-tab polar")
		assert.equal(decision.reason, reason)
		assert.equal(decision.nextStep, nextStep)
		assert.equal(decision.evidence, evidence)
		assert.equal(decision.recordedAtMs, NOW)
		assert.equal(typeof decision.timestamp, "string")
		assert.ok(!Number.isNaN(Date.parse(String(decision.timestamp))))

		// Once resolved, the reminder and the turn-end guard no longer block.
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		assert.equal((await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0], undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("resolveNotice rejects an empty reason, an unknown notice and an action without evidence leaving notice and counters intact (S6)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const noticeBefore = readFileSync(noticePath, "utf8")
		const noticesBefore = snapshotDirectory(store.notices)
		const progressBefore = snapshotDirectory(store.progress)
		const tool = resolveNoticeTool(harness)
		const cases: { label: string; params: Record<string, unknown> }[] = [
			{
				label: "empty reason",
				params: { sessionId: CHILD, action: "gs-tab polar", reason: "   ", nextStep: "relanzar", evidence: "gs-tab polar" },
			},
			{
				label: "unknown notice",
				params: {
					sessionId: "01a27171-0000-7000-8000-000000000099",
					action: "gs-tab polar",
					reason: "paso 3: relanzar",
					nextStep: "relanzar",
					evidence: "gs-tab polar",
				},
			},
			{
				label: "action without evidence",
				params: { sessionId: CHILD, action: "gs-tab polar", reason: "paso 3: relanzar", nextStep: "relanzar", evidence: "  " },
			},
		]
		for (const testCase of cases) {
			await assert.rejects(
				() => tool.execute("call_bad", testCase.params, undefined, undefined, harness.ctx),
				(error: unknown) => {
					assert.match(String(error instanceof Error ? error.message : error), /validaci[oó]n/i, testCase.label)
					return true
				},
				testCase.label,
			)
			assert.equal(readFileSync(noticePath, "utf8"), noticeBefore, `${testCase.label} must leave the notice untouched`)
			assert.equal(readNoticeLatest(noticePath).status, "pending")
			assert.deepEqual(snapshotDirectory(store.notices), noticesBefore, `${testCase.label} must not rewrite notice files`)
			assert.deepEqual(snapshotDirectory(store.progress), progressBefore, `${testCase.label} must not change counters`)
		}
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("an escalate decision is a valid action and keeps the question and alternatives as they arrived (S7)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const tool = resolveNoticeTool(harness)
		const question = "¿Aplico el despliegue en producción?"
		const alternatives = ["Sí, desplegar en producción", "No, esperar"]
		const reason = "paso 1: hay una decisión humana pendiente, escalar"
		const result = await tool.execute(
			"call_esc",
			{
				sessionId: CHILD,
				type: "escalate",
				action: "escalate",
				reason,
				nextStep: "esperar la respuesta del humano",
				evidence: "orchestrator_send_message al humano con la pregunta y las alternativas",
				question,
				alternatives,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(result.content.map((item) => item.text ?? "").join("\n")), /escalate|escalad|humano/i)

		const closed = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(closed.status, "resolved")
		assert.equal(closed.closedAtMs, NOW)
		const decision = closed.decision as Record<string, unknown>
		assert.equal(decision.type, "escalate")
		assert.equal(decision.reason, reason)
		assert.equal(decision.question, question)
		assert.deepEqual(decision.alternatives, alternatives)
		assert.equal(decision.evidence, "orchestrator_send_message al humano con la pregunta y las alternativas")
		assert.equal(decision.recordedAtMs, NOW)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice closes as auto-resolved with observed evidence when its session disappears (S4)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		// The session's lease has expired (it is no longer live) and then its file disappears: that is a real
		// disappearance, unlike a transient scan miss while the lease is still live (R4-ghostclose).
		writeSessionLease(store.notices, CHILD, NOW - 100_000, 60_000, NOW - 40_000)
		rmSync(file)
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()
		assert.equal(existsSync(noticePath), true, "the closed notice must keep a record")
		const closed = readNoticeLatest(noticePath) as {
			status?: string
			reason?: string
			evidence?: { state?: string; minutes?: number; lastStep?: string }
		}
		assert.equal(closed.status, "auto-resolved")
		assert.equal(closed.reason, "disappeared")
		assert.equal(closed.evidence?.state, "disappeared")
		assert.ok(Number(closed.evidence?.minutes) >= 8)
		assert.equal(closed.evidence?.lastStep, "edit")
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S14: subdivision rule

test("a session working on an issue whose running subagents are all idle orders subdivision with TODO and subagent_run (S14)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		// Two child workers of the stuck issue session, both idle past the subagent threshold.
		store.writeTask({
			id: "sub-1",
			parentSessionId: CHILD,
			sessionPath: "/tmp/sub-1.jsonl",
			lastActivityAt: NOW - 10 * 60_000,
			mtimeMs: NOW - 10 * 60_000,
		})
		store.writeTask({
			id: "sub-2",
			parentSessionId: CHILD,
			sessionPath: "/tmp/sub-2.jsonl",
			lastActivityAt: NOW - 9 * 60_000,
			mtimeMs: NOW - 9 * 60_000,
		})
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const record = readNoticeLatest(noticePath) as { subdivide?: boolean }
		assert.equal(record.subdivide, true)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string; display?: boolean } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.equal(injected?.message?.display, false)
		assert.match(content, /subdivid/i)
		assert.match(content, /TODO/)
		assert.match(content, /subagent_run/)
		assert.match(content, /issue #42/)
		assert.equal(content.split("resolveNotice").length - 1, 1)

		const tool = resolveNoticeTool(harness)
		// Evidence of a normal relaunch is not enough while the notice demands subdivision.
		await assert.rejects(
			() =>
				tool.execute(
					"call_sub_bad",
					{
						sessionId: CHILD,
						action: "gs-tab polar",
						reason: "paso 3: está inactiva con trabajo pendiente",
						nextStep: "relanzar polar",
						evidence: `gs-tab polar desde ${ISSUE_WORKTREE}`,
					},
					undefined,
					undefined,
					harness.ctx,
				),
			(error: unknown) => {
				assert.match(String(error instanceof Error ? error.message : error), /validaci[oó]n/i)
				assert.match(String(error instanceof Error ? error.message : error), /subdiv|TODO|subagent_run/i)
				return true
			},
		)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		const subdivisionEvidence = "TODO: faltan tests y docs; relancé workers con subagent_run"
		await tool.execute(
			"call_sub_ok",
			{
				sessionId: CHILD,
				action: "subagent_run",
				reason: "paso 3: subdividir las subtareas restantes y relanzar workers",
				nextStep: "ejecutar el listado TODO con los workers relanzados",
				evidence: subdivisionEvidence,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		const closed = readNoticeLatest(noticePath) as {
			status?: string
			decision?: { action?: string; evidence?: string }
		}
		assert.equal(closed.status, "resolved")
		assert.equal(closed.decision?.action, "subagent_run")
		assert.equal(closed.decision?.evidence, subdivisionEvidence)
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the subdivision rule needs every running child stopped, not just one idle child (S14)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		store.writeTask({
			id: "sub-idle",
			parentSessionId: CHILD,
			sessionPath: "/tmp/sub-idle.jsonl",
			lastActivityAt: NOW - 10 * 60_000,
			mtimeMs: NOW - 10 * 60_000,
		})
		store.writeTask({
			id: "sub-live",
			parentSessionId: CHILD,
			sessionPath: "/tmp/sub-live.jsonl",
			lastActivityAt: NOW - 20_000,
			mtimeMs: NOW - 20_000,
		})
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const record = readNoticeLatest(noticePath) as { subdivide?: boolean }
		assert.notEqual(record.subdivide, true, "one advancing child means the task is still being worked")

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /herdr tab close <tab>/)
		assert.doesNotMatch(content, /subagent_run/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session with all subagents stopped but no issue in course does not order subdivision (S14)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		store.writeTask({
			id: "sub-idle",
			parentSessionId: CHILD,
			sessionPath: "/tmp/sub-idle.jsonl",
			lastActivityAt: NOW - 10 * 60_000,
			mtimeMs: NOW - 10 * 60_000,
		})
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		const record = readNoticeLatest(noticePath) as { subdivide?: boolean }
		assert.notEqual(record.subdivide, true, "the subdivision rule requires an issue in course")
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.match(String(injected?.message?.content ?? ""), /herdr tab close <tab>/)
		assert.doesNotMatch(String(injected?.message?.content ?? ""), /subagent_run/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S19: ack, retry cap and dead-letter

test("a notice delivered without ack dead-letters after the retry cap, stops blocking turn_end and escalates to the human with evidence (S19)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "2" } })
		const noticePath = noticeLogPath(store, CHILD)
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const first = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.ok(first?.message?.content, "initial delivery must happen at least once")
		assert.equal(readNoticeLatest(noticePath).deliveryAttempts, 1)

		for (let retry = 1; retry <= 2; retry += 1) {
			const ended = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0] as
				| { continue?: boolean; entries?: unknown[] }
				| undefined
			assert.equal(ended?.continue, true, `retry ${retry} must still block the turn`)
			assert.equal(ended?.entries?.length, 1)
			assert.equal(readNoticeLatest(noticePath).deliveryAttempts, 1 + retry)
		}

		const deadEnded = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0]
		assert.equal(deadEnded, undefined, "exceeding the retry cap must stop blocking turn_end")
		const dead = readNoticeLatest(noticePath) as {
			status?: string
			reason?: string
			escalatedToHuman?: boolean
			evidence?: { attempts?: number; state?: string; minutes?: number; lastStep?: string; issue?: number }
		}
		assert.equal(dead.status, "dead-letter")
		assert.equal(dead.reason, "retry-cap")
		assert.equal(dead.escalatedToHuman, true)
		assert.equal(dead.evidence?.attempts, 3)
		assert.equal(dead.evidence?.state, "stalled")
		assert.equal(dead.evidence?.lastStep, "edit")
		assert.ok(Number(dead.evidence?.minutes) >= 8)
		assert.equal(dead.evidence?.issue, 42)

		const escalation = harness.ui.notices.map((entry) => entry.message).find((message) => /dead-letter/i.test(message))
		assert.ok(escalation, `expected a visible dead-letter escalation, got ${JSON.stringify(harness.ui.notices)}`)
		assert.match(escalation, /polar/)
		assert.match(escalation, new RegExp(CHILD))
		assert.match(escalation, /issue #42/)
		assert.match(escalation, /edit/)
		assert.match(escalation, /3 intentos|intentos: 3/)

		// Dead-letter cuts the loop: no reminder, no block and no recreated pending notice.
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		assert.equal((await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0], undefined)
		await harness.timers.tick()
		assert.equal(readNoticeLatest(noticePath).status, "dead-letter")
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a resolved notice is acknowledged before the retry cap and never dead-letters (S19)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "1" } })
		const noticePath = noticeLogPath(store, CHILD)
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		assert.ok((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0])
		const tool = resolveNoticeTool(harness)
		await tool.execute(
			"call_ack",
			{
				sessionId: CHILD,
				action: "gs-tab polar",
				reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
				nextStep: "relanzar polar",
				evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.equal(readNoticeLatest(noticePath).status, "resolved")
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		assert.equal((await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0], undefined)
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		await harness.timers.tick()
		assert.equal(readNoticeLatest(noticePath).status, "resolved")
		assert.ok(!harness.ui.notices.some((entry) => /dead-letter/i.test(entry.message)))
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S15-S20: distributed persistence patterns

test("a session lease heartbeats, expires and stops an expired session from being live (S15)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const orchestrator = await activate(store, { extraEnv: { GS_MONITOR_LEASE_TTL_MS: "60000" } })
		const leaseFile = join(store.notices, ".leases", `${CHILD}.json`)
		assert.equal(existsSync(leaseFile), true, "the monitor must lease every observed session")
		const initial = JSON.parse(readFileSync(leaseFile, "utf8")) as { heartbeatAtMs?: number; ttlMs?: number }
		assert.equal(initial.heartbeatAtMs, NOW)
		assert.equal(initial.ttlMs, 60_000)

		// The session's own active monitor renews the heartbeat.
		const child = await activate(store, {
			sessionId: CHILD,
			file,
			extraEnv: { GS_MONITOR_LEASE_TTL_MS: "60000" },
		})
		child.clock.now = NOW + 30_000
		await child.timers.tick()
		const renewed = JSON.parse(readFileSync(leaseFile, "utf8")) as { heartbeatAtMs?: number }
		assert.equal(renewed.heartbeatAtMs, NOW + 30_000)

		// A session whose existing lease is already expired is not live and gets no pending notice.
		const staleId = "01a27171-0000-7000-8000-0000000000dd"
		store.writeSession({
			sessionId: staleId,
			persona: "ada",
			cwd: KORU_CWD,
			mtimeMs: NOW - 120_000,
		})
		writeFileSync(
			join(store.notices, ".leases", `${staleId}.json`),
			JSON.stringify({
				schema: "gs-monitor.session-lease/v1",
				sessionId: staleId,
				heartbeatAtMs: NOW - 100_000,
				ttlMs: 60_000,
				expiresAtMs: NOW - 40_000,
			}),
		)
		await orchestrator.timers.tick()
		assert.equal(
			existsSync(join(store.notices, `${staleId}.jsonl`)),
			false,
			"an expired lease must not be revived by observing the file alone",
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("an expired lease of a newer session produces no phantom relaunch closure (S15)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_LEASE_TTL_MS: "60000" } })
		const noticePath = join(store.notices, `${CHILD}.jsonl`)
		assert.equal(existsSync(noticePath), true)

		// A newer session exists in the same worktree, but its lease expired and the file did not move since: it is dead.
		const newFile = store.writeSession({
			sessionId: NEW_CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 120_000,
		})
		store.writeTask({ id: "t2", parentSessionId: ORCHESTRATOR, sessionPath: newFile })
		writeFileSync(
			join(store.notices, ".leases", `${NEW_CHILD}.json`),
			JSON.stringify({
				schema: "gs-monitor.session-lease/v1",
				sessionId: NEW_CHILD,
				heartbeatAtMs: NOW - 100_000,
				ttlMs: 60_000,
				expiresAtMs: NOW - 40_000,
			}),
		)
		await harness.timers.tick()

		const lines = readFileSync(noticePath, "utf8").trim().split("\n")
		const latest = JSON.parse(lines.at(-1) ?? "{}") as { status?: string; reason?: string }
		assert.equal(latest.status, "pending", "the old notice must not close as a phantom relaunch")
		assert.notEqual(latest.reason, "relaunched")
		assert.equal(
			existsSync(join(store.notices, `${NEW_CHILD}.jsonl`)),
			false,
			"an expired newer session must not get a notice of its own",
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("idle state comes from session activity, not a stale advancing progress record: quiet past the threshold produces a pending notice", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "tarea en worktree",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 10_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const progressPath = join(store.progress, `${CHILD}.json`)
		const stale = JSON.parse(readFileSync(progressPath, "utf8")) as { phase?: string; minutes?: number }
		assert.equal(stale.phase, "advancing")
		assert.equal(stale.minutes, 0)

		// The file does not move again: the monitor keeps ticking while the session goes quiet past the 5-min threshold.
		for (let elapsed = 30_000; elapsed <= 360_000; elapsed += 30_000) {
			harness.clock.now = NOW + elapsed
			await harness.timers.tick()
		}

		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(existsSync(noticePath), true, "expected a pending notice from the session activity clock")
		const record = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.phase, "idle")
		assert.ok(Number(record.minutes) >= 6, `expected minutes from last activity, got ${String(record.minutes)}`)
		assert.equal(record.persona, "polar")
		assert.equal(record.tab, WORKTREE_ROOT)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("fresh session activity produces no pending notice even while the stored progress record still reads advancing", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "tarea activa",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 10_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const progressPath = join(store.progress, `${CHILD}.json`)
		const stale = JSON.parse(readFileSync(progressPath, "utf8")) as { phase?: string; minutes?: number }
		assert.equal(stale.phase, "advancing")
		assert.equal(stale.minutes, 0)

		// The session is still active at the later tick (its file moved within the threshold).
		const active = new Date(NOW + 330_000)
		utimesSync(file, active, active)
		harness.clock.now = NOW + 360_000
		await harness.timers.tick()

		// S8: a working delegated session may carry a progress heartbeat, never an idle/stuck notice.
		if (existsSync(noticeLogPath(store, CHILD))) {
			const notice = readNoticeLatest(noticeLogPath(store, CHILD)) as { kind?: string; phase?: string }
			assert.equal(notice.kind, "heartbeat", "fresh activity must not produce an idle notice")
			assert.notEqual(notice.phase, "idle")
		}
		const current = JSON.parse(readFileSync(progressPath, "utf8")) as { phase?: string; minutes?: number }
		assert.equal(current.phase, "advancing")
		assert.equal(current.minutes, 0)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice stays pending and keeps re-injecting across lease TTLs while the session remains idle", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "tarea quieta",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(existsSync(noticePath), true)

		for (let elapsed = 30_000; elapsed <= 180_000; elapsed += 30_000) {
			harness.clock.now = NOW + elapsed
			await harness.timers.tick()
		}
		assert.equal(readNoticeLatest(noticePath).status, "pending", "an idle session must not lose its pending notice to lease expiry")

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const reminder = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string } }
			| undefined
		assert.equal(reminder?.message?.customType, NOTICE_MESSAGE_TYPE)
		assert.match(String(reminder?.message?.content ?? ""), /aviso PENDIENTE/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a live idle session whose lease expired is revived by its fresh presence heartbeat and gets a pending notice", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		mkdirSync(join(store.notices, ".leases"), { recursive: true })
		writeFileSync(
			join(store.notices, ".leases", `${CHILD}.json`),
			JSON.stringify({
				schema: "gs-monitor.session-lease/v1",
				sessionId: CHILD,
				heartbeatAtMs: NOW - 100_000,
				ttlMs: 60_000,
				expiresAtMs: NOW - 40_000,
			}),
		)
		const presence = join(store.base, "presence")
		mkdirSync(presence, { recursive: true })
		writeFileSync(
			join(presence, "live.header.json"),
			JSON.stringify({ sessionHash: presenceSessionHash(CHILD), heartbeat: NOW }),
		)

		const harness = await activate(store, { extraEnv: { GS_MONITOR_PRESENCE_DIR: presence } })
		assert.equal(existsSync(noticeLogPath(store, CHILD)), true, "a presence-live idle session must get its pending notice")
		assert.equal(readNoticeLatest(noticeLogPath(store, CHILD)).status, "pending")
		await harness.timers.tick()
		assert.equal(readNoticeLatest(noticeLogPath(store, CHILD)).status, "pending")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a stale reconciliation cannot republish a notice already closed by a decision (S16)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		await activate(store)
		const idle = await import("../extensions/lib/idle-notice.ts")
		const decision = await import("../extensions/lib/decision.ts")
		const state = await import("../extensions/lib/session-state.ts")
		const scan = state.createSessionStateReader().scan(store.sessions, { nowMs: NOW + 1000, thresholdMs: 300_000 })
		const session = scan.sessions.find((entry) => entry.sessionId === CHILD)
		assert.ok(session, "expected the stuck session in the scan")
		let release: () => void = () => {}
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		const syncing = idle.syncNoticeRecords(
			store.notices,
			[{ session, orchestratorSessionId: ORCHESTRATOR }],
			scan.sessions,
			NOW + 1000,
			async () => {
				await gate
				return { branch: "stale-branch" }
			},
		)
		await Promise.resolve()
		await Promise.resolve()
		decision.resolveNoticeDecision(
			store.notices,
			{
				sessionId: CHILD,
				action: "gs-tab polar",
				reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
				nextStep: "relanzar polar",
				evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
			},
			{ nowMs: NOW + 1500, orchestratorSessionId: ORCHESTRATOR },
		)
		release()
		await syncing
		assert.equal(
			idle.readNoticeRecords(store.notices).records.length,
			0,
			"the stale reconciliation must not reopen the resolved notice",
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("one writer fences the notice store and rejects a stale fencing token (S16)", async () => {
	const store = makeStore()
	try {
		const idle = (await import("../extensions/lib/idle-notice.ts")) as Record<string, unknown>
		assert.equal(typeof idle.acquireNoticeWriter, "function", "expected the writer lease API")
		const acquire = idle.acquireNoticeWriter as (
			root: string,
			owner: string,
			nowMs: number,
			ttlMs: number,
		) => { ownerId: string; fencingToken: number } | undefined
		const verify = idle.verifyNoticeWriter as (
			root: string,
			writer: { ownerId: string; fencingToken: number },
			nowMs: number,
		) => boolean
		const first = acquire(store.notices, "writer-a", NOW, 1000)
		assert.ok(first, "the first writer acquires the store lease")
		assert.equal(acquire(store.notices, "writer-b", NOW + 100, 1000), undefined, "a second writer is fenced out")
		const takeover = acquire(store.notices, "writer-b", NOW + 2000, 1000)
		assert.ok(takeover, "an expired writer lease may be taken over")
		assert.ok(takeover.fencingToken > first.fencingToken)
		assert.equal(verify(store.notices, first, NOW + 2001), false, "the stale fencing token is rejected")
		assert.equal(verify(store.notices, takeover, NOW + 2001), true)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("notice logs are append-only per session, compacted and bounded (S18)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		await activate(store)
		const idle = await import("../extensions/lib/idle-notice.ts")
		const logPath = join(store.notices, `${CHILD}.jsonl`)
		assert.equal(existsSync(logPath), true, "one log per stuck session")
		const record = idle.readNoticeRecords(store.notices).records[0]
		assert.ok(record)
		const initialLine = readFileSync(logPath, "utf8").trim().split("\n")[0]

		// An update appends a line instead of rewriting the previous entry.
		assert.equal(idle.publishNoticeRecord(store.notices, { ...record, minutes: record.minutes + 1 }), true)
		const afterAppend = readFileSync(logPath, "utf8").trim().split("\n")
		assert.equal(afterAppend.length, 2)
		assert.equal(afterAppend[0], initialLine)
		assert.equal(JSON.parse(afterAppend.at(-1) ?? "{}").minutes, record.minutes + 1)

		// Many updates stay bounded through compaction and keep the latest state valid.
		for (let index = 0; index < 40; index += 1) {
			idle.publishNoticeRecord(store.notices, { ...record, minutes: record.minutes + 2 + index })
		}
		const compacted = readFileSync(logPath, "utf8").trim().split("\n")
		const max = Number((idle as Record<string, unknown>).NOTICE_LOG_MAX_ENTRIES ?? 0)
		assert.ok(max > 0, "the log bound must be declared")
		assert.ok(compacted.length <= max, `log grew past its bound: ${compacted.length} > ${max}`)
		const latest = JSON.parse(compacted.at(-1) ?? "{}") as { minutes?: number; revision?: number }
		assert.equal(latest.minutes, record.minutes + 41)
		for (const line of compacted) JSON.parse(line)
		assert.ok(Number(latest.revision) > 1, "revisions keep growing across compaction for compare-and-swap")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("notice writes are crash-consistent through a temporary file, fsync and atomic rename (S17)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const tool = resolveNoticeTool(harness)
		await tool.execute(
			"call_atomic",
			{
				sessionId: CHILD,
				action: "gs-tab polar",
				reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
				nextStep: "relanzar polar",
				evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		const logPath = join(store.notices, `${CHILD}.jsonl`)
		for (const line of readFileSync(logPath, "utf8").trim().split("\n")) JSON.parse(line)
		const leftovers: string[] = []
		const walk = (dir: string): void => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.isDirectory()) walk(join(dir, entry.name))
				else if (/\.tmp|^\..*tmp/i.test(entry.name)) leftovers.push(join(dir, entry.name))
			}
		}
		walk(store.notices)
		assert.deepEqual(leftovers, [], "no temporary file may remain after an atomic write")

		const idle = (await import("../extensions/lib/idle-notice.ts")) as Record<string, unknown>
		assert.equal(typeof idle.writeFileAtomicSync, "function", "expected the atomic writer")
		const writeAtomic = idle.writeFileAtomicSync as (target: string, content: string, mode?: number) => void
		const target = join(store.base, "atomic-target.txt")
		writeAtomic(target, "primera linea\n", 0o600)
		writeAtomic(target, "contenido completo\n", 0o600)
		assert.equal(readFileSync(target, "utf8"), "contenido completo\n")
		assert.ok(!readdirSync(store.base).some((name) => /\.tmp/i.test(name)))
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("git evidence is cached in memory per session and worktree with a documented TTL (S20)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_GIT_CACHE_TTL_MS: "60000" },
			exec: (calls) => gitExec(calls, { branch: "feature/issue-42", commit: "c1", status: " M a\n" }),
		})
		const gitCalls = (): number => harness.calls.filter((call) => call.command === "git").length
		assert.equal(gitCalls(), 3, "the first notice reads rev-parse, log and status once")

		// Turns and ticks inside the TTL reuse the in-memory cache: no new subprocesses.
		await harness.pi.emit(
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hola" },
			harness.ctx,
		)
		harness.clock.now = NOW + 30_000
		await harness.timers.tick()
		assert.equal(gitCalls(), 3, "git evidence inside the TTL must not run git again")

		// After the TTL the cache expires and reads the worktree again.
		harness.clock.now = NOW + 61_000
		await harness.timers.tick()
		assert.equal(gitCalls(), 6, "git evidence must refresh after its TTL")

		// The cache lives in memory, never on disk or in a shared store.
		assert.deepEqual(
			readdirSync(store.base).filter((name) => /git|cache|evidence|engram/i.test(name)),
			[],
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("failed git evidence degrades to no disponible with its cause and stays cached in memory (S20)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_GIT_CACHE_TTL_MS: "60000" },
			exec: (calls) =>
				async (command, args, options): Promise<ExecResult> => {
					calls.push({ command, args: [...args], timeoutMs: options?.timeoutMs, cwd: options?.cwd })
					return {
						status: 1,
						stdout: "",
						stderr: "fatal: not a git repository",
						error: { message: "fatal: not a git repository" },
					}
				},
		})
		const injected = (await harness.pi.emit(
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hola" },
			harness.ctx,
		))[0] as { message?: { content?: string } } | undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /rama no disponible/)
		assert.match(content, /no disponible.*fatal: not a git repository/)
		const gitCalls = (): number => harness.calls.filter((call) => call.command === "git").length
		assert.equal(gitCalls(), 3)
		await harness.timers.tick()
		assert.equal(gitCalls(), 3, "a failed read is cached too and does not spawn git every turn")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S25: legacy .json notice migration

test("a preexisting legacy .json notice is read and migrated to its session log preserving pending state and counters, and stays resolvable (S25)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		mkdirSync(store.notices, { recursive: true })
		const legacy = {
			schema: NOTICE_SCHEMA,
			status: "pending",
			sessionId: CHILD,
			persona: "polar",
			project: "home-dona-Proyectos-alfa",
			tab: WORKTREE_ROOT,
			worktree: WORKTREE_ROOT,
			cwd: WORKTREE_CWD,
			minutes: 8,
			phase: "idle",
			lastStep: "edit",
			orchestratorSessionId: ORCHESTRATOR,
			firstSeenAtMs: NOW - 8 * 60_000,
			updatedAtMs: NOW - 60_000,
			deliveryAttempts: 2,
			lastDeliveredAtMs: NOW - 30_000,
		}
		writeFileSync(join(store.notices, `${CHILD}.json`), `${JSON.stringify(legacy, null, "\t")}\n`)

		const harness = await activate(store)
		const logPath = noticeLogPath(store, CHILD)
		assert.equal(existsSync(logPath), true, "the legacy notice must be migrated to the session jsonl log")
		const lines = readFileSync(logPath, "utf8").trim().split("\n")
		for (const line of lines) JSON.parse(line)
		const migrated = readNoticeLatest(logPath) as Record<string, unknown>
		assert.equal(migrated.status, "pending")
		assert.equal(migrated.sessionId, CHILD)
		assert.equal(migrated.firstSeenAtMs, legacy.firstSeenAtMs)
		assert.equal(migrated.deliveryAttempts, legacy.deliveryAttempts)
		assert.equal(migrated.lastDeliveredAtMs, legacy.lastDeliveredAtMs)

		const injected = (await harness.pi.emit(
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hola" },
			harness.ctx,
		))[0] as { message?: { content?: string } } | undefined
		assert.match(String(injected?.message?.content ?? ""), new RegExp(`sesión ${CHILD}`))
		const pendingBefore = readNoticeLatest(logPath) as Record<string, unknown>
		assert.equal(pendingBefore.status, "pending")

		const tool = resolveNoticeTool(harness)
		await tool.execute(
			"call_legacy",
			{
				sessionId: CHILD,
				action: "gs-tab polar",
				reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
				nextStep: "relanzar polar",
				evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		const closedLines = readFileSync(logPath, "utf8").trim().split("\n")
		assert.ok(closedLines.length >= 2, "the closure is appended to the session log")
		assert.equal(JSON.parse(closedLines[0] ?? "{}").status, "pending", "the migrated pending entry stays in the append-only log")
		const closed = readNoticeLatest(logPath) as Record<string, unknown>
		assert.equal(closed.status, "resolved")
		assert.equal(closed.sessionId, CHILD)
		assert.equal(closed.firstSeenAtMs, legacy.firstSeenAtMs)
		assert.equal(closed.deliveryAttempts, pendingBefore.deliveryAttempts)
		assert.equal(closed.lastDeliveredAtMs, pendingBefore.lastDeliveredAtMs)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("an unreadable legacy .json notice degrades to no disponible with its cause and is never deleted (S25)", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, persona: "polar", cwd: WORKTREE_CWD, worktree: WORKTREE_ROOT, mtimeMs: NOW - 30_000 })
		const harness = await activate(store)
		mkdirSync(store.notices, { recursive: true })
		const legacyPath = join(store.notices, `${CHILD}.json`)
		writeFileSync(legacyPath, "{not json")
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const result = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0]
		assert.equal(result, undefined)
		assert.match(
			harness.ui.notices.at(-1)?.message ?? "",
			new RegExp(`^session-monitor · no disponible: .*${CHILD}\\.json: .+`),
		)
		assert.equal(readFileSync(legacyPath, "utf8"), "{not json", "an unreadable legacy file is never deleted")
		assert.equal(existsSync(noticeLogPath(store, CHILD)), false, "an unreadable legacy file is not migrated")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S26: ack under writer-lease contention

function writeForeignWriterLease(root: string, expiresAtMs: number): void {
	mkdirSync(root, { recursive: true })
	writeFileSync(
		join(root, ".writer.json"),
		`${JSON.stringify({
			schema: "gs-monitor.notice-writer/v1",
			ownerId: "otro-monitor-simulado",
			fencingToken: 42,
			heartbeatAtMs: NOW,
			expiresAtMs,
		})}\n`,
	)
}

test("S26: resolveNotice waits for a foreign writer lease and closes the notice once a later attempt acquires it", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_NOTICE_ACK_RETRY_MS: "1", GS_MONITOR_NOTICE_ACK_ATTEMPTS: "3" },
		})
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		// The foreign lease is still active on the first two attempts and expires before the third one.
		writeForeignWriterLease(store.notices, NOW + 2)
		const tool = resolveNoticeTool(harness)
		const result = await tool.execute(
			"call_contended_ok",
			{
				sessionId: CHILD,
				action: "gs-tab polar",
				reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
				nextStep: "relanzar polar",
				evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(result.content.map((item) => item.text ?? "").join("\n")), new RegExp(CHILD))
		const closed = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(closed.status, "resolved")
		assert.equal((closed.decision as Record<string, unknown>).evidence, `gs-tab polar desde ${WORKTREE_ROOT}`)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S26: resolveNotice exhausts its bounded lease retries with a contention error leaving the notice pending", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_NOTICE_ACK_RETRY_MS: "1", GS_MONITOR_NOTICE_ACK_ATTEMPTS: "3" },
		})
		const noticePath = noticeLogPath(store, CHILD)
		writeForeignWriterLease(store.notices, NOW + 1_000_000)
		const before = snapshotDirectory(store.notices)
		const tool = resolveNoticeTool(harness)
		await assert.rejects(
			() =>
				tool.execute(
					"call_contended_fail",
					{
						sessionId: CHILD,
						action: "gs-tab polar",
						reason: "paso 3: inactiva con trabajo pendiente, relanzar con gs-tab",
						nextStep: "relanzar polar",
						evidence: `gs-tab polar desde ${WORKTREE_ROOT}`,
					},
					undefined,
					undefined,
					harness.ctx,
				),
			(error: unknown) => {
				const message = String(error instanceof Error ? error.message : error)
				assert.match(message, /contenci[oó]n/i)
				assert.match(message, /lease|escritor/i)
				return true
			},
		)
		assert.deepEqual(snapshotDirectory(store.notices), before, "the failed ack must not rewrite the store")
		assert.equal(readNoticeLatest(noticePath).status, "pending")
		const ended = (await harness.pi.emit(
			"turn_end",
			{
				type: "turn_end",
				turnIndex: 0,
				message: {},
				toolResults: [],
				outcome: "completed",
				entries: [],
				context: {},
				messageEntryId: "m1",
				toolResultEntryIds: [],
				continue: false,
			},
			harness.ctx,
		))[0] as { continue?: boolean } | undefined
		assert.equal(ended?.continue, true, "the pending notice still blocks the turn through the normal path")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- consultivos: open findings R3/R4

function writeSessionLease(root: string, sessionId: string, heartbeatAtMs: number, ttlMs: number, expiresAtMs: number): void {
	mkdirSync(join(root, ".leases"), { recursive: true })
	writeFileSync(
		join(root, ".leases", `${sessionId}.json`),
		`${JSON.stringify({
			schema: "gs-monitor.session-lease/v1",
			sessionId,
			heartbeatAtMs,
			ttlMs,
			expiresAtMs,
		})}\n`,
	)
}

test("auto-resolved never marks relaunched without a live successor in the same worktree/cwd (R3-3)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		// The session advanced, its lease expired and there is no live successor in the same worktree.
		store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 30_000,
		})
		writeSessionLease(store.notices, CHILD, NOW - 100_000, 60_000, NOW - 40_000)
		const idle = await import("../extensions/lib/idle-notice.ts")
		const state = await import("../extensions/lib/session-state.ts")
		const scan = state.createSessionStateReader().scan(store.sessions, { nowMs: NOW, thresholdMs: 300_000 })
		const session = scan.sessions.find((entry) => entry.sessionId === CHILD)
		assert.ok(session)
		assert.equal(session.phase, "advancing")
		await idle.syncNoticeRecords(store.notices, [], scan.sessions, NOW)

		const closed = readNoticeLatest(noticePath) as { status?: string; reason?: string; evidence?: { state?: string } }
		assert.equal(closed.status, "auto-resolved")
		assert.notEqual(closed.reason, "relaunched")
		assert.equal(closed.reason, "advanced")
		assert.equal(closed.evidence?.state, "advancing")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("orchestrator routing only chooses a live orchestrator session and degrades when none is live (R3-6/R4-route)", async () => {
	const store = makeStore()
	try {
		const oldOrch = "01a27171-0000-7000-8000-0000000000a1"
		const newOrch = "01a27171-0000-7000-8000-0000000000a2"
		store.writeSession({ sessionId: CHILD, persona: "polar", name: "hija", mtimeMs: NOW - 30_000 })
		store.writeSession({ sessionId: oldOrch, persona: "orquestador", cwd: KORU_CWD, mtimeMs: NOW - 30_000 })
		store.writeSession({ sessionId: newOrch, persona: "orquestador", cwd: KORU_CWD, mtimeMs: NOW - 30_000 })
		writeSessionLease(store.notices, oldOrch, NOW, 60_000, NOW + 60_000)
		writeSessionLease(store.notices, newOrch, NOW - 100_000, 60_000, NOW - 40_000)
		await activate(store, { sessionId: "01a27171-0000-7000-8000-0000000000ff" })

		const record = JSON.parse(readFileSync(join(store.progress, `${CHILD}.json`), "utf8")) as {
			orchestratorSessionId?: string
		}
		assert.equal(record.orchestratorSessionId, oldOrch, "the closed newest orchestrator must not receive the report")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session with no live orchestrator degrades visibly instead of routing to a closed one (R4-route)", async () => {
	const store = makeStore()
	try {
		const closedOrch = "01a27171-0000-7000-8000-0000000000a3"
		store.writeSession({ sessionId: CHILD, persona: "polar", name: "hija", mtimeMs: NOW - 30_000 })
		store.writeSession({ sessionId: closedOrch, persona: "orquestador", cwd: KORU_CWD, mtimeMs: NOW - 30_000 })
		writeSessionLease(store.notices, closedOrch, NOW - 100_000, 60_000, NOW - 40_000)
		const harness = await activate(store, { sessionId: "01a27171-0000-7000-8000-0000000000ff" })

		assert.equal(existsSync(join(store.progress, `${CHILD}.json`)), false)
		const painted = harness.ui.painted("session-monitor")
		assert.ok(
			painted.some((line) => /no disponible: .*orquestadora/i.test(line)),
			`expected one no disponible line about the missing live orchestrator, got ${JSON.stringify(painted)}`,
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("README progress example carries the persona header of delivered reports (R3-5/R4-format)", () => {
	const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8")
	const section = readme.split("### The progress report delivered to the orchestrator")[1] ?? ""
	const block = /```text\n([\s\S]*?)```/.exec(section)?.[1] ?? ""
	assert.ok(
		block.startsWith("[session-ada]\n\nsession-monitor · avance de ada · "),
		`expected the progress example to start with [session-ada], got ${JSON.stringify(block.slice(0, 80))}`,
	)
})

test("delivery and dead-letter writes fail closed under a foreign writer lease and honor CAS (R4-unfenced-delivery-writes)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		const before = readFileSync(noticePath, "utf8")
		writeForeignWriterLease(store.notices, NOW + 1_000_000)
		await harness.pi.emit(
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hola" },
			harness.ctx,
		)
		assert.equal(
			readFileSync(noticePath, "utf8"),
			before,
			"a foreign writer lease must fence every delivery write",
		)

		// A compare-and-swap rejection must not be reported as delivered.
		rmSync(join(store.notices, ".writer.json"))
		const idle = await import("../extensions/lib/idle-notice.ts")
		const current = idle.readNoticeRecords(store.notices).records.find((entry) => entry.sessionId === CHILD)
		assert.ok(current)
		assert.equal(idle.publishNoticeRecord(store.notices, { ...current, minutes: current.minutes + 1 }), true)
		const stale = idle.deliverNoticeRecords(store.notices, [current], NOW, 3)
		assert.equal(stale.delivered.length, 0)
		assert.equal(stale.deadLettered.length, 0)
		assert.equal(readNoticeLatest(noticePath).deliveryAttempts ?? 0, 0)

		// Dead-lettering is fenced too: with a foreign writer the notice stays pending.
		const latest = idle.readNoticeRecords(store.notices).records.find((entry) => entry.sessionId === CHILD)
		assert.ok(latest)
		assert.equal(idle.publishNoticeRecord(store.notices, { ...latest, deliveryAttempts: 5 }), true)
		const pending = idle.readNoticeRecords(store.notices).records.find((entry) => entry.sessionId === CHILD)
		assert.ok(pending)
		const pendingBefore = readFileSync(noticePath, "utf8")
		writeForeignWriterLease(store.notices, NOW + 1_000_000)
		const dead = idle.deliverNoticeRecords(store.notices, [pending], NOW, 2)
		assert.equal(dead.deadLettered.length, 0)
		assert.equal(readNoticeLatest(noticePath).status, "pending")
		assert.equal(readFileSync(noticePath, "utf8"), pendingBefore)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a pending notice is not closed as disappeared while its session lease is live (R4-ghostclose)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			openTool: "edit",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		// A transient scan miss while the lease is still live is not a disappearance.
		rmSync(file)
		await harness.timers.tick()
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		// Once the lease expires with no session file, the notice closes as disappeared.
		harness.clock.now = NOW + 91_000
		await harness.timers.tick()
		const closed = readNoticeLatest(noticePath) as { status?: string; reason?: string }
		assert.equal(closed.status, "auto-resolved")
		assert.equal(closed.reason, "disappeared")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a never-leased dead newer session does not become a live successor nor suppress an older notice closure (R3-002)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_LEASE_TTL_MS: "60000" } })
		const noticePath = noticeLogPath(store, CHILD)
		assert.equal(readNoticeLatest(noticePath).status, "pending")

		const newFile = store.writeSession({
			sessionId: NEW_CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 120_000,
		})
		store.writeTask({ id: "t2", parentSessionId: ORCHESTRATOR, sessionPath: newFile })
		await harness.timers.tick()

		const latest = readNoticeLatest(noticePath) as { status?: string; reason?: string }
		assert.equal(latest.status, "pending")
		assert.notEqual(latest.reason, "relaunched")
		assert.equal(
			existsSync(join(store.notices, ".leases", `${NEW_CHILD}.json`)),
			false,
			"observing a quiet never-leased session must not lease it",
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("writer lease contention during background reconciliation is not painted as a degradation (R4-standing-false-degradation-line)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store)
		assert.equal(readNoticeLatest(noticeLogPath(store, CHILD)).status, "pending")
		writeForeignWriterLease(store.notices, NOW + 1_000_000)
		await harness.timers.tick()
		const painted = harness.ui.painted("session-monitor")
		assert.ok(
			!painted.some((line) => /\.writer\.json|otro escritor/i.test(line)),
			`writer contention is healthy operation, not a degradation: ${JSON.stringify(painted)}`,
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("expired leases of sessions no longer observed are pruned from the lease store (R4-lease-dir-unbounded)", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, persona: "polar", cwd: WORKTREE_CWD, worktree: WORKTREE_ROOT, mtimeMs: NOW - 30_000 })
		const harness = await activate(store)
		const staleId = "01a27171-0000-7000-8000-0000000000ee"
		writeSessionLease(store.notices, staleId, NOW - 200_000, 60_000, NOW - 140_000)
		await harness.timers.tick()
		assert.equal(existsSync(join(store.notices, ".leases", `${staleId}.json`)), false)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a dead-letter escalation stays a single visible line even when record fields carry line breaks", async () => {
	const idle = await import("../extensions/lib/idle-notice.ts")
	const pr = await import("../extensions/lib/pr-notice.ts")
	const noticeLine = idle.formatDeadLetterEscalation(
		{
			sessionId: "sesión\nsegunda",
			persona: "polar\ninyectada",
			project: "proyecto\nlinea",
			tab: "/tmp/wt\nlinea",
			cwd: "/tmp/cwd",
			minutes: 8,
			phase: "idle",
			lastStep: "edit",
			branch: "main",
			lastCommit: "abc123",
			lastAssistant: "texto\nlargo",
			evidence: { attempts: 3 },
		} as never,
		"session-monitor",
	)
	assert.equal(noticeLine.includes("\n"), false, `idle escalation has a line break: ${JSON.stringify(noticeLine)}`)
	assert.match(noticeLine, /polar/)

	const prLine = pr.formatPrDeadLetterEscalation(
		{
			pr: 7,
			title: "Título\nsegunda",
			repo: "repo\nlinea",
			evidence: {
				attempts: 3,
				branch: "main\nlinea",
				head: "abc123",
				checks: "falla",
				changedLines: 10,
				reviewRequested: false,
				conflict: false,
				reason: "paso 1 · actuar",
			},
		} as never,
		"pr-monitor",
	)
	assert.equal(prLine.includes("\n"), false, `PR escalation has a line break: ${JSON.stringify(prLine)}`)
	assert.match(prLine, /PR #7/)
})

// ---------------------------------------------------------------- S1: open-question pending notice

test("a session blocked on an open question generates a pending notice re-injected on every turn until the answer (S1)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			ask: { question: "¿Cómo publico?", options: [{ label: "Push" }, { label: "PR" }] },
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const child = await activate(store, { sessionId: CHILD, file, extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "10" } })
		await child.pi.emit(
			"ui_prompt_start",
			{ type: "ui_prompt_start", reason: "ui_prompt", kind: "custom", title: "¿Cómo publico?" },
			child.ctx,
		)
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "10" } })

		// The one-shot announcement of S15 is preserved.
		assert.equal(promptMessages(harness.pi).length, 1)

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.kind, "question")
		assert.equal(record.persona, "polar")
		assert.match(String(record.question ?? ""), /¿Cómo publico\?/)
		assert.match((Array.isArray(record.alternatives) ? record.alternatives.join(",") : ""), /Push/)
		assert.equal(record.orchestratorSessionId, ORCHESTRATOR)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const first = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string; display?: boolean } }
			| undefined
		assert.equal(first?.message?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(first?.message?.display, false)
		const content = String(first?.message?.content ?? "")
		assert.match(content, /pregunta abierta/)
		assert.match(content, /¿Cómo publico\?/)
		assert.match(content, /alternativas: 1 Push · 2 PR/)
		assert.match(content, new RegExp(CHILD))
		assert.equal(content.split("resolveNotice").length - 1, 1, `expected resolveNotice once in: ${content}`)

		// Every orchestrator turn re-injects the same pending notice until the question is answered.
		const second = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.equal(second?.message?.content, content)
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const ended = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0] as
			| { continue?: boolean; entries?: { customType?: string }[] }
			| undefined
		assert.equal(ended?.continue, true)
		assert.equal(ended?.entries?.at(-1)?.customType, NOTICE_MESSAGE_TYPE)

		// The question is answered: the prompt ends and the session advances again, so the notice closes.
		await child.pi.emit("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt" }, child.ctx)
		store.appendEntry(file, {
			type: "message",
			id: "e9",
			parentId: "e3",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "toolResult", toolCallId: "call_1", content: "ok" },
		})
		harness.clock.now += SESSION_SCAN_CACHE_TTL_MS
		await harness.timers.tick()
		const entries = readNoticeEntries(noticeLogPath(store, CHILD))
		const closedQuestion = entries
			.filter((entry) => entry.status === "auto-resolved")
			.at(-1) as { status?: string; reason?: string; kind?: string }
		assert.equal(closedQuestion.status, "auto-resolved")
		assert.equal(closedQuestion.reason, "advanced")
		assert.equal(closedQuestion.kind, "question")
		// The answered session advances again as a delegated working session: heartbeat, never the question notice.
		const afterAnswer = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const afterAnswerContent = String(afterAnswer?.message?.content ?? "")
		assert.doesNotMatch(afterAnswerContent, /pregunta abierta/)
		assert.doesNotMatch(afterAnswerContent, /¿Cómo publico\?/)
		assert.match(afterAnswerContent, /heartbeat de progreso/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S6: unsent reply notice

test("an idle session that ended its turn without orchestrator_send_message delivers its last assistant text as a pending notice (S6)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			assistantText: "Listo: moví el panel\nlos tests quedaron 25/25",
			mtimeMs: NOW - 8 * 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "10" } })

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.kind, "reply")
		assert.match(String(record.replyText ?? ""), /Listo: moví el panel/)
		assert.match(String(record.replyText ?? ""), /los tests quedaron 25\/25/)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string; display?: boolean } }
			| undefined
		assert.equal(injected?.message?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(injected?.message?.display, false)
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /respuesta sin enviar/)
		assert.match(content, /Listo: moví el panel/)
		assert.match(content, /los tests quedaron 25\/25/)
		assert.match(content, /orchestrator_send_message/)

		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const ended = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0] as { continue?: boolean } | undefined
		assert.equal(ended?.continue, true)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a session that already used orchestrator_send_message in its turn does not get a reply notice (S6)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, persona: "polar", mtimeMs: NOW - 8 * 60_000 })
		store.appendEntry(file, {
			type: "message",
			id: "e9",
			parentId: "e2",
			timestamp: new Date(NOW).toISOString(),
			message: {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_send", name: "orchestrator_send_message", arguments: {} },
					{ type: "text", text: "ya lo reporté" },
				],
			},
		})
		store.appendEntry(file, {
			type: "message",
			id: "e10",
			parentId: "e9",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "toolResult", toolCallId: "call_send", content: "ok" },
		})
		utimesSync(file, new Date(NOW - 8 * 60_000), new Date(NOW - 8 * 60_000))
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_NOTICE_MAX_RETRIES: "10" } })

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.notEqual(record.kind, "reply")
		assert.equal(record.replyText, undefined)
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.doesNotMatch(String(injected?.message?.content ?? ""), /respuesta sin enviar/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S7: periodic progress report

test("the periodic state report is one [session-monitor] message with structured fields, refreshed every N minutes even unchanged (S7/S9)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			name: "arreglar el aviso",
			openTool: "edit",
			mtimeMs: NOW - 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_PROGRESS_REPEAT_MS: "60000" },
			exec: (calls) => gitExec(calls, { branch: "feature/issue-42-arreglo", commit: "c1", status: "" }),
		})

		const first = sessionReports(harness.pi)
		assert.equal(first.length, 1)
		const content = first[0] ?? ""
		assert.match(content, /^\[session-monitor\]\n\n/)
		assert.match(content, /session-monitor · 1 sesión/)
		assert.match(content, /persona: polar/)
		assert.match(content, new RegExp(`worktree: ${ISSUE_WORKTREE}`))
		assert.match(content, /rama: feature\/issue-42-arreglo/)
		assert.match(content, /issue: #42/)
		assert.match(content, /tarea: «arreglar el aviso»/)
		assert.match(content, /estado: avanzando/)
		assert.match(content, /minutos: 1/)
		assert.match(content, /último paso: edit/)
		const sentReport = harness.pi.sent.find((entry) => entry.message.customType === SESSION_REPORT_MESSAGE_TYPE)
		assert.equal(sentReport?.message.display, false)

		// The state-change report still goes out once, in its own per-session format (S22).
		assert.equal(reports(harness.pi).length, 1)
		await harness.timers.tick()
		assert.equal(sessionReports(harness.pi).length, 1)

		// After N minutes with no change at all, the list is refreshed again with fresh minutes.
		harness.clock.now = NOW + 60_000
		await harness.timers.tick()
		const after = sessionReports(harness.pi)
		assert.equal(after.length, 2, `expected the periodic refresh, got ${JSON.stringify(after)}`)
		assert.match(after[1] ?? "", /^\[session-monitor\]\n\n/)
		assert.match(after[1] ?? "", /persona: polar/)
		assert.match(after[1] ?? "", /minutos: 2/)
		assert.match(after[1] ?? "", /estado: avanzando/)

		// Between intervals it stays quiet; the next interval refreshes again.
		harness.clock.now = NOW + 90_000
		await harness.timers.tick()
		assert.equal(sessionReports(harness.pi).length, 2)
		harness.clock.now = NOW + 120_000
		await harness.timers.tick()
		assert.equal(sessionReports(harness.pi).length, 3)
		assert.match(sessionReports(harness.pi)[2] ?? "", /minutos: 3/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("the periodic state report lists every session of the orchestrator in one message (S9)", async () => {
	const store = makeStore()
	try {
		const firstFile = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			cwd: WORKTREE_CWD,
			worktree: WORKTREE_ROOT,
			name: "tarea de polar",
			openTool: "edit",
			mtimeMs: NOW - 120_000,
		})
		const secondFile = store.writeSession({
			sessionId: NEW_CHILD,
			persona: "ada",
			cwd: KORU_CWD,
			name: "tarea de ada",
			openTool: "bash",
			mtimeMs: NOW - 60_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: firstFile })
		store.writeTask({ id: "t2", parentSessionId: ORCHESTRATOR, sessionPath: secondFile })
		const harness = await activate(store, {
			exec: (calls) => gitExec(calls, { branch: "feature/x", commit: "c1", status: "" }),
		})

		const reportsList = sessionReports(harness.pi)
		assert.equal(reportsList.length, 1, `expected one message listing both sessions, got ${JSON.stringify(reportsList)}`)
		const content = reportsList[0] ?? ""
		assert.match(content, /session-monitor · 2 sesiones/)
		const lines = content.split("\n").filter((line) => line.startsWith("persona: "))
		assert.equal(lines.length, 2)
		assert.match(lines[0] ?? "", /persona: ada · worktree: .* · rama: feature\/x · issue: no disponible · tarea: «tarea de ada» · estado: avanzando · .*minutos: 1.* · último paso: bash/)
		assert.match(lines[1] ?? "", /persona: polar · worktree: .* · rama: feature\/x · issue: no disponible · tarea: «tarea de polar» · estado: avanzando · .*minutos: 2.* · último paso: edit/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- S8: delegated progress heartbeat

test("a delegated session working reports a heartbeat notice every N minutes and re-injects it on every orchestrator turn (S8)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, persona: "polar", openTool: "edit", mtimeMs: NOW - 30_000 })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000" } })

		const noticePath = noticeLogPath(store, CHILD)
		const record = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.kind, "heartbeat")
		assert.equal(Number(record.heartbeatAtMs), Math.floor(NOW / 60_000) * 60_000)
		assert.equal(record.finished, undefined)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const first = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string; display?: boolean } }
			| undefined
		assert.equal(first?.message?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(first?.message?.display, false)
		const content = String(first?.message?.content ?? "")
		assert.match(content, /heartbeat de progreso/)
		assert.match(content, /polar/)
		assert.match(content, /último paso edit/)
		assert.match(content, /min sin avance/)

		// A working heartbeat is informational: it never forces the orchestrator's turn to continue.
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		assert.equal((await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0], undefined)

		// Inside the N-minute window the heartbeat bucket does not move.
		harness.clock.now = NOW + 30_000
		await harness.timers.tick()
		const same = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(Number(same.heartbeatAtMs), Number(record.heartbeatAtMs))

		// The next interval refreshes the heartbeat and the next orchestrator turn receives it again.
		harness.clock.now = NOW + 60_000
		await harness.timers.tick()
		const refreshed = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(refreshed.kind, "heartbeat")
		assert.equal(Number(refreshed.heartbeatAtMs), Math.floor((NOW + 60_000) / 60_000) * 60_000)
		const second = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		assert.match(String(second?.message?.content ?? ""), /heartbeat de progreso/)
		assert.match(String(second?.message?.content ?? ""), /1 min sin avance/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a delegated task that finishes delivers a final blocking heartbeat until the orchestrator resolves it (S8)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, persona: "polar", openTool: "edit", mtimeMs: NOW - 10_000 })
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, status: "running" })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000", GS_MONITOR_NOTICE_MAX_RETRIES: "10" },
		})
		const noticePath = noticeLogPath(store, CHILD)
		const working = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(working.kind, "heartbeat")
		assert.equal(working.finished, undefined)

		// The delegated task finishes while the session still shows recent activity: final heartbeat.
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, status: "completed" })
		await harness.timers.tick()
		const finished = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(finished.kind, "heartbeat")
		assert.equal(finished.finished, true)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /terminó/)
		assert.match(content, new RegExp(CHILD))

		// The final heartbeat is blocking until the orchestrator records its decision.
		const turnEnd = {
			type: "turn_end",
			turnIndex: 0,
			message: {},
			toolResults: [],
			outcome: "completed",
			entries: [],
			context: {},
			messageEntryId: "m1",
			toolResultEntryIds: [],
			continue: false,
		}
		const ended = (await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0] as { continue?: boolean } | undefined
		assert.equal(ended?.continue, true)

		const tool = resolveNoticeTool(harness)
		await tool.execute(
			"call_1",
			{
				sessionId: CHILD,
				type: "action",
				action: "orchestrator_send_message",
				reason: "paso 5 · cerrar: el heartbeat final confirma que la tarea terminó",
				nextStep: "revisar el resultado de la sesión",
				evidence: `heartbeat final de ${CHILD} con finished: true`,
			},
			undefined,
			undefined,
			harness.ctx,
		)
		await harness.timers.tick()
		assert.equal((await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0], undefined)
		assert.equal((await harness.pi.emit("turn_end", turnEnd, harness.ctx))[0], undefined)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a working session with no orchestrator gets no heartbeat notice (S8)", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: CHILD, persona: "polar", openTool: "edit", mtimeMs: NOW - 30_000 })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000" } })
		assert.equal(existsSync(noticeLogPath(store, CHILD)), false)
		assert.deepEqual(reports(harness.pi), [])
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

// ---------------------------------------------------------------- waiting for input (S1-S3, S7)

test("a live session waiting for input emits its final assistant text as a notice the heartbeat never replaces (S1, S2, S7)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "desplegar",
			assistantText: "¿Aplico el despliegue en producción?\nQueda bloqueado hasta tu respuesta",
			mtimeMs: NOW - 30_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000", GS_MONITOR_NOTICE_MAX_RETRIES: "10" },
		})

		const noticePath = noticeLogPath(store, CHILD)
		const record = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.notEqual(record.kind, "heartbeat")
		assert.equal(record.phase, "waiting")
		assert.match(String(record.replyText ?? ""), /¿Aplico el despliegue en producción\?/)
		assert.match(String(record.replyText ?? ""), /Queda bloqueado hasta tu respuesta/)

		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { customType?: string; content?: string; display?: boolean } }
			| undefined
		assert.equal(injected?.message?.customType, NOTICE_MESSAGE_TYPE)
		assert.equal(injected?.message?.display, false)
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /¿Aplico el despliegue en producción\?/)
		assert.match(content, /Queda bloqueado hasta tu respuesta/)
		assert.match(content, /esperando input/)
		assert.doesNotMatch(content, /avanzando/)
		assert.doesNotMatch(content, /heartbeat de progreso/)

		// A heartbeat interval goes by: the heartbeat must never overwrite the waiting-for-input notice.
		harness.clock.now = NOW + 60_000
		await harness.timers.tick()
		harness.clock.now = NOW + 120_000
		await harness.timers.tick()
		const later = readNoticeLatest(noticePath) as Record<string, unknown>
		assert.equal(later.status, "pending")
		assert.equal(later.kind, "reply")
		assert.equal(later.phase, "waiting")
		assert.match(String(later.replyText ?? ""), /¿Aplico el despliegue en producción\?/)
		const laterInjected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const laterContent = String(laterInjected?.message?.content ?? "")
		assert.match(laterContent, /¿Aplico el despliegue en producción\?/)
		assert.match(laterContent, /Queda bloqueado hasta tu respuesta/)
		assert.doesNotMatch(laterContent, /heartbeat de progreso/)
		assert.doesNotMatch(laterContent, /avanzando/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("while waiting for input, the progress heartbeat reports the waiting state instead of avanzando (S3, S7)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "espera",
			assistantText: "Necesito que confirmes el entorno antes de seguir",
			mtimeMs: NOW - 30_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000" } })

		const progress = JSON.parse(readFileSync(join(store.progress, `${CHILD}.json`), "utf8")) as {
			phase?: string
			waiting?: boolean
		}
		assert.equal(progress.phase, "waiting")
		assert.equal(progress.waiting, true)

		const delivered = reports(harness.pi)
		assert.ok(delivered.length >= 1, "expected the progress report to be delivered")
		assert.match(delivered[0] ?? "", /evento: esperando input/)
		assert.match(delivered[0] ?? "", /esperando input/)
		assert.doesNotMatch(delivered[0] ?? "", /avanzando/)
		const list = sessionReports(harness.pi)
		assert.match(list[0] ?? "", /estado: esperando input/)
		assert.doesNotMatch(list[0] ?? "", /avanzando/)

		// On the next heartbeat interval the session is still waiting and still never reported as advancing.
		harness.clock.now = NOW + 60_000
		await harness.timers.tick()
		for (const report of reports(harness.pi)) assert.doesNotMatch(report, /avanzando/)
		const current = JSON.parse(readFileSync(join(store.progress, `${CHILD}.json`), "utf8")) as { phase?: string }
		assert.equal(current.phase, "waiting")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a waiting-for-input notice keeps the final assistant text when git evidence fails and degrades to no disponible (S4)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "bloqueo",
			cwd: ISSUE_CWD,
			worktree: ISSUE_WORKTREE,
			assistantText: "Pregunta bloqueante: ¿creo la rama desde master?",
			mtimeMs: NOW - 30_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file })
		const harness = await activate(store, { exec: (calls) => failingExec(calls) })

		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.phase, "waiting")
		assert.match(String(record.replyText ?? ""), /Pregunta bloqueante: ¿creo la rama desde master\?/)
		assert.equal(record.branch, undefined)
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /Pregunta bloqueante: ¿creo la rama desde master\?/)
		assert.match(content, /rama no disponible/)
		assert.match(content, /último commit no disponible/)
		assertNoActions(harness.calls)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a finished delegated task whose waiting session ended with assistant text keeps the final finished heartbeat (S2/S8 regression)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({
			sessionId: CHILD,
			persona: "polar",
			name: "fin",
			assistantText: "Listo, quedó hecho.",
			mtimeMs: NOW - 30_000,
		})
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, status: "completed" })
		await activate(store, { extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000" } })
		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.status, "pending")
		assert.equal(record.kind, "heartbeat")
		assert.equal(record.finished, true)
		assert.equal(record.phase, "waiting")
		assert.match(String(record.replyText ?? ""), /Listo, quedó hecho\./)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("a waiting session that already sent its reply still reports waiting input in the heartbeat reminder (S3)", async () => {
	const store = makeStore()
	try {
		const file = store.writeSession({ sessionId: CHILD, persona: "polar", mtimeMs: NOW - 30_000 })
		store.appendEntry(file, {
			type: "message",
			id: "e9",
			parentId: "e2",
			timestamp: new Date(NOW).toISOString(),
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call_send", name: "orchestrator_send_message", arguments: {} }],
			},
		})
		store.appendEntry(file, {
			type: "message",
			id: "e10",
			parentId: "e9",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "toolResult", toolCallId: "call_send", content: "ok" },
		})
		store.appendEntry(file, {
			type: "message",
			id: "e11",
			parentId: "e10",
			timestamp: new Date(NOW).toISOString(),
			message: { role: "assistant", content: [{ type: "text", text: "Listo, lo entregué; espero tu confirmación." }] },
		})
		utimesSync(file, new Date(NOW - 30_000), new Date(NOW - 30_000))
		store.writeTask({ id: "t1", parentSessionId: ORCHESTRATOR, sessionPath: file, status: "running" })
		const harness = await activate(store, {
			extraEnv: { GS_MONITOR_HEARTBEAT_MS: "60000", GS_MONITOR_NOTICE_MAX_RETRIES: "10" },
		})
		const record = readNoticeLatest(noticeLogPath(store, CHILD)) as Record<string, unknown>
		assert.equal(record.kind, "heartbeat")
		assert.equal(record.phase, "waiting")
		const startEvent = { type: "before_agent_start", messageType: "user", prompt: "hola" }
		const injected = (await harness.pi.emit("before_agent_start", startEvent, harness.ctx))[0] as
			| { message?: { content?: string } }
			| undefined
		const content = String(injected?.message?.content ?? "")
		assert.match(content, /esperando input/)
		assert.doesNotMatch(content, /sigue trabajando/)
		assert.doesNotMatch(content, /avanzando/)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})
