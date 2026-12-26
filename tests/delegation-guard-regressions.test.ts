import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CWD = "/repo/proyecto"
const DELEGATION_MESSAGE_TYPE = "gs-monitor.delegation"

interface SentMessage {
	message: { customType?: string; content?: unknown; display?: boolean; details?: unknown }
	options?: unknown
}

interface TaskFixture {
	id: string
	status?: string
	lastActivityAt?: number
}

interface HarnessOptions {
	profiles?: Record<string, unknown>
	sessionBinding?: { profile: string }
	extraEnv?: Record<string, string | undefined>
	tasks?: TaskFixture[]
	appendSession?: string
}

interface Harness {
	ui: {
		notices: { message: string; level?: string }[]
	}
	emitTool(toolName: string, args: Record<string, unknown>, toolCallId?: string): Promise<void>
	turnEnd(): Promise<TurnEndResult | undefined>
	dispose(): void
}

interface TurnEndResult {
	continue?: boolean
	entries?: { type?: string; customType?: string; content?: string; display?: boolean; details?: unknown }[]
}

function makeTimers(): MonitorTimers {
	return {
		setInterval() {
			return { unref() {} }
		},
		clearInterval() {},
	}
}

function makePi() {
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> | void }>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const sent: SentMessage[] = []
	const api = {
		registerCommand(name: string, options: { handler(args: string, ctx: unknown): Promise<void> | void }) {
			commands.set(name, options)
		},
		registerTool() {},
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
		sent,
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

async function activate(options: HarnessOptions = {}): Promise<Harness> {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-delegation-regression-"))
	const sessions = join(base, "sessions")
	const tasks = join(base, "tasks")
	const prompts = join(base, "prompts")
	const progress = join(base, "progress")
	const notices = join(base, "notices")
	const configHome = join(base, "config", "gentle-ai")
	for (const dir of [sessions, tasks, prompts, progress, notices, configHome]) mkdirSync(dir, { recursive: true })

	const defaultProfiles = {
		kind: "gentle-pi.agent_model_profiles",
		version: 1,
		active: "current",
		profiles: {
			current: { orchestrator: { model: "provider/model" } },
			full: { orchestrator: { model: "provider/model" } },
			organic: { orchestrator: { model: "provider/model" } },
		},
		workflow: {
			current: { orchestratorMode: "full-delegation" },
			full: { orchestratorMode: "full-delegation" },
			organic: { orchestratorMode: "organic" },
		},
	}
	writeFileSync(join(configHome, "profiles.json"), `${JSON.stringify(options.profiles ?? defaultProfiles, null, 2)}\n`)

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
				data: { kind: "bind", origin: "user", name: options.sessionBinding.profile, modelProfiles: {} },
			},
		]
		writeFileSync(sessionFile, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
		if (options.appendSession !== undefined) appendFileSync(sessionFile, options.appendSession)
	}

	for (const fixture of options.tasks ?? []) {
		const lastActivityAt = fixture.lastActivityAt ?? NOW
		const record = {
			task: {
				id: fixture.id,
				agent: "gentle-ai-worker",
				label: fixture.id,
				cwd: CWD,
				parentSessionId: ORCHESTRATOR,
				status: fixture.status ?? "running",
				createdAt: lastActivityAt - 1000,
				startedAt: lastActivityAt - 1000,
				endedAt: null,
				model: "m",
				sessionPath: null,
				lastStep: "starting",
				lastActivityAt,
				turns: 0,
				toolCalls: 0,
			},
			thread: { items: [] },
		}
		const file = join(tasks, `${fixture.id}.json`)
		writeFileSync(file, JSON.stringify(record))
		const date = new Date(lastActivityAt)
		utimesSync(file, date, date)
	}

	const noticesList: { message: string; level?: string }[] = []
	const ui = {
		notify(message: string, level?: string) {
			noticesList.push({ message, level })
		},
		setStatus() {},
		setWidget() {},
	}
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
		ui,
		sessionManager: {
			getCwd: () => CWD,
			getSessionDir: () => sessions,
			getSessionId: () => ORCHESTRATOR,
			getSessionFile: () => sessionFile,
		},
	}
	await pi.run("session-monitor", "on", ctx)

	return {
		ui: { notices: noticesList },
		async emitTool(toolName, args, toolCallId = `call_${toolName}`) {
			await pi.emit("tool_execution_start", { type: "tool_execution_start", toolCallId, toolName, args }, ctx)
		},
		async turnEnd() {
			return (await pi.emit(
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
			))[0] as TurnEndResult | undefined
		},
		dispose() {
			rmSync(base, { recursive: true, force: true })
		},
	}
}

async function withHarness(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
	const harness = await activate(options)
	try {
		await run(harness)
	} finally {
		harness.dispose()
	}
}

function guardEntry(result: TurnEndResult | undefined): { continue?: boolean; content: string } {
	const entry = result?.entries?.find((candidate) => candidate.customType === DELEGATION_MESSAGE_TYPE)
	assert.ok(entry, `expected a delegation guard entry, got ${JSON.stringify(result)}`)
	return { continue: result?.continue, content: String(entry.content ?? "") }
}

test("S1/S5 regression: older queued, waiting and idle running children never order subagent_continue but still block a turn with own work", async () => {
	const idleAt = NOW - 10 * 60_000
	for (const status of ["queued", "waiting"] as const) {
		await withHarness({ tasks: [{ id: `t-${status}`, status, lastActivityAt: idleAt }] }, async (harness) => {
			await harness.emitTool("write", { path: "src/a.ts", content: "x" })
			const result = await harness.turnEnd()
			assert.equal(result?.continue, true, `${status} must not suppress the block under #65`)
			const content = String(result?.entries?.at(-1)?.content ?? "")
			assert.doesNotMatch(content, /subagent_continue/)
			assert.match(content, /subagent_run/)
			assert.match(content, new RegExp(`t-${status}`))
		})
	}
	await withHarness({ tasks: [{ id: "t-running-idle", status: "running", lastActivityAt: idleAt }] }, async (harness) => {
		await harness.emitTool("write", { path: "src/a.ts", content: "x" })
		const result = await harness.turnEnd()
		assert.equal(result?.continue, true, "an idle running child must not suppress the block under #65")
		const content = result?.entries?.map((entry) => String(entry.content ?? "")).join("\n") ?? ""
		assert.doesNotMatch(content, /subagent_continue/)
		assert.match(content, /subagent_run/)
		assert.match(content, /subagent_send_message/)
		assert.match(content, /urgent:\s*true/)
		assert.match(content, /t-running-idle/)
	})
})

test("S2 regression: GENTLE_PI_ORCHESTRATOR_MODE with surrounding spaces is inert like gentle-pi", async () => {
	const organic = {
		kind: "gentle-pi.agent_model_profiles",
		version: 1,
		active: "organic",
		profiles: { organic: { orchestrator: { model: "provider/model" } } },
		workflow: { organic: { orchestratorMode: "organic" } },
	}
	await withHarness({ profiles: organic, extraEnv: { GENTLE_PI_ORCHESTRATOR_MODE: " full-delegation " } }, async (harness) => {
		await harness.emitTool("write", { path: "src/a.ts", content: "x" })
		assert.equal(await harness.turnEnd(), undefined, "a spaced full-delegation env value must stay inert")
	})
	await withHarness(
		{ sessionBinding: { profile: "full" }, extraEnv: { GENTLE_PI_ORCHESTRATOR_MODE: " organic " } },
		async (harness) => {
			await harness.emitTool("write", { path: "src/a.ts", content: "x" })
			const guard = guardEntry(await harness.turnEnd())
			assert.match(guard.content, /full-delegation/)
			assert.match(guard.content, /gentle-ai-worker/)
		},
	)
})

test("S2/S6 regression: a torn final session line after a trailing newline is tolerated and keeps the profile binding", async () => {
	await withHarness(
		{
			sessionBinding: { profile: "full" },
			profiles: {
				kind: "gentle-pi.agent_model_profiles",
				version: 1,
				active: "organic",
				profiles: {
					organic: { orchestrator: { model: "provider/model" } },
					full: { orchestrator: { model: "provider/model" } },
				},
				workflow: {
					organic: { orchestratorMode: "organic" },
					full: { orchestratorMode: "full-delegation" },
				},
			},
			// Ends with a newline, the normal append layout: the torn line sits second-to-last after split("\n").
			appendSession: '{"type":"custom","id":"torn","parentId":"e1","data":\n',
		},
		async (harness) => {
			await harness.emitTool("write", { path: "src/a.ts", content: "x" })
			const guard = guardEntry(await harness.turnEnd())
			assert.equal(guard.continue, true)
			assert.match(guard.content, /full-delegation/)
			assert.match(guard.content, /gentle-ai-worker/)
			assert.doesNotMatch(JSON.stringify(harness.ui.notices), /archivo de sesión ilegible/)
		},
	)
})
