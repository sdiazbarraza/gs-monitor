import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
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
	timeoutMs?: number
}

function execOf(calls: ExecCall[], snapshot: string): Exec {
	return async (command, args, options): Promise<ExecResult> => {
		calls.push({ command, args: [...args], timeoutMs: options.timeoutMs })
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
			const results: unknown[] = []
			for (const handler of handlers.get(event) ?? []) results.push(await handler({ reason: "quit" }, ctx))
			return results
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

function makeExecutable(dir: string, name = "herdr"): string {
	const file = join(dir, name)
	writeFileSync(file, "#!/bin/sh\nexit 0\n")
	chmodSync(file, 0o755)
	return file
}

function registerWorkspace(storeRoot: string, workspace: string, sessionId: string, cwd: string): void {
	const directory = join(storeRoot, ".gs-monitor", "workspaces", workspace, "sessions")
	mkdirSync(directory, { recursive: true })
	writeFileSync(join(directory, `${sessionId}.json`), `${JSON.stringify({ sessionId, cwd, workspace })}\n`)
}

function latestJsonLine(file: string): Record<string, unknown> {
	const lines = readFileSync(file, "utf8").trim().split("\n")
	return (JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>)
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
		const binary = makeExecutable(dir)
		const calls: ExecCall[] = []
		const result = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3", HERDR_BIN_PATH: binary },
			exec: execOf(calls, payload),
			cwd: "/home/dona/Proyectos/alfa",
		})
		assert.equal(result.status, "ok")
		assert.deepEqual(calls, [{ command: binary, args: ["api", "snapshot"], timeoutMs: 5000 }])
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
		const binary = makeExecutable(dir)
		const failing: Exec = async () => ({ status: 1, stdout: "", stderr: "connection refused\nsecond line" })
		const failed = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: binary },
			exec: failing,
			cwd: "/tmp",
		})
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
		registerWorkspace(store.root, "w3", CHILD_ID, "/home/dona/Proyectos/alfa")
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-state-"))
		try {
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const binary = makeExecutable(dir)
			const calls: ExecCall[] = []
			const payload = snapshotOf([
				pane({ pane_id: "w3:p1", workspace_id: "w3", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa" }),
				pane({ pane_id: "w9:p1", workspace_id: "w9", cwd: "/home/dona/Proyectos/beta", terminal_title: "π - Polar - beta" }),
			])
			const ui = makeUI()
			const timers = makeTimers()
			const pi = makePi()
			sessionState(pi.api as never, {
				env: { GS_MONITOR_SESSIONS_DIR: store.root, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3", HERDR_BIN_PATH: binary },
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
		const escapedMissingPath = missingPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
		assert.match(
			sent,
			new RegExp(
				`^session-state · no disponible: socket de herdr: ${escapedMissingPath}: ENOENT: no such file or directory, stat '${escapedMissingPath}'$`,
				"m",
			),
			"the degraded line names the socket path and its whole cause on its own line",
		)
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
		registerWorkspace(store.root, "w3", CHILD_ID, "/home/dona/Proyectos/alfa")
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-mon-"))
		try {
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const binary = makeExecutable(dir)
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
				env: { GS_MONITOR_SESSIONS_DIR: store.root, HERDR_SOCKET_PATH: socket, HERDR_WORKSPACE_ID: "w3", HERDR_BIN_PATH: binary },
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

test("socket ok keeps the workspace store filter so a pane never joins a store session of another workspace", async () => {
	const store = makeStore()
	const outside = "01a27171-0000-7000-8000-0000000000dd"
	const insideOther = "01a27171-0000-7000-8000-0000000000ee"
	try {
		const assistantText = "texto del workspace ajeno"
		store.write({
			slug: ALFA,
			sessionId: outside,
			cwd: "/home/dona/Proyectos/alfa",
			persona: "dona",
			ageMs: 10 * MIN,
			entries: [
				pendingChoice("call-ajeno"),
				{ type: "message", message: { role: "user", content: "trabajo ajeno" } },
				{ type: "message", message: { role: "assistant", content: [{ type: "text", text: assistantText }] } },
			],
		})
		store.write({ slug: BETA, sessionId: insideOther, cwd: "/home/dona/Proyectos/beta", persona: "polar" })
		registerWorkspace(store.root, "w9", outside, "/home/dona/Proyectos/alfa")
		registerWorkspace(store.root, "w3", insideOther, "/home/dona/Proyectos/beta")
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-scope-"))
		try {
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const binary = makeExecutable(dir)
			const calls: ExecCall[] = []
			const payload = snapshotOf([
				pane({ pane_id: "w3:p1", workspace_id: "w3", agent_status: "working", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Orquestador - alfa" }),
				pane({ pane_id: "w3:p2", tab_id: "w3:t2", workspace_id: "w3", agent_status: "idle", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa" }),
			])
			const ui = makeUI()
			const timers = makeTimers()
			const pi = makePi()
			sessionMonitor(pi.api as never, {
				env: {
					GS_MONITOR_SESSIONS_DIR: store.root,
					HERDR_SOCKET_PATH: socket,
					HERDR_WORKSPACE_ID: "w3",
					HERDR_BIN_PATH: binary,
				},
				exec: execOf(calls, payload),
				timers: timers.timers,
				now: () => NOW,
				sleep: async () => {},
			})
			const ctx = makeContext(ui, "01a27171-0000-7000-8000-0000000000aa", "/home/dona/Proyectos/alfa")
			await pi.run("session-monitor", "on", ctx)
			const noticesDir = join(store.root, ".gs-monitor", "workspaces", "w3", "notices")
			assert.equal(existsSync(join(noticesDir, `${outside}.jsonl`)), false, "the out-of-workspace store session is not joined or noticed")
			const paneNotice = join(noticesDir, "herdr_w3_p2.jsonl")
			assert.equal(existsSync(paneNotice), true, "the pane is reported under its own herdr:<pane_id> session id")
			const recordText = readFileSync(paneNotice, "utf8")
			const record = latestJsonLine(paneNotice)
			assert.equal(record.sessionId, "herdr:w3:p2")
			assert.equal(record.persona, "dona")
			assert.equal(record.question, undefined, "no pending question is borrowed from another workspace")
			assert.equal(record.replyText, undefined, "no last assistant text is borrowed from another workspace")
			assert.equal(recordText.includes(assistantText), false)
			assert.equal(recordText.includes("¿Aplico el cambio?"), false)
			await pi.emit("session_shutdown", ctx)
		} finally {
			rmSync(dir, { recursive: true, force: true })
		}
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("herdr socket parsers reject malformed envelopes and the reader degrades to unavailable with its cause", async () => {
	const { parseHerdrPaneList, parseHerdrSnapshot, readHerdrSessions } = await import("../extensions/lib/herdr-socket.ts")
	assert.throws(() => parseHerdrSnapshot('{"result":{}}'), Error)
	assert.throws(() => parseHerdrSnapshot('{"error":"boom"}'), Error)
	assert.throws(() => parseHerdrSnapshot("[]"), Error)
	assert.throws(() => parseHerdrSnapshot('{"result":42}'), Error)
	assert.throws(() => parseHerdrSnapshot('{"result":{"snapshot":{}}}'), Error)
	assert.throws(() => parseHerdrPaneList('{"result":{}}'), Error)
	assert.throws(() => parseHerdrPaneList('{"result":{"panes":"no"}}'), Error)
	assert.throws(() => parseHerdrPaneList('{"error":"boom"}'), Error)
	assert.equal(parseHerdrSnapshot(snapshotOf([])).length, 0, "an empty panes array stays valid")
	assert.equal(parseHerdrPaneList('{"id":"cli:pane:list","result":{"panes":[]}}').length, 0)

	const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-bad-"))
	try {
		const socket = join(dir, "herdr.sock")
		writeFileSync(socket, "")
		const binary = makeExecutable(dir)
		for (const stdout of ['{"result":{}}', '{"error":"boom"}']) {
			const calls: ExecCall[] = []
			const malformed = await readHerdrSessions({
				env: { HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: binary },
				exec: execOf(calls, stdout),
				cwd: "/tmp",
			})
			assert.equal(malformed.status, "unavailable", `malformed snapshot ${stdout} must not report ok`)
			assert.equal(malformed.status === "unavailable" ? malformed.socketPath : "", socket)
			const cause = malformed.status === "unavailable" ? malformed.cause : ""
			assert.match(cause, new RegExp(socket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
			assert.equal(calls.length, 1)
		}
		const okCalls: ExecCall[] = []
		const empty = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: binary },
			exec: execOf(okCalls, snapshotOf([])),
			cwd: "/tmp",
		})
		assert.equal(empty.status, "ok")
		assert.equal(empty.status === "ok" ? empty.panes.length : -1, 0)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("turn-end herdr reads use the bounded 1500 ms wait and its env override, degrading to no disponible while notices deliver", async () => {
	const ORCH_ID = "01a27171-0000-7000-8000-0000000000f1"
	const CHILD_TURN_ID = "01a27171-0000-7000-8000-0000000000f2"
	const checkTurnEnd = async (extraEnv: Record<string, string>, expectedTimeoutMs: number): Promise<void> => {
		const store = makeStore()
		const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-turn-"))
		try {
			store.write({ slug: ALFA, sessionId: ORCH_ID, cwd: "/home/dona/Proyectos/alfa", persona: "orquestador", ageMs: 10 * MIN })
			store.write({
				slug: ALFA,
				sessionId: CHILD_TURN_ID,
				cwd: "/home/dona/Proyectos/alfa",
				persona: "dona",
				ageMs: 10 * MIN,
				entries: [pendingChoice("call-turn")],
			})
			registerWorkspace(store.root, "w3", ORCH_ID, "/home/dona/Proyectos/alfa")
			registerWorkspace(store.root, "w3", CHILD_TURN_ID, "/home/dona/Proyectos/alfa")
			const socket = join(dir, "herdr.sock")
			writeFileSync(socket, "")
			const binary = makeExecutable(dir)
			const calls: ExecCall[] = []
			const timedOutExec: Exec = async (command, args, options): Promise<ExecResult> => {
				calls.push({ command, args: [...args], timeoutMs: options.timeoutMs })
				if (args[0] === "api" && args[1] === "snapshot") {
					return { status: null, stdout: "", stderr: "", error: { message: "timeout", timedOut: true } }
				}
				return { status: 1, stdout: "", stderr: `sin respuesta de ${command}` }
			}
			const ui = makeUI()
			const pi = makePi()
			sessionMonitor(pi.api as never, {
				env: {
					GS_MONITOR_SESSIONS_DIR: store.root,
					HERDR_SOCKET_PATH: socket,
					HERDR_WORKSPACE_ID: "w3",
					HERDR_BIN_PATH: binary,
					...extraEnv,
				},
				exec: timedOutExec,
				timers: makeTimers().timers,
				now: () => NOW,
				sleep: async () => {},
			})
			const ctx = makeContext(ui, ORCH_ID, "/home/dona/Proyectos/alfa")
			await pi.run("session-monitor", "on", ctx)
			calls.length = 0
			ui.notices.length = 0
			const results = await pi.emit("turn_end", ctx)
			const snapshotCalls = calls.filter((call) => call.args[0] === "api" && call.args[1] === "snapshot")
			assert.ok(snapshotCalls.length >= 1, "the turn-end path reads the herdr snapshot")
			assert.equal(snapshotCalls.at(-1)?.timeoutMs, expectedTimeoutMs)
			const degraded = ui.notices.find((entry) => entry.message.includes("no disponible"))
			assert.ok(degraded, "a timed-out snapshot degrades to a no disponible line")
			assert.match(
				degraded.message,
				new RegExp(
					`^session-monitor · no disponible: socket de herdr: ${socket.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: herdr api snapshot agotó el tiempo \\(${expectedTimeoutMs} ms\\)$`,
					"m",
				),
			)
			const entries = (results[0] as { entries?: { customType?: string }[] } | undefined)?.entries ?? []
			assert.equal(
				entries.some((entry) => entry.customType === "gs-monitor.notice"),
				true,
				"pending notices are still delivered while herdr times out",
			)
			await pi.emit("session_shutdown", ctx)
		} finally {
			rmSync(dir, { recursive: true, force: true })
			rmSync(store.root, { recursive: true, force: true })
		}
	}
	await checkTurnEnd({}, 1500)
	await checkTurnEnd({ GS_MONITOR_HERDR_TURN_END_TIMEOUT_MS: "2345" }, 2345)
	const socketModule = await import("../extensions/lib/herdr-socket.ts")
	assert.equal(socketModule.HERDR_TURN_END_TIMEOUT_ENV, "GS_MONITOR_HERDR_TURN_END_TIMEOUT_MS")
	assert.equal(socketModule.HERDR_TURN_END_TIMEOUT_MS, 1_500)
})

test("herdr pane-to-store join is deterministic across snapshot order and assigns same-persona panes newest first", async () => {
	const { scanSessionStates, sessionStatesFromHerdr } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const store = makeStore()
	const older = "01a27171-0000-7000-8000-000000000021"
	const newer = "01a27171-0000-7000-8000-000000000022"
	try {
		store.write({ slug: ALFA, sessionId: older, cwd: "/home/dona/Proyectos/alfa", persona: "dona", ageMs: 2 * MIN })
		store.write({ slug: ALFA, sessionId: newer, cwd: "/home/dona/Proyectos/alfa", persona: "dona", ageMs: 2 * MIN })
		const storeSessions = scanSessionStates(store.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		const p1 = pane({ pane_id: "w3:p1", workspace_id: "w3", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa" })
		const p2 = pane({ pane_id: "w3:p2", workspace_id: "w3", cwd: "/home/dona/Proyectos/alfa", foreground_cwd: "/home/dona/Proyectos/alfa", terminal_title: "π - Dona - alfa" })
		const assignmentOf = (order: Record<string, unknown>[]): Record<string, string | undefined> => {
			const states = sessionStatesFromHerdr({
				panes: order,
				storeSessions,
				activity: createHerdrActivityTracker(),
				nowMs: NOW,
				thresholdMs: 5 * MIN,
			})
			const mapped: Record<string, string | undefined> = {}
			for (const state of states) mapped[String(state.paneId)] = state.sessionId
			return mapped
		}
		const firstOrder = assignmentOf([p1, p2])
		assert.equal(firstOrder["w3:p1"], newer, "the lower pane_id claims the newest store session first")
		assert.equal(firstOrder["w3:p2"], older, "the next pane claims the next unused store session")
		assert.deepEqual(assignmentOf([p2, p1]), firstOrder, "swapping the snapshot order changes nothing")
		assert.deepEqual(assignmentOf([p1, p2]), firstOrder, "the assignment is identical across refreshes")
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("a persona-less pane joins a lone store candidate at its cwd and stays unmatched with two candidates", async () => {
	const { scanSessionStates, sessionStatesFromHerdr } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const alone = makeStore()
	const ambiguous = makeStore()
	const loneId = "01a27171-0000-7000-8000-000000000031"
	const oneId = "01a27171-0000-7000-8000-000000000032"
	const twoId = "01a27171-0000-7000-8000-000000000033"
	try {
		alone.write({ slug: ALFA, sessionId: loneId, cwd: "/home/dona/Proyectos/alfa", persona: "dona", ageMs: 2 * MIN })
		const loneStores = scanSessionStates(alone.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		const lonePane = pane({
			pane_id: "w3:p1",
			workspace_id: "w3",
			cwd: "/home/dona/Proyectos/alfa",
			foreground_cwd: "/home/dona/Proyectos/alfa",
			terminal_title: "π - alfa",
		})
		const lone = sessionStatesFromHerdr({
			panes: [lonePane],
			storeSessions: loneStores,
			activity: createHerdrActivityTracker(),
			nowMs: NOW,
			thresholdMs: 5 * MIN,
		})[0]
		assert.equal(lone?.sessionId, loneId)
		assert.equal(lone?.persona, "dona")

		ambiguous.write({ slug: ALFA, sessionId: oneId, cwd: "/home/dona/Proyectos/alfa", persona: "dona", ageMs: 2 * MIN })
		ambiguous.write({ slug: ALFA, sessionId: twoId, cwd: "/home/dona/Proyectos/alfa", persona: "polar", ageMs: 2 * MIN })
		const ambiguousStores = scanSessionStates(ambiguous.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		const ambiguousPane = pane({
			pane_id: "w3:p2",
			workspace_id: "w3",
			cwd: "/home/dona/Proyectos/alfa",
			foreground_cwd: "/home/dona/Proyectos/alfa",
			terminal_title: "π - alfa",
		})
		const unmatched = sessionStatesFromHerdr({
			panes: [ambiguousPane],
			storeSessions: ambiguousStores,
			activity: createHerdrActivityTracker(),
			nowMs: NOW,
			thresholdMs: 5 * MIN,
		})[0]
		assert.equal(unmatched?.sessionId, "herdr:w3:p2")
		assert.equal(unmatched?.persona, "sin persona")
		assert.equal(unmatched?.lastAssistant, undefined)
		assert.equal(unmatched?.question, undefined)
		assert.equal(unmatched?.defect, undefined)
	} finally {
		rmSync(alone.root, { recursive: true, force: true })
		rmSync(ambiguous.root, { recursive: true, force: true })
	}
})

test("herdr socket reader validates HERDR_BIN_PATH and the herdr binary on PATH before executing", async () => {
	const { readHerdrSessions } = await import("../extensions/lib/herdr-socket.ts")
	const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-bin-"))
	try {
		const socket = join(dir, "herdr.sock")
		writeFileSync(socket, "")
		const payload = snapshotOf([pane()])
		const missingBin = join(dir, "no-existe-herdr")
		const missingCalls: ExecCall[] = []
		const missing = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: missingBin },
			exec: execOf(missingCalls, payload),
			cwd: "/tmp",
		})
		assert.equal(missing.status, "unavailable")
		assert.match(missing.status === "unavailable" ? missing.cause : "", new RegExp(missingBin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
		assert.equal(missingCalls.length, 0, "an unresolvable HERDR_BIN_PATH never calls exec")

		const emptyPathCalls: ExecCall[] = []
		const emptyPath = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, PATH: "" },
			exec: execOf(emptyPathCalls, payload),
			cwd: "/tmp",
		})
		assert.equal(emptyPath.status, "unavailable")
		const cause = emptyPath.status === "unavailable" ? emptyPath.cause : ""
		assert.match(cause, /herdr/)
		assert.match(cause, /PATH/)
		assert.equal(emptyPathCalls.length, 0, "no herdr binary on PATH means exec is never called")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("herdr socket reader resolves a bare HERDR_BIN_PATH and an unset binary through PATH", async () => {
	const { readHerdrSessions } = await import("../extensions/lib/herdr-socket.ts")
	const dir = mkdtempSync(join(tmpdir(), "gs-monitor-herdr-path-"))
	try {
		const socket = join(dir, "herdr.sock")
		writeFileSync(socket, "")
		const binary = makeExecutable(dir)
		const payload = snapshotOf([pane()])

		for (const herdrBinPath of ["herdr", undefined]) {
			const calls: ExecCall[] = []
			const env: Record<string, string> = { HERDR_SOCKET_PATH: socket, PATH: dir }
			if (herdrBinPath !== undefined) env.HERDR_BIN_PATH = herdrBinPath
			const result = await readHerdrSessions({ env, exec: execOf(calls, payload), cwd: "/tmp" })
			const label = herdrBinPath ?? "unset"
			assert.equal(result.status, "ok", `HERDR_BIN_PATH=${label} uses herdr from PATH`)
			assert.equal(calls.length, 1)
			assert.equal(calls[0]?.command, binary, `HERDR_BIN_PATH=${label} execs the resolved absolute path`)
		}

		const bareCalls: ExecCall[] = []
		const bareMissing = await readHerdrSessions({
			env: { HERDR_SOCKET_PATH: socket, HERDR_BIN_PATH: "herdr", PATH: "" },
			exec: execOf(bareCalls, payload),
			cwd: "/tmp",
		})
		assert.equal(bareMissing.status, "unavailable")
		const cause = bareMissing.status === "unavailable" ? bareMissing.cause : ""
		assert.match(cause, /herdr/)
		assert.match(cause, /PATH/)
		assert.equal(bareCalls.length, 0, "a bare HERDR_BIN_PATH with empty PATH never calls exec")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test("herdr activity tracker holds the store fallback and jumps to refresh time only when revision or state_change_seq changes", async () => {
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const tracker = createHerdrActivityTracker()
	const base = { pane_id: "w3:p1", revision: 2, state_change_seq: 10 }
	assert.equal(tracker.observe(base as never, 1_000, 5_000), 1_000, "the first observe takes the store fallback")
	assert.equal(tracker.observe({ ...base } as never, 1_000, 6_000), 1_000, "an unchanged signature holds the activity")
	assert.equal(tracker.observe({ ...base, revision: 3 } as never, 1_000, 7_000), 7_000, "a changed revision jumps to nowMs")
	assert.equal(tracker.observe({ ...base, revision: 3 } as never, 1_000, 8_000), 7_000, "the new activity is held afterwards")
	assert.equal(
		tracker.observe({ ...base, revision: 3, state_change_seq: 11 } as never, 1_000, 9_000),
		9_000,
		"a changed state_change_seq jumps to nowMs",
	)
})

test("a blocked herdr pane without a store session derives waiting and reports esperando input", async () => {
	const { sessionStatesFromHerdr, formatSessionStateLines } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const state = sessionStatesFromHerdr({
		panes: [
			pane({
				pane_id: "w3:p1",
				workspace_id: "w3",
				agent_status: "blocked",
				cwd: "/home/dona/Proyectos/alfa",
				foreground_cwd: "/home/dona/Proyectos/alfa",
				terminal_title: "π - Dona - alfa",
			}),
		],
		storeSessions: [],
		activity: createHerdrActivityTracker(),
		nowMs: NOW,
		thresholdMs: 5 * MIN,
	})[0]
	assert.equal(state?.sessionId, "herdr:w3:p1")
	assert.equal(state?.phase, "waiting", "agent_status blocked is herdr's waiting-for-input state")
	const lines = formatSessionStateLines({ sessions: state === undefined ? [] : [state], failures: [] })
	const line = lines.find((entry) => entry.startsWith("persona ")) ?? ""
	assert.match(line, /esperando input/)
})

test("a blocked pane joined to a store session keeps the pending question text and alternatives from the store", async () => {
	const { scanSessionStates, sessionStatesFromHerdr } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const store = makeStore()
	const sessionId = "01a27171-0000-7000-8000-000000000051"
	try {
		store.write({
			slug: ALFA,
			sessionId,
			cwd: "/home/dona/Proyectos/alfa",
			persona: "dona",
			entries: [pendingChoice("call-blocked")],
		})
		const storeSessions = scanSessionStates(store.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		const state = sessionStatesFromHerdr({
			panes: [
				pane({
					pane_id: "w3:p1",
					workspace_id: "w3",
					agent_status: "blocked",
					cwd: "/home/dona/Proyectos/alfa",
					foreground_cwd: "/home/dona/Proyectos/alfa",
					terminal_title: "π - Dona - alfa",
				}),
			],
			storeSessions,
			activity: createHerdrActivityTracker(),
			nowMs: NOW,
			thresholdMs: 5 * MIN,
		})[0]
		assert.equal(state?.sessionId, sessionId)
		assert.equal(state?.phase, "pending", "a matched store pending question keeps priority over agent_status blocked")
		assert.equal(state?.question?.items[0]?.text, "¿Aplico el cambio?")
		assert.deepEqual(
			state?.question?.items[0]?.options.map((option) => option.label),
			["Aplicar", "Cancelar"],
			"the alternatives come from the store question, not from the socket field",
		)
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("blocked agent_status wins over a matched store session that would read advancing or idle", async () => {
	const { scanSessionStates, sessionStatesFromHerdr } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const store = makeStore()
	const freshId = "01a27171-0000-7000-8000-000000000061"
	const idleId = "01a27171-0000-7000-8000-000000000062"
	try {
		store.write({ slug: ALFA, sessionId: freshId, cwd: "/home/dona/Proyectos/alfa", persona: "dona", ageMs: MIN })
		store.write({ slug: BETA, sessionId: idleId, cwd: "/home/dona/Proyectos/beta", persona: "polar", ageMs: 10 * MIN })
		const storeSessions = scanSessionStates(store.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		assert.equal(storeSessions.find((session) => session.sessionId === freshId)?.phase, "advancing")
		assert.equal(storeSessions.find((session) => session.sessionId === idleId)?.phase, "idle")
		const states = sessionStatesFromHerdr({
			panes: [
				pane({
					pane_id: "w3:p1",
					workspace_id: "w3",
					agent_status: "blocked",
					cwd: "/home/dona/Proyectos/alfa",
					foreground_cwd: "/home/dona/Proyectos/alfa",
					terminal_title: "π - Dona - alfa",
				}),
				pane({
					pane_id: "w3:p2",
					tab_id: "w3:t2",
					workspace_id: "w3",
					agent_status: "blocked",
					cwd: "/home/dona/Proyectos/beta",
					foreground_cwd: "/home/dona/Proyectos/beta",
					terminal_title: "π - Polar - beta",
				}),
			],
			storeSessions,
			activity: createHerdrActivityTracker(),
			nowMs: NOW,
			thresholdMs: 5 * MIN,
		})
		assert.equal(states.find((state) => state.sessionId === freshId)?.phase, "waiting", "blocked overrides the fresh store advancing heuristic")
		assert.equal(states.find((state) => state.sessionId === idleId)?.phase, "waiting", "blocked overrides the quiescent store idle heuristic")
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})

test("a matched store open tool with an unknown or absent socket status stalls past the threshold", async () => {
	const { scanSessionStates, sessionStatesFromHerdr } = await import("../extensions/lib/session-state.ts")
	const { createHerdrActivityTracker } = await import("../extensions/lib/herdr-socket.ts")
	const store = makeStore()
	const sessionId = "01a27171-0000-7000-8000-000000000041"
	try {
		store.write({
			slug: ALFA,
			sessionId,
			cwd: "/home/dona/Proyectos/alfa",
			persona: "dona",
			ageMs: 10 * MIN,
			entries: [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: "call-open", name: "bash", arguments: { command: "sleep 1" } }],
					},
				},
			],
		})
		const storeSessions = scanSessionStates(store.root, { nowMs: NOW, thresholdMs: 5 * MIN }).sessions
		for (const status of ["unknown", undefined]) {
			const state = sessionStatesFromHerdr({
				panes: [
					pane({
						pane_id: "w3:p1",
						workspace_id: "w3",
						agent_status: status,
						cwd: "/home/dona/Proyectos/alfa",
						foreground_cwd: "/home/dona/Proyectos/alfa",
						terminal_title: "π - Dona - alfa",
					}),
				],
				storeSessions,
				activity: createHerdrActivityTracker(),
				nowMs: NOW,
				thresholdMs: 5 * MIN,
			})[0]
			assert.equal(state?.sessionId, sessionId)
			assert.equal(state?.openTool, "bash")
			assert.equal(state?.phase, "stalled", `status ${String(status)} with open tool past threshold stalls`)
		}
	} finally {
		rmSync(store.root, { recursive: true, force: true })
	}
})
