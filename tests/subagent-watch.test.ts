import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import subagentWatch from "../extensions/subagent-watch.ts"
import { SUBAGENT_TASKS_DIR_ENV } from "../extensions/lib/subagent-tasks.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const KEY = "subagent-watch"

/** Paths resolve from this file, so the manifest check never depends on the working directory. */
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
	message: { customType?: string; content?: string; display?: boolean }
	options?: unknown
}

/**
 * The stub Pi API. It exposes exactly what `ExtensionAPI` gives an extension for session control:
 * commands, events, the UI and the local message injection. It deliberately carries no subagent tool
 * surface, so an extension that tried to steer or cancel a subagent would throw here instead of passing.
 */
function makePi() {
	const commands = new Map<string, RegisteredCommand>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const used: string[] = []
	const sent: SentMessage[] = []
	const api = {
		registerCommand(name: string, options: RegisteredCommand) {
			used.push(`registerCommand:${name}`)
			commands.set(name, options)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			used.push(`on:${event}`)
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
		used,
		sent,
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

function bodyOf(message: SentMessage["message"]): string[] {
	return String(message.content ?? "").split("\n")
}

function makeContext(ui: FakeUI) {
	return { cwd: "/home/dona/Proyectos/gs-monitor", ui: ui.ui }
}

interface Fixture {
	id: string
	status?: string
	label?: string
	lastStep?: string
	ageMs?: number
	thread?: unknown[]
	sessionPath?: string | null
	toolCalls?: number
}

interface Store {
	root: string
	write(fixture: Fixture): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-subagent-watch-"))
	mkdirSync(root, { recursive: true })
	return {
		root,
		write(fixture) {
			const age = fixture.ageMs ?? MIN
			const path = join(root, `${fixture.id}.json`)
			writeFileSync(
				path,
				JSON.stringify({
					task: {
						id: fixture.id,
						agent: "gentle-ai-worker",
						mode: "background",
						prompt: "irrelevant",
						label: fixture.label ?? `label of ${fixture.id}`,
						cwd: "/home/dona/Proyectos/gs-monitor",
						parentSessionId: "01a27171-2790-7502-854b-9b8397ca976c",
						status: fixture.status ?? "running",
						createdAt: NOW - age,
						startedAt: NOW - age,
						endedAt: null,
						sessionPath: fixture.sessionPath ?? null,
						error: null,
						result: null,
						lastStep: fixture.lastStep ?? "starting",
						lastActivityAt: NOW - age,
						turns: 0,
						toolCalls: fixture.toolCalls ?? 0,
						tokens: 0,
						cost: 0,
					},
					thread: { items: fixture.thread ?? [], dropped: 0, version: 0, limits: { maxItems: 400, maxOutputChars: 16_000 } },
				}),
			)
			const date = new Date(NOW - age)
			utimesSync(path, date, date)
			return path
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

const openTool = { kind: "tool", callId: "call_1", name: "fetch_content", args: {}, output: "", running: true, isError: false }

test("the package manifest lists the entry point, so installing the package loads it", () => {
	interface Manifest {
		pi?: { extensions?: unknown }
	}
	const { pi } = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as Manifest
	const declared: unknown = pi?.extensions
	assert.ok(Array.isArray(declared), "package.json must declare pi.extensions")
	assert.ok(
		declared.includes("./extensions/subagent-watch.ts"),
		`pi.extensions is ${JSON.stringify(declared)}: it does not load ./extensions/subagent-watch.ts`,
	)
	assert.equal(existsSync(new URL("../extensions/subagent-watch.ts", import.meta.url)), true)
})

test("the extension registers one command and no subagent control surface", () => {
	assert.equal(typeof subagentWatch, "function")
	const pi = makePi()
	subagentWatch(pi.api as never, { env: {}, timers: makeTimers().timers, now: () => NOW })
	assert.deepEqual([...pi.commands.keys()], [KEY])
	// Only a command, the workspace registration hook and the shutdown hook: it cannot and does not try to steer or cancel a subagent.
	assert.deepEqual(pi.used, ["on:session_start", `registerCommand:${KEY}`, "on:session_shutdown"])
	assert.deepEqual(pi.sent, [])
})

test("`on` renders the stall report immediately from the task store", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe7vfrc-4-l416", label: "find galleries", ageMs: 12 * MIN, lastStep: "fetch_content", thread: [openTool] })
		store.write({ id: "mxe2q08q-3-vlc9", label: "restyle panel", ageMs: 6 * MIN })
		store.write({ id: "mxe1", label: "advancing", ageMs: MIN })

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: { [SUBAGENT_TASKS_DIR_ENV]: store.root },
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		// S13: nothing is painted in the window; the report arrives as hidden context.
		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		assert.equal(pi.sent.length, 1)
		const message = pi.sent[0]?.message
		assert.equal(message?.customType, "gs-monitor.subagent-watch")
		assert.equal(message?.display, false)
		const lines = bodyOf(message ?? {})
		assert.equal(lines[0], "[subagent-watch]")
		assert.equal(
			lines[2],
			"subagent-watch · 2 subagentes sin avance de 3 en ejecución · sin cancelar: lo decide el orquestador",
		)
		assert.equal(
			lines[3],
			"mxe7vfrc-4-l416 · find galleries · 12 min sin avance · último paso: fetch_content · detenido dentro de la llamada «fetch_content»",
		)
		assert.match(lines[4], /^⇒ mxe7vfrc-4-l416: subagent_send_message\(\{task_id:"mxe7vfrc-4-l416", message:"…", urgent:true\}\)/)
		assert.match(lines[4], /si sigue sin avance 5 min después, subagent_cancel\(\{task_id:"mxe7vfrc-4-l416"\}\)/)
		assert.match(lines[5], /^mxe2q08q-3-vlc9 · restyle panel · 6 min sin avance · último paso: starting/)
		assert.match(lines[6], /^⇒ mxe2q08q-3-vlc9: subagent_send_message/)
		assert.equal(ui.notices.at(-1)?.message, "subagent-watch activado (umbral 5 min, refresco cada 30 s).")
	} finally {
		cleanup(store)
	}
})

test("the refresh interval and the stall threshold are environment overrides in the sessions style", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe2", ageMs: 2 * MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: {
				[SUBAGENT_TASKS_DIR_ENV]: store.root,
				GS_MONITOR_SUBAGENT_INTERVAL_MS: "5000",
				GS_MONITOR_SUBAGENT_STALL_MS: "60000",
			},
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(timers.list[0].ms, 5000)
		assert.equal(timers.list[0].unrefed, true)
		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		const message = pi.sent[0]?.message
		assert.equal(message?.display, false)
		const lines = bodyOf(message ?? {})
		assert.equal(lines[2], "subagent-watch · 1 subagente sin avance de 1 en ejecución · sin cancelar: lo decide el orquestador")
		assert.match(lines[4] ?? "", /si sigue sin avance 1 min después/)
		assert.equal(ui.notices.at(-1)?.message, "subagent-watch activado (umbral 1 min, refresco cada 5 s).")
	} finally {
		cleanup(store)
	}
})

test("the timer picks up a task that crosses the threshold after activation", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe3", ageMs: MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(bodyOf(pi.sent[0]?.message ?? {})[2], "subagent-watch · 1 subagente en ejecución, ninguno supera el umbral de 5 min")

		store.write({ id: "mxe3", ageMs: 9 * MIN, lastStep: "bash", thread: [{ ...openTool, name: "bash" }] })
		await timers.tick()

		assert.equal(pi.sent.length, 2)
		const latest = pi.sent.at(-1)?.message
		assert.equal(latest?.display, false)
		const lines = bodyOf(latest ?? {})
		assert.equal(lines[2], "subagent-watch · 1 subagente sin avance de 1 en ejecución · sin cancelar: lo decide el orquestador")
		assert.match(lines[3] ?? "", /^mxe3 · .* 9 min sin avance · último paso: bash · detenido dentro de la llamada «bash»$/)
	} finally {
		cleanup(store)
	}
})

test("`off` clears both lines and leaves no live timer", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe4", ageMs: 9 * MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await pi.run(KEY, "off", makeContext(ui))

		assert.equal(timers.live().length, 0)
		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		assert.equal(pi.sent.length, 1)
		assert.equal(ui.notices.at(-1)?.message, "subagent-watch desactivado.")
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
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })

		await pi.run(KEY, "", makeContext(ui))
		assert.equal(ui.statuses.length, 0)
		assert.equal(pi.sent.length, 0)
		assert.equal(timers.list.length, 0)
		assert.equal(ui.notices.at(-1)?.message, 'Uso: /subagent-watch on|off — "on" activa el monitor y "off" lo desactiva.')
		assert.equal(ui.notices.at(-1)?.level, "warning")

		await pi.run(KEY, "maybe", makeContext(ui))
		assert.equal(
			ui.notices.at(-1)?.message,
			'Argumento desconocido "maybe". Uso: /subagent-watch on|off — "on" activa el monitor y "off" lo desactiva.',
		)
		assert.equal(ui.statuses.length, 0)
		assert.equal(pi.sent.length, 0)
	} finally {
		cleanup(store)
	}
})

test("a missing store degrades to one line with its cause and recovers on the next refresh", async () => {
	const store = makeStore()
	try {
		const root = join(store.root, "absent")
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		const degraded = pi.sent[0]?.message
		assert.equal(degraded?.display, false)
		assert.equal(
			bodyOf(degraded ?? {})[2],
			`subagent-watch · no disponible: ENOENT: no such file or directory, scandir '${root}'`,
		)
		assert.equal(timers.live().length, 1, "the monitor stays active after a degraded refresh")

		mkdirSync(root, { recursive: true })
		store.write({ id: "mxe5", ageMs: 9 * MIN, thread: [{ ...openTool, name: "bash" }] })
		// The recovery write has to land in the watched directory, not the store root.
		const moved = join(root, "mxe5.json")
		writeFileSync(moved, readFileSync(join(store.root, "mxe5.json")))
		const date = new Date(NOW - 9 * MIN)
		utimesSync(moved, date, date)
		await timers.tick()

		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(pi.sent.length, 2)
		assert.equal(pi.sent.at(-1)?.message.display, false)
		assert.equal(
			bodyOf(pi.sent.at(-1)?.message ?? {})[2],
			"subagent-watch · 1 subagente sin avance de 1 en ejecución · sin cancelar: lo decide el orquestador",
		)
	} finally {
		cleanup(store)
	}
})

test("an invalid task file degrades to one line that names the file", async () => {
	const store = makeStore()
	try {
		writeFileSync(join(store.root, "broken.json"), '{"task": ')
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		const message = pi.sent.at(-1)?.message
		assert.equal(message?.display, false)
		assert.match(bodyOf(message ?? {})[2] ?? "", /^subagent-watch · no disponible: broken\.json: /)
		assert.equal(timers.live().length, 1)
	} finally {
		cleanup(store)
	}
})

test("`session_shutdown` stops the timer and clears the lines", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe6", ageMs: 9 * MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await pi.emit("session_shutdown", makeContext(ui))

		assert.equal(timers.live().length, 0)
		assert.equal(ui.lastStatus(KEY), undefined)
		assert.equal(ui.lastWidget(KEY), undefined)
		assert.equal(pi.sent.length, 1)
	} finally {
		cleanup(store)
	}
})

test("a full watch cycle leaves the task store byte for byte and timestamp for timestamp unchanged", async () => {
	const store = makeStore()
	try {
		const path = store.write({ id: "mxe7", ageMs: 20 * MIN, thread: [openTool] })
		const before = { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, { env: { [SUBAGENT_TASKS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await timers.tick()
		await timers.tick()

		assert.deepEqual({ text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }, before)
		assert.equal(ui.lastWidget(KEY), undefined)
		const latest = pi.sent.at(-1)?.message
		assert.equal(latest?.display, false)
		assert.match(latest?.content ?? "", /20 min sin avance/)
	} finally {
		cleanup(store)
	}
})

function makePresence() {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-presence-"))
	return {
		root,
		write(options: { sessionHash: string; heartbeat: number; tasks?: { id: string; status?: string }[] }) {
			const tasks = options.tasks ?? []
			const base = `${options.sessionHash}.incarnation`
			writeFileSync(
				join(root, `${base}.header.json`),
				JSON.stringify({
					schema: 1,
					sessionHash: options.sessionHash,
					incarnation: "incarnation",
					label: "Orquestador",
					heartbeat: options.heartbeat,
					generation: 1,
					counts: {
						running: tasks.filter((task) => (task.status ?? "running") === "running").length,
						queued: 0,
						waiting: 0,
						finished: 0,
					},
					digest: "digest",
					unavailable: null,
				}),
			)
			writeFileSync(
				join(root, `${base}.activity.json`),
				JSON.stringify({
					schema: 1,
					sessionHash: options.sessionHash,
					incarnation: "incarnation",
					generation: 1,
					activity: {
						tasks: tasks.map((task) => ({
							summary: {
								id: task.id,
								agent: "gentle-ai-worker",
								label: `label of ${task.id}`,
								status: task.status ?? "running",
								model: "m",
								createdAt: NOW,
								startedAt: NOW,
								endedAt: null,
								lastActivityAt: NOW,
							},
							thread: { version: 0, dropped: 0, items: [] },
						})),
					},
				}),
			)
		},
	}
}

test("ghost running tasks absent from live presence are not announced, only live tracked tasks", async () => {
	const store = makeStore()
	const presence = makePresence()
	try {
		store.write({ id: "mxmppk81-e-ptzh", label: "ghost old task", ageMs: 30 * MIN, status: "running" })
		store.write({ id: "mxxtllcc-1-gw0q", label: "live worker", ageMs: 8 * MIN, status: "running" })
		presence.write({ sessionHash: "abc", heartbeat: NOW - 1000, tasks: [{ id: "mxxtllcc-1-gw0q" }] })

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: { [SUBAGENT_TASKS_DIR_ENV]: store.root, GS_MONITOR_PRESENCE_DIR: presence.root },
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(pi.sent.length, 1)
		const content = String(pi.sent[0]?.message.content ?? "")
		assert.match(content, /1 subagente sin avance de 1 en ejecución/)
		assert.match(content, /mxxtllcc-1-gw0q/)
		assert.equal(content.includes("mxmppk81-e-ptzh"), false, "a ghost task must never be announced")
	} finally {
		cleanup(store)
		rmSync(presence.root, { recursive: true, force: true })
	}
})

test("a stale presence heartbeat does not keep a dead task alive", async () => {
	const store = makeStore()
	const presence = makePresence()
	try {
		store.write({ id: "mxv5938l-1-nhnd", label: "ghost from dead parent", ageMs: 30 * MIN, status: "running" })
		presence.write({ sessionHash: "old", heartbeat: NOW - 30 * MIN, tasks: [{ id: "mxv5938l-1-nhnd" }] })

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: { [SUBAGENT_TASKS_DIR_ENV]: store.root, GS_MONITOR_PRESENCE_DIR: presence.root },
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(pi.sent.length, 1)
		assert.match(String(pi.sent[0]?.message.content ?? ""), /sin subagentes en ejecución/)
	} finally {
		cleanup(store)
		rmSync(presence.root, { recursive: true, force: true })
	}
})

test("an unchanged report is not announced again when only the minutes advance", async () => {
	const store = makeStore()
	try {
		store.write({ id: "mxidle", label: "idle worker", ageMs: 6 * MIN, status: "running" })
		let nowMs = NOW
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		subagentWatch(pi.api as never, {
			env: { [SUBAGENT_TASKS_DIR_ENV]: store.root },
			timers: timers.timers,
			now: () => nowMs,
		})
		await pi.run(KEY, "on", makeContext(ui))
		assert.equal(pi.sent.length, 1)

		nowMs += MIN
		await timers.tick()
		assert.equal(pi.sent.length, 1, "a report whose only change is the minutes must not repeat")
	} finally {
		cleanup(store)
	}
})
