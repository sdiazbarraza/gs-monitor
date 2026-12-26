import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import prMonitor from "../extensions/pr-monitor.ts"
import sessionMonitor from "../extensions/session-monitor.ts"
import sessionState from "../extensions/session-state.ts"
import subagentWatch from "../extensions/subagent-watch.ts"
import { resolveNoticeRoot } from "../extensions/lib/idle-notice.ts"
import { resolvePrNoticeRoot } from "../extensions/lib/pr-notice.ts"
import { resolvePromptWatchRoot } from "../extensions/lib/prompt-watch.ts"
import { resolveProgressRoot } from "../extensions/lib/session-progress.ts"
import {
	registerWorkspaceSession,
	workspaceDirectoryName,
	workspaceSessionFileName,
	workspaceSessionScope,
} from "../extensions/lib/workspace.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const ALFA = "--home-dona-Proyectos-alfa--"
const ORCH_A = "orch-a"
const CHILD_A = "child-a"
const ORCH_B = "orch-b"
const CHILD_B = "child-b"

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface FakeUI {
	ui: {
		notify(message: string, level?: string): void
		setStatus(key: string, text: string | undefined): void
		setWidget(key: string, lines: string[] | undefined): void
	}
	statuses: { key: string; text: string | undefined }[]
	lastStatus(key: string): string | undefined
}

function makeUI(): FakeUI {
	const statuses: FakeUI["statuses"] = []
	const ui = {
		notify() {},
		setStatus(key: string, text: string | undefined) {
			statuses.push({ key, text })
		},
		setWidget() {},
	}
	return {
		ui,
		statuses,
		lastStatus(key) {
			return statuses.filter((entry) => entry.key === key).at(-1)?.text
		},
	}
}

interface FakeTimerHandle {
	fn: () => void
	ms: number
	unrefed: boolean
	cleared: boolean
	unref(): void
}

function makeTimers() {
	const list: FakeTimerHandle[] = []
	const timers = {
		setInterval(fn: () => void, ms: number): FakeTimerHandle {
			const handle: FakeTimerHandle = {
				fn,
				ms,
				unrefed: false,
				cleared: false,
				unref() {
					handle.unrefed = true
				},
			}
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
	}
}

interface SentMessage {
	message: { customType?: string; content?: unknown; display?: boolean }
	options?: unknown
}

interface RegisteredCommand {
	description?: string
	handler(args: string, ctx: unknown): Promise<void> | void
}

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
			const command = commands.get(name)
			assert.ok(command, `${name} was not registered`)
			await command.handler(args, ctx)
		},
		async emit(event: string, payload: unknown, ctx: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler(payload, ctx)
			await flush()
		},
	}
}

function makeContext(
	ui: FakeUI,
	options: { sessionId?: string; cwd?: string; sessionDir?: string; file?: string } = {},
) {
	return {
		cwd: options.cwd ?? "/home/dona/Proyectos/alfa",
		ui: ui.ui,
		sessionManager: {
			getSessionId: () => options.sessionId ?? ORCH_A,
			getCwd: () => options.cwd ?? "/home/dona/Proyectos/alfa",
			getSessionDir: () => options.sessionDir ?? "",
			getSessionFile: () => options.file,
		},
	}
}

function failingExec(): Exec {
	return async (): Promise<ExecResult> => ({ status: 1, stdout: "", stderr: "no git" })
}

function ghExec(prs: () => unknown[]): Exec {
	return async (command): Promise<ExecResult> => {
		if (command === "git") return { status: 0, stdout: "/home/dona/Proyectos/alfa\n", stderr: "" }
		if (command === "gh") return { status: 0, stdout: JSON.stringify(prs()), stderr: "" }
		return { status: 1, stdout: "", stderr: `unexpected command: ${command}` }
	}
}

function latestJsonLine(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined
	const lines = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0)
	const last = lines.at(-1)
	return last === undefined ? undefined : (JSON.parse(last) as Record<string, unknown>)
}

interface Store {
	base: string
	sessions: string
	tasks: string
	writeSession(options: {
		sessionId: string
		cwd: string
		persona: string
		mtimeMs?: number
	}): string
	writeTask(options: {
		id: string
		parentSessionId: string
		sessionPath: string
		cwd: string
		status?: string
		lastActivityAt?: number
		mtimeMs?: number
	}): string
	writeRegistry(workspace: string, sessionId: string, cwd: string): string
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-workspace-"))
	const sessions = join(base, "sessions")
	const tasks = join(base, "tasks")
	mkdirSync(join(sessions, ALFA), { recursive: true })
	mkdirSync(tasks, { recursive: true })
	return {
		base,
		sessions,
		tasks,
		writeSession(options) {
			const file = join(sessions, ALFA, `${options.sessionId}.jsonl`)
			const entries = [
				{ type: "session", version: 3, id: options.sessionId, timestamp: new Date(NOW).toISOString(), cwd: options.cwd },
				{ type: "message", id: "e1", parentId: null, message: { role: "user", content: "tarea" } },
				{ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: options.persona }, id: "e2", parentId: "e1" },
			]
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
			const date = new Date(options.mtimeMs ?? NOW)
			utimesSync(file, date, date)
			return file
		},
		writeTask(options) {
			const file = join(tasks, `${options.id}.json`)
			const record = {
				task: {
					id: options.id,
					agent: "gentle-ai-worker",
					label: `label ${options.id}`,
					cwd: options.cwd,
					parentSessionId: options.parentSessionId,
					status: options.status ?? "running",
					createdAt: NOW - 10 * MIN,
					startedAt: NOW - 10 * MIN,
					endedAt: null,
					sessionPath: options.sessionPath,
					error: null,
					result: null,
					lastStep: "starting",
					lastActivityAt: options.lastActivityAt ?? NOW - 9 * MIN,
					turns: 0,
					toolCalls: 0,
					tokens: 0,
					cost: 0,
				},
				thread: { items: [] },
			}
			writeFileSync(file, JSON.stringify(record))
			const date = new Date(options.mtimeMs ?? NOW - 9 * MIN)
			utimesSync(file, date, date)
			return file
		},
		writeRegistry(workspace, sessionId, cwd) {
			const dir = join(sessions, ".gs-monitor", "workspaces", workspace, "sessions")
			mkdirSync(dir, { recursive: true })
			const file = join(dir, `${sessionId}.json`)
			writeFileSync(file, `${JSON.stringify({ sessionId, cwd, workspace })}\n`)
			return file
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.base, { recursive: true, force: true })
}

test("workspace roots derive under workspaces/<id>/<kind>, overrides win and no workspace keeps the legacy roots", () => {
	const root = "/tmp/gs-monitor-sessions"
	const env = { HERDR_WORKSPACE_ID: "ws/alfa beta" }
	const workspace = join(root, ".gs-monitor", "workspaces", workspaceDirectoryName("ws/alfa beta"))

	assert.equal(resolveProgressRoot({ env, sessionsRoot: root }), join(workspace, "progress"))
	assert.equal(resolvePromptWatchRoot({ env, sessionsRoot: root }), join(workspace, "prompts"))
	assert.equal(resolveNoticeRoot({ env, sessionsRoot: root }), join(workspace, "notices"))
	assert.equal(resolvePrNoticeRoot({ env, sessionsRoot: root }), join(workspace, "prs"))

	const overrides = {
		HERDR_WORKSPACE_ID: "ws/alfa beta",
		GS_MONITOR_PROGRESS_DIR: "/tmp/custom/progress",
		GS_MONITOR_PROMPTS_DIR: "/tmp/custom/prompts",
		GS_MONITOR_NOTICES_DIR: "/tmp/custom/notices",
		GS_MONITOR_PR_NOTICES_DIR: "/tmp/custom/prs",
	}
	assert.equal(resolveProgressRoot({ env: overrides, sessionsRoot: root }), "/tmp/custom/progress")
	assert.equal(resolvePromptWatchRoot({ env: overrides, sessionsRoot: root }), "/tmp/custom/prompts")
	assert.equal(resolveNoticeRoot({ env: overrides, sessionsRoot: root }), "/tmp/custom/notices")
	assert.equal(resolvePrNoticeRoot({ env: overrides, sessionsRoot: root }), "/tmp/custom/prs")

	assert.equal(resolveProgressRoot({ env: {}, sessionsRoot: root }), join(root, ".gs-monitor", "progress"))
	assert.equal(resolvePromptWatchRoot({ env: {}, sessionsRoot: root }), join(root, ".gs-monitor", "prompts"))
	assert.equal(resolveNoticeRoot({ env: { HERDR_WORKSPACE_ID: "   " }, sessionsRoot: root }), join(root, ".gs-monitor", "notices"))
	assert.equal(resolvePrNoticeRoot({ env: {}, sessionsRoot: root }), join(root, ".gs-monitor", "notices", "prs"))
})

test("the session registers its workspace on session_start even when no monitor is activated", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" },
			timers: timers.timers,
			now: () => NOW,
		})
		const ctx = makeContext(ui, {
			sessionId: "sesion-1",
			cwd: "/home/dona/Proyectos/alfa",
			sessionDir: join(store.sessions, ALFA),
		})
		await pi.emit("session_start", { reason: "startup" }, ctx)

		const file = join(store.sessions, ".gs-monitor", "workspaces", "ws-alfa", "sessions", "sesion-1.json")
		assert.equal(existsSync(file), true)
		assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
			sessionId: "sesion-1",
			cwd: "/home/dona/Proyectos/alfa",
			workspace: "ws-alfa",
		})
		assert.equal(timers.list.length, 0, "registration happens with every monitor off")

		const piPlain = makePi()
		const plainBase = mkdtempSync(join(tmpdir(), "gs-monitor-workspace-plain-"))
		try {
			const plainRoot = join(plainBase, "sessions")
			mkdirSync(plainRoot, { recursive: true })
			sessionState(piPlain.api as never, {
				env: { GS_MONITOR_SESSIONS_DIR: plainRoot },
				timers: makeTimers().timers,
				now: () => NOW,
			})
			await piPlain.emit("session_start", { reason: "startup" }, makeContext(makeUI(), { sessionId: "sesion-2" }))
			assert.equal(existsSync(join(plainRoot, ".gs-monitor")), false, "no workspace means no registry at all")
		} finally {
			rmSync(plainBase, { recursive: true, force: true })
		}
	} finally {
		cleanup(store)
	}
})

test("session-state lists only the sessions of its own workspace and leaves the session store unchanged", async () => {
	const store = makeStore()
	try {
		const fileA = store.writeSession({ sessionId: "session-a", cwd: "/home/dona/Proyectos/alfa", persona: "ada" })
		const fileB = store.writeSession({ sessionId: "session-b", cwd: "/home/dona/Proyectos/beta", persona: "polar" })
		store.writeRegistry("ws-alfa", "session-a", "/home/dona/Proyectos/alfa")
		const before = [fileA, fileB].map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs }))

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" },
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run("session-state", "on", makeContext(ui))
		const content = String(pi.sent.at(-1)?.message.content ?? "")
		assert.match(content, /persona ada/)
		assert.doesNotMatch(content, /persona polar/)
		assert.equal(timers.live().length, 1)

		assert.deepEqual([fileA, fileB].map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs })), before)
	} finally {
		cleanup(store)
	}
})

test("two herdr workspaces write progress to different roots and only read their own sessions", async () => {
	const store = makeStore()
	try {
		const fileOrchA = store.writeSession({ sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador" })
		const fileChildA = store.writeSession({ sessionId: CHILD_A, cwd: "/home/dona/Proyectos/alfa-wt-a", persona: "ada" })
		const fileOrchB = store.writeSession({ sessionId: ORCH_B, cwd: "/home/dona/Proyectos/beta", persona: "orquestador" })
		const fileChildB = store.writeSession({ sessionId: CHILD_B, cwd: "/home/dona/Proyectos/beta-wt-b", persona: "polar" })
		const taskA = store.writeTask({
			id: "task-a",
			parentSessionId: ORCH_A,
			sessionPath: fileChildA,
			cwd: "/home/dona/Proyectos/alfa-wt-a",
		})
		const taskB = store.writeTask({
			id: "task-b",
			parentSessionId: ORCH_B,
			sessionPath: fileChildB,
			cwd: "/home/dona/Proyectos/beta-wt-b",
		})
		store.writeRegistry("ws-alfa", ORCH_A, "/home/dona/Proyectos/alfa")
		store.writeRegistry("ws-alfa", CHILD_A, "/home/dona/Proyectos/alfa-wt-a")
		store.writeRegistry("ws-beta", ORCH_B, "/home/dona/Proyectos/beta")
		store.writeRegistry("ws-beta", CHILD_B, "/home/dona/Proyectos/beta-wt-b")
		const gentleStores = [fileOrchA, fileChildA, fileOrchB, fileChildB, taskA, taskB]
		const before = gentleStores.map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs }))

		const runWorkspace = async (workspace: string) => {
			const ui = makeUI()
			const timers = makeTimers()
			const pi = makePi()
			sessionMonitor(pi.api as never, {
				env: {
					GS_MONITOR_SESSIONS_DIR: store.sessions,
					GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks,
					HERDR_WORKSPACE_ID: workspace,
				},
				exec: failingExec(),
				timers: timers.timers,
				now: () => NOW,
				sleep: async () => {},
			})
			const ctx = makeContext(ui, { sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa" })
			await pi.run("session-monitor", "on", ctx)
			await pi.emit("session_shutdown", { reason: "quit" }, ctx)
		}

		await runWorkspace("ws-alfa")
		await runWorkspace("ws-beta")

		const progressA = join(store.sessions, ".gs-monitor", "workspaces", "ws-alfa", "progress")
		const progressB = join(store.sessions, ".gs-monitor", "workspaces", "ws-beta", "progress")
		assert.equal(existsSync(join(progressA, `${CHILD_A}.json`)), true, "workspace alfa writes its delegated progress")
		assert.equal(existsSync(join(progressA, `${CHILD_B}.json`)), false, "workspace alfa never writes beta's progress")
		assert.equal(existsSync(join(progressB, `${CHILD_B}.json`)), true, "workspace beta writes its delegated progress")
		assert.equal(existsSync(join(progressB, `${CHILD_A}.json`)), false, "workspace beta never writes alfa's progress")
		assert.equal(existsSync(join(store.sessions, ".gs-monitor", "progress")), false, "no shared global progress root is used")
		assert.deepEqual(
			gentleStores.map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs })),
			before,
			"Gentle Shell session and task stores stay read-only",
		)
		assert.ok(fileOrchA && fileOrchB, "sessions exist")
	} finally {
		cleanup(store)
	}
})

test("subagent-watch only lists tasks of its own workspace and leaves the task store unchanged", async () => {
	const store = makeStore()
	try {
		store.writeRegistry("ws-alfa", ORCH_A, "/home/dona/Proyectos/alfa")
		const taskA = store.writeTask({
			id: "task-a",
			parentSessionId: ORCH_A,
			sessionPath: "/tmp/child-a.jsonl",
			cwd: "/home/dona/Proyectos/alfa",
		})
		const taskB = store.writeTask({
			id: "task-b",
			parentSessionId: ORCH_B,
			sessionPath: "/tmp/child-b.jsonl",
			cwd: "/home/dona/Proyectos/beta",
		})
		const before = [taskA, taskB].map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs }))

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: {
				GS_MONITOR_SESSIONS_DIR: store.sessions,
				GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks,
				HERDR_WORKSPACE_ID: "ws-alfa",
			},
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run("subagent-watch", "on", makeContext(ui))
		const content = String(pi.sent.at(-1)?.message.content ?? "")
		assert.match(content, /task-a/)
		assert.doesNotMatch(content, /task-b/)
		assert.equal(timers.live().length, 1)
		assert.deepEqual([taskA, taskB].map((file) => ({ text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs })), before)
	} finally {
		cleanup(store)
	}
})

test("a corrupt workspace registry degrades to a no disponible line and never breaks the session", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: "session-a", cwd: "/home/dona/Proyectos/alfa", persona: "ada" })
		store.writeRegistry("ws-alfa", "session-a", "/home/dona/Proyectos/alfa")
		const registryDir = join(store.sessions, ".gs-monitor", "workspaces", "ws-alfa", "sessions")
		writeFileSync(join(registryDir, "broken.json"), '{"sessionId": ')

		const env = { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" }

		const uiState = makeUI()
		const timersState = makeTimers()
		const piState = makePi()
		sessionState(piState.api as never, { env, timers: timersState.timers, now: () => NOW })
		await piState.run("session-state", "on", makeContext(uiState))
		const stateContent = String(piState.sent.at(-1)?.message.content ?? "")
		assert.match(stateContent, /session-state · no disponible: .*broken\.json/)
		assert.match(stateContent, /persona ada/, "the readable registry record is still used")
		assert.equal(timersState.live().length, 1)

		const uiMonitor = makeUI()
		const timersMonitor = makeTimers()
		const piMonitor = makePi()
		sessionMonitor(piMonitor.api as never, {
			env: { ...env, GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks },
			exec: failingExec(),
			timers: timersMonitor.timers,
			now: () => NOW,
			sleep: async () => {},
		})
		await piMonitor.run("session-monitor", "on", makeContext(uiMonitor))
		assert.match(uiMonitor.lastStatus("session-monitor") ?? "", /^session-monitor · no disponible: .*broken\.json/)
		assert.equal(timersMonitor.live().length, 1)
	} finally {
		cleanup(store)
	}
})


test("distinct workspace ids keep distinct store roots even when sanitization collides", () => {
	const ids = ["ws/alfa", "ws_alfa", "a b", "a_b", "sin-id", ".", "..", "ws/alfa beta", "ws:alfa beta"]
	const names = ids.map(workspaceDirectoryName)
	assert.equal(new Set(names).size, ids.length, "every distinct workspace id gets its own directory name")
	for (const name of names) {
		assert.match(name, /^[A-Za-z0-9._-]+$/)
		assert.notEqual(name, ".")
		assert.notEqual(name, "..")
		assert.equal(name.includes("/"), false)
	}
	assert.equal(workspaceDirectoryName("ws/alfa"), workspaceDirectoryName("ws/alfa"), "the name is stable")
	const root = "/tmp/gs-monitor-sessions"
	const roots = ids.map((id) => resolveProgressRoot({ env: { HERDR_WORKSPACE_ID: id }, sessionsRoot: root }))
	assert.equal(new Set(roots).size, ids.length, "every distinct workspace id gets its own store root")
})

test("distinct session ids keep distinct workspace registry records even when sanitization collides", () => {
	const store = makeStore()
	try {
		const workspace = "ws-colisiones"
		const sessionIds = ["sesion/a", "sesion_a", "a b", "a_b", "sin-id", ".", ".."]
		const files = sessionIds.map(workspaceSessionFileName)
		assert.equal(new Set(files).size, sessionIds.length, "every distinct session id gets its own record file")
		for (const file of files) {
			assert.equal(file.endsWith(".json"), true)
			assert.equal(file.includes("/"), false)
			assert.notEqual(file, ".")
			assert.notEqual(file, "..")
		}
		const registryRoot = join(store.sessions, ".gs-monitor", "workspaces", workspaceDirectoryName(workspace), "sessions")
		for (const id of sessionIds) {
			assert.ok(
				registerWorkspaceSession({
					env: { HERDR_WORKSPACE_ID: workspace },
					sessionsRoot: store.sessions,
					ctx: {
						sessionManager: {
							getSessionId: () => id,
							getCwd: () => "/home/dona/Proyectos/alfa",
						},
					},
				}),
			)
		}
		const scope = workspaceSessionScope({ env: { HERDR_WORKSPACE_ID: workspace }, sessionsRoot: store.sessions })
		assert.deepEqual(scope.failures, [])
		assert.deepEqual([...scope.sessionIds].sort(), [...sessionIds].sort(), "no record overwrote another")
		assert.equal(files.length, sessionIds.length)
		const written = new Set(sessionIds.map((id) => readFileSync(join(registryRoot, workspaceSessionFileName(id)), "utf8")))
		assert.equal(written.size, sessionIds.length)
	} finally {
		cleanup(store)
	}
})

test("a missing workspace registry degrades loudly and never drops the current session from the report", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador" })
		const env = { GS_MONITOR_SESSIONS_DIR: store.sessions, GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks, HERDR_WORKSPACE_ID: "ws-sin-registro" }

		const uiState = makeUI()
		const piState = makePi()
		sessionState(piState.api as never, { env, timers: makeTimers().timers, now: () => NOW })
		await piState.run("session-state", "on", makeContext(uiState, { sessionId: ORCH_A }))
		const stateContent = String(piState.sent.at(-1)?.message.content ?? "")
		assert.match(stateContent, /session-state · no disponible: .*ws-sin-registro.*sessions/)
		assert.match(stateContent, /persona orquestador/, "the current session is never dropped from its own report")

		const uiMonitor = makeUI()
		const piMonitor = makePi()
		sessionMonitor(piMonitor.api as never, {
			env,
			exec: failingExec(),
			timers: makeTimers().timers,
			now: () => NOW,
			sleep: async () => {},
		})
		await piMonitor.run("session-monitor", "on", makeContext(uiMonitor, { sessionId: ORCH_A }))
		assert.match(uiMonitor.lastStatus("session-monitor") ?? "", /^session-monitor · no disponible: .*ws-sin-registro.*sessions/)

		const uiWatch = makeUI()
		const piWatch = makePi()
		subagentWatch(piWatch.api as never, { env, timers: makeTimers().timers, now: () => NOW })
		await piWatch.run("subagent-watch", "on", makeContext(uiWatch, { sessionId: ORCH_A }))
		const watchContent = String(piWatch.sent.at(-1)?.message.content ?? "")
		assert.match(watchContent, /subagent-watch · no disponible: .*ws-sin-registro.*sessions/)

		const prs = [
			{
				number: 14,
				title: "Red",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				labels: [{ name: "session:yoly" }],
				reviewDecision: "REVIEW_REQUIRED",
			},
		]
		const uiPr = makeUI()
		const piPr = makePi()
		prMonitor(piPr.api as never, {
			env,
			exec: ghExec(() => prs),
			timers: makeTimers().timers,
			now: () => NOW,
		})
		await piPr.run("pr-monitor", "on", makeContext(uiPr, { sessionId: ORCH_A }))
		const prContent = String(piPr.sent.at(-1)?.message.content ?? "")
		assert.match(prContent, /pr-monitor · no disponible: .*ws-sin-registro.*sessions/)
	} finally {
		cleanup(store)
	}
})

test("a corrupt record for the current session degrades loudly without hiding its own session", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador" })
		const registryDir = join(store.sessions, ".gs-monitor", "workspaces", "ws-alfa", "sessions")
		mkdirSync(registryDir, { recursive: true })
		writeFileSync(join(registryDir, workspaceSessionFileName(ORCH_A)), '{"sessionId": ')
		const env = { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" }

		const uiState = makeUI()
		const piState = makePi()
		sessionState(piState.api as never, { env, timers: makeTimers().timers, now: () => NOW })
		await piState.run("session-state", "on", makeContext(uiState, { sessionId: ORCH_A }))
		const stateContent = String(piState.sent.at(-1)?.message.content ?? "")
		assert.match(stateContent, /session-state · no disponible: .*sessions\/.*\.json/)
		assert.match(stateContent, /persona orquestador/, "its own session stays visible despite the corrupt record")
	} finally {
		cleanup(store)
	}
})

test("pr-monitor resolves its orchestrator session inside its own workspace", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador" })
		store.writeSession({ sessionId: CHILD_A, cwd: "/home/dona/Proyectos/alfa-wt-a", persona: "ada" })
		store.writeSession({ sessionId: ORCH_B, cwd: "/home/dona/Proyectos/beta", persona: "orquestador" })
		store.writeRegistry("ws-alfa", ORCH_A, "/home/dona/Proyectos/alfa")
		store.writeRegistry("ws-alfa", CHILD_A, "/home/dona/Proyectos/alfa-wt-a")
		store.writeRegistry("ws-beta", ORCH_B, "/home/dona/Proyectos/beta")
		const prs = [
			{
				number: 14,
				title: "Red",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				labels: [{ name: "session:yoly" }],
				reviewDecision: "REVIEW_REQUIRED",
			},
		]
		const ui = makeUI()
		const pi = makePi()
		prMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" },
			exec: ghExec(() => prs),
			timers: makeTimers().timers,
			now: () => NOW,
		})
		await pi.run("pr-monitor", "on", makeContext(ui, { sessionId: CHILD_A, cwd: "/home/dona/Proyectos/alfa-wt-a" }))

		const noticeFile = join(
			store.sessions,
			".gs-monitor",
			"workspaces",
			workspaceDirectoryName("ws-alfa"),
			"prs",
			"pr-14.jsonl",
		)
		const record = latestJsonLine(noticeFile)
		assert.ok(record, "expected the workspace-scoped PR notice record")
		assert.equal(record?.orchestratorSessionId, ORCH_A, "the orchestrator of the workspace is chosen, not the other workspace's")
		assert.equal(record?.status, "pending")
	} finally {
		cleanup(store)
	}
})

test("pr-monitor degrades to no disponible on a corrupt workspace registry and keeps readable orchestrators", async () => {
	const store = makeStore()
	try {
		store.writeSession({ sessionId: ORCH_A, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador" })
		store.writeSession({ sessionId: CHILD_A, cwd: "/home/dona/Proyectos/alfa-wt-a", persona: "ada" })
		store.writeRegistry("ws-alfa", ORCH_A, "/home/dona/Proyectos/alfa")
		const registryDir = join(store.sessions, ".gs-monitor", "workspaces", "ws-alfa", "sessions")
		writeFileSync(join(registryDir, "broken.json"), '{"sessionId": ')
		const prs = [
			{
				number: 15,
				title: "Needs review",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
				labels: [{ name: "session:chongo" }],
				reviewDecision: "REVIEW_REQUIRED",
			},
		]
		const ui = makeUI()
		const pi = makePi()
		prMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.sessions, HERDR_WORKSPACE_ID: "ws-alfa" },
			exec: ghExec(() => prs),
			timers: makeTimers().timers,
			now: () => NOW,
		})
		await pi.run("pr-monitor", "on", makeContext(ui, { sessionId: CHILD_A, cwd: "/home/dona/Proyectos/alfa-wt-a" }))
		const report = String(pi.sent.at(-1)?.message.content ?? "")
		assert.match(report, /pr-monitor · no disponible: .*broken\.json/)
		const noticeFile = join(
			store.sessions,
			".gs-monitor",
			"workspaces",
			workspaceDirectoryName("ws-alfa"),
			"prs",
			"pr-15.jsonl",
		)
		const record = latestJsonLine(noticeFile)
		assert.ok(record, "the readable orchestrator record is still used")
		assert.equal(record?.orchestratorSessionId, ORCH_A)
	} finally {
		cleanup(store)
	}
})
