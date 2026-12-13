import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	createSessionStateReader,
	formatSessionStateLines,
	scanSessionStates,
	SESSION_STATE_STALL_MS,
} from "../extensions/lib/session-state.ts"

/** Local wall clock, so no assertion depends on the host time zone or the real store. */
const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const ALFA = "--home-dona-Proyectos-alfa--"
const BETA = "--home-dona-Proyectos-beta--"
const REPO = "--home-dona-Proyectos-repo--"

type Entry = Record<string, unknown>

interface Fixture {
	slug: string
	file?: string
	sessionId?: string
	cwd?: string
	/** Age of the last observable change, in ms before NOW. */
	ageMs?: number
	entries?: Entry[]
	/** Written verbatim instead of the generated session. */
	raw?: string
}

interface Store {
	root: string
	write(fixture: Fixture): string
	dir(slug: string): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-session-state-"))
	return {
		root,
		dir(slug) {
			return join(root, slug)
		},
		write(fixture) {
			const folder = join(root, fixture.slug)
			mkdirSync(folder, { recursive: true })
			const path = join(folder, fixture.file ?? "2026-12-11T18-00-00-000Z_s.jsonl")
			const age = fixture.ageMs ?? MIN
			const sessionId = fixture.sessionId ?? "01a27171-2790-7502-854b-9b8397ca976c"
			const header = JSON.stringify({
				type: "session",
				version: 3,
				id: sessionId,
				timestamp: "2026-12-11T18:00:00.000Z",
				cwd: fixture.cwd ?? "/home/dona/Proyectos/alfa",
			})
			const body = fixture.raw ?? [header, ...chainEntries(fixture.entries ?? [])].map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")
			writeFileSync(path, `${body}\n`)
			const date = new Date(NOW - age)
			utimesSync(path, date, date)
			return path
		},
	}
}

/** The store is a tree: every entry points at the previous one through `parentId`. */
function chainEntries(entries: Entry[]): Entry[] {
	let parent: string | undefined
	return entries.map((entry, index) => {
		const id = typeof entry.id === "string" ? entry.id : `e${index + 1}`
		const linked = { ...entry, id, parentId: entry.parentId ?? parent }
		parent = id
		return linked
	})
}

const userMessage = (text: string, id?: string): Entry => ({
	type: "message",
	id,
	timestamp: "2026-12-11T18:00:05.000Z",
	message: { role: "user", content: text },
})

const sessionInfo = (name: string): Entry => ({ type: "session_info", name })

const worktree = (root: string, sessionId: string): Entry => ({
	type: "custom",
	customType: "gentle-pi.session-worktree/v1",
	data: { sessionId, root, evidence: "session:cwd" },
})

const publishedState = (state: Record<string, unknown>): Entry => ({
	type: "custom",
	customType: "gentle-agents.published-state",
	data: { schema: 1, state, aliases: { initialAlias: null, currentAlias: null } },
})

/** An assistant message that carries one tool call. */
const assistantCall = (callId: string, name: string, args: Entry): Entry => ({
	type: "message",
	timestamp: "2026-12-11T18:00:10.000Z",
	message: { role: "assistant", content: [{ type: "toolCall", id: callId, name, arguments: args }] },
})

/** The tool result that closes the call with the same id. */
const toolResult = (callId: string, text = "User selected: 1"): Entry => ({
	type: "message",
	timestamp: "2026-12-11T18:00:20.000Z",
	message: { role: "toolResult", toolCallId: callId, toolName: "ask_user_choice", content: [{ type: "text", text }] },
})

const choice = (question: string, options: string[], values?: string[]): Entry => ({
	question,
	options: options.map((label, index) => ({ label, description: `desc ${index}`, value: values?.[index] ?? `v${index}` })),
})

const questionnaire = (questions: { question: string; options: string[] }[]): Entry => ({
	questions: questions.map((entry, index) => ({
		header: `H${index}`,
		question: entry.question,
		options: entry.options.map((label, optionIndex) => ({ label, description: `desc ${optionIndex}` })),
	})),
})

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

function lines(store: Store, options: { nowMs?: number; thresholdMs?: number } = {}): string[] {
	const scan = { nowMs: options.nowMs ?? NOW, thresholdMs: options.thresholdMs }
	return formatSessionStateLines(scanSessionStates(store.root, scan), scan)
}

test("every project directory is listed with its project, task, minutes and phase", () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, cwd: "/home/dona/Proyectos/alfa", ageMs: 2 * MIN, entries: [userMessage("primera tarea"), sessionInfo("Orquestador alfa")] })
		store.write({
			slug: BETA,
			file: "2026-12-11T18-10-00-000Z_a.jsonl",
			cwd: "/home/dona/Proyectos/beta",
			ageMs: 9 * MIN,
			entries: [userMessage("arreglá el login")],
		})

		assert.deepEqual(lines(store), [
			"session-state · 2 sesiones · pendientes 0 · defectos 0 · detenidas 1",
			"home-dona-Proyectos-beta · arreglá el login · en idle · 9 min sin avance · cwd /home/dona/Proyectos/beta",
			"home-dona-Proyectos-alfa · Orquestador alfa · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa",
		])
		assert.equal(SESSION_STATE_STALL_MS, 5 * MIN)
	} finally {
		cleanup(store)
	}
})

test("two worktrees of one repository are told apart by their own cwd and worktree root", () => {
	const store = makeStore()
	try {
		store.write({
			slug: REPO,
			file: "main.jsonl",
			sessionId: "01a27171-0000-7000-8000-000000000001",
			cwd: "/home/dona/Proyectos/repo",
			ageMs: 8 * MIN,
			entries: [userMessage("trabajo en main"), worktree("/home/dona/Proyectos/repo", "01a27171-0000-7000-8000-000000000001")],
		})
		store.write({
			slug: "--home-dona-Proyectos-repo-worktrees-feature-x--",
			file: "feature.jsonl",
			sessionId: "01a27171-0000-7000-8000-000000000002",
			cwd: "/home/dona/Proyectos/repo-worktrees/feature-x",
			ageMs: 3 * MIN,
			entries: [
				userMessage("trabajo en el worktree"),
				worktree("/home/dona/Proyectos/repo-worktrees/feature-x", "01a27171-0000-7000-8000-000000000002"),
				worktree("/home/dona/Proyectos/repo", "01a27171-0000-7000-8000-000000000002"),
			],
		})

		const report = lines(store, { nowMs: NOW })
		assert.equal(report[0], "session-state · 2 sesiones · pendientes 0 · defectos 0 · detenidas 1")
		assert.equal(
			report[1],
			"home-dona-Proyectos-repo · trabajo en main · en idle · 8 min sin avance · cwd /home/dona/Proyectos/repo",
		)
		// The recorded worktree root differs from the session cwd, so the line carries both and the two sessions
		// cannot be mistaken for one another.
		assert.equal(
			report[2],
			"home-dona-Proyectos-repo-worktrees-feature-x · trabajo en el worktree · avanzando · 3 min sin avance · cwd /home/dona/Proyectos/repo-worktrees/feature-x · worktree /home/dona/Proyectos/repo",
		)
	} finally {
		cleanup(store)
	}
})

test("a pending question carries its text and alternatives, and names the exact orchestrator call", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			sessionId: "01a27171-0000-7000-8000-0000000000aa",
			ageMs: 12 * MIN,
			entries: [userMessage("aplicar el tema"), assistantCall("call_1", "ask_user_choice", choice("¿Aplico el tema ahora?", ["Aplicar", "Solo mostrar", "Cancelar"]))],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 1 · defectos 0 · detenidas 0")
		assert.equal(
			report[1],
			"home-dona-Proyectos-alfa · aplicar el tema · pendiente · 12 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
		assert.equal(
			report[2],
			"⇒ pregunta de 01a27171-0000-7000-8000-0000000000aa (ask_user_choice): ¿Aplico el tema ahora? · alternativas: 1 Aplicar · 2 Solo mostrar · 3 Cancelar",
		)
		assert.match(report[3], /elegí una de esas alternativas, nunca fuera de ellas \(S10\)/)
		assert.match(report[3], /datos irreversibles, seguridad, contratos que otros consumen, concurrencia, entrega o entorno/)
		assert.match(report[3], /presentá las alternativas al humano y esperá \(S11\)/)
		assert.match(report[3], /gs-monitor no responde/)
		assert.match(
			report[3],
			/orchestrator_send_message\(\{recipient_session_id:"01a27171-0000-7000-8000-0000000000aa", message:"…", reason:"…"\}\)$/,
		)
	} finally {
		cleanup(store)
	}
})

test("a questionnaire reports every question with its own alternatives", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			sessionId: "01a27171-0000-7000-8000-0000000000bb",
			ageMs: 7 * MIN,
			entries: [
				assistantCall(
					"call_q",
					"ask_user_question",
					questionnaire([
						{ question: "¿Qué rama?", options: ["feature/x", "main"] },
						{ question: "¿Commiteo?", options: ["Sí", "No"] },
					]),
				),
			],
		})

		const report = lines(store)
		assert.equal(
			report[2],
			"⇒ pregunta de 01a27171-0000-7000-8000-0000000000bb (ask_user_question): ¿Qué rama? · alternativas: 1 feature/x · 2 main | ¿Commiteo? · alternativas: 1 Sí · 2 No",
		)
	} finally {
		cleanup(store)
	}
})

test("a question without concrete alternatives is a session defect, never an answerable item", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			sessionId: "01a27171-0000-7000-8000-0000000000cc",
			ageMs: 9 * MIN,
			entries: [assistantCall("call_open", "ask_user_choice", { question: "¿Qué hago?", options: [{ label: "Solo una", description: "d", value: "one" }] })],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 1 · detenidas 0")
		assert.equal(
			report[1],
			"home-dona-Proyectos-alfa · sin tarea registrada · defecto · 9 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
		assert.equal(
			report[2],
			"⇒ defecto en 01a27171-0000-7000-8000-0000000000cc (ask_user_choice): pregunta sin alternativas · ¿Qué hago? · no se responde: vuelve a pedir la decisión con 2-4 alternativas concretas",
		)
		assert.equal(report.length, 3)
		assert.equal(report.some((line) => line.includes("elegí una de esas")), false)
	} finally {
		cleanup(store)
	}
})

test("an ask with no options at all, or with blank labels, is a defect too", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			sessionId: "01a27171-0000-7000-8000-0000000000dd",
			file: "bare.jsonl",
			ageMs: 9 * MIN,
			entries: [assistantCall("call_bare", "ask_user_choice", { question: "¿Sí o no?" })],
		})
		store.write({
			slug: ALFA,
			sessionId: "01a27171-0000-7000-8000-0000000000de",
			file: "blank.jsonl",
			ageMs: 9 * MIN,
			entries: [assistantCall("call_blank", "ask_user_choice", { question: "¿A o B?", options: [{ label: " ", description: "d", value: "a" }, { label: "", description: "d", value: "b" }] })],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 2 sesiones · pendientes 0 · defectos 2 · detenidas 0")
		assert.equal(report.filter((line) => line.includes("pregunta sin alternativas")).length, 2)
	} finally {
		cleanup(store)
	}
})

test("an answered ask is not pending any more", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			ageMs: 9 * MIN,
			entries: [
				assistantCall("call_done", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"])),
				toolResult("call_done", "User selected: 1. Sí"),
			],
		})
		const report = lines(store)
		assert.deepEqual(report, [
			"session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1",
			"home-dona-Proyectos-alfa · sin tarea registrada · en idle · 9 min sin avance · cwd /home/dona/Proyectos/alfa",
		])
	} finally {
		cleanup(store)
	}
})

test("an ask abandoned on another branch is not pending on the active one", () => {
	const store = makeStore()
	try {
		// e1 → e2 (ask, unanswered) → then the session navigated away: e3 hangs off e1, not off e2.
		store.write({
			slug: ALFA,
			ageMs: 9 * MIN,
			entries: [
				userMessage("empezar", "e1"),
				{ ...assistantCall("call_orphan", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"])), id: "e2" },
				{ ...userMessage("otra rama", "e3"), parentId: "e1" },
			],
		})
		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1")
		assert.equal(report.length, 2)
	} finally {
		cleanup(store)
	}
})

test("an open non-question tool call makes the session stuck, named in the line", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			ageMs: 14 * MIN,
			entries: [assistantCall("call_bash", "bash", { command: "node --test tests/" })],
		})
		const report = lines(store)
		assert.equal(
			report[1],
			"home-dona-Proyectos-alfa · sin tarea registrada · pegado dentro de la llamada «bash» · 14 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
		// A session stuck inside a call is as stopped as a quiet one: both are counted as detenidas.
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1")
	} finally {
		cleanup(store)
	}
})

test("the recorded task prefers the published state, then the session name, then the first user message", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			file: "published.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e1",
			entries: [userMessage("prompt original"), sessionInfo("nombre"), publishedState({ objective: "implementar el watcher" })],
		})
		store.write({
			slug: "--home-dona-Proyectos-beta--",
			file: "named.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e2",
			entries: [userMessage("prompt original"), sessionInfo("Orquestador")],
		})
		store.write({
			slug: "--home-dona-Proyectos-gamma--",
			file: "plain.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e3",
			entries: [userMessage("arreglá el login")],
		})
		store.write({ slug: "--home-dona-Proyectos-delta--", file: "empty.jsonl", sessionId: "01a27171-0000-7000-8000-0000000000e4" })

		const states = scanSessionStates(store.root, { nowMs: NOW }).sessions
		const taskOf = (file: string): string | undefined => states.find((state) => state.file.endsWith(file))?.task
		assert.equal(taskOf("published.jsonl"), "implementar el watcher")
		assert.equal(taskOf("named.jsonl"), "Orquestador")
		assert.equal(taskOf("plain.jsonl"), "arreglá el login")
		assert.equal(taskOf("empty.jsonl"), undefined)
	} finally {
		cleanup(store)
	}
})

test("an unreadable project directory degrades to its own line and the readable ones survive", (t) => {
	if (typeof process.getuid === "function" && process.getuid() === 0) {
		t.skip("permission bits do not stop root")
		return
	}
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 3 * MIN, entries: [userMessage("legible")] })
		const locked = store.dir("--home-dona-Proyectos-locked--")
		mkdirSync(locked, { recursive: true })
		chmodSync(locked, 0o000)

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0 · no disponible 1")
		assert.equal(
			report[1],
			"home-dona-Proyectos-alfa · legible · avanzando · 3 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
		assert.match(report[2], /^session-state · no disponible: --home-dona-Proyectos-locked--: EACCES/)
	} finally {
		try {
			chmodSync(join(store.root, "--home-dona-Proyectos-locked--"), 0o700)
		} catch {
			// Already removed or never created.
		}
		cleanup(store)
	}
})

test("an invalid session file is one line with the cause and drops no other session", () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, file: "good.jsonl", ageMs: 2 * MIN, entries: [userMessage("buena")] })
		store.write({ slug: ALFA, file: "bad.jsonl", raw: '{"type":"session"' })
		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0 · no disponible 1")
		assert.equal(report[1], "home-dona-Proyectos-alfa · buena · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa")
		assert.match(report[2], /^session-state · no disponible: --home-dona-Proyectos-alfa--\/bad\.jsonl: /)
	} finally {
		cleanup(store)
	}
})

test("a file without a session header is a failure, not a session", () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, file: "headless.jsonl", raw: `${JSON.stringify(userMessage("sin cabecera"))}` })
		const report = lines(store)
		assert.equal(report[0], "session-state · sin sesiones en el store · no disponible 1")
		assert.match(report[1], /^session-state · no disponible: .*headless\.jsonl: sin cabecera de sesión$/)
	} finally {
		cleanup(store)
	}
})

test("a missing store raises its cause so the monitor degrades to one line", () => {
	assert.throws(
		() => scanSessionStates(join(tmpdir(), "gs-monitor-session-state-absent"), { nowMs: NOW }),
		(error: Error) => error.message.includes("ENOENT"),
	)
})

test("the threshold moves a session between advancing and idle without changing anything else", () => {
	const store = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 6 * MIN, entries: [userMessage("quieta")] })
		assert.match(lines(store)[1], /· en idle · 6 min sin avance ·/)
		assert.match(lines(store, { thresholdMs: 10 * MIN })[1], /· avanzando · 6 min sin avance ·/)
	} finally {
		cleanup(store)
	}
})

test("scanning and formatting never write to the store", () => {
	const store = makeStore()
	try {
		const path = store.write({ slug: ALFA, ageMs: 20 * MIN, entries: [assistantCall("call_1", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"]))] })
		const before = { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }
		const report = lines(store)
		assert.equal(report.length, 4)
		assert.deepEqual({ text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }, before)
	} finally {
		cleanup(store)
	}
})

test("a reused reader sees an appended entry on the next scan", () => {
	const store = makeStore()
	try {
		const reader = createSessionStateReader()
		const path = store.write({ slug: ALFA, ageMs: 12 * MIN, entries: [userMessage("trabajando")] })
		const first = reader.scan(store.root, { nowMs: NOW })
		assert.equal(first.sessions[0].phase, "idle")
		assert.equal(first.sessions[0].question, undefined)

        const appended = readFileSync(path, "utf8").trimEnd()
		const ask = chainEntries([userMessage("trabajando"), assistantCall("call_late", "ask_user_choice", choice("¿Termino?", ["Sí", "No"]))])
		writeFileSync(path, `${appended}\n${ask.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
		const second = reader.scan(store.root, { nowMs: NOW })
		assert.equal(second.sessions[0].phase, "pending")
		assert.equal(second.sessions[0].question?.items[0].options.length, 2)
	} finally {
		cleanup(store)
	}
})
