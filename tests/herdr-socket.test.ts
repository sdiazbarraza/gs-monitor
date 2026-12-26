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
