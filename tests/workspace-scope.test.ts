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

