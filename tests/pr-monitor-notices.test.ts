import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import prMonitor from "../extensions/pr-monitor.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"
import { PR_JSON_FIELDS } from "../extensions/lib/prs.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const REPO = "/home/dona/Proyectos/gs-monitor"
const ORCHESTRATOR = "01a27171-0000-7000-8000-0000000000aa"
const CHILD = "01a27171-0000-7000-8000-0000000000bb"
const PROJECT_FOLDER = "--home-dona-Proyectos-gs-monitor--"
const PR_NOTICE_SCHEMA = "gs-monitor.pr-notice/v1"
const PR_MESSAGE_TYPE = "gs-monitor.pr-monitor"
const PR_NOTICE_MESSAGE_TYPE = "gs-monitor.pr-notice"
const SESSION_LABEL_ANOMALY =
	"ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: session:dona, session:yoly, session:polar, session:sombra, session:chongo)"

interface ExecCall {
	command: string
	args: string[]
	cwd?: string
	timeoutMs?: number
}

function ghExec(prs: () => unknown[], calls: ExecCall[]): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], cwd: options?.cwd, timeoutMs: options?.timeoutMs })
		if (command === "git") return { status: 0, stdout: `${REPO}\n`, stderr: "" }
		if (command === "gh") return { status: 0, stdout: JSON.stringify(prs()), stderr: "" }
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
	writeOrchestrator(file?: string): string
}

function makeStore(): Store {
	const base = mkdtempSync(join(tmpdir(), "gs-monitor-pr-notices-"))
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

function prContext(ui: FakeUI, sessionId: string) {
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

function latestFromFile(file: string): Record<string, unknown> | undefined {
	if (!existsSync(file)) return undefined
	const lines = readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.filter((line) => line.trim().length > 0)
	const last = lines.at(-1)
	return last === undefined ? undefined : (JSON.parse(last) as Record<string, unknown>)
}

function prNoticeFiles(store: Store): string[] {
	if (!existsSync(store.prNotices)) return []
	return readdirSync(store.prNotices)
		.filter((name) => name.endsWith(".jsonl"))
		.sort()
		.map((name) => join(store.prNotices, name))
}

function noticeRecords(store: Store): Record<string, unknown>[] {
	return prNoticeFiles(store)
		.map((file) => latestFromFile(file))
		.filter((record): record is Record<string, unknown> => record !== undefined)
}

function pendingRecords(store: Store): Record<string, unknown>[] {
	return noticeRecords(store)
		.filter((record) => record.status === "pending")
		.sort((left, right) => Number(left.pr) - Number(right.pr))
}

function noticeByNumber(store: Store, number: number): Record<string, unknown> | undefined {
	return latestFromFile(join(store.prNotices, `pr-${number}.jsonl`))
}

test("pr-monitor announces to the orchestrator and keeps pending notices for approved, commented and red-CI PRs", async () => {
	const store = makeStore()
	try {
		store.writeOrchestrator()
		const calls: ExecCall[] = []
		const prs: unknown[] = [
			{
				number: 12,
				title: "Fix login",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
				labels: [{ name: "status:approved" }, { name: "session:dona" }],
				reviewDecision: "APPROVED",
			},
			{
				number: 13,
				title: "Comment me",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
				labels: [{ name: "status:approved" }, { name: "session:polar" }],
				reviewDecision: "CHANGES_REQUESTED",
				comments: [{ id: "c1", body: "please fix" }],
			},
			{
				number: 14,
				title: "Red",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
				labels: [{ name: "session:yoly" }],
				reviewDecision: "REVIEW_REQUIRED",
			},
			{
				number: 15,
				title: "No session",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
				labels: [],
				reviewDecision: "REVIEW_REQUIRED",
			},
			{
				number: 16,
				title: "Approved no label",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
				labels: [{ name: "session:sombra" }],
				reviewDecision: "APPROVED",
			},
		]
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		prMonitor(pi.api as never, {
			env: {
				GS_MONITOR_SESSIONS_DIR: store.sessions,
				GS_MONITOR_NOTICES_DIR: store.notices,
			},
			exec: ghExec(() => prs, calls),
			timers: timers.timers,
			now: () => NOW,
		})
		const ctx = prContext(ui, ORCHESTRATOR)

		await pi.run("pr-monitor", "on", ctx)

		const reports = pi.sent.filter((entry) => entry.message.customType === PR_MESSAGE_TYPE)
		assert.equal(reports.length, 1, "one announcement to the orchestrator")
		assert.deepEqual(String(reports[0]?.message.content).split("\n"), [
			"[pr-monitor]",
			"",
			"pr-monitor · 5 pull requests abiertos",
			"#12 · Fix login · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · revisión aprobada · mergeable: sí · sesión responsable: session:dona · aviso PENDIENTE: aprobado",
			"#13 · Comment me · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · label status:approved · mergeable: sí · sesión responsable: session:polar · aviso PENDIENTE: aprobado, comentarios nuevos",
			"#14 · Red · checks: falla · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: sí · sin aprobación · no mergeable: falta label status:approved · sesión responsable: session:yoly · aviso PENDIENTE: CI en rojo",
			`#15 · No session · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: sí · sin aprobación · no mergeable: falta label status:approved · ${SESSION_LABEL_ANOMALY} · aviso PENDIENTE: anomalía de sesión`,
			"#16 · Approved no label · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · revisión aprobada · no mergeable: falta label status:approved · sesión responsable: session:sombra · aviso PENDIENTE: aprobado",
		])

		// Every watched PR owns one record in the gs-monitor.pr-notice/v1 store, addressed to the orchestrator session.
		const records = noticeRecords(store)
		assert.equal(records.length, 5)
		for (const record of records) {
			assert.equal(record.schema, PR_NOTICE_SCHEMA)
			assert.equal(record.orchestratorSessionId, ORCHESTRATOR)
			assert.equal(record.repo, REPO)
			assert.equal(record.branch, "")
			assert.equal(record.head, "")
		}
		// The S23 rubric keeps actionable PRs pending and closes the ones with nothing to do, keeping evidence.
		assert.deepEqual(pendingRecords(store).map((record) => record.pr), [14, 15])
		assert.equal(noticeByNumber(store, 14)?.status, "pending")
		assert.equal(noticeByNumber(store, 14)?.category, "act")
		assert.equal(noticeByNumber(store, 14)?.actionable, true)
		assert.equal(noticeByNumber(store, 14)?.step, 1)
		assert.equal(noticeByNumber(store, 14)?.checks, "falla")
		assert.equal(noticeByNumber(store, 14)?.reason, "paso 1 · checks rojos: actuar")
		assert.equal(noticeByNumber(store, 15)?.status, "pending")
		assert.equal(noticeByNumber(store, 15)?.category, "escalate")
		assert.equal(noticeByNumber(store, 15)?.actionable, true)
		assert.equal(noticeByNumber(store, 15)?.step, 3)
		assert.equal(noticeByNumber(store, 15)?.reviewRequested, true)
		for (const pr of [12, 13, 16]) {
			const closed = noticeByNumber(store, pr)
			assert.equal(closed?.status, "closed")
			assert.equal(closed?.reason, "nothing-to-do")
			assert.equal(closed?.category, "close")
			const evidence = closed?.evidence as Record<string, unknown> | undefined
			assert.equal(evidence?.checks, "ok")
			assert.equal(evidence?.branch, "")
		}
		assert.equal((noticeByNumber(store, 13)?.evidence as Record<string, unknown> | undefined)?.checks, "ok")

		// The monitor reads with gh and never merges, comments, pushes or edits labels.
		assert.deepEqual(
			calls.map((call) => [call.command, call.args]),
			[
				["git", ["rev-parse", "--show-toplevel"]],
				["gh", ["pr", "list", "--json", PR_JSON_FIELDS]],
			],
		)
	} finally {
		rmSync(store.base, { recursive: true, force: true })
	}
})

