import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sessionState from "../extensions/session-state.ts"
import sessionMonitor from "../extensions/session-monitor.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"
import type { MonitorTimers } from "../extensions/lib/monitor.ts"

const NOW = new Date(2026, 11, 12, 15, 0, 0).getTime()
const MIN = 60_000
const ALFA = "--home-dona-Proyectos-alfa--"
const BETA = "--home-dona-Proyectos-beta--"
const CHILD_ID = "01a27171-0000-7000-8000-0000000000bb"

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

interface ExecCall {
	command: string
	args: string[]
}

function execOf(calls: ExecCall[], snapshot: string): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args] })
		if (args[0] === "api" && args[1] === "snapshot") {
			return { status: 0, stdout: snapshot, stderr: "" }
		}
		return { status: 1, stdout: "", stderr: `sin respuesta de ${command} en ${options.cwd}` }
	}
}

function snapshotOf(panes: Record<string, unknown>[], agents: Record<string, unknown>[] = []): string {
	return JSON.stringify({ id: "cli:api:snapshot", result: { snapshot: { agents, panes } } })
}

function pane(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		agent: "gentle-shell",
		agent_status: "working",
		cwd: "/home/dona/Proyectos/alfa",
		focused: false,
		foreground_cwd: "/home/dona/Proyectos/alfa",
		pane_id: "w3:p1",
		revision: 2,
		tab_id: "w3:t1",
		terminal_id: "term_1",
		terminal_title: "π - Dona - alfa",
		terminal_title_stripped: "π - Dona - alfa",
		workspace_id: "w3",
		...overrides,
	}
}

function makeTimers() {
	const handles: { fn: () => void; ms: number; cleared: boolean; unref(): void }[] = []
	const timers: MonitorTimers = {
		setInterval(fn: () => void, ms: number) {
			const handle = { fn, ms, cleared: false, unref() {} }
			handles.push(handle)
			return handle as never
		},
		clearInterval(handle: unknown) {
			const found = handles.find((entry) => entry === handle)
			if (found !== undefined) found.cleared = true
		},
	}
	return { timers, handles }
}

interface FakeUI {
	ui: {
		notify(message: string, level?: string): void
		setStatus(key: string, text: string | undefined): void
		setWidget(key: string, lines: string[] | undefined): void
	}
	notices: { message: string; level?: string }[]
	statuses: (string | undefined)[]
}

function makeUI(): FakeUI {
	const notices: FakeUI["notices"] = []
	const statuses: (string | undefined)[] = []
	return {
		ui: {
			notify(message, level) {
				notices.push({ message, level })
			},
			setStatus(_key, text) {
				statuses.push(text)
			},
			setWidget() {},
		},
		notices,
		statuses,
	}
}

interface SentMessage {
	message: { customType?: string; content?: unknown; display?: boolean }
	options?: unknown
}

function makePi() {
	const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>()
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>()
	const sent: SentMessage[] = []
	const api = {
		registerCommand(name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) {
			commands.set(name, options)
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = handlers.get(event) ?? []
			list.push(handler)
			handlers.set(event, list)
		},
		sendMessage(message: SentMessage["message"], options?: unknown) {
			sent.push({ message, options })
		},
		registerTool() {},
	}
	return {
		api,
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

interface Store {
	root: string
	write(options: {
		slug: string
		sessionId: string
		cwd: string
		persona: string
		ageMs?: number
		entries?: unknown[]
	}): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-socket-"))
	return {
		root,
		write(options) {
			const folder = join(root, options.slug)
			mkdirSync(folder, { recursive: true })
			const file = join(folder, `${options.slug}_${options.sessionId}.jsonl`)
			const header = {
				type: "session",
				version: 3,
				id: options.sessionId,
				timestamp: "2026-12-12T14:00:00.000Z",
				cwd: options.cwd,
			}
			let parent: string | undefined
			const source = [
				...(options.entries ?? []),
				{ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: options.persona } },
			]
			const entries = source.map((entry, index) => {
				const id = `e${index + 1}`
				const linked = { ...(entry as Record<string, unknown>), id, parentId: parent }
				parent = id
				return JSON.stringify(linked)
			})
			writeFileSync(file, [JSON.stringify(header), ...entries].join("\n") + "\n")
			const date = new Date(NOW - (options.ageMs ?? MIN))
			utimesSync(file, date, date)
			return file
		},
	}
}

function makeContext(ui: FakeUI, sessionId: string, cwd: string) {
	return {
		cwd,
		ui: ui.ui,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => cwd,
			getSessionDir: () => undefined,
			getSessionFile: () => undefined,
		},
	}
}

function pendingChoice(callId: string): unknown {
	return {
		type: "message",
		message: {
			role: "assistant",
			content: [
				{
					type: "toolCall",
					id: callId,
					name: "ask_user_choice",
					arguments: {
						question: "¿Aplico el cambio?",
						options: [
							{ label: "Aplicar", description: "d", value: "apply" },
							{ label: "Cancelar", description: "d", value: "cancel" },
						],
					},
				},
			],
		},
	}
}

test("herdr socket reader parses snapshot agents and panes with every field per pane", async () => {
	const { parseHerdrSnapshot, readHerdrSessions } = await import("../extensions/lib/herdr-socket.ts")
	const payload = JSON.stringify({
		id: "cli:api:snapshot",
		result: {
			snapshot: {
				agents: [
					{
						agent: "gentle-shell",
						agent_status: "working",
						cwd: "/home/dona/Proyectos/alfa",
						foreground_cwd: "/home/dona/Proyectos/alfa-worktrees/issue-52",
						pane_id: "w3:p1",
						revision: 7,
						state_change_seq: 756,
						tab_id: "w3:t1",
						terminal_title: "π - Dona - alfa",
						workspace_id: "w3",
					},
				],
				panes: [
					{
						agent: "gentle-shell",
						agent_status: "idle",
						cwd: "/home/dona/Proyectos/alfa",
						foreground_cwd: "/home/dona/Proyectos/alfa-worktrees/issue-52",
						pane_id: "w3:p1",
						revision: 9,
						tab_id: "w3:t1",
						terminal_title: "π - Dona - alfa",
						workspace_id: "w3",
					},
					{ pane_id: "w3:p2", agent_status: "done", workspace_id: "w3", tab_id: "w3:t2" },
				],
			},
		},
	})
	const merged = parseHerdrSnapshot(payload)
	assert.equal(merged.length, 2)
	assert.deepEqual(merged[0], {
		pane_id: "w3:p1",
		tab_id: "w3:t1",
		workspace_id: "w3",
		agent: "gentle-shell",
		agent_status: "working",
		cwd: "/home/dona/Proyectos/alfa",
		foreground_cwd: "/home/dona/Proyectos/alfa-worktrees/issue-52",
		terminal_title: "π - Dona - alfa",
		revision: 7,
		state_change_seq: 756,
	})
	assert.equal(merged[1].pane_id, "w3:p2")
	assert.equal(merged[1].state_change_seq, undefined)

	// `herdr pane list` carries the panes array directly under result.
	const paneList = JSON.stringify({ id: "cli:pane:list", result: { panes: [pane({ pane_id: "w9:p1", workspace_id: "w9" })] } })
	const { parseHerdrPaneList } = await import("../extensions/lib/herdr-socket.ts")
	assert.equal(parseHerdrPaneList(paneList)[0].pane_id, "w9:p1")

	const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-sock-"))
	try {
		const socket = join(dir, "herdr.sock")
		writeFileSync(socket, "")
		const calls: ExecCall[] = []
		const result = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3", HERDR_BIN_PATH: "/opt/herdr" },
			exec: execOf(calls, payload),
			cwd: "/home/dona/Proyectos/alfa",
		})
		assert.equal(result.status, "ok")
		assert.deepEqual(calls, [{ command: "/opt/herdr", args: ["api", "snapshot"] }])
		assert.deepEqual(
			result.status === "ok" ? result.panes.map((entry) => entry.pane_id) : [],
			["w3:p1", "w3:p2"],
			"the workspace scope keeps only the panes of HERDR_WORKSPACE_ID",
		)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("herdr socket reader is outside herdr without the socket env and unavailable when missing or failing", async () => {
	const { readHerdrSessions } = await import("../extensions/lib/herdr-socket.ts")
	const calls: ExecCall[] = []
	const payload = snapshotOf([pane()])

	const outside = await readHerdrSessions({ env: { HERDR_WORKSPACE_ID: "w3" }, exec: execOf(calls, payload), cwd: "/tmp" })
	assert.deepEqual(outside, { status: "outside" })
	assert.equal(calls.length, 0, "outside herdr it never calls herdr")

	const missingPath = join(tmpdir(), `gs-monitor-no-existe-${process.pid}.sock`)
	const missing = await readHerdrSessions({
		env: { HERDR_SOCKET_PATH: missingPath },
		exec: execOf(calls, payload),
		cwd: "/tmp",
	})
	assert.equal(missing.status, "unavailable")
	assert.match(missing.status === "unavailable" ? missing.cause : "", new RegExp(missingPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
	assert.equal(calls.length, 0, "a missing socket is reported without running herdr")

	const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-fail-"))
	try {
		const socket = join(dir, "herdr.sock")
		writeFileSync(socket, "")
		const failing: Exec = async () => ({ status: 1, stdout: "", stderr: "connection refused\nsecond line" })
		const failed = await readHerdrSessions({ env: { HERDR_SOCKET_PATH: socket }, exec: failing, cwd: "/tmp" })
		assert.equal(failed.status, "unavailable")
		assert.match(failed.status === "unavailable" ? failed.cause : "", /connection refused/)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("session-state lists live sessions from the herdr socket and keeps the store for its questions", async () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			sessionId: CHILD_ID,
			cwd: "/home/dona/Proyectos/alfa",
			persona: "dona",
			entries: [pendingChoice("call-1")],
		})
		store.write({ slug: BETA, sessionId: "01a27171-0000-7000-8000-0000000000cc", cwd: "/home/dona/Proyectos/beta", persona: "polar" })
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-state-"))
		try {
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const calls: ExecCall[] = []
			const payload = snapshotOf([
				pane({ pane_id: "w3:p1", workspace_id: "w3", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa" }),
				pane({ pane_id: "w9:p1", workspace_id: "w9", cwd: "/home/dona/Proyectos/beta", terminal_title: "π - Polar - beta" }),
			])
			const ui = makeUI()
			const timers = makeTimers()
			const pi = makePi()
			sessionState(pi.api as never, {
				env: { GS_MONITOR_SESSIONS_DIR: store.root, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3" },
				exec: execOf(calls, payload),
				timers: timers.timers,
				now: () => NOW,
			})
			await pi.run("session-state", "on", makeContext(ui, CHILD_ID, "/home/dona/Proyectos/alfa"))
			const sent = String(pi.sent.at(-1)?.message.content ?? "")
			assert.match(sent, /persona dona/)
			assert.match(sent, /alfa/)
			assert.doesNotMatch(sent, /polar/)
			assert.match(sent, /pendiente/, "the pending question still comes from the Gentle Shell store")
			assert.match(sent, /¿Aplico el cambio\?/)
			assert.equal(calls.filter((call) => call.args[0] === "api").length >= 1, true)
			await pi.emit("session_shutdown", makeContext(ui, CHILD_ID, "/home/dona/Proyectos/alfa"))
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("session-state degrades to a no disponible line with the cause when the herdr socket is missing", async () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, sessionId: CHILD_ID, cwd: "/home/dona/Proyectos/alfa", persona: "ada" })
		const missingPath = join(tmpdir(), `gs-monitor-no-socket-${process.pid}.sock`)
		const ui = makeUI()
		const pi = makePi()
		sessionState(pi.api as never, {
			env: { GS_MONITOR_SESSIONS_DIR: store.root, HERDR_SOCKET_PATH: missingPath },
			timers: makeTimers().timers,
			now: () => NOW,
		})
		await pi.run("session-state", "on", makeContext(ui, CHILD_ID, "/home/dona/Proyectos/alfa"))
		const sent = String(pi.sent.at(-1)?.message.content ?? "")
		assert.match(sent, /session-state · no disponible: socket de herdr: .*no such file or directory|ENOENT/)
		assert.match(sent, /persona ada/, "the store scan keeps reporting while the socket degrades")
		await pi.emit("session_shutdown", makeContext(ui, CHILD_ID, "/home/dona/Proyectos/alfa"))
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("session-monitor reads the herdr socket and still uses the store for the last assistant text and notices", async () => {
	const store = makeStore()
	try {
		const assistantText = "Listo, el arreglo quedó verificado."
		store.write({
			slug: ALFA,
			sessionId: CHILD_ID,
			cwd: "/home/dona/Proyectos/alfa",
			persona: "dona",
			ageMs: 10 * MIN,
			entries: [
				{ type: "message", message: { role: "user", content: "arregla el bug" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: assistantText }] } },
			],
		})
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-mon-"))
		try {
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const calls: ExecCall[] = []
			const payload = snapshotOf([
				pane({ pane_id: "w3:p1", workspace_id: "w3", agent_status: "working", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Orquestador - alfa" }),
				pane({ pane_id: "w3:p2", tab_id: "w3:t2", workspace_id: "w3", agent_status: "idle", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa", revision: 3, state_change_seq: 42 }),
				pane({ pane_id: "w9:p1", workspace_id: "w9", agent_status: "working", cwd: "/home/dona/Proyectos/beta", terminal_title: "π - Polar - beta" }),
			])
			const ui = makeUI()
			const timers = makeTimers()
			const pi = makePi()
			sessionMonitor(pi.api as never, {
				env: { GS_MONITOR_SESSIONS_DIR: store.root, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3" },
				exec: execOf(calls, payload),
				timers: timers.timers,
				now: () => NOW,
				sleep: async () => {},
			})
			const ctx = makeContext(ui, "01a27171-0000-7000-8000-0000000000aa", "/home/dona/Proyectos/alfa")
			await pi.run("session-monitor", "on", ctx)
			const noticeFile = join(store.root, ".gs-monitor", "workspaces", "w3", "notices", `${CHILD_ID}.jsonl`)
			const text = readFileSync(noticeFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
			const latest = text.at(-1) ?? {}
			assert.equal(latest.sessionId, CHILD_ID, "the pane was joined to its store session by cwd")
			assert.equal(latest.persona, "dona", "persona comes from terminal_title")
			assert.match(String(latest.replyText ?? ""), new RegExp(assistantText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
			assert.equal(
				text.some((entry) => JSON.stringify(entry).includes("Polar")),
				false,
				"panes outside HERDR_WORKSPACE_ID are not listed",
			)
			await pi.emit("session_shutdown", ctx)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})
