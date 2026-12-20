import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import prMonitor from "../extensions/pr-monitor.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const REPO = "/home/dona/Proyectos/gs-monitor"
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CHILD = "01a27171-0000-7000-8000-0000000000bb"
const PROJECT_FOLDER = "--home-dona-Proyectos-gs-monitor--"
const PR_MESSAGE_TYPE = "gs-monitor.pr-monitor"
const PR_NOTICE_MESSAGE_TYPE = "gs-monitor.pr-notice"

interface ExecCall {
	command: string
	args: string[]
	cwd?: string
}

function ghExec(prs: () => unknown[], calls: ExecCall[], failure?: () => string | undefined): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], cwd: options?.cwd })
		if (command === "git") return { status: 0, stdout: `${REPO}\n`, stderr: "" }
		if (command === "gh") {
			const cause = failure?.()
			if (cause !== undefined) return { status: 1, stdout: "", stderr: cause }
			return { status: 0, stdout: JSON.stringify(prs()), stderr: "" }
		}
		return { status: 1, stdout: "", stderr: `unexpected command: ${command}` }
	}
}

interface SentMessage {
	message: { customType?: string; content?: string; display?: boolean; details?: unknown }
	options?: unknown
}

interface FakeUI {
	ui: {
		notify(message: string, level?: string): void
		setStatus(key: string, text: string | undefined): void
		setWidget(key: string, lines: string[] | undefined): void
	}
	notices: { message: string; level?: string }[]
}

function makeUI(): FakeUI {
	const notices: FakeUI["notices"] = []
	return {
		ui: {
			notify(message: string, level?: string) {
				notices.push({ message, level })
			},
			setStatus() {},
			setWidget() {},
		},
		notices,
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
	notices: string
	prNotices: string
	writeOrchestrator(): string
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-pr-decisions-"))
	const sessions = join(base, "sessions")
	const notices = join(base, "notices")
	const prNotices = join(notices, "prs")
	mkdirSync(join(sessions, PROJECT_FOLDER), { recursive: true })
	return {
		base,
		sessions,
		notices,
		prNotices,
		writeOrchestrator() {
			const file = join(sessions, PROJECT_FOLDER, `${ORCHESTRATOR}.jsonl`)
			const entries = [
				{
					type: "session",
					version: 3,
					id: ORCHESTRATOR,
					timestamp: new Date(NOW).toISOString(),
					cwd: REPO,
				},
				{ type: "message", id: "e1", parentId: null, message: { role: "user", content: "orquestar" } },
				{
					type: "custom",
					customType: "pi-session-personas-gs.persona",
					data: { id: "orquestador" },
					id: "e2",
					parentId: "e1",
				},
			]
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
			const date = new Date(NOW - 60_000)
			utimesSync(file, date, date)
			return file
		},
	}
}

function sessionContext(ui: FakeUI, sessionId: string) {
	return {
		cwd: REPO,
		ui: ui.ui,
		sessionManager: {
			getCwd: () => REPO,
			getSessionDir: () => join(REPO, ".sessions"),
			getSessionId: () => sessionId,
			getSessionFile: () => join(REPO, ".sessions", `${sessionId}.jsonl`),
		},
	}
}

function noticeFiles(store: Store): string[] {
	if (!existsSync(store.prNotices)) return []
	return readdirSync(store.prNotices)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => join(store.prNotices, name))
}

function latestRecord(file: string): Record<string, unknown> {
	const lines = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0)
	return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>
}

function prRecords(store: Store): Record<string, unknown>[] {
	return noticeFiles(store).map(latestRecord)
}

function prRecord(store: Store, pr: number): Record<string, unknown> | undefined {
	return prRecords(store).find((record) => record.pr === pr)
}

function snapshotDirectory(dir: string): Record<string, string> {
	if (!existsSync(dir)) return {}
	const out: Record<string, string> = {}
	const walk = (current: string, prefix: string): void => {
		for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(current, entry.name)
			const key = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
			if (entry.isDirectory()) walk(full, key)
			else out[key] = readFileSync(full, "utf8")
		}
	}
	walk(dir, "")
	return out
}

function prPayload(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		number,
		title: `PR ${number}`,
		headRefName: `feat/pr-${number}`,
		headRefOid: `head-${number}`,
		statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
		additions: 40,
		deletions: 2,
		reviewDecision: "APPROVED",
		labels: [{ name: "session:dona" }],
		...overrides,
	}
}

async function activate(
	store: Store,
	prs: () => unknown[],
	clock: { now: number },
	options: { env?: Record<string, string>; failure?: () => string | undefined; sessionId?: string } = {},
) {
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	const calls: ExecCall[] = []
	prMonitor(pi.api as never, {
		env: {
			GS_MONITOR_SESSIONS_DIR: store.sessions,
			GS_MONITOR_NOTICES_DIR: store.notices,
			GS_MONITOR_PR_NOTICES_DIR: store.prNotices,
			...options.env,
		},
		exec: ghExec(prs, calls, options.failure),
		timers: timers.timers,
		now: () => clock.now,
	})
	const ctx = sessionContext(ui, options.sessionId ?? ORCHESTRATOR)
	await pi.run("pr-monitor", "on", ctx)
	return { pi, ui, timers, calls, ctx }
}

test("S21: each watched PR owns a record with branch, head, checks, changed lines and review request, with renewable observation", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(12, {
				reviewDecision: "REVIEW_REQUIRED",
				additions: 30,
				deletions: 10,
			}),
			prPayload(13, {
				statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
				additions: 500,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock)

		assert.equal(noticeFiles(store).length, 2)
		const twelve = prRecord(store, 12)
		assert.ok(twelve, "expected a record for PR #12")
		assert.equal(twelve?.status, "pending")
		assert.equal(twelve?.pr, 12)
		assert.equal(twelve?.branch, "feat/pr-12")
		assert.equal(twelve?.head, "head-12")
		assert.equal(twelve?.checks, "ok")
		assert.equal(twelve?.changedLines, 40)
		assert.equal(twelve?.reviewRequested, true)
		assert.equal(twelve?.orchestratorSessionId, ORCHESTRATOR)
		assert.equal(twelve?.category, "escalate")
		assert.equal(twelve?.actionable, true)
		assert.equal(twelve?.observedAtMs, NOW)

		// More than 400 lines outranks waiting for the running checks.
		const thirteen = prRecord(store, 13)
		assert.equal(thirteen?.checks, "pendiente")
		assert.equal(thirteen?.changedLines, 500)
		assert.equal(thirteen?.category, "split")
		assert.equal(thirteen?.actionable, true)

		// The observation is renewable: the next tick records a newer observation clock.
		clock.now = NOW + 10_000
		await harness.timers.tick()
		assert.equal(prRecord(store, 12)?.observedAtMs, NOW + 10_000)
		assert.ok(Number(prRecord(store, 12)?.updatedAtMs) >= NOW + 10_000)

		// The monitor only reads with git and gh; it never mutates the repository or GitHub.
		for (const call of harness.calls) {
			assert.ok(call.command === "git" || call.command === "gh")
			if (call.command === "gh") assert.deepEqual(call.args.slice(0, 2), ["pr", "list"])
		}
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S24: gh state is cached in memory with TTL and a gh failure degrades to no disponible with cause without touching records", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const calls: ExecCall[] = []
		const prs = [
			prPayload(20, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 50,
				deletions: 0,
			}),
		]
		let ghFailure: string | undefined
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		prMonitor(pi.api as never, {
			env: {
				GS_MONITOR_SESSIONS_DIR: store.sessions,
				GS_MONITOR_NOTICES_DIR: store.notices,
				GS_MONITOR_PR_NOTICES_DIR: store.prNotices,
				GS_MONITOR_GH_CACHE_TTL_MS: "1000",
			},
			exec: ghExec(
				() => prs,
				calls,
				() => ghFailure,
			),
			timers: timers.timers,
			now: () => clock.now,
		})
		const ctx = sessionContext(ui, ORCHESTRATOR)
		await pi.run("pr-monitor", "on", ctx)
		const ghCalls = (): number => calls.filter((call) => call.command === "gh").length
		assert.equal(ghCalls(), 1)

		// Inside the TTL the cached gh state is reused: no second subprocess.
		clock.now = NOW + 500
		await timers.tick()
		assert.equal(ghCalls(), 1)

		// Past the TTL the state is read again.
		clock.now = NOW + 1501
		await timers.tick()
		assert.equal(ghCalls(), 2)

		// A gh failure degrades to one no disponible line with the cause and does not touch existing records.
		const before = snapshotDirectory(store.prNotices)
		ghFailure = "HTTP 500: boom"
		clock.now = NOW + 5000
		await timers.tick()
		const report = pi.sent.filter((entry) => entry.message.customType === PR_MESSAGE_TYPE).at(-1)
		assert.match(String(report?.message.content ?? ""), /^\[pr-monitor\]\n\npr-monitor · no disponible: gh pr list falló: HTTP 500: boom/)
		assert.deepEqual(snapshotDirectory(store.prNotices), before)
		assert.equal(timers.list.filter((handle) => !handle.cleared).length, 1)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S21: a child session's pr-monitor addresses the orchestrator session", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [prPayload(31, { reviewDecision: "REVIEW_REQUIRED", additions: 50, deletions: 0 })]
		const harness = await activate(store, () => prs, clock, { sessionId: CHILD })
		const record = prRecord(store, 31)
		assert.equal(record?.orchestratorSessionId, ORCHESTRATOR)
		assert.equal(
			harness.pi.sent.filter((entry) => entry.message.customType === PR_NOTICE_MESSAGE_TYPE).length,
			0,
			"the child session does not receive the orchestrator's hidden reminder",
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})
