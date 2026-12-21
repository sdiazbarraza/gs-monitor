import { test } from "node:test"
import assert from "node:assert/strict"
import { resolvePromptTransport } from "../extensions/lib/prompt-keys.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const KITTY_SOCKET = "unix:/tmp/kitty-test"
const KITTY_LS = JSON.stringify([{ id: 1, tabs: [{ id: 1, title: "gentle-shell", is_active: true, windows: [{ id: 7 }] }] }])

interface FakeCall {
	command: string
	args: string[]
}

function fakeExec(calls: FakeCall[]): Exec {
	return async (command, args): Promise<ExecResult> => {
		calls.push({ command, args: [...args] })
		if (command === "kitten" && args.includes("ls")) return { status: 0, stdout: KITTY_LS, stderr: "" }
		return { status: 0, stdout: "→ Abrir PR", stderr: "" }
	}
}

test("herdr is preferred over an inherited kitty and reads with pane read", async () => {
	const calls: FakeCall[] = []
	const resolved = await resolvePromptTransport({
		env: { HERDR_PANE_ID: "pane-1", KITTY_LISTEN_ON: KITTY_SOCKET, KITTY_WINDOW_ID: "7" },
		exec: fakeExec(calls),
		cwd: "/home/dona",
	})

	assert.equal(resolved.transport?.name, "herdr")
	assert.deepEqual(resolved.transport?.capture, ["pane", "read", "pane-1"])
	assert.deepEqual(resolved.transport?.send("Enter"), ["pane", "send-keys", "pane-1", "Enter"])
	assert.deepEqual(calls, [])
})

test("kitty stays the transport when no herdr pane is set", async () => {
	const calls: FakeCall[] = []
	const resolved = await resolvePromptTransport({
		env: { KITTY_LISTEN_ON: KITTY_SOCKET, KITTY_WINDOW_ID: "7" },
		exec: fakeExec(calls),
		cwd: "/home/dona",
	})

	assert.equal(resolved.transport?.name, "kitty")
	assert.deepEqual(calls[0]?.args, ["@", "--to", KITTY_SOCKET, "ls", "--output-format", "json"])
})
