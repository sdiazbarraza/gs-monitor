import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionMonitor from "../extensions/session-monitor.ts"
import { loadKittyTabLines, parseKittyLs } from "../extensions/lib/kitty.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const SOCKET = "unix:/tmp/kitty-test"
const KITTY_TIMEOUT_MS = 5000

const LS_JSON = JSON.stringify([
	{
		id: 1,
		is_active: true,
		tabs: [
			{ id: 1, title: "gentle-shell", is_active: true, windows: [{ id: 7, title: "gentle-shell" }] },
			{ id: 2, title: "logs", is_active: false, windows: [{ id: 8, title: "logs" }] },
		],
	},
])

interface ExecCall {
	command: string
	args: string[]
	timeoutMs?: number
}

function kittyExec(options: {
	stdout?: () => string
	status?: number
	stderr?: string
	calls?: ExecCall[]
}): Exec {
	return async (command, args, execOptions): Promise<ExecResult> => {
		options.calls?.push({ command, args: [...args], timeoutMs: execOptions?.timeoutMs })
		return {
			status: options.status ?? 0,
			stdout: options.stdout ? options.stdout() : LS_JSON,
			stderr: options.stderr ?? "",
		}
	}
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
			const handle: FakeTimerHandle = {
				fn,
				ms,
				cleared: false,
				unref() {},
			}
			list.push(handle)
			return handle
		},
		clearInterval(handle: unknown) {
			;(handle as FakeTimerHandle).cleared = true
		},
	}
	return { timers: timers as unknown as MonitorTimers, list, live: () => list.filter((handle) => !handle.cleared) }
}

interface RegisteredCommand {
	handler(args: string, ctx: unknown): Promise<void> | void
}

function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			commands.set(name, options)
		},
		on() {},
	}
	return {
		api,
		async run(name: string, args: string, ctx: unknown) {
			const command = commands.get(name)
			assert.ok(command, `${name} was not registered`)
			await command.handler(args, ctx)
		},
	}
}

function makeContext(ui: FakeUI, sessionDir: string) {
	return {
		cwd: KORU_CWD,
		ui: ui.ui,
		sessionManager: { getCwd: () => KORU_CWD, getSessionDir: () => sessionDir },
	}
}

interface Store {
	root: string
	write(dir: string, file: string, cwd: string, mtimeMs: number): void
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-kitty-"))
	return {
		root,
		write(dir, file, cwd, mtimeMs) {
			const folder = join(root, dir)
			mkdirSync(folder, { recursive: true })
			const path = join(folder, file)
			writeFileSync(path, `${JSON.stringify({ type: "session", version: 3, id: "s", cwd })}\n`)
			const date = new Date(mtimeMs)
			utimesSync(path, date, date)
		},
	}
}

test("the kitty tab lines report every tab as active or not, with its title", async () => {
	const calls: ExecCall[] = []
	const lines = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: kittyExec({ calls }),
		cwd: KORU_CWD,
	})

	assert.deepEqual(lines, ["kitty · gentle-shell · activa", "kitty · logs · inactiva"])
	assert.deepEqual(calls, [
		{ command: "kitten", args: ["@", "--to", SOCKET, "ls", "--output-format", "json"], timeoutMs: KITTY_TIMEOUT_MS },
	])
})

test("tabs of every OS window are reported and an empty list has one line", async () => {
	const twoWindows = JSON.stringify([
		{ id: 1, tabs: [{ id: 1, title: "uno", is_active: true }] },
		{ id: 2, tabs: [{ id: 2, title: "dos", is_active: false }] },
	])
	const first = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: kittyExec({ stdout: () => twoWindows }),
		cwd: KORU_CWD,
	})
	assert.deepEqual(first, ["kitty · uno · activa", "kitty · dos · inactiva"])

	const empty = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: kittyExec({ stdout: () => "[]" }),
		cwd: KORU_CWD,
	})
	assert.deepEqual(empty, ["kitty · sin pestañas"])
})

test("without remote control the kitty line degrades with the cause and runs nothing", async () => {
	const calls: ExecCall[] = []
	const lines = await loadKittyTabLines({ env: {}, exec: kittyExec({ calls }), cwd: KORU_CWD })

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^kitty · no disponible: .*KITTY_LISTEN_ON/)
	assert.deepEqual(calls, [])
})

test("a kitten failure degrades to one no disponible line with its cause", async () => {
	const lines = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: kittyExec({ status: 1, stderr: "Failed to connect to unix:/tmp/kitty-test" }),
		cwd: KORU_CWD,
	})

	assert.deepEqual(lines, ["kitty · no disponible: Failed to connect to unix:/tmp/kitty-test"])
})

test("unparseable kitten output degrades to one no disponible line", async () => {
	const lines = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: kittyExec({ stdout: () => "not json" }),
		cwd: KORU_CWD,
	})

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^kitty · no disponible: .*no es JSON/)
	assert.equal(parseKittyLs("not json").error !== undefined, true)
})

test("kitten timeout degrades to one no disponible line", async () => {
	const lines = await loadKittyTabLines({
		env: { KITTY_LISTEN_ON: SOCKET },
		exec: async () => ({ status: null, stdout: "", stderr: "", error: { message: "ETIMEDOUT", timedOut: true } }),
		cwd: KORU_CWD,
	})

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^kitty · no disponible: .*no respondió/)
})

test("/session-monitor on paints neither the kitty tab lines nor the session lines (S21)", async () => {
	const store = makeStore()
	try {
		store.write("--home-dona-Proyectos-koru--", "a.jsonl", KORU_CWD, NOW - 5_000)
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		const calls: ExecCall[] = []
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_SUBAGENT_TASKS_DIR: join(store.root, "tasks"), KITTY_LISTEN_ON: SOCKET },
			exec: kittyExec({ calls }),
			timers: timers.timers,
			now: () => NOW,
		})

		await pi.run("session-monitor", "on", makeContext(ui, store.root))

		// The human rejected exactly this output: no `kitty · …` tab line and no `<project> · <hh:mm>` session line.
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(
			[...ui.statuses, ...ui.widgets.flatMap((entry) => (entry.lines ?? []).map((line) => ({ key: entry.key, text: line })))]
				.filter((entry) => entry.key === "session-monitor" && typeof entry.text === "string")
				.length,
			0,
		)
		// The kitty tabs are not even read any more: the monitor has nothing to paint them on.
		assert.deepEqual(calls, [])
		assert.equal(timers.live().length, 1)
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("a configured kitty that does not answer keeps the monitor active and silent", async () => {
	const store = makeStore()
	try {
		store.write("--home-dona-Proyectos-koru--", "a.jsonl", KORU_CWD, NOW - 5_000)
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_SUBAGENT_TASKS_DIR: join(store.root, "tasks"), KITTY_LISTEN_ON: SOCKET },
			exec: kittyExec({ status: 1, stderr: "Failed to connect to unix:/tmp/kitty-test" }),
			timers: timers.timers,
			now: () => NOW,
		})

		await pi.run("session-monitor", "on", makeContext(ui, store.root))

		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.equal(timers.live().length, 1)
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("outside a controllable kitty the monitor still paints nothing of its own", async () => {
	const store = makeStore()
	try {
		store.write("--home-dona-Proyectos-koru--", "a.jsonl", KORU_CWD, NOW - 5_000)
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		const calls: ExecCall[] = []
		sessionMonitor(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, GS_MONITOR_SUBAGENT_TASKS_DIR: join(store.root, "tasks") },
			exec: kittyExec({ calls }),
			timers: timers.timers,
			now: () => NOW,
		})

		await pi.run("session-monitor", "on", makeContext(ui, store.root))

		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.lastWidget("session-monitor"), undefined)
		assert.deepEqual(calls, [])
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})
