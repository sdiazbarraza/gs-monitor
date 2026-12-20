import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import prMonitor from "../extensions/pr-monitor.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const REPO = "/home/dona/Proyectos/gs-monitor"

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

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
			const matches = statuses.filter((entry) => entry.key === key)
			return matches.at(-1)?.text
		},
		lastWidget(key) {
			const matches = widgets.filter((entry) => entry.key === key)
			return matches.at(-1)?.lines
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
		async tick() {
			for (const handle of list.filter((entry) => !entry.cleared)) handle.fn()
			await flush()
		},
	}
}

interface RegisteredCommand {
	description?: string
	handler(args: string, ctx: unknown): Promise<void> | void
}

interface SentMessage {
	customType?: string
	content?: string
	display?: boolean
}

function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const messages: { message: SentMessage; options: unknown }[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			commands.set(name, options)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const registered = handlers.get(event) ?? []
			registered.push(handler)
			handlers.set(event, registered)
		},
		sendMessage(message: SentMessage, options?: unknown) {
			messages.push({ message, options })
		},
	}
	return {
		api,
		commands,
		messages,
		async run(name: string, args: string, ctx: unknown) {
			const command = commands.get(name)
			assert.ok(command, `${name} was not registered`)
			await command.handler(args, ctx)
		},
		async emit(event: string, ctx: unknown) {
			for (const handler of handlers.get(event) ?? []) await handler({ reason: "quit" }, ctx)
		},
	}
}

function makeContext(ui: FakeUI, cwd: string, sessionDir: string) {
	return {
		cwd,
		ui: ui.ui,
		sessionManager: {
			getCwd: () => cwd,
			getSessionDir: () => sessionDir,
		},
	}
}

interface Store {
	root: string
	write(options: { dir: string; file: string; cwd: string; mtimeMs: number }): void
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-extension-"))
	return {
		root,
		write({ dir, file, cwd, mtimeMs }) {
			const folder = join(root, dir)
			mkdirSync(folder, { recursive: true })
			const path = join(folder, file)
			writeFileSync(
				path,
				`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-12-11T18:00:00.000Z", cwd })}\n`,
			)
			const date = new Date(mtimeMs)
			utimesSync(path, date, date)
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

/** The environment of a session-monitor activation: every store under the temporary root, never the real home. */
function sessionEnv(store: Store, extra: Record<string, string> = {}): Record<string, string> {
	return {
		GS_MONITOR_SESSIONS_DIR: store.root,
		GS_MONITOR_SUBAGENT_TASKS_DIR: join(store.root, "tasks"),
		GS_MONITOR_PROGRESS_DIR: join(store.root, "progress"),
		...extra,
	}
}

function prExec(result: () => unknown, calls: { command: string; args: string[] }[] = []): Exec {
	return async (command, args): Promise<ExecResult> => {
		calls.push({ command, args: [...args] })
		if (command === "git") return { status: 0, stdout: `${REPO}\n`, stderr: "" }
		return { status: 0, stdout: JSON.stringify(result()), stderr: "" }
	}
}

test("both extensions export an activation function that registers its command", () => {
	assert.equal(typeof sessionMonitor, "function")
	assert.equal(typeof prMonitor, "function")

	const store = makeStore()
	try {
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: makeTimers().timers, now: () => NOW })
		prMonitor(pi.api as never, { env: {}, exec: prExec([]), timers: makeTimers().timers })
		assert.deepEqual([...pi.commands.keys()], ["session-monitor", "pr-monitor"])
	} finally {
		cleanup(store)
	}
})

test("a session starts with both monitors disabled and nothing displayed", () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		prMonitor(pi.api as never, { env: {}, exec: prExec([]), timers: timers.timers })

		assert.equal(timers.list.length, 0)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
	} finally {
		cleanup(store)
	}
})

test("/session-monitor on refreshes at once, schedules a 30 s refresh and paints no raw report (S21)", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW - 5_000 })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		const ctx = makeContext(ui, KORU_CWD, join(store.root, "--home-dona-Proyectos-koru--"))

		await pi.run("session-monitor", "on", ctx)

		// The first cycle ran (it painted its nothing) and the timer is scheduled.
		assert.ok(ui.statuses.length + ui.widgets.length > 0, "the first cycle must render")
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(timers.live().length, 1)
		assert.equal(timers.live()[0]?.ms, 30_000)
		assert.equal(timers.live()[0]?.unrefed, true)
	} finally {
		cleanup(store)
	}
})

test("/pr-monitor on renders the first refresh at once and schedules a 60 s refresh", async () => {
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	prMonitor(pi.api as never, {
		env: {},
		exec: prExec(() => [{ number: 1, title: "One", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }]),
		timers: timers.timers,
	})
	const ctx = makeContext(ui, REPO, join(REPO, ".sessions"))

	await pi.run("pr-monitor", "on", ctx)

	// The pull request list arrives as a session message and paints no line.
	assert.equal(ui.lastStatus("pr-monitor"), undefined)
	assert.equal(ui.lastWidget("pr-monitor"), undefined)
	assert.equal(pi.messages.length, 1)
	assert.equal(
		pi.messages[0]?.message.content,
		"[pr-monitor]\n\npr-monitor · 1 pull request abierto\n" +
			"#1 · One · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · " +
			"sin aprobación · no mergeable: falta label status:approved · " +
			"ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: session:dona, session:yoly, session:polar, session:sombra, session:chongo) · " +
			"aviso PENDIENTE: anomalía de sesión",
	)
	assert.equal(pi.messages[0]?.message.display, true)
	assert.equal(timers.live().length, 1)
	assert.equal(timers.live()[0]?.ms, 60_000)
	assert.equal(timers.live()[0]?.unrefed, true)
})

test("the poll intervals come from the environment overrides", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, {
			env: sessionEnv(store, { GS_MONITOR_SESSIONS_INTERVAL_MS: "5000" }),
			timers: timers.timers,
			now: () => NOW,
		})
		prMonitor(pi.api as never, {
			env: { GS_MONITOR_PR_INTERVAL_MS: "1500" },
			exec: prExec([]),
			timers: timers.timers,
		})
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("pr-monitor", "on", ctx)

		assert.deepEqual(
			timers.live().map((handle) => handle.ms),
			[5000, 1500],
		)
	} finally {
		cleanup(store)
	}
})

test("a periodic refresh re-reads the store without another command", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		const sessions = join(store.root, "sessions")
		sessionMonitor(pi.api as never, {
			env: { ...sessionEnv(store), GS_MONITOR_SESSIONS_DIR: sessions },
			timers: timers.timers,
			now: () => NOW,
		})
		const ctx = makeContext(ui, KORU_CWD, sessions)

		await pi.run("session-monitor", "on", ctx)
		assert.match(ui.lastStatus("session-monitor") ?? "", /^session-monitor · no disponible: .*ENOENT/)

		// The store appears: the next cycle clears the line, without another command.
		mkdirSync(join(sessions, "--home-dona-Proyectos-koru--"), { recursive: true })
		writeFileSync(
			join(sessions, "--home-dona-Proyectos-koru--", "a.jsonl"),
			`${JSON.stringify({ type: "session", version: 3, id: "s", timestamp: "2026-12-11T18:00:00.000Z", cwd: KORU_CWD })}\n`,
		)
		await timers.tick()

		assert.equal(ui.lastStatus("session-monitor"), undefined)
	} finally {
		cleanup(store)
	}
})

test("the pull request refresh picks up new output on the next tick", async () => {
	let pullRequests: unknown[] = []
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	const calls: { command: string; args: string[] }[] = []
	const clock = { now: NOW }
	prMonitor(pi.api as never, {
		env: {},
		exec: prExec(() => pullRequests, calls),
		timers: timers.timers,
		now: () => clock.now,
	})
	const ctx = makeContext(ui, REPO, join(REPO, ".sessions"))

	await pi.run("pr-monitor", "on", ctx)
	assert.equal(pi.messages.at(-1)?.message.content, "[pr-monitor]\n\npr-monitor · sin pull requests abiertos")

	pullRequests = [{ number: 9, title: "Nine", statusCheckRollup: [{ status: "IN_PROGRESS" }] }]
	clock.now += 120_000
	await timers.tick()

	assert.equal(
		pi.messages.at(-1)?.message.content,
		"[pr-monitor]\n\npr-monitor · 1 pull request abierto\n" +
			"#9 · Nine · checks: pendiente · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · " +
			"sin aprobación · no mergeable: falta label status:approved · " +
			"ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: session:dona, session:yoly, session:polar, session:sombra, session:chongo) · " +
			"aviso PENDIENTE: anomalía de sesión",
	)
	assert.equal(calls.filter((call) => call.command === "gh").length, 2)

	// The same list on the next tick is already announced: no second message.
	const announced = pi.messages.length
	clock.now += 120_000
	await timers.tick()
	assert.equal(pi.messages.length, announced)
	assert.equal(calls.filter((call) => call.command === "gh").length, 3)
	assert.equal(ui.lastStatus("pr-monitor"), undefined)
	assert.equal(ui.lastWidget("pr-monitor"), undefined)
})

test("/session-monitor off clears its timer and its status line", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("session-monitor", "off", ctx)

		assert.equal(timers.live().length, 0)
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.match(ui.notices.at(-1)?.message ?? "", /desactivado/)
	} finally {
		cleanup(store)
	}
})

test("/pr-monitor off clears its timer and never touches session-monitor", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		prMonitor(pi.api as never, { env: {}, exec: prExec([]), timers: timers.timers })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("pr-monitor", "on", ctx)
		assert.equal(timers.live().length, 2)

		await pi.run("pr-monitor", "off", ctx)

		assert.equal(timers.live().length, 1)
		assert.equal(ui.lastStatus("pr-monitor"), undefined)
		// S21: `session-monitor` has nothing to paint, so turning `pr-monitor` off cannot have touched it.
		assert.equal(ui.lastStatus("session-monitor"), undefined)
	} finally {
		cleanup(store)
	}
})

test("no argument and an unknown argument print the usage and change nothing", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "", ctx)
		await pi.run("session-monitor", "start", ctx)

		assert.equal(timers.list.length, 0)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.notices.length, 2)
		assert.match(ui.notices[0]?.message ?? "", /\/session-monitor on\|off/)
		assert.match(ui.notices[1]?.message ?? "", /"start"/)
		assert.match(ui.notices[1]?.message ?? "", /\/session-monitor on\|off/)
	} finally {
		cleanup(store)
	}
})

test("an unknown argument leaves an active monitor active and unchanged", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		const before = ui.statuses.length
		await pi.run("session-monitor", "stop", ctx)

		assert.equal(timers.live().length, 1)
		assert.equal(ui.statuses.length, before)
		// S21: an active monitor with nothing to report paints nothing, before and after the unknown argument.
		assert.equal(ui.lastStatus("session-monitor"), undefined)
	} finally {
		cleanup(store)
	}
})

test("activating twice keeps a single timer", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("session-monitor", "on", ctx)

		assert.equal(timers.live().length, 1)
	} finally {
		cleanup(store)
	}
})

test("an unreadable sessions directory keeps the monitor active and reports one line", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, {
			env: sessionEnv({ root: join(store.root, "missing") } as Store),
			timers: timers.timers,
			now: () => NOW,
		})
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)

		const status = ui.lastStatus("session-monitor")
		assert.match(status ?? "", /^session-monitor · no disponible: .*ENOENT/)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(timers.live().length, 1)
	} finally {
		cleanup(store)
	}
})

test("a directory that is not a Git repository keeps pr-monitor active and reports one line", async () => {
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	const exec: Exec = async (command) =>
		command === "git"
			? { status: 128, stdout: "", stderr: "fatal: not a git repository" }
			: { status: 0, stdout: "[]", stderr: "" }
	prMonitor(pi.api as never, { env: {}, exec, timers: timers.timers })
	const ctx = makeContext(ui, REPO, join(REPO, ".sessions"))

	await pi.run("pr-monitor", "on", ctx)

	const content = pi.messages.at(-1)?.message.content
	assert.match(content ?? "", /^\[pr-monitor\]\n\npr-monitor · no disponible: .*no es un repositorio Git/)
	assert.equal(ui.lastStatus("pr-monitor"), undefined)
	assert.equal(ui.lastWidget("pr-monitor"), undefined)
	assert.equal(timers.live().length, 1)
})

test("a failing gh keeps pr-monitor active and reports one line", async () => {
	const ui = makeUI()
	const timers = makeTimers()
	const pi = makePi()
	const exec: Exec = async (command) =>
		command === "git"
			? { status: 0, stdout: `${REPO}\n`, stderr: "" }
			: { status: 1, stdout: "", stderr: "HTTP 401: Requires authentication" }
	prMonitor(pi.api as never, { env: {}, exec, timers: timers.timers })
	const ctx = makeContext(ui, REPO, join(REPO, ".sessions"))

	await pi.run("pr-monitor", "on", ctx)

	assert.match(
		pi.messages.at(-1)?.message.content ?? "",
		/^\[pr-monitor\]\n\npr-monitor · no disponible: gh pr list falló: HTTP 401/,
	)
	assert.equal(ui.lastStatus("pr-monitor"), undefined)
	assert.equal(timers.live().length, 1)
})

test("session_shutdown stops every monitor and clears both status lines", async () => {
	const store = makeStore()
	try {
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		prMonitor(pi.api as never, { env: {}, exec: prExec([]), timers: timers.timers })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("pr-monitor", "on", ctx)
		await pi.emit("session_shutdown", ctx)

		assert.equal(timers.live().length, 0)
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastStatus("pr-monitor"), undefined)
	} finally {
		cleanup(store)
	}
})

test("a new session instance starts disabled even when another instance was activated", async () => {
	const store = makeStore()
	try {
		const ctx = makeContext(makeUI(), KORU_CWD, store.root)
		const first = makePi()
		const firstTimers = makeTimers()
		sessionMonitor(first.api as never, {
			env: sessionEnv(store),
			timers: firstTimers.timers,
			now: () => NOW,
		})
		await first.run("session-monitor", "on", ctx)
		assert.equal(firstTimers.live().length, 1)

		const secondUi = makeUI()
		const secondTimers = makeTimers()
		const second = makePi()
		sessionMonitor(second.api as never, {
			env: sessionEnv(store),
			timers: secondTimers.timers,
			now: () => NOW,
		})

		assert.equal(secondTimers.list.length, 0)
		assert.equal(secondUi.statuses.length, 0)
	} finally {
		cleanup(store)
	}
})

test("activating a monitor writes nothing to the session store", async () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW })
		const before = readdirSync(store.root)
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, { env: sessionEnv(store), timers: timers.timers, now: () => NOW })
		prMonitor(pi.api as never, { env: {}, exec: prExec([]), timers: timers.timers })
		const ctx = makeContext(ui, KORU_CWD, store.root)

		await pi.run("session-monitor", "on", ctx)
		await pi.run("pr-monitor", "on", ctx)
		await pi.run("pr-monitor", "off", ctx)

		// The monitor's own store may live beside the sessions (leases/notices); the session store itself is untouched.
		assert.deepEqual(
			readdirSync(store.root).filter((name) => name !== ".gs-monitor"),
			before,
		)
	} finally {
		cleanup(store)
	}
})
