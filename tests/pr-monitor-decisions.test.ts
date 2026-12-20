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

test("S23: PR rubric follows priority order and closes with observed evidence", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW + 120_000 }
		const prs: unknown[] = [
			prPayload(1, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 500,
				reviewDecision: "REVIEW_REQUIRED",
			}),
			prPayload(2, {
				mergeable: "CONFLICTING",
				additions: 500,
			}),
			prPayload(3, { additions: 401, deletions: 0 }),
			prPayload(4, {
				reviewDecision: "REVIEW_REQUIRED",
				additions: 50,
				deletions: 0,
			}),
			prPayload(5, {
				labels: [{ name: "session:dona" }, { name: "rdd:review-consent" }],
				additions: 50,
				deletions: 0,
			}),
			prPayload(6, {
				statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
				additions: 50,
				deletions: 0,
			}),
			prPayload(7, { additions: 50, deletions: 0 }),
		]
		const harness = await activate(store, () => prs, clock)

		assert.equal(prRecord(store, 1)?.category, "act", "red checks outrank split and escalation")
		assert.equal(prRecord(store, 2)?.category, "act", "conflict is an act condition")
		assert.equal(prRecord(store, 3)?.category, "split", "more than 400 lines splits into chained PRs")
		assert.equal(prRecord(store, 4)?.category, "escalate", "requested review escalates to the human")
		assert.equal(prRecord(store, 5)?.category, "escalate", "pending RDD review consent escalates to the human")
		assert.equal(prRecord(store, 6)?.category, "wait")
		assert.equal(prRecord(store, 6)?.actionable, false)
		assert.equal(prRecord(store, 7)?.category, "close")

		const closed = prRecord(store, 7)
		assert.equal(closed?.status, "closed")
		assert.equal(closed?.reason, "nothing-to-do")
		const evidence = closed?.evidence as Record<string, unknown> | undefined
		assert.equal(evidence?.branch, "feat/pr-7")
		assert.equal(evidence?.head, "head-7")
		assert.equal(evidence?.checks, "ok")
		assert.equal(evidence?.changedLines, 50)

		// The pending-observation PR disappears from gh: its record closes with the observed evidence too.
		const waitFile = noticeFiles(store).find((file) => latestRecord(file).pr === 6)
		assert.ok(waitFile)
		prs.splice(5, 1)
		prs.splice(6, 1)
		clock.now += 120_000
		await harness.timers.tick()
		const gone = latestRecord(waitFile)
		assert.equal(gone.status, "closed")
		assert.equal(gone.reason, "disappeared")
		assert.equal((gone.evidence as Record<string, unknown>)?.branch, "feat/pr-6")
		assert.equal((gone.evidence as Record<string, unknown>)?.checks, "pendiente")
		assert.equal(prRecord(store, 7)?.status, "closed", "a closed nothing-to-do record stays closed")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S22: an actionable PR blocks turn_end with hidden context and resolvePrDecision records action, reason, next step and evidence", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(14, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				reviewDecision: "REVIEW_REQUIRED",
			}),
		]
		const harness = await activate(store, () => prs, clock)
		const tool = harness.pi.tools.get("resolvePrDecision")
		assert.ok(tool, "pr-monitor must register the resolvePrDecision tool")

		const before = (await harness.pi.emit(
			"before_agent_start",
			{ type: "before_agent_start", messageType: "user", prompt: "hola" },
			harness.ctx,
		))[0] as { message?: { customType?: string; content?: string; display?: boolean } } | undefined
		assert.equal(before?.message?.customType, PR_NOTICE_MESSAGE_TYPE)
		assert.equal(before?.message?.display, false, "PR reminders are hidden context")
		const reminder = String(before?.message?.content ?? "")
		assert.match(reminder, /PR #14/)
		assert.match(reminder, /feat\/pr-14/)
		assert.match(reminder, /head-14/)
		assert.match(reminder, /checks rojos/)
		assert.match(reminder, /resolvePrDecision\(\{ pr: 14/)

		const ended = (await harness.pi.emit(
			"turn_end",
			{ type: "turn_end", outcome: "completed", toolResults: [], entries: [] },
			harness.ctx,
		))[0] as { continue?: boolean; entries?: { customType?: string; content?: string; display?: boolean }[] } | undefined
		assert.equal(ended?.continue, true)
		assert.equal(ended?.entries?.at(-1)?.customType, PR_NOTICE_MESSAGE_TYPE)
		assert.equal(ended?.entries?.at(-1)?.display, false)
		assert.match(String(ended?.entries?.at(-1)?.content ?? ""), /resolvePrDecision/)

		const result = await tool!.execute(
			"call_ok",
			{
				pr: 14,
				action: "revisar checks rojos y relanzar CI",
				reason: "paso 1 · checks rojos: actuar",
				nextStep: "esperar a que CI vuelva a verde",
				evidence: "gh run rerun 1234",
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(result.content[0]?.text ?? ""), /PR #14/)
		const resolved = prRecord(store, 14)
		assert.equal(resolved?.status, "resolved")
		assert.equal(resolved?.branch, "feat/pr-14")
		assert.equal(resolved?.head, "head-14")
		assert.equal(resolved?.checks, "falla")
		const decision = resolved?.decision as Record<string, unknown>
		assert.equal(decision.type, "action")
		assert.equal(decision.action, "revisar checks rojos y relanzar CI")
		assert.equal(decision.reason, "paso 1 · checks rojos: actuar")
		assert.equal(decision.nextStep, "esperar a que CI vuelva a verde")
		assert.equal(decision.evidence, "gh run rerun 1234")
		assert.equal(decision.recordedAtMs, NOW)
		assert.equal(typeof decision.timestamp, "string")

		// Once decided, the turn closes and nothing is re-injected.
		assert.equal(
			(await harness.pi.emit(
				"turn_end",
				{ type: "turn_end", outcome: "completed", toolResults: [], entries: [] },
				harness.ctx,
			))[0],
			undefined,
		)
		assert.equal(
			(await harness.pi.emit(
				"before_agent_start",
				{ type: "before_agent_start", messageType: "user", prompt: "hola" },
				harness.ctx,
			))[0],
			undefined,
		)

		// Escalating to the human is a valid decision and keeps question and alternatives as they arrived.
		prs.push(
			prPayload(15, {
				reviewDecision: "REVIEW_REQUIRED",
				additions: 50,
				deletions: 0,
			}),
		)
		clock.now += 120_000
		await harness.timers.tick()
		const escalation = await tool!.execute(
			"call_escalate",
			{
				pr: 15,
				type: "escalate",
				action: "escalate",
				reason: "paso 3 · revisión pedida: escalar al humano",
				nextStep: "esperar respuesta humana",
				evidence: "orchestrator_send_message enviado",
				question: "¿Aprobar la revisión de #15?",
				alternatives: ["Aprobar", "Rechazar"],
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(escalation.content[0]?.text ?? ""), /escalate/)
		const escalatedDecision = prRecord(store, 15)?.decision as Record<string, unknown>
		assert.equal(escalatedDecision.type, "escalate")
		assert.equal(escalatedDecision.question, "¿Aprobar la revisión de #15?")
		assert.deepEqual(escalatedDecision.alternatives, ["Aprobar", "Rechazar"])
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S22/S6: resolvePrDecision rejects empty reason, unknown PR and missing evidence without touching the record", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(16, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 50,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock)
		const tool = harness.pi.tools.get("resolvePrDecision")
		assert.ok(tool)
		const before = snapshotDirectory(store.prNotices)
		const cases = [
			{ params: { pr: 16, action: "actuar", reason: "   ", evidence: "gh run rerun 1234" } },
			{ params: { pr: 999, action: "actuar", reason: "paso 1", evidence: "gh run rerun 1234" } },
			{ params: { pr: 16, action: "actuar", reason: "paso 1" } },
		]
		for (const item of cases) {
			await assert.rejects(
				() => tool!.execute("call_bad", item.params, undefined, undefined, harness.ctx),
				(error: Error) => {
					assert.match(error.message, /^resolvePrDecision · error de validación: /)
					return true
				},
			)
			assert.deepEqual(snapshotDirectory(store.prNotices), before, "a rejected call must not rewrite the record")
		}
		// The pending record is still unresolved and the turn is still blocked.
		const ended = (await harness.pi.emit(
			"turn_end",
			{ type: "turn_end", outcome: "completed", toolResults: [], entries: [] },
			harness.ctx,
		))[0] as { continue?: boolean } | undefined
		assert.equal(ended?.continue, true)
		assert.equal(prRecord(store, 16)?.status, "pending")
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

test("S19/S22: PR dead-letter escalates visibly and cuts the turn_end loop", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(21, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 50,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock, {
			env: { GS_MONITOR_NOTICE_MAX_RETRIES: "1" },
		})
		const turnEnd = () =>
			harness.pi
				.emit("turn_end", { type: "turn_end", outcome: "completed", toolResults: [], entries: [] }, harness.ctx)
				.then((results) => results[0] as { continue?: boolean } | undefined)

		assert.equal((await turnEnd())?.continue, true)
		assert.equal((await turnEnd())?.continue, true)
		assert.equal((await turnEnd())?.continue, undefined, "dead-letter lets the turn close")
		const dead = prRecord(store, 21)
		assert.equal(dead?.status, "dead-letter")
		assert.equal(dead?.escalatedToHuman, true)
		assert.equal((dead?.evidence as Record<string, unknown>)?.attempts, 2)
		const visible = harness.ui.notices.find((entry) => /dead-letter/i.test(entry.message))
		assert.ok(visible, "dead-letter escalation is visible to the human")
		assert.match(visible?.message ?? "", /PR #21/)
		const noticesBefore = harness.ui.notices.length
		assert.equal((await turnEnd())?.continue, undefined)
		assert.equal(harness.ui.notices.length, noticesBefore, "dead-letter does not escalate or block again")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S21/S22: a PR whose checks only wait does not block the turn", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(30, {
				statusCheckRollup: [{ status: "IN_PROGRESS", conclusion: null }],
				additions: 50,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock)
		assert.equal(prRecord(store, 30)?.category, "wait")
		const ended = (await harness.pi.emit(
			"turn_end",
			{ type: "turn_end", outcome: "completed", toolResults: [], entries: [] },
			harness.ctx,
		))[0]
		assert.equal(ended, undefined, "waiting for running checks must not loop the turn")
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

// ---------------------------------------------------------------- S26: ack under writer-lease contention

function writeForeignPrWriterLease(root: string, expiresAtMs: number): void {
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

test("S26: resolvePrDecision waits for a foreign writer lease and closes the PR record once a later attempt acquires it", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(40, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 50,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock)
		assert.equal(prRecord(store, 40)?.status, "pending")
		// Still active on the first attempt and expired before the next one (default short wait).
		writeForeignPrWriterLease(store.prNotices, NOW + 20)
		const tool = harness.pi.tools.get("resolvePrDecision")
		assert.ok(tool)
		const result = await tool!.execute(
			"call_pr_contended_ok",
			{
				pr: 40,
				action: "revisar checks rojos y relanzar CI",
				reason: "paso 1 · checks rojos: actuar",
				nextStep: "esperar a que CI vuelva a verde",
				evidence: "gh run rerun 4040",
			},
			undefined,
			undefined,
			harness.ctx,
		)
		assert.match(String(result.content[0]?.text ?? ""), /PR #40/)
		const resolved = prRecord(store, 40)
		assert.equal(resolved?.status, "resolved")
		assert.equal((resolved?.decision as Record<string, unknown>).evidence, "gh run rerun 4040")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

test("S26: resolvePrDecision exhausts its bounded lease retries with a contention error leaving the PR record pending", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const clock = { now: NOW }
		const prs = [
			prPayload(41, {
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				additions: 50,
				deletions: 0,
			}),
		]
		const harness = await activate(store, () => prs, clock)
		writeForeignPrWriterLease(store.prNotices, NOW + 1_000_000)
		const before = snapshotDirectory(store.prNotices)
		const tool = harness.pi.tools.get("resolvePrDecision")
		assert.ok(tool)
		await assert.rejects(
			() =>
				tool!.execute(
					"call_pr_contended_fail",
					{
						pr: 41,
						action: "revisar checks rojos y relanzar CI",
						reason: "paso 1 · checks rojos: actuar",
						nextStep: "esperar a que CI vuelva a verde",
						evidence: "gh run rerun 4141",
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
		assert.deepEqual(snapshotDirectory(store.prNotices), before, "the failed ack must not rewrite the PR store")
		assert.equal(prRecord(store, 41)?.status, "pending")
		// Once the foreign monitor releases its lease, the still-pending record blocks the turn through the normal path.
		writeForeignPrWriterLease(store.prNotices, NOW - 1)
		const ended = (await harness.pi.emit(
			"turn_end",
			{ type: "turn_end", outcome: "completed", toolResults: [], entries: [] },
			harness.ctx,
		))[0] as { continue?: boolean } | undefined
		assert.equal(ended?.continue, true, "the pending PR notice still blocks the turn through the normal path")
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})
