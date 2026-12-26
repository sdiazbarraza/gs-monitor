import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import gsMonitor from "../extensions/gs-monitor.ts"
import sessionMonitor from "../extensions/session-monitor.ts"
import prMonitor from "../extensions/pr-monitor.ts"
import subagentWatch from "../extensions/subagent-watch.ts"
import sessionState from "../extensions/session-state.ts"
import { createMonitorRegistry, type MonitorRegistry } from "../extensions/lib/registry.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const REPO = "/home/dona/Proyectos/gs-monitor"
/** The four monitors the aggregator owns, in registration order. */
const KEYS = ["session-monitor", "pr-monitor", "subagent-watch", "session-state"]
const PACKAGE_JSON = new URL("../package.json", import.meta.url)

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
		painted(target) {
			const texts = statuses.filter((item) => item.key === target).map((item) => item.text)
			const lines = widgets.filter((item) => item.key === target).flatMap((item) => item.lines ?? [])
			return [...texts, ...lines].filter((text): text is string => typeof text === "string")
		},
	}
}

interface FakeTimerHandle {
	fn: () => void
	ms: number
	cleared: boolean
	unrefed: boolean
	unref(): void
}

/** Injected timers; `failOnMs` makes the interval of one monitor throw, to prove start-up is per monitor. */
function makeTimers(failOnMs?: number) {
	const list: FakeTimerHandle[] = []
	const timers = {
		setInterval(fn: () => void, ms: number): FakeTimerHandle {
			if (failOnMs !== undefined && ms === failOnMs) throw new Error(`el temporizador de ${ms} ms no arranca`)
			const handle: FakeTimerHandle = {
				fn,
				ms,
				cleared: false,
				unrefed: false,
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

function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const used: string[] = []
	const messages: { message: { customType?: string; content?: string; display?: boolean }; options: unknown }[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			used.push(`registerCommand:${name}`)
			commands.set(name, options)
		},
		registerTool(tool: { name: string }) {
			used.push(`registerTool:${tool.name}`)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			used.push(`on:${event}`)
			const registered = handlers.get(event) ?? []
			registered.push(handler)
			handlers.set(event, registered)
		},
		sendMessage(message: { customType?: string; content?: string; display?: boolean }, options?: unknown) {
			messages.push({ message, options })
		},
	}
	return {
		api,
		commands,
		used,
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

interface Store {
	root: string
	sessions: string
	tasks: string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-gs-monitor-"))
	const sessions = join(root, "sessions")
	const tasks = join(root, "tasks")
	mkdirSync(join(sessions, "--home-dona-Proyectos-alfa--"), { recursive: true })
	mkdirSync(tasks, { recursive: true })
	const path = join(sessions, "--home-dona-Proyectos-alfa--", "s.jsonl")
	writeFileSync(
		path,
		[
			JSON.stringify({
				type: "session",
				version: 3,
				id: "01a27171-0000-7000-8000-000000000001",
				timestamp: "2026-12-11T18:00:00.000Z",
				cwd: "/home/dona/Proyectos/alfa",
			}),
			JSON.stringify({ type: "message", id: "e1", parentId: null, message: { role: "user", content: "tarea alfa" } }),
			// The persona entry: without it `session-state` does not report the session at all (S14).
			JSON.stringify({
				type: "custom",
				customType: "pi-session-personas-gs.persona",
				data: { id: "ada" },
				id: "e2",
				parentId: "e1",
			}),
		].join("\n") + "\n",
	)
	const date = new Date(NOW - 2 * MIN)
	utimesSync(path, date, date)
	return { root, sessions, tasks }
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

function prExec(): Exec {
	return async (command): Promise<ExecResult> => {
		if (command === "git") return { status: 0, stdout: `${REPO}\n`, stderr: "" }
		return { status: 0, stdout: JSON.stringify([]), stderr: "" }
	}
}

function envOf(store: Store, extra: Record<string, string> = {}): Record<string, string> {
	return {
		GS_MONITOR_SESSIONS_DIR: store.sessions,
		GS_MONITOR_SUBAGENT_TASKS_DIR: store.tasks,
		...extra,
	}
}

interface Harness {
	pi: ReturnType<typeof makePi>
	ui: FakeUI
	timers: ReturnType<typeof makeTimers>
	registry: MonitorRegistry
	ctx: { cwd: string; ui: FakeUI["ui"] }
}

/** Every entry point of the package, wired by hand exactly as Pi loads them, over a shared registry. */
function activate(options: {
	store: Store
	env?: Record<string, string>
	failOnMs?: number
	registry?: MonitorRegistry
}): Harness {
	const pi = makePi()
	const ui = makeUI()
	const timers = makeTimers(options.failOnMs)
	const registry = options.registry ?? createMonitorRegistry()
	const env = envOf(options.store, options.env)
	sessionMonitor(pi.api as never, { env, exec: prExec(), timers: timers.timers, now: () => NOW, registry })
	prMonitor(pi.api as never, { env, exec: prExec(), timers: timers.timers, registry })
	subagentWatch(pi.api as never, { env, timers: timers.timers, now: () => NOW, registry })
	sessionState(pi.api as never, { env, timers: timers.timers, now: () => NOW, registry })
	gsMonitor(pi.api as never, { registry })
	return { pi, ui, timers, registry, ctx: { cwd: REPO, ui: ui.ui } }
}

test("the package manifest lists the aggregator, so installing the package loads it", () => {
	const manifest = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { pi?: { extensions?: unknown } }
	const declared: unknown = manifest.pi?.extensions
	assert.ok(Array.isArray(declared), "package.json must declare pi.extensions")
	assert.ok(declared.includes("./extensions/gs-monitor.ts"), `pi.extensions is ${JSON.stringify(declared)}`)
	assert.equal(existsSync(new URL("../extensions/gs-monitor.ts", import.meta.url)), true)
})

test("the aggregator registers one command, keeps every alias, and registers the decision tools", () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		assert.deepEqual(
			[...harness.pi.commands.keys()],
			["session-monitor", "pr-monitor", "subagent-watch", "session-state", "gs-monitor"],
		)
		assert.equal(
			harness.pi.used.filter((entry) => entry.startsWith("registerCommand:")).length,
			5,
			"one command per monitor plus the aggregator",
		)
		assert.deepEqual(
			harness.pi.used.filter((entry) => entry.startsWith("registerTool:")),
			["registerTool:resolveNotice", "registerTool:resolvePrDecision"],
			"session-monitor registers resolveNotice (S5) and pr-monitor registers resolvePrDecision (S22)",
		)
		// The events are the session teardown, the blocking-prompt lifecycle `session-monitor` announces and answers
		// (S15-S20), and the real tool/turn events of the full-delegation guard; the decision tool is the only tool surface.
		assert.deepEqual([...new Set(harness.pi.used.filter((entry) => entry.startsWith("on:")))].sort(), [
			"on:before_agent_start",
			"on:message_start",
			"on:session_shutdown",
			"on:session_start",
			"on:tool_execution_start",
			"on:turn_end",
			"on:turn_start",
			"on:ui_prompt_end",
			"on:ui_prompt_start",
		])
	} finally {
		cleanup(store)
	}
})

test("`on` starts exactly the four monitors, each with its own timer, and paints no report line in the window", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "on", harness.ctx)

		assert.equal(harness.timers.live().length, 4)
		// S21: `session-monitor` paints nothing until a prompt is pending or a read fails.
		assert.equal(harness.ui.lastStatus("session-monitor"), undefined)
		assert.equal(harness.ui.lastWidget("session-monitor"), undefined)
		// S13: `subagent-watch` delivers hidden context and paints no line at all.
		assert.equal(harness.ui.lastStatus("subagent-watch"), undefined)
		assert.equal(harness.ui.lastWidget("subagent-watch"), undefined)
		const watchMessages = harness.pi.messages.filter((entry) => entry.message.customType === "gs-monitor.subagent-watch")
		assert.equal(watchMessages.length, 1)
		assert.equal(watchMessages[0]?.message.display, false)
		assert.match(watchMessages[0]?.message.content ?? "", /^\[subagent-watch\]\n\nsubagent-watch · sin subagentes en ejecución$/)
		// `pr-monitor` announces the list as a session message and paints no line at all.
		assert.equal(harness.ui.lastStatus("pr-monitor"), undefined)
		assert.equal(harness.ui.lastWidget("pr-monitor"), undefined)
		const prMessages = harness.pi.messages.filter((entry) => entry.message.customType === "gs-monitor.pr-monitor")
		assert.equal(prMessages.length, 1)
		assert.match(prMessages[0]?.message.content ?? "", /^\[pr-monitor\]\n\npr-monitor · /)
		// `session-state` delivers its report as hidden context: no status line, no widget, no persona block on screen.
		assert.equal(harness.ui.lastStatus("session-state"), undefined)
		assert.equal(harness.ui.lastWidget("session-state"), undefined)
		for (const key of KEYS) assert.deepEqual(harness.ui.painted(key), [], `${key} must paint nothing`)
		const stateMessages = harness.pi.messages.filter((entry) => entry.message.customType === "gs-monitor.session-state")
		assert.equal(stateMessages.length, 1)
		assert.equal(stateMessages[0]?.message.display, false)
		assert.match(stateMessages[0]?.message.content ?? "", /^\[session-state\]\n\nsession-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0\npersona ada · /)
		assert.equal(harness.ui.notices.at(-1)?.message, "gs-monitor activado: 4 de 4 monitores.")
		assert.equal(harness.ui.notices.at(-1)?.level, "info")
	} finally {
		cleanup(store)
	}
})

test("`on` twice keeps four timers, never eight", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "on", harness.ctx)
		const afterFirst = harness.timers.live().length
		await harness.pi.run("gs-monitor", "on", harness.ctx)

		assert.equal(afterFirst, 4)
		assert.equal(harness.timers.live().length, 4)
		assert.equal(harness.ui.notices.at(-1)?.message, "gs-monitor activado: 4 de 4 monitores.")
	} finally {
		cleanup(store)
	}
})

test("`off` clears every line and cancels every timer, and works twice", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "on", harness.ctx)
		await harness.pi.run("gs-monitor", "off", harness.ctx)

		assert.equal(harness.timers.live().length, 0)
		for (const key of KEYS) {
			assert.equal(harness.ui.lastStatus(key), undefined, `${key} status must be cleared`)
			assert.equal(harness.ui.lastWidget(key), undefined, `${key} widget must be cleared`)
		}
		assert.equal(harness.ui.notices.at(-1)?.message, "gs-monitor desactivado.")

		await harness.pi.run("gs-monitor", "off", harness.ctx)
		assert.equal(harness.timers.live().length, 0)
		assert.equal(harness.ui.notices.at(-1)?.message, "gs-monitor desactivado.")
	} finally {
		cleanup(store)
	}
})

test("`off` with nothing running is a no-op, not an error", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "off", harness.ctx)
		assert.equal(harness.timers.list.length, 0)
		assert.equal(harness.ui.statuses.length, 0)
		assert.equal(harness.ui.notices.at(-1)?.message, "gs-monitor desactivado.")
	} finally {
		cleanup(store)
	}
})

test("a monitor that fails to start degrades to its own line and the other three still start", async () => {
	const store = makeStore()
	try {
		// 1111 ms is `session-state`'s interval: only its timer throws.
		const harness = activate({ store, env: { GS_MONITOR_SESSION_STATE_INTERVAL_MS: "1111" }, failOnMs: 1111 })
		await harness.pi.run("gs-monitor", "on", harness.ctx)

		assert.equal(harness.timers.live().length, 3, "the other three must be running")
		assert.equal(
			harness.ui.lastStatus("session-state"),
			"session-state · no disponible: el temporizador de 1111 ms no arranca",
		)
		assert.equal(harness.ui.lastStatus("subagent-watch"), undefined)
		assert.equal(harness.ui.lastWidget("subagent-watch"), undefined)
		const watchMessages = harness.pi.messages.filter((entry) => entry.message.customType === "gs-monitor.subagent-watch")
		assert.equal(watchMessages.length, 1, "subagent-watch must still be on and delivering hidden context")
		assert.equal(watchMessages[0]?.message.display, false)
		assert.match(
			harness.pi.messages.find((entry) => entry.message.customType === "gs-monitor.pr-monitor")?.message.content ?? "",
			/^\[pr-monitor\]\n\npr-monitor · /,
		)
		assert.equal(
			harness.ui.notices.at(-1)?.message,
			"gs-monitor activado: 3 de 4 monitores; no arrancó session-state (el temporizador de 1111 ms no arranca).",
		)
	} finally {
		cleanup(store)
	}
})

test("any other argument prints the same usage and changes nothing", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "", harness.ctx)
		assert.equal(harness.ui.notices.at(-1)?.message, 'Uso: /gs-monitor on|off — "on" activa el monitor y "off" lo desactiva.')
		assert.equal(harness.ui.notices.at(-1)?.level, "warning")

		await harness.pi.run("gs-monitor", "encendé", harness.ctx)
		assert.equal(
			harness.ui.notices.at(-1)?.message,
			'Argumento desconocido "encendé". Uso: /gs-monitor on|off — "on" activa el monitor y "off" lo desactiva.',
		)
		assert.equal(harness.timers.list.length, 0)
		assert.equal(harness.ui.statuses.length, 0)
	} finally {
		cleanup(store)
	}
})

test("the standalone commands keep working on the same monitor, so there is one code path", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "on", harness.ctx)
		await harness.pi.run("session-monitor", "off", harness.ctx)
		assert.equal(harness.timers.live().length, 3, "the alias stops only its own monitor")
		assert.equal(harness.ui.lastStatus("session-monitor"), undefined)
		assert.equal(harness.ui.lastStatus("pr-monitor"), undefined)
		assert.match(
			harness.pi.messages.find((entry) => entry.message.customType === "gs-monitor.pr-monitor")?.message.content ?? "",
			/^\[pr-monitor\]\n\npr-monitor · /,
		)

		await harness.pi.run("session-monitor", "on", harness.ctx)
		assert.equal(harness.timers.live().length, 4)
		// Turning it on through the alias and through the aggregator is the same timer.
		await harness.pi.run("gs-monitor", "on", harness.ctx)
		assert.equal(harness.timers.live().length, 4)
	} finally {
		cleanup(store)
	}
})

test("a monitor still starts alone through its own command, without the aggregator", async () => {
	const store = makeStore()
	try {
		const pi = makePi()
		const ui = makeUI()
		const timers = makeTimers()
		sessionMonitor(pi.api as never, {
			env: envOf(store),
			exec: prExec(),
			timers: timers.timers,
			now: () => NOW,
			registry: createMonitorRegistry(),
		})
		await pi.run("session-monitor", "on", { cwd: REPO, ui: ui.ui })

		assert.equal(timers.live().length, 1)
		// S21: with no prompt pending and no failure there is nothing to paint.
		assert.equal(ui.lastStatus("session-monitor"), undefined)
		assert.equal(ui.painted("session-monitor").length, 0)
		assert.equal(ui.lastStatus("pr-monitor"), undefined)
	} finally {
		cleanup(store)
	}
})

test("`session_shutdown` stops every monitor and clears every line", async () => {
	const store = makeStore()
	try {
		const harness = activate({ store })
		await harness.pi.run("gs-monitor", "on", harness.ctx)
		await harness.pi.emit("session_shutdown", harness.ctx)

		assert.equal(harness.timers.live().length, 0)
		for (const key of KEYS) assert.equal(harness.ui.lastStatus(key), undefined, `${key} must be cleared`)
	} finally {
		cleanup(store)
	}
})
