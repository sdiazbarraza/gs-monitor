import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
	formatSessionLines,
	resolveSessionsRoot,
	scanSessionActivity,
} from "../extensions/lib/sessions.ts"

/** Local wall clock, so the assertions do not depend on the host time zone. */
const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const KORU_CWD = "/home/dona/Proyectos/koru"
const CACHYOS_CWD = "/home/dona/Proyectos/cachyos-vantablack"

interface Store {
	root: string
	write(options: { dir: string; file: string; cwd?: string; firstLine?: string; mtimeMs: number }): string
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-sessions-"))
	return {
		root,
		write({ dir, file, cwd, firstLine, mtimeMs }) {
			const folder = join(root, dir)
			mkdirSync(folder, { recursive: true })
			const path = join(folder, file)
			const header =
				firstLine ??
				JSON.stringify({ type: "session", version: 3, id: "session-id", timestamp: "2026-12-11T18:00:00.000Z", cwd })
			writeFileSync(path, `${header}\n{"type":"message","id":"a","parentId":null}\n`)
			const date = new Date(mtimeMs)
			utimesSync(path, date, date)
			return path
		},
	}
}

function cleanup(store: Store): void {
	rmSync(store.root, { recursive: true, force: true })
}

test("counts the sessions active inside the window and labels each with project and clock time", () => {
	const store = makeStore()
	try {
		store.write({
			dir: "--home-dona-Proyectos-koru--",
			file: "2026-12-11T18-00-00-000Z_a.jsonl",
			cwd: KORU_CWD,
			mtimeMs: NOW - 5_000,
		})
		store.write({
			dir: "--home-dona-Proyectos-cachyos-vantablack--",
			file: "2026-12-11T17-58-00-000Z_b.jsonl",
			cwd: CACHYOS_CWD,
			mtimeMs: NOW - 70_000,
		})

		const sessions = scanSessionActivity(store.root, { nowMs: NOW, windowMs: 120_000 })

		assert.equal(sessions.length, 2)
		assert.deepEqual(
			sessions.map((session) => session.project),
			["koru", "cachyos-vantablack"],
		)
		assert.deepEqual(formatSessionLines(sessions), [
			"session-monitor · 2 sesiones con actividad",
			"koru · 15:00",
			"cachyos-vantablack · 14:59",
		])
	} finally {
		cleanup(store)
	}
})

test("leaves out sessions whose last activity is older than the window", () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW - 5_000 })
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "b.jsonl", cwd: KORU_CWD, mtimeMs: NOW - 70_000 })

		assert.equal(scanSessionActivity(store.root, { nowMs: NOW, windowMs: 30_000 }).length, 1)
		assert.equal(scanSessionActivity(store.root, { nowMs: NOW, windowMs: 120_000 }).length, 2)
	} finally {
		cleanup(store)
	}
})

test("labels a session from the cwd recorded in its header", () => {
	const store = makeStore()
	try {
		store.write({
			dir: "--home-dona-Proyectos-koru--",
			file: "a.jsonl",
			cwd: "/home/dona/Proyectos/otro-proyecto",
			mtimeMs: NOW - 1_000,
		})

		const [session] = scanSessionActivity(store.root, { nowMs: NOW, windowMs: 30_000 })
		assert.equal(session?.project, "otro-proyecto")
		assert.equal(session?.file, join(store.root, "--home-dona-Proyectos-koru--", "a.jsonl"))
	} finally {
		cleanup(store)
	}
})

test("falls back to the sessions directory name when the header cannot be read", () => {
	const store = makeStore()
	try {
		store.write({
			dir: "--home-dona-Proyectos-koru--",
			file: "a.jsonl",
			firstLine: "not json at all",
			mtimeMs: NOW - 1_000,
		})

		const [session] = scanSessionActivity(store.root, { nowMs: NOW, windowMs: 30_000 })
		assert.equal(session?.project, "home-dona-Proyectos-koru")
	} finally {
		cleanup(store)
	}
})

test("ignores files that are not session jsonl files", () => {
	const store = makeStore()
	try {
		store.write({ dir: "--home-dona-Proyectos-koru--", file: "a.jsonl", cwd: KORU_CWD, mtimeMs: NOW - 1_000 })
		writeFileSync(join(store.root, "--home-dona-Proyectos-koru--", "notes.txt"), "hello")
		writeFileSync(join(store.root, "loose.json"), "{}")

		assert.equal(scanSessionActivity(store.root, { nowMs: NOW, windowMs: 30_000 }).length, 1)
	} finally {
		cleanup(store)
	}
})

test("an unreadable sessions directory is reported as a failure with the cause", () => {
	const store = makeStore()
	try {
		const missing = join(store.root, "missing")
		assert.throws(() => scanSessionActivity(missing, { nowMs: NOW, windowMs: 30_000 }), /ENOENT/)
	} finally {
		cleanup(store)
	}
})

test("an empty sessions directory has no activity", () => {
	const store = makeStore()
	try {
		assert.deepEqual(scanSessionActivity(store.root, { nowMs: NOW, windowMs: 30_000 }), [])
		assert.deepEqual(formatSessionLines([]), ["session-monitor · sin actividad en el último intervalo"])
	} finally {
		cleanup(store)
	}
})

test("resolves the sessions root from the env override first", () => {
	assert.equal(
		resolveSessionsRoot({
			env: { GS_MONITOR_SESSIONS_DIR: "/tmp/gs-monitor-sessions" },
			sessionDir: "/home/dona/.gentle-shell/agent/sessions/--home-dona-Proyectos-koru--",
			homeDir: "/home/dona",
		}),
		"/tmp/gs-monitor-sessions",
	)
})

test("resolves the sessions root as the parent of the session directory of a project", () => {
	assert.equal(
		resolveSessionsRoot({
			env: {},
			sessionDir: "/home/dona/.gentle-shell/agent/sessions/--home-dona-Proyectos-koru--",
			homeDir: "/home/dona",
		}),
		"/home/dona/.gentle-shell/agent/sessions",
	)
})

test("resolves the sessions root to the default agent store without a session directory", () => {
	assert.equal(
		resolveSessionsRoot({ env: {}, homeDir: "/home/dona" }),
		"/home/dona/.gentle-shell/agent/sessions",
	)
})
