import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CWD = "/repo/proyecto"
const DELEGATION_MESSAGE_TYPE = "gs-monitor.delegation"

interface FakeUI {
	ui: {
		notify(message: string, level?: string): void
		setStatus(key: string, text: string | undefined): void
		setWidget(key: string, lines: string[] | undefined): void
	}
	notices: { message: string; level?: string }[]
	statuses: { key: string; text: string | undefined }[]
	widgets: { key: string; lines: string[] | undefined }[]
}

function makeUI(): FakeUI {
	const notices: FakeUI["notices"] = []
	const statuses: FakeUI["statuses"] = []
	const widgets: FakeUI["widgets"] = []
	return {
		ui: {
			notify(message: string, level?: string) {
				notices.push({ message, level })
			},
			setStatus(key: string, text: string | undefined) {
				statuses.push({ key, text })
			},
			setWidget(key: string, lines: string[] | undefined) {
				widgets.push({ key, lines })
			},
		},
		notices,
		statuses,
		widgets,
	}
}

function makeTimers(): MonitorTimers {
	return {
		setInterval() {
			return { unref() {} }
		},
		clearInterval() {},
	}
}

interface SentMessage {
	message: { customType?: string; content?: unknown; display?: boolean; details?: unknown }
	options?: unknown
}

function makePi() {
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> | void }>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const sent: SentMessage[] = []
	const tools = new Map<string, unknown>()
	const api = {
		registerCommand(name: string, options: { handler(args: string, ctx: unknown): Promise<void> | void }) {
			commands.set(name, options)
		},
		registerTool(tool: { name: string }) {
			tools.set(tool.name, tool)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		},
		sendMessage(message: SentMessage["message"], options?: unknown) {
			sent.push({ message, options })
		},
	}
	return {
		api,
		commands,
		sent,
		tools,
		async run(name: string, args: string, ctx: unknown) {
			await commands.get(name)?.handler(args, ctx)
		},
		async emit(event: string, payload: unknown, ctx: unknown): Promise<unknown[]> {
			const results: unknown[] = []
			for (const handler of handlers.get(event) ?? []) results.push(await handler(payload, ctx))
			for (let index = 0; index < 8; index += 1) await Promise.resolve()
			return results
		},
	}
}

interface TaskFixture {
	id: string
	status?: string
	lastActivityAt?: number
	agent?: string
	label?: string
}

interface HarnessOptions {
	profiles?: Record<string, unknown> | string | undefined
	sessionBinding?: { profile: string; origin?: string }
	extraEnv?: Record<string, string | undefined>
	tasks?: TaskFixture[]
	writeTasksDir?: (tasksDir: string) => void
	sessionFile?: boolean
}

interface Harness {
	pi: ReturnType<typeof makePi>
	ui: FakeUI
	ctx: Record<string, unknown>
	base: string
	emitTool(toolName: string, args: Record<string, unknown>, toolCallId?: string): Promise<void>
	turnEnd(): Promise<unknown>
	dispose(): void
}

async function activate(options: HarnessOptions = {}): Promise<Harness> {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-delegation-"))
	const sessions = join(base, "sessions")
	const tasks = join(base, "tasks")
	const prompts = join(base, "prompts")
	const progress = join(base, "progress")
	const notices = join(base, "notices")
	const configHome = join(base, "config", "gentle-ai")
	mkdirSync(sessions, { recursive: true })
	mkdirSync(tasks, { recursive: true })
	mkdirSync(prompts, { recursive: true })
	mkdirSync(progress, { recursive: true })
	mkdirSync(notices, { recursive: true })
	mkdirSync(configHome, { recursive: true })

	if (typeof options.profiles === "string") {
		writeFileSync(join(configHome, "profiles.json"), options.profiles)
	} else if (options.profiles !== undefined) {
		writeFileSync(join(configHome, "profiles.json"), `${JSON.stringify(options.profiles, null, 2)}\n`)
	} else {
		writeFileSync(
			join(configHome, "profiles.json"),
			`${JSON.stringify(
				{
					kind: "gentle-pi.agent_model_profiles",
					version: 1,
					active: "current",
					profiles: { current: { orchestrator: { model: "provider/model" } }, organic: { orchestrator: { model: "provider/model" } }, full: { orchestrator: { model: "provider/model" } } },
					workflow: { current: { orchestratorMode: "full-delegation" }, full: { orchestratorMode: "full-delegation" }, organic: { orchestratorMode: "organic" } },
				},
				null,
				2,
			)}\n`,
		)
	}

	let sessionFile: string | undefined
	if (options.sessionBinding !== undefined) {
		sessionFile = join(base, "session.jsonl")
		const entries: Record<string, unknown>[] = [
			{ type: "session", version: 3, id: ORCHESTRATOR, timestamp: new Date(NOW).toISOString(), cwd: CWD },
			{
				type: "custom",
				id: "e1",
				parentId: null,
				timestamp: new Date(NOW).toISOString(),
				customType: "gentle-pi.session-profile/v1",
				data: {
					kind: "bind",
					origin: options.sessionBinding.origin ?? "user",
					name: options.sessionBinding.profile,
					modelProfiles: {},
				},
			},
		]
		writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
	}

	for (const fixture of options.tasks ?? []) {
		const lastActivityAt = fixture.lastActivityAt ?? NOW
		const record = {
			task: {
				id: fixture.id,
				agent: fixture.agent ?? "gentle-ai-worker",
				label: fixture.label ?? fixture.id,
				cwd: CWD,
				parentSessionId: ORCHESTRATOR,
				status: fixture.status ?? "running",
				createdAt: lastActivityAt - 1000,
				startedAt: lastActivityAt - 1000,
				endedAt: null,
				model: "m",
				thinking: undefined,
				sessionPath: null,
				error: null,
				result: null,
				lastStep: "starting",
				lastActivityAt,
				turns: 0,
				toolCalls: 0,
				tokens: 0,
				cost: 0,
			},
			thread: { items: [] },
		}
		const file = join(tasks, `${fixture.id}.json`)
		writeFileSync(file, JSON.stringify(record))
		const date = new Date(lastActivityAt)
		utimesSync(file, date, date)
	}
	options.writeTasksDir?.(tasks)

	const ui = makeUI()
	const pi = makePi()
	const exec: Exec = async (): Promise<ExecResult> => ({ status: 1, stdout: "", stderr: "sin transporte" })
	const env = {
		HOME: base,
		GS_MONITOR_SESSIONS_DIR: sessions,
		GS_MONITOR_SUBAGENT_TASKS_DIR: tasks,
		GS_MONITOR_PROMPTS_DIR: prompts,
		GS_MONITOR_PROGRESS_DIR: progress,
		GS_MONITOR_NOTICES_DIR: notices,
		GENTLE_PI_CONFIG_HOME: configHome,
		...options.extraEnv,
	}
	sessionMonitor(pi.api as never, {
		env,
		exec,
		timers: makeTimers(),
		now: () => NOW,
		sleep: async () => {},
	})
	const ctx = {
		cwd: CWD,
		ui: ui.ui,
		sessionManager: {
			getCwd: () => CWD,
			getSessionDir: () => sessions,
			getSessionId: () => ORCHESTRATOR,
			getSessionFile: () => sessionFile,
		},
	}
	await pi.run("session-monitor", "on", ctx)

	return {
		pi,
		ui,
		ctx,
		base,
		async emitTool(toolName, args, toolCallId = `call_${toolName}`) {
			await pi.emit("tool_execution_start", { type: "tool_execution_start", toolCallId, toolName, args }, ctx)
		},
		async turnEnd() {
			const result = (await pi.emit(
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
				ctx,
			))[0]
			return result
		},
		dispose() {
			rmSync(base, { recursive: true, force: true })
		},
	}
}

interface TurnEndResult {
	continue?: boolean
	entries?: { type?: string; customType?: string; content?: string; display?: boolean; details?: unknown }[]
}

function degradations(harness: Harness): { message: string; level?: string }[] {
	return harness.ui.notices.filter((notice) => notice.message.startsWith("session-monitor · no disponible:"))
}

function injected(result: unknown): { customType?: string; content?: string; display?: boolean } {
	const typed = result as TurnEndResult | undefined
	assert.equal(typed?.continue, true, `expected turn_end to continue, got ${JSON.stringify(result)}`)
	const entry = typed?.entries?.at(-1)
	assert.equal(entry?.type, "custom_message")
	assert.equal(entry?.customType, DELEGATION_MESSAGE_TYPE)
	assert.equal(entry?.display, false, "the obligation must be hidden context (display: false)")
	return entry
}

async function withHarness(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
	const harness = await activate(options)
	try {
		await run(harness)
	} finally {
		harness.dispose()
	}
}

// ---------------------------------------------------------------- S1/S4: block and hidden re-injection

test("S1/S4: full-delegation blocks turn_end after own writes and edits and re-injects the concrete worker subagent_run", async () => {
	await withHarness({}, async (harness) => {
		await harness.emitTool("write", { path: `${CWD}/src/a.ts`, content: "export const a = 1\n" }, "call_w")
		await harness.emitTool("edit", { path: "src/b.ts", edits: [{ oldText: "a", newText: "b" }] }, "call_e")

		const result = await harness.turnEnd()
		const entry = injected(result)
		const content = String(entry.content ?? "")
		assert.match(content, /full-delegation/)
		assert.match(content, /subagent_run/)
		assert.match(content, /gentle-ai-worker/)
		assert.match(content, /allowed_edit_surfaces/)
		assert.match(content, /src\/a\.ts/)
		assert.match(content, /src\/b\.ts/)
		assert.match(content, /task:/)
		assert.match(content, /write/)
		assert.match(content, /edit/)
		assert.doesNotMatch(content, /subagent_continue/)

		// One block per offending turn: a clean continuation closes the turn instead of looping forever.
		assert.equal(await harness.turnEnd(), undefined)
		assert.equal(harness.pi.tools.has("subagent_run"), false)
		assert.equal(harness.pi.sent.length, 0, "the guard never launches delegation by itself")
	})
})

test("S3/S4: tests, builds and container commands are delegable and name the runner profile and observed commands", async () => {
	for (const [command, kind] of [
		["npm test", /test/],
		["pnpm run build", /build/],
		["docker compose up -d", /container/],
	] as const) {
		await withHarness({}, async (harness) => {
			await harness.emitTool("bash", { command }, "call_bash")
			const result = await harness.turnEnd()
			const entry = injected(result)
			const content = String(entry.content ?? "")
			assert.match(content, /gentle-ai-runner/)
			assert.match(content, /subagent_run/)
			assert.match(content, kind)
			assert.ok(content.includes(command), `observed command missing from reminder: ${content}`)
		})
	}
})

test("S3: reads, searches and non-delegable shell commands never block, even in full-delegation", async () => {
	for (const [toolName, args] of [
		["read", { path: "src/a.ts" }],
		["grep", { pattern: "x" }],
		["find", { pattern: "*.ts" }],
		["ls", { path: "." }],
		["bash", { command: "git status --short && cat README.md" }],
	] as const) {
		await withHarness({}, async (harness) => {
			await harness.emitTool(toolName, args, `call_${toolName}`)
			assert.equal(await harness.turnEnd(), undefined, `${toolName} must not block`)
			assert.equal(degradations(harness).length, 0)
		})
	}
})

// ---------------------------------------------------------------- S3/S4: explicit classification and profile map

test("S3/S4: tool classification and work-profile map are explicit and cover writes, tests, builds, containers and reads", async () => {
	const guard = (await import("../extensions/lib/delegation-guard.ts")) as unknown as {
		WORK_PROFILES: Record<string, string>
		classifyToolEvent(
			event: { toolName?: string; args?: Record<string, unknown> },
			cwd?: string,
		): { kind: string; delegable: boolean; path?: string; command?: string } | undefined
	}
	assert.equal(guard.WORK_PROFILES.write, "gentle-ai-worker")
	assert.equal(guard.WORK_PROFILES.test, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.build, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.container, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.read, "gentle-ai-explore")

	const write = guard.classifyToolEvent({ toolName: "write", args: { path: `${CWD}/src/a.ts` } }, CWD)
	assert.deepEqual({ kind: write?.kind, delegable: write?.delegable, path: write?.path }, { kind: "write", delegable: true, path: "src/a.ts" })
	const edit = guard.classifyToolEvent({ toolName: "edit", args: { path: "src/b.ts" } }, CWD)
	assert.deepEqual({ kind: edit?.kind, delegable: edit?.delegable, path: edit?.path }, { kind: "write", delegable: true, path: "src/b.ts" })
	const testCall = guard.classifyToolEvent({ toolName: "bash", args: { command: "npm test" } }, CWD)
	assert.deepEqual({ kind: testCall?.kind, delegable: testCall?.delegable, command: testCall?.command }, { kind: "test", delegable: true, command: "npm test" })
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "pnpm build" } }, CWD)?.kind, "build")
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "kubectl get pods" } }, CWD)?.kind, "container")
	const read = guard.classifyToolEvent({ toolName: "read", args: { path: "src/a.ts" } }, CWD)
	assert.equal(read?.kind, "read")
	assert.equal(read?.delegable, false)
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "git status" } }, CWD)?.delegable, false)
})
