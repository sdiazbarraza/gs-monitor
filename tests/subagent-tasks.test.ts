import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	formatWatchLines,
	readSubagentTasks,
	resolveSubagentTasksRoot,
	SUBAGENT_STALL_MS,
	SUBAGENT_TASKS_DIR_ENV,
	watchSubagentTasks,
} from "../extensions/lib/subagent-tasks.ts"

/** Local wall clock, so no assertion depends on the host time zone or the real store. */
const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000

interface Fixture {
	id: string
	status?: string
	label?: string
	lastStep?: string
	/** Age of the last observable change, in ms before NOW. */
	ageMs?: number
	mtimeAgeMs?: number
	sessionPath?: string | null
	turns?: number
	toolCalls?: number
	thread?: unknown[]
	/** Written verbatim instead of the generated record. */
	raw?: string
	file?: string
}

interface Store {
	root: string
	write(fixture: Fixture): string
	path(name: string): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-subagents-"))
	return {
		root,
		path(name) {
			return join(root, name)
		},
		write(fixture) {
			const age = fixture.ageMs ?? MIN
			const file = fixture.file ?? `${fixture.id}.json`
			const path = join(root, file)
			mkdirSync(root, { recursive: true })
			const text =
				fixture.raw ??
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
						model: "deepseek/deepseek-v4.1-flash",
						thinking: "high",
						sessionPath: fixture.sessionPath ?? null,
						error: null,
						result: null,
						lastStep: fixture.lastStep ?? "starting",
						lastActivityAt: NOW - age,
						turns: fixture.turns ?? 0,
						toolCalls: fixture.toolCalls ?? 0,
						tokens: 0,
						cost: 0,
					},
					thread: {
						items: fixture.thread ?? [],
						dropped: 0,
						version: 0,
						limits: { maxItems: 400, maxOutputChars: 16_000 },
					},
				})
			writeFileSync(path, text)
			const date = new Date(NOW - (fixture.mtimeAgeMs ?? age))
			utimesSync(path, date, date)
			return path
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

const toolItem = (name: string, running: boolean): unknown => ({
	kind: "tool",
	callId: "call_1",
	name,
	args: { command: "node --test tests/" },
	output: "running…",
	running,
	isError: false,
})

test("the watch root is the environment override, else the subagent task store under the agent home", () => {
	assert.equal(
		resolveSubagentTasksRoot({ env: { [SUBAGENT_TASKS_DIR_ENV]: "/tmp/other-store" }, homeDir: "/home/dona" }),
		"/tmp/other-store",
	)
	assert.equal(resolveSubagentTasksRoot({ env: {}, homeDir: "/home/dona" }), "/home/dona/.gentle-shell/agent/gentle-agents/tasks")
	assert.equal(
		resolveSubagentTasksRoot({ env: { [SUBAGENT_TASKS_DIR_ENV]: "   " }, homeDir: "/home/dona" }),
		"/home/dona/.gentle-shell/agent/gentle-agents/tasks",
	)
	assert.equal(
		resolveSubagentTasksRoot({ env: { HOME: "/home/other" } }),
		"/home/other/.gentle-shell/agent/gentle-agents/tasks",
	)
})

test("reads the store shape the writer persists: task fields plus the thread, ignoring files that are not task records", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe7vfrc-4-l416", ageMs: 7 * MIN, lastStep: "bash", toolCalls: 1, thread: [toolItem("bash", true)] })
		// The writer renames `<id>.json.<pid>-<rand>.tmp` over the task file, so a `.tmp` may exist mid-write.
		store.write({ id: "half-written", file: "mxe7vfrc-4-l416.json.1234-abcd.tmp", raw: "{ not json" })
		store.write({ id: "notes", file: "notes.txt", raw: "not a task file" })

		const tasks = readSubagentTasks(store.root)
		assert.equal(tasks.length, 1)
		assert.equal(tasks[0].id, "mxe7vfrc-4-l416")
		assert.equal(tasks[0].status, "running")
		assert.equal(tasks[0].lastStep, "bash")
		assert.equal(tasks[0].threadItems, 1)
		assert.deepEqual(tasks[0].openTool, { name: "bash" })
		assert.equal(tasks[0].lastActivityMs, NOW - 7 * MIN)
		assert.equal(tasks[0].fileMtimeMs, NOW - 7 * MIN)
	} finally {
		cleanup(store)
	}
})

test("classifies a running task that changed inside the threshold as advancing", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe1", ageMs: MIN, lastStep: "bash", thread: [toolItem("bash", true)] })
		const [watch] = watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(watch.phase, "advancing")
		assert.equal(watch.stalled, false)
		assert.equal(watch.minutes, 1)
		assert.deepEqual(formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW }), [
			"subagent-watch · 1 subagente en ejecución, ninguno supera el umbral de 5 min",
		])
	} finally {
		cleanup(store)
	}
})

test("classifies a running task quiet past the threshold as idle and reports it without claiming success", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe2q08q-3-vlc9", label: "restyle panel", ageMs: 6 * MIN, lastStep: "starting" })
		const [watch] = watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(watch.phase, "idle")
		assert.equal(watch.stalled, true)
		assert.equal(watch.minutes, 6)
		// Nothing was ever recorded after the launch, and the store is not rewritten until the task ends.
		assert.equal(watch.stoppedIn, "en el lanzamiento: el store no se reescribe hasta que la tarea termina")

		const lines = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.deepEqual(lines, [
			"subagent-watch · 1 subagente sin avance de 1 en ejecución · sin cancelar: lo decide el orquestador",
			"mxe2q08q-3-vlc9 · restyle panel · 6 min sin avance · último paso: starting · detenido en el lanzamiento: el store no se reescribe hasta que la tarea termina",
			'⇒ mxe2q08q-3-vlc9: subagent_send_message({task_id:"mxe2q08q-3-vlc9", message:"…", urgent:true}) y, si sigue sin avance 5 min después, subagent_cancel({task_id:"mxe2q08q-3-vlc9"}). Evidencia parcial: 0 pasos del hilo, 0 llamadas de herramienta, sin sessionPath',
		])
		for (const line of lines) {
			for (const word of ["ok", "completado", "listo", "éxito"]) {
				assert.equal(line.toLowerCase().includes(word), false, `${line} must not read as success`)
			}
		}
	} finally {
		cleanup(store)
	}
})

test("classifies a task whose thread stops inside a tool call as stalled and names the open call", () => {
	const store = makeStore()
	try {
		store.write({
			id: "mxe7vfrc-4-l416",
			label: "find community theme preview galleries",
			ageMs: 12 * MIN,
			lastStep: "fetch_content",
			toolCalls: 3,
			thread: [toolItem("bash", false), toolItem("fetch_content", true)],
		})
		const [watch] = watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(watch.phase, "stalled")
		assert.equal(watch.stalled, true)
		assert.equal(watch.minutes, 12)
		assert.equal(watch.stoppedIn, "dentro de la llamada «fetch_content»")

		const lines = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(
			lines[1],
			"mxe7vfrc-4-l416 · find community theme preview galleries · 12 min sin avance · último paso: fetch_content · detenido dentro de la llamada «fetch_content»",
		)
		// A record written after an abnormal end keeps its own partial evidence.
		assert.match(lines[2], /Evidencia parcial: 2 pasos del hilo, 3 llamadas de herramienta, sin sessionPath$/)
	} finally {
		cleanup(store)
	}
})

test("a record with recorded steps and no open call reads as stopped between steps", () => {
	const store = makeStore()
	try {
		store.write({
			id: "mxe9",
			ageMs: 8 * MIN,
			lastStep: "bash",
			turns: 4,
			toolCalls: 2,
			thread: [toolItem("bash", false), { kind: "text", text: "geometry measured" }],
		})
		const [watch] = watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(watch.phase, "idle")
		assert.equal(watch.stoppedIn, "entre pasos (sin llamada abierta en el store)")
		assert.equal(readSubagentTasks(store.root)[0].launchSnapshot, false)
		const lines = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(
			lines[1],
			"mxe9 · label of mxe9 · 8 min sin avance · último paso: bash · detenido entre pasos (sin llamada abierta en el store)",
		)
		assert.match(lines[2], /Evidencia parcial: 2 pasos del hilo, 2 llamadas de herramienta, sin sessionPath$/)
	} finally {
		cleanup(store)
	}
})

test("an mtime change is activity even when lastActivityAt did not move", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe3", ageMs: 9 * MIN, mtimeAgeMs: MIN })
		const [watch] = watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(watch.phase, "advancing")
		assert.equal(watch.stalled, false)
	} finally {
		cleanup(store)
	}
})

test("a status change resets the clock and only running tasks are watched", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe4a", ageMs: 9 * MIN, status: "waiting", lastStep: "asked: choose a path" })
		store.write({ id: "mxe4b", ageMs: 9 * MIN, status: "queued" })
		store.write({ id: "mxe4c", ageMs: 9 * MIN, status: "completed", lastStep: "done" })
		store.write({ id: "mxe4d", ageMs: 9 * MIN, status: "cancelled" })
		store.write({ id: "mxe4e", ageMs: 9 * MIN, status: "failed" })
		store.write({ id: "mxe4f", ageMs: 9 * MIN, status: "timed_out" })
		store.write({ id: "mxe4g", ageMs: 2 * MIN })

		assert.deepEqual(
			watchSubagentTasks(readSubagentTasks(store.root), { nowMs: NOW }).map((watch) => watch.task.id),
			["mxe4g"],
		)
		assert.deepEqual(formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW }), [
			"subagent-watch · 1 subagente en ejecución, ninguno supera el umbral de 5 min",
		])
	} finally {
		cleanup(store)
	}
})

test("the threshold is configurable and orders the report longest first", () => {
	const store = makeStore()
	try {
		store.write({ id: "mxe5a", ageMs: 3 * MIN })
		store.write({ id: "mxe5b", ageMs: 8 * MIN })
		store.write({ id: "mxe5c", ageMs: 6 * MIN })

		const withDefault = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(withDefault[0], "subagent-watch · 2 subagentes sin avance de 3 en ejecución · sin cancelar: lo decide el orquestador")
		assert.match(withDefault[1], /^mxe5b · .* 8 min sin avance/)
		assert.match(withDefault[3], /^mxe5c · .* 6 min sin avance/)

		const withOverride = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW, thresholdMs: 10 * MIN })
		assert.deepEqual(withOverride, ["subagent-watch · 3 subagentes en ejecución, ninguno supera el umbral de 10 min"])
	} finally {
		cleanup(store)
	}
})

test("an empty store and a store with no running task both read as nothing to watch", () => {
	const store = makeStore()
	try {
		assert.deepEqual(formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW }), [
			"subagent-watch · sin subagentes en ejecución",
		])
		store.write({ id: "mxe6", status: "completed", lastStep: "done" })
		assert.deepEqual(formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW }), [
			"subagent-watch · sin subagentes en ejecución",
		])
	} finally {
		cleanup(store)
	}
})

test("the report carries the partial evidence when the record kept a session path", () => {
	const store = makeStore()
	try {
		store.write({
			id: "mxe7",
			ageMs: 40 * MIN,
			turns: 35,
			toolCalls: 45,
			sessionPath: "/home/dona/.gentle-shell/agent/gentle-agents/sessions/2026-12-13T22-05-39-335Z_01a27170.jsonl",
		})
		const lines = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.match(
			lines[2],
			/Evidencia parcial: 0 pasos del hilo, 45 llamadas de herramienta, \/home\/dona\/\.gentle-shell\/agent\/gentle-agents\/sessions\/2026-12-13T22-05-39-335Z_01a27170\.jsonl$/,
		)
	} finally {
		cleanup(store)
	}
})

test("a missing store raises the cause so the monitor can degrade to one line", () => {
	assert.throws(
		() => readSubagentTasks(join(tmpdir(), "gs-monitor-subagents-does-not-exist")),
		(error: Error) => error.message.includes("ENOENT"),
	)
})

test("an invalid task record raises a cause that names the file", () => {
	const store = makeStore()
	try {
		store.write({ id: "broken", file: "broken.json", raw: '{"task": {' })
		assert.throws(
			() => readSubagentTasks(store.root),
			(error: Error) => error.message.startsWith("broken.json: "),
		)
	} finally {
		cleanup(store)
	}

	const other = makeStore()
	try {
		other.write({ id: "shapeless", file: "shapeless.json", raw: '{"thread":{"items":[]}}' })
		assert.throws(
			() => readSubagentTasks(other.root),
			(error: Error) => error.message === 'shapeless.json: no tiene un registro "task"',
		)
	} finally {
		cleanup(other)
	}
})

test("watching the store never writes to it", () => {
	const store = makeStore()
	try {
		const path = store.write({ id: "mxe8", ageMs: 20 * MIN, thread: [toolItem("bash", true)] })
		const before = { text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }
		const lines = formatWatchLines(readSubagentTasks(store.root), { nowMs: NOW })
		assert.equal(lines.length, 3)
		assert.deepEqual({ text: readFileSync(path, "utf8"), mtimeMs: statSync(path).mtimeMs }, before)
	} finally {
		cleanup(store)
	}
})

test("the default threshold is five minutes", () => {
	assert.equal(SUBAGENT_STALL_MS, 5 * MIN)
})
