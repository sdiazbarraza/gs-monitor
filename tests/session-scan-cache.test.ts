import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as sessionsModule from "../extensions/lib/sessions.ts"
import { createSessionStateReader } from "../extensions/lib/session-state.ts"

const NOW = new Date(2026, 11, 11, 15, 0, 30).getTime()
const MIN = 60_000
const ALFA = "--home-dona-Proyectos-alfa--"
const BETA = "--home-dona-Proyectos-beta--"
const TTL_MS = 5_000

interface Store {
	root: string
	write(options: { slug?: string; file?: string; sessionId?: string; cwd?: string; mtimeMs?: number; ask?: boolean }): string
	cleanup(): void
}

function makeStore(): Store {
	const root = mkdtempSync(join(tmpdir(), "gs-monitor-scan-cache-"))
	return {
		root,
		write(options = {}) {
			const slug = options.slug ?? ALFA
			const folder = join(root, slug)
			mkdirSync(folder, { recursive: true })
			const file = join(folder, options.file ?? "s.jsonl")
			const sessionId = options.sessionId ?? "01a27171-0000-7000-8000-0000000000aa"
			const entries: Record<string, unknown>[] = [
				{ type: "session", version: 3, id: sessionId, timestamp: "2026-12-11T18:00:00.000Z", cwd: options.cwd ?? "/home/dona/Proyectos/alfa" },
				{ type: "message", id: "e1", parentId: null, message: { role: "user", content: "tarea alfa" } },
				{ type: "custom", customType: "pi-session-personas-gs.persona", data: { id: "ada" }, id: "e2", parentId: "e1" },
			]
			if (options.ask === true) {
				entries.push({
					type: "message",
					id: "e3",
					parentId: "e2",
					message: {
						role: "assistant",
						content: [
							{
								type: "toolCall",
								id: "call_1",
								name: "ask_user_choice",
								arguments: {
									question: "¿Sigo?",
									options: [{ label: "Sí", description: "seguir" }, { label: "No", description: "parar" }],
								},
							},
						],
					},
				})
			}
			writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`)
			const date = new Date(options.mtimeMs ?? NOW - MIN)
			utimesSync(file, date, date)
			return file
		},
		cleanup() {
			rmSync(root, { recursive: true, force: true })
		},
	}
}

test("the scan cache has a short default TTL configurable by environment", () => {
	const constant = (sessionsModule as Record<string, unknown>).SESSION_SCAN_CACHE_TTL_MS
	assert.equal(typeof constant, "number")
	assert.ok(Number(constant) > 0 && Number(constant) <= 30_000, `short default TTL, got ${String(constant)}`)
	assert.equal((sessionsModule as Record<string, unknown>).SESSION_SCAN_CACHE_TTL_ENV, "GS_MONITOR_SESSION_SCAN_TTL_MS")
	const readTtl = (sessionsModule as Record<string, unknown>).readSessionScanCacheTtlMs as
		| ((env?: Record<string, string | undefined>) => number)
		| undefined
	assert.equal(typeof readTtl, "function")
	assert.equal(readTtl?.({}), constant)
	assert.equal(readTtl?.({ GS_MONITOR_SESSION_SCAN_TTL_MS: "1234" }), 1234)
	assert.equal(readTtl?.({ GS_MONITOR_SESSION_SCAN_TTL_MS: "0" }), constant)
})

test("a cached scan is reused inside the TTL and rescanned once it expires", () => {
	const store = makeStore()
	try {
		const file = store.write()
		const reader = createSessionStateReader({ scanCacheTtlMs: TTL_MS })
		const first = reader.scan(store.root, { nowMs: NOW, thresholdMs: 30_000 })
		assert.equal(first.sessions[0]?.phase, "idle")

		// A change in the existing session file does not move the store directory mtime: inside the TTL the
		// previous scan is reused instead of walking and parsing the whole store again.
		writeFileSync(file, `${readFileSync(file, "utf8").trimEnd()}\n${JSON.stringify({
			type: "message",
			id: "e3",
			parentId: "e2",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_1",
						name: "ask_user_choice",
						arguments: {
							question: "¿Sigo?",
							options: [{ label: "Sí", description: "seguir" }, { label: "No", description: "parar" }],
						},
					},
				],
			},
		})}\n`)
		const within = reader.scan(store.root, { nowMs: NOW + TTL_MS - 1, thresholdMs: 30_000 })
		assert.equal(within.sessions[0]?.phase, "idle", "the scan inside the TTL must be the cached one")

		// Past the TTL the store is scanned again and the new pending question is observed.
		const expired = reader.scan(store.root, { nowMs: NOW + TTL_MS, thresholdMs: 30_000 })
		assert.equal(expired.sessions[0]?.phase, "pending")
		assert.equal(expired.sessions[0]?.question?.items[0]?.options.length, 2)
	} finally {
		store.cleanup()
	}
})

test("a changed store directory mtime invalidates the cached scan before the TTL expires", () => {
	const store = makeStore()
	try {
		store.write()
		const reader = createSessionStateReader({ scanCacheTtlMs: 60_000 })
		const before = reader.scan(store.root, { nowMs: NOW, thresholdMs: 5 * MIN })
		assert.equal(before.sessions.length, 1)

		// A new project folder changes the store root directory mtime; the cache must not wait for the TTL.
		store.write({
			slug: BETA,
			file: "b.jsonl",
			sessionId: "01a27171-0000-7000-8000-0000000000bb",
			cwd: "/home/dona/Proyectos/beta",
		})
		const dir = statSync(store.root)
		utimesSync(store.root, new Date(dir.mtimeMs + 1_000), new Date(dir.mtimeMs + 1_000))

		const after = reader.scan(store.root, { nowMs: NOW + 1_000, thresholdMs: 5 * MIN })
		assert.equal(after.sessions.length, 2, "the mtime change invalidates the cached scan inside the TTL")
	} finally {
		store.cleanup()
	}
})

test("a session that disappears is not returned as live beyond the TTL", () => {
	const store = makeStore()
	try {
		const file = store.write()
		const reader = createSessionStateReader({ scanCacheTtlMs: TTL_MS })
		assert.equal(reader.scan(store.root, { nowMs: NOW }).sessions.length, 1)

		rmSync(file)
		const within = reader.scan(store.root, { nowMs: NOW + TTL_MS - 1 })
		assert.equal(within.sessions.length, 1, "inside the TTL the reused scan is allowed to be stale")
		const expired = reader.scan(store.root, { nowMs: NOW + TTL_MS })
		assert.equal(expired.sessions.length, 0, "past the TTL a closed session is never returned")
	} finally {
		store.cleanup()
	}
})

test("a read failure after a cached scan throws with its cause instead of serving stale data", () => {
	const store = makeStore()
	try {
		store.write()
		const reader = createSessionStateReader({ scanCacheTtlMs: 60_000 })
		assert.equal(reader.scan(store.root, { nowMs: NOW }).sessions.length, 1)

		rmSync(store.root, { recursive: true, force: true })
		assert.throws(() => reader.scan(store.root, { nowMs: NOW + 1_000 }), /ENOENT/)
	} finally {
		store.cleanup()
	}
})
