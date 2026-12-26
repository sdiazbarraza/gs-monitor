import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionState from "../extensions/session-state.ts"
import { SESSION_SCAN_CACHE_TTL_MS, SESSIONS_DIR_ENV } from "../extensions/lib/sessions.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const KEY = "session-state"
const MESSAGE_TYPE = "gs-monitor.session-state"
const HEADER = "[session-state]"
/** Resolved from this file, so the manifest check never depends on the working directory. */
const PACKAGE_JSON = new URL("../package.json", import.meta.url)
const ALFA = "--home-dona-Proyectos-alfa--"
const BETA = "--home-dona-Proyectos-beta--"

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
	message: { customType?: string; content?: string; display?: boolean; details?: unknown }
	options?: unknown
}

/** The stub Pi API: commands, events, the UI and the local hidden-context injection. It has no tool surface. */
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

function bodyOf(message: SentMessage["message"] | undefined): string[] {
	return String(message?.content ?? "").split("\n")
}

/** A context that points at one project folder; the monitor must never scope itself to it. */
function makeContext(ui: FakeUI) {
	return {
		cwd: "/home/dona/Proyectos/alfa",
		ui: ui.ui,
		sessionManager: {
			getCwd: () => "/home/dona/Proyectos/alfa",
			getSessionDir: () => `/home/dona/.gentle-shell/agent/sessions/${ALFA}`,
		},
	}
}

interface Fixture {
	slug: string
	file?: string
	sessionId?: string
	cwd?: string
	ageMs?: number
	entries?: unknown[]
	/** Persona entry of the `pi-session-personas-gs` package appended last; `null` is the clearing entry. */
	persona?: string | null
}

interface Store {
	root: string
	write(fixture: Fixture): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-session-state-ext-"))
	return {
		root,
		write(fixture) {
			const folder = join(root, fixture.slug)
			mkdirSync(folder, { recursive: true })
			const path = join(folder, fixture.file ?? `${fixture.slug}.jsonl`)
			const age = fixture.ageMs ?? MIN
			const header = {
				type: "session",
				version: 3,
				id: fixture.sessionId ?? "01a27171-2790-7502-854b-9b8397ca976c",
				timestamp: "2026-12-11T18:00:00.000Z",
				cwd: fixture.cwd ?? "/home/dona/Proyectos/alfa",
			}
			let parent: string | undefined
			const source = [...(fixture.entries ?? [])]
			if (fixture.persona !== undefined) source.push({ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: fixture.persona } })
			const entries = source.map((entry, index) => {
				const id = `e${index + 1}`
				const linked = { ...(entry as Record<string, unknown>), id, parentId: parent }
				parent = id
				return JSON.stringify(linked)
			})
			writeFileSync(path, [JSON.stringify(header), ...entries].join("\n") + "\n")
			const date = new Date(NOW - age)
			utimesSync(path, date, date)
			return path
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

const userMessage = (text: string): unknown => ({ type: "message", message: { role: "user", content: text } })

const pendingChoice = (callId: string): unknown => ({
	type: "message",
	message: {
		role: "assistant",
		content: [
			{
				type: "toolCall",
				id: callId,
				name: "ask_user_choice",
				arguments: { question: "¿Aplico el cambio?", options: [{ label: "Aplicar", description: "d", value: "apply" }, { label: "Cancelar", description: "d", value: "cancel" }] },
			},
		],
	},
})

test("the package manifest lists the entry point, so installing the package loads it", () => {
	const manifest = JSON.parse(readFileSync(PACKAGE_JSON, "utf8")) as { pi?: { extensions?: unknown } }
	const declared: unknown = manifest.pi?.extensions
	assert.ok(Array.isArray(declared), "package.json must declare pi.extensions")
	assert.ok(declared.includes("./extensions/session-state.ts"), `pi.extensions is ${JSON.stringify(declared)}`)
	assert.equal(existsSync(new URL("../extensions/session-state.ts", import.meta.url)), true)
})

test("the extension registers one command and no tool surface", () => {
	assert.equal(typeof sessionState, "function")
	const pi = makePi()
	sessionState(pi.api as never, { env: {}, timers: makeTimers().timers, now: () => NOW })
	assert.deepEqual([...pi.commands.keys()], [KEY])
	assert.deepEqual(pi.used, ["on:session_start", `registerCommand:${KEY}`, "on:session_shutdown"])
})

test("`on` delivers every session of every project as hidden context, ignoring the current project folder and painting nothing", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, cwd: "/home/dona/Proyectos/alfa", ageMs: 2 * MIN, persona: "ada", entries: [userMessage("tarea alfa")] })
		store.write({ slug: BETA, cwd: "/home/dona/Proyectos/beta", ageMs: 9 * MIN, persona: "bob", entries: [userMessage("tarea beta")] })

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))

		// Nothing is painted in the window: no status line, no widget, and no report lines anywhere in the UI.
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const sent = pi.sent.at(-1)?.message
		assert.equal(sent?.customType, MESSAGE_TYPE)
		assert.equal(sent?.display, false)
		assert.equal(bodyOf(sent)[0], HEADER)
		const lines = bodyOf(sent).slice(2)
		assert.equal(lines[0], "session-state · 2 sesiones · pendientes 0 · defectos 0 · detenidas 1")
		assert.equal(lines.length, 3)
		assert.match(lines[1], /^persona bob · home-dona-Proyectos-beta · tarea beta · en idle · 9 min sin avance · cwd \/home\/dona\/Proyectos\/beta$/)
		assert.match(lines[2], /^persona ada · home-dona-Proyectos-alfa · tarea alfa · avanzando · 2 min sin avance · cwd \/home\/dona\/Proyectos\/alfa$/)
		assert.equal(ui.notices.at(-1)?.message, "session-state activado (umbral 5 min, refresco cada 30 s).")
	} finally {
		cleanup(store)
	}
})

test("the interval and the stall threshold come from the environment, in the monitors' style", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 2 * MIN, persona: "ada", entries: [userMessage("quieta")] })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: {
				[SESSIONS_DIR_ENV]: store.root,
				GS_MONITOR_SESSION_STATE_INTERVAL_MS: "5000",
				GS_MONITOR_SESSION_STATE_STALL_MS: "60000",
			},
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(timers.list[0].ms, 5000)
		assert.equal(timers.list[0].unrefed, true)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const plain = pi.sent.at(-1)?.message
		assert.equal(plain?.display, false)
		assert.equal(bodyOf(plain)[2], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1")
		assert.match(bodyOf(plain)[3] ?? "", /· en idle · 2 min sin avance ·/)
		assert.equal(ui.notices.at(-1)?.message, "session-state activado (umbral 1 min, refresco cada 5 s).")
	} finally {
		cleanup(store)
	}
})

test("the timer surfaces a question that appears after activation, with its alternatives", async () => {
	const store = makeStore()
	try {
		const path = store.write({ slug: ALFA, sessionId: "01a27171-0000-7000-8000-0000000000aa", ageMs: MIN, entries: [userMessage("aplicar")], persona: "ada" })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		let nowMs = NOW
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => nowMs })
		await pi.run(KEY, "on", makeContext(ui))
		assert.equal(bodyOf(pi.sent.at(-1)?.message)[2], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0")

		writeFileSync(path, `${readFileSync(path, "utf8").trimEnd()}\n${JSON.stringify({ ...(pendingChoice("call_1") as Record<string, unknown>), id: "e9", parentId: "e2" })}\n`)
		const date = new Date(NOW - 8 * MIN)
		utimesSync(path, date, date)
		nowMs += SESSION_SCAN_CACHE_TTL_MS
		await timers.tick()

		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const updated = pi.sent.at(-1)?.message
		assert.equal(updated?.display, false)
		assert.equal(bodyOf(updated)[2], "session-state · 1 sesión · pendientes 1 · defectos 0 · detenidas 0")
		assert.match(bodyOf(updated)[3] ?? "", /· pendiente · 8 min sin avance ·/)
		assert.match(bodyOf(updated)[4] ?? "", /^⇒ pregunta de 01a27171-0000-7000-8000-0000000000aa \(ask_user_choice\): ¿Aplico el cambio\? · alternativas: 1 Aplicar · 2 Cancelar$/)
	} finally {
		cleanup(store)
	}
})

test("the session scan cache reuses the scan inside GS_MONITOR_SESSION_SCAN_TTL_MS and refreshes after it", async () => {
	const store = makeStore()
	try {
		const path = store.write({ slug: ALFA, sessionId: "01a27171-0000-7000-8000-0000000000ac", ageMs: MIN, entries: [userMessage("aplicar")], persona: "ada" })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		let nowMs = NOW
		sessionState(pi.api as never, {
			env: { [SESSIONS_DIR_ENV]: store.root, GS_MONITOR_SESSION_SCAN_TTL_MS: "1234" },
			timers: timers.timers,
			now: () => nowMs,
		})
		await pi.run(KEY, "on", makeContext(ui))
		assert.equal(pi.sent.length, 1)

		writeFileSync(path, `${readFileSync(path, "utf8").trimEnd()}\n${JSON.stringify({ ...(pendingChoice("call_1") as Record<string, unknown>), id: "e9", parentId: "e2" })}\n`)
		const date = new Date(NOW - 8 * MIN)
		utimesSync(path, date, date)
		nowMs += 1233
		await timers.tick()
		assert.equal(pi.sent.length, 1, "inside the configured TTL the previous scan is reused")
		assert.equal(bodyOf(pi.sent.at(-1)?.message)[2], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0")

		nowMs += 1
		await timers.tick()
		assert.equal(pi.sent.length, 2)
		assert.equal(bodyOf(pi.sent.at(-1)?.message)[2], "session-state · 1 sesión · pendientes 1 · defectos 0 · detenidas 0")
	} finally {
		cleanup(store)
	}
})

test("`off` leaves no live timer and nothing painted in the window", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 9 * MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await pi.run(KEY, "off", makeContext(ui))

		assert.equal(timers.live().length, 0)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		assert.equal(ui.notices.at(-1)?.message, "session-state desactivado.")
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
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })

		await pi.run(KEY, "", makeContext(ui))
		assert.equal(ui.statuses.length, 0)
		assert.equal(pi.sent.length, 0)
		assert.equal(timers.list.length, 0)
		assert.equal(ui.notices.at(-1)?.message, 'Uso: /session-state on|off — "on" activa el monitor y "off" lo desactiva.')
		assert.equal(ui.notices.at(-1)?.level, "warning")

		await pi.run(KEY, "tal vez", makeContext(ui))
		assert.equal(
			ui.notices.at(-1)?.message,
			'Argumento desconocido "tal vez". Uso: /session-state on|off — "on" activa el monitor y "off" lo desactiva.',
		)
		assert.equal(ui.statuses.length, 0)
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
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const degraded = pi.sent.at(-1)?.message
		assert.equal(degraded?.display, false)
		assert.equal(bodyOf(degraded)[2], `session-state · no disponible: ENOENT: no such file or directory, scandir '${root}'`)
		assert.equal(timers.live().length, 1, "the monitor stays active after a degraded refresh")

		mkdirSync(join(root, ALFA), { recursive: true })
		const path = join(root, ALFA, "s.jsonl")
		writeFileSync(
			path,
			`${JSON.stringify({ type: "session", version: 3, id: "01a27171-0000-7000-8000-0000000000ff", timestamp: "2026-12-11T18:00:00.000Z", cwd: "/home/dona/Proyectos/alfa" })}\n${JSON.stringify({ ...(userMessage("recuperada") as Record<string, unknown>), id: "e1", parentId: null })}\n${JSON.stringify({ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: "ada" }, id: "e2", parentId: "e1" })}\n`,
		)
		const date = new Date(NOW - 9 * MIN)
		utimesSync(path, date, date)
		await timers.tick()

		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const recovered = pi.sent.at(-1)?.message
		assert.equal(recovered?.display, false)
		assert.equal(bodyOf(recovered)[2], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1")
		assert.match(bodyOf(recovered)[3] ?? "", /recuperada/)
	} finally {
		cleanup(store)
	}
})

test("`session_shutdown` stops the timer and paints nothing", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 9 * MIN })
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await pi.emit("session_shutdown", makeContext(ui))

		assert.equal(timers.live().length, 0)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
	} finally {
		cleanup(store)
	}
})

test("a full watch cycle leaves every session file byte for byte unchanged", async () => {
	const store = makeStore()
	try {
		const path = store.write({ slug: ALFA, ageMs: 20 * MIN, persona: "ada", entries: [userMessage("quieta"), pendingChoice("call_1")] })
		const before = { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))
		await timers.tick()
		await timers.tick()

		assert.deepEqual({ text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }, before)
		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		assert.equal(pi.sent.length, 1, "an unchanged report is not delivered again")
		assert.equal(bodyOf(pi.sent.at(-1)?.message)[2], "session-state · 1 sesión · pendientes 1 · defectos 0 · detenidas 0")
	} finally {
		cleanup(store)
	}
})

test("a store with no persona session delivers one neutral hidden line and paints nothing", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 3 * MIN, entries: [userMessage("sin persona")] })
		store.write({ slug: BETA, ageMs: 9 * MIN, entries: [pendingChoice("call_sin_persona")] })

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, { env: { [SESSIONS_DIR_ENV]: store.root }, timers: timers.timers, now: () => NOW })
		await pi.run(KEY, "on", makeContext(ui))

		assert.equal(ui.statuses.length, 0)
		assert.equal(ui.widgets.length, 0)
		const message = pi.sent.at(-1)?.message
		assert.equal(message?.display, false)
		assert.equal(
			bodyOf(message)[2],
			"session-state · sin sesiones con persona · ninguna sesión del store tiene la entrada pi-session-personas-gs.persona",
		)
		assert.equal(bodyOf(message).length, 3)
	} finally {
		cleanup(store)
	}
})

test("only sessions with a fresh live presence heartbeat are reported", async () => {
	const store = makeStore()
	const presenceRoot = mkdtempSync(join(tmpdir(), "gs-monitor-presence-"))
	const { createHash } = await import("node:crypto")
	const hashOf = (id: string): string => createHash("sha256").update(id).digest("hex")
	const writePresence = (sessionId: string, heartbeat: number): void => {
		const hash = hashOf(sessionId)
		const base = `${hash}.incarnation`
		writeFileSync(
			join(presenceRoot, `${base}.header.json`),
			JSON.stringify({ schema: 1, sessionHash: hash, incarnation: "incarnation", label: "Orquestador", heartbeat, generation: 1, counts: { running: 0, queued: 0, waiting: 0, finished: 0 }, digest: "d", unavailable: null }),
		)
		writeFileSync(
			join(presenceRoot, `${base}.activity.json`),
			JSON.stringify({ schema: 1, sessionHash: hash, incarnation: "incarnation", generation: 1, activity: { tasks: [] } }),
		)
	}
	try {
		const liveId = "01a27171-0000-7000-8000-0000000000a1"
		const staleId = "01a27171-0000-7000-8000-0000000000a2"
		store.write({ slug: ALFA, cwd: "/home/dona/Proyectos/alfa", sessionId: liveId, ageMs: 2 * MIN, persona: "ada", entries: [userMessage("sesión viva")] })
		store.write({ slug: BETA, cwd: "/home/dona/Proyectos/beta", sessionId: staleId, ageMs: 30 * MIN, persona: "bob", entries: [userMessage("sesión muerta")] })
		writePresence(liveId, NOW - 1000)
		writePresence(staleId, NOW - 30 * MIN)

		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: { [SESSIONS_DIR_ENV]: store.root, GS_MONITOR_PRESENCE_DIR: presenceRoot },
			timers: timers.timers,
			now: () => NOW,
		})
		await pi.run(KEY, "on", makeContext(ui))

		const sent = pi.sent.at(-1)?.message
		const lines = bodyOf(sent).slice(2)
		assert.equal(lines[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0")
		assert.equal(lines.length, 2)
		assert.match(lines[1] ?? "", /sesión viva/)
		assert.equal(lines.some((line) => line.includes("sesión muerta")), false)
	} finally {
		cleanup(store)
		rmSync(presenceRoot, { recursive: true, force: true })
	}
})

test("an unchanged state is not delivered again when only the minutes advance", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, sessionId: "01a27171-0000-7000-8000-0000000000b1", ageMs: 2 * MIN, persona: "ada", entries: [userMessage("quieta")] })
		let nowMs = NOW
		const ui = makeUI()
		const timers = makeTimers()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: { [SESSIONS_DIR_ENV]: store.root },
			timers: timers.timers,
			now: () => nowMs,
		})
		await pi.run(KEY, "on", makeContext(ui))
		assert.equal(pi.sent.length, 1)

		nowMs += MIN
		await timers.tick()
		assert.equal(pi.sent.length, 1, "minutes alone must not repeat the dump")

		nowMs += 4 * MIN
		await timers.tick()
		assert.equal(pi.sent.length, 2, "a real phase change is still delivered")
	} finally {
		cleanup(store)
	}
})
