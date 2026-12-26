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
/** The one neutral line a store without persona sessions reports. */
const NEUTRAL =
	"session-state · sin sesiones con persona · ninguna sesión del store tiene la entrada pi-session-personas-gs.persona"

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
	/** Persona entry of the `pi-session-personas-gs` package appended last; `null` is the clearing entry. */
	persona?: string | null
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
			const entries = [...(fixture.entries ?? [])]
			if (fixture.persona !== undefined) entries.push(personaEntry(fixture.persona))
			const body = fixture.raw ?? [header, ...chainEntries(entries)].map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")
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

/** The custom entry the persona package appends: `{ id }` chooses, `{ id: null }` clears. */
const personaEntry = (id: string | null): Entry => ({
	type: "custom",
	customType: "pi-session-personas-gs.persona",
	data: { id },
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
		store.write({ slug: ALFA, cwd: "/home/dona/Proyectos/alfa", ageMs: 2 * MIN, persona: "ada", entries: [userMessage("primera tarea"), sessionInfo("Orquestador alfa")] })
		store.write({
			slug: BETA,
			file: "2026-12-11T18-10-00-000Z_a.jsonl",
			cwd: "/home/dona/Proyectos/beta",
			ageMs: 9 * MIN,
			persona: "bob",
			entries: [userMessage("arreglá el login")],
		})

		assert.deepEqual(lines(store), [
			"session-state · 2 sesiones · pendientes 0 · defectos 0 · detenidas 1",
			"persona bob · home-dona-Proyectos-beta · arreglá el login · en idle · 9 min sin avance · cwd /home/dona/Proyectos/beta",
			"persona ada · home-dona-Proyectos-alfa · Orquestador alfa · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa",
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
			persona: "ada",
			entries: [userMessage("trabajo en main"), worktree("/home/dona/Proyectos/repo", "01a27171-0000-7000-8000-000000000001")],
		})
		store.write({
			slug: "--home-dona-Proyectos-repo-worktrees-feature-x--",
			file: "feature.jsonl",
			sessionId: "01a27171-0000-7000-8000-000000000002",
			cwd: "/home/dona/Proyectos/repo-worktrees/feature-x",
			ageMs: 3 * MIN,
			persona: "bob",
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
			"persona ada · home-dona-Proyectos-repo · trabajo en main · en idle · 8 min sin avance · cwd /home/dona/Proyectos/repo",
		)
		// The recorded worktree root differs from the session cwd, so the line carries both and the two sessions
		// cannot be mistaken for one another.
		assert.equal(
			report[2],
			"persona bob · home-dona-Proyectos-repo-worktrees-feature-x · trabajo en el worktree · avanzando · 3 min sin avance · cwd /home/dona/Proyectos/repo-worktrees/feature-x · worktree /home/dona/Proyectos/repo",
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
			persona: "ada",
			entries: [userMessage("aplicar el tema"), assistantCall("call_1", "ask_user_choice", choice("¿Aplico el tema ahora?", ["Aplicar", "Solo mostrar", "Cancelar"]))],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 1 · defectos 0 · detenidas 0")
		assert.equal(
			report[1],
			"persona ada · home-dona-Proyectos-alfa · aplicar el tema · pendiente · 12 min sin avance · cwd /home/dona/Proyectos/alfa",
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
			persona: "ada",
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
			persona: "ada",
			entries: [assistantCall("call_open", "ask_user_choice", { question: "¿Qué hago?", options: [{ label: "Solo una", description: "d", value: "one" }] })],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 1 · detenidas 0")
		assert.equal(
			report[1],
			"persona ada · home-dona-Proyectos-alfa · sin tarea registrada · defecto · 9 min sin avance · cwd /home/dona/Proyectos/alfa",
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
			persona: "ada",
			entries: [assistantCall("call_bare", "ask_user_choice", { question: "¿Sí o no?" })],
		})
		store.write({
			slug: BETA,
			cwd: "/home/dona/Proyectos/beta",
			sessionId: "01a27171-0000-7000-8000-0000000000de",
			file: "blank.jsonl",
			ageMs: 9 * MIN,
			persona: "bob",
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
			persona: "ada",
			entries: [
				assistantCall("call_done", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"])),
				toolResult("call_done", "User selected: 1. Sí"),
			],
		})
		const report = lines(store)
		assert.deepEqual(report, [
			"session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 1",
			"persona ada · home-dona-Proyectos-alfa · sin tarea registrada · en idle · 9 min sin avance · cwd /home/dona/Proyectos/alfa",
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
			persona: "ada",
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
			persona: "ada",
			entries: [assistantCall("call_bash", "bash", { command: "node --test tests/" })],
		})
		const report = lines(store)
		assert.equal(
			report[1],
			"persona ada · home-dona-Proyectos-alfa · sin tarea registrada · pegado dentro de la llamada «bash» · 14 min sin avance · cwd /home/dona/Proyectos/alfa",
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
			persona: "ada",
			entries: [userMessage("prompt original"), sessionInfo("nombre"), publishedState({ objective: "implementar el watcher" })],
		})
		store.write({
			slug: "--home-dona-Proyectos-beta--",
			file: "named.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e2",
			persona: "bob",
			entries: [userMessage("prompt original"), sessionInfo("Orquestador")],
		})
		store.write({
			slug: "--home-dona-Proyectos-gamma--",
			file: "plain.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e3",
			persona: "caro",
			entries: [userMessage("arreglá el login")],
		})
		store.write({ slug: "--home-dona-Proyectos-delta--", file: "empty.jsonl", sessionId: "01a27171-0000-7000-8000-0000000000e4", persona: "dani" })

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
		store.write({ slug: ALFA, ageMs: 3 * MIN, persona: "ada", entries: [userMessage("legible")] })
		const locked = store.dir("--home-dona-Proyectos-locked--")
		mkdirSync(locked, { recursive: true })
		chmodSync(locked, 0o000)

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0 · no disponible 1")
		assert.equal(
			report[1],
			"persona ada · home-dona-Proyectos-alfa · legible · avanzando · 3 min sin avance · cwd /home/dona/Proyectos/alfa",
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
		store.write({ slug: ALFA, file: "good.jsonl", ageMs: 2 * MIN, persona: "ada", entries: [userMessage("buena")] })
		store.write({ slug: ALFA, file: "bad.jsonl", raw: '{"type":"session"' })
		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0 · no disponible 1")
		assert.equal(report[1], "persona ada · home-dona-Proyectos-alfa · buena · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa")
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
		// A store with no persona session and one broken file: the neutral line, then the failure, never hiding it.
		assert.equal(report[0], `${NEUTRAL} · no disponible 1`)
		assert.match(report[1], /^session-state · no disponible: .*headless\.jsonl: sin cabecera de sesión$/)
		assert.equal(report.length, 2)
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
		store.write({ slug: ALFA, ageMs: 6 * MIN, persona: "ada", entries: [userMessage("quieta")] })
		assert.match(lines(store)[1], /· en idle · 6 min sin avance ·/)
		assert.match(lines(store, { thresholdMs: 10 * MIN })[1], /· avanzando · 6 min sin avance ·/)
	} finally {
		cleanup(store)
	}
})

test("scanning and formatting never write to the store", () => {
	const store = makeStore()
	try {
		const path = store.write({ slug: ALFA, ageMs: 20 * MIN, persona: "ada", entries: [assistantCall("call_1", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"]))] })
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
		const path = store.write({
			slug: ALFA,
			ageMs: 12 * MIN,
			entries: [userMessage("trabajando", "p1"), { ...personaEntry("ada"), id: "p2" }],
		})
		const first = reader.scan(store.root, { nowMs: NOW })
		assert.equal(first.sessions[0].phase, "idle")
		assert.equal(first.sessions[0].question, undefined)

		const appended = readFileSync(path, "utf8").trimEnd()
		const ask = chainEntries([
			{ ...userMessage("trabajando"), parentId: "p2" },
			assistantCall("call_late", "ask_user_choice", choice("¿Termino?", ["Sí", "No"])),
		])
		writeFileSync(path, `${appended}\n${ask.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
		const second = reader.scan(store.root, { nowMs: NOW })
		assert.equal(second.sessions[0].phase, "pending")
		assert.equal(second.sessions[0].question?.items[0].options.length, 2)
	} finally {
		cleanup(store)
	}
})

test("only the sessions with a persona entry are listed, and a session without one is not counted anywhere", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			file: "persona.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000f1",
			cwd: "/home/dona/Proyectos/alfa",
			ageMs: 2 * MIN,
			entries: [userMessage("trabajo con persona")],
			persona: "ada",
		})
		// Same project, a pending question and a stopped phase: if it leaked into the report, both the counts and one
		// more line would show it.
		store.write({
			slug: ALFA,
			file: "plain.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000f2",
			cwd: "/home/dona/Proyectos/alfa",
			ageMs: 20 * MIN,
			entries: [userMessage("sesión sin persona"), assistantCall("call_sin_persona", "ask_user_choice", choice("¿Sigo?", ["Sí", "No"]))],
		})

		const report = lines(store)
		assert.deepEqual(report, [
			"session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0",
			"persona ada · home-dona-Proyectos-alfa · trabajo con persona · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa",
		])
		assert.equal(report.filter((line) => line.includes("sesión sin persona")).length, 0)
		assert.equal(report.filter((line) => line.includes("call_sin_persona")).length, 0)

		const scan = scanSessionStates(store.root, { nowMs: NOW })
		assert.equal(scan.sessions.length, 1)
		assert.equal(scan.sessions[0]?.persona, "ada")
	} finally {
		cleanup(store)
	}
})

test("two persona sessions are each reported by their own persona", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			file: "ada.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000f3",
			cwd: "/home/dona/Proyectos/alfa",
			ageMs: 2 * MIN,
			entries: [userMessage("revisar PRs")],
			persona: "ada",
		})
		store.write({
			slug: BETA,
			file: "bob.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000f4",
			cwd: "/home/dona/Proyectos/beta",
			ageMs: 7 * MIN,
			entries: [userMessage("arreglar el login")],
			persona: "bob",
		})

		assert.deepEqual(lines(store), [
			"session-state · 2 sesiones · pendientes 0 · defectos 0 · detenidas 1",
			"persona bob · home-dona-Proyectos-beta · arreglar el login · en idle · 7 min sin avance · cwd /home/dona/Proyectos/beta",
			"persona ada · home-dona-Proyectos-alfa · revisar PRs · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa",
		])
	} finally {
		cleanup(store)
	}
})

test("a persona entry the session navigated away from, or one that was cleared, does not list it", () => {
	const store = makeStore()
	try {
		// e1 → persona (e2) → the session navigated away: e3 hangs off e1, so the persona entry is off-branch.
		store.write({
			slug: ALFA,
			file: "branch.jsonl",
			ageMs: 3 * MIN,
			entries: [userMessage("empezar", "e1"), { ...personaEntry("ada"), id: "e2" }, { ...userMessage("otra rama", "e3"), parentId: "e1" }],
		})
		// The package clears a persona by appending `{ id: null }`, so a cleared session is not a persona session.
		store.write({
			slug: ALFA,
			file: "cleared.jsonl",
			ageMs: 9 * MIN,
			entries: [userMessage("sin persona otra vez")],
			persona: null,
		})

		const report = lines(store)
		assert.deepEqual(report, [NEUTRAL])
		assert.equal(scanSessionStates(store.root, { nowMs: NOW }).sessions.length, 0)
	} finally {
		cleanup(store)
	}
})

test("with no persona session anywhere the report is exactly one neutral line", () => {
	const store = makeStore()
	const empty = makeStore()
	try {
		store.write({ slug: ALFA, ageMs: 3 * MIN, entries: [userMessage("sin persona")] })
		store.write({ slug: BETA, ageMs: 9 * MIN, entries: [userMessage("tampoco")] })

		assert.deepEqual(lines(store), [NEUTRAL])
		// An empty store is the same neutral line, not a degraded one and not an empty widget.
		assert.deepEqual(lines(empty), [NEUTRAL])
		assert.equal(NEUTRAL.includes("no disponible"), false)
	} finally {
		cleanup(store)
		cleanup(empty)
	}
})

test("only the newest session of a worktree is reported, never a superseded ghost", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			file: "old.jsonl",
			sessionId: "01a27171-0000-7000-8000-000000000001",
			cwd: "/home/dona/Proyectos/alfa",
			ageMs: 30 * MIN,
			persona: "ada",
			entries: [userMessage("old ghost task")],
		})
		store.write({
			slug: ALFA,
			file: "new.jsonl",
			sessionId: "01a27171-0000-7000-8000-000000000002",
			cwd: "/home/dona/Proyectos/alfa",
			ageMs: 2 * MIN,
			persona: "bob",
			entries: [userMessage("current work")],
		})

		const report = lines(store)
		assert.equal(report[0], "session-state · 1 sesión · pendientes 0 · defectos 0 · detenidas 0")
		assert.equal(
			report[1],
			"persona bob · home-dona-Proyectos-alfa · current work · avanzando · 2 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
		assert.equal(report.length, 2)
		assert.equal(report.some((line) => line.includes("old ghost task")), false)
	} finally {
		cleanup(store)
	}
})

test("the report is bounded when many live sessions exist and states how many were omitted", () => {
	const store = makeStore()
	try {
		for (let index = 0; index < 8; index += 1) {
			const suffix = String(index + 1)
			store.write({
				slug: `--home-dona-Proyectos-p${suffix}--`,
				file: `p${suffix}.jsonl`,
				sessionId: `01a27171-0000-7000-8000-00000000000${suffix}`,
				cwd: `/home/dona/Proyectos/p${suffix}`,
				ageMs: (index + 1) * MIN,
				persona: "ada",
				entries: [userMessage(`tarea ${suffix}`)],
			})
		}

		const report = lines(store)
		assert.match(report[0], /^session-state · 8 sesiones /)
		assert.equal(report.length, 7)
		assert.equal(report.at(-1), "… 3 sesiones más")
	} finally {
		cleanup(store)
	}
})

test("a live session that ended its turn with assistant text is waiting for input instead of advancing", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			ageMs: 30_000,
			persona: "ada",
			entries: [
				userMessage("preguntar"),
				{
					type: "message",
					timestamp: "2026-12-11T18:00:25.000Z",
					message: { role: "assistant", content: [{ type: "text", text: "¿Aplico el cambio?" }] },
				},
			],
		})

		const scan = scanSessionStates(store.root, { nowMs: NOW })
		assert.equal(scan.sessions[0]?.phase, "waiting")
		assert.equal(scan.sessions[0]?.lastTurnText, "¿Aplico el cambio?")
		assert.equal(
			lines(store)[1],
			"persona ada · home-dona-Proyectos-alfa · preguntar · esperando input · 0 min sin avance · cwd /home/dona/Proyectos/alfa",
		)
	} finally {
		cleanup(store)
	}
})

test("a tool-assisted turn waits only after its final assistant text; a tool result alone does not (S1)", () => {
	const store = makeStore()
	try {
		store.write({
			slug: ALFA,
			file: "tool-then-text.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e1",
			ageMs: 30_000,
			persona: "ada",
			entries: [
				userMessage("revisar"),
				assistantCall("call_r", "read", {}),
				toolResult("call_r"),
				{ type: "message", timestamp: "2026-12-11T18:00:25.000Z", message: { role: "assistant", content: [{ type: "text", text: "¿Sigo con el cambio?" }] } },
			],
		})
		store.write({
			slug: BETA,
			cwd: "/home/dona/Proyectos/beta",
			file: "result-only.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000e2",
			ageMs: 30_000,
			persona: "bob",
			entries: [userMessage("revisar"), assistantCall("call_s", "read", {}), toolResult("call_s")],
		})
		const scan = scanSessionStates(store.root, { nowMs: NOW })
		const byId = new Map(scan.sessions.map((s) => [s.sessionId, s]))
		assert.equal(byId.get("01a27171-0000-7000-8000-0000000000e1")?.phase, "waiting")
		assert.equal(byId.get("01a27171-0000-7000-8000-0000000000e1")?.lastTurnText, "¿Sigo con el cambio?")
		assert.equal(byId.get("01a27171-0000-7000-8000-0000000000e2")?.phase, "advancing")
	} finally {
		cleanup(store)
	}
})
