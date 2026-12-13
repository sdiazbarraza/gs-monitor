import { test } from "node:test"
import assert from "node:assert/strict"
import {
	buildCloseWindowArgs,
	buildLaunchArgs,
	buildLsArgs,
	buildSendKeyArgs,
	buildSendTextArgs,
	kittyBaseArgs,
	parseArguments,
	parseWindowId,
	personaCommand,
	personaIds,
	personaSearchDirs,
	planLaunch,
	USAGE,
} from "../bin/gs-tab"

const SOCKET = "unix:/tmp/kitty-test"
const ENV = { KITTY_LISTEN_ON: SOCKET, GENTLE_PI_AGENT_HOME: "/home/dona/.gentle-shell/agent" }
const PERSONAS = ["dona", "polar", "orquestador"]

test("no argument prints the usage and plans nothing", () => {
	const plan = planLaunch([], PERSONAS)

	assert.deepEqual(plan, { usage: USAGE })
	assert.match(plan.usage, /^Uso: gs-tab <persona>/)
	assert.equal(plan.persona, undefined)
})

test("an unknown persona prints the usage with the available names and plans nothing", () => {
	const plan = planLaunch(["fantasma"], PERSONAS)

	assert.match(plan.usage, /Persona desconocida: fantasma/)
	assert.match(plan.usage, /dona, polar, orquestador/)
	assert.equal(plan.persona, undefined)
})

test("an unknown persona is refused even when the file exists elsewhere", () => {
	const plan = planLaunch(["../dona"], PERSONAS)

	assert.deepEqual(plan, { usage: USAGE })
})

test("more than one argument prints the usage and plans nothing", () => {
	assert.deepEqual(parseArguments(["dona", "polar"]), { usage: USAGE })
	assert.deepEqual(parseArguments(["dona "]), { persona: "dona" })
})

test("a valid persona builds a new kitty tab with gentle-shell and the persona command", () => {
	const plan = planLaunch(["dona"], PERSONAS)

	assert.deepEqual(plan, { persona: "dona" })
	assert.deepEqual(buildLaunchArgs(ENV), ["@", "--to", SOCKET, "launch", "--type=tab", "gentle-shell"])
	assert.deepEqual(buildSendTextArgs(ENV, 7, personaCommand("dona")), [
		"@",
		"--to",
		SOCKET,
		"send-text",
		"--match",
		"id:7",
		"/gentle:session-persona dona",
	])
	assert.deepEqual(buildSendKeyArgs(ENV, 7, "Enter"), ["@", "--to", SOCKET, "send-key", "--match", "id:7", "Enter"])
	assert.equal(personaCommand("dona"), "/gentle:session-persona dona")
})

test("the persona text is sent separately from Enter", () => {
	const text = buildSendTextArgs(ENV, 7, personaCommand("polar"))
	const enter = buildSendKeyArgs(ENV, 7, "Enter")

	assert.equal(text.includes("Enter"), false)
	assert.equal(enter.at(-1), "Enter")
})

test("the launch, listing and cleanup commands target the kitty socket", () => {
	assert.deepEqual(kittyBaseArgs(ENV), ["@", "--to", SOCKET])
	assert.deepEqual(buildLsArgs(ENV), ["@", "--to", SOCKET, "ls", "--output-format", "json"])
	assert.deepEqual(buildCloseWindowArgs(ENV, 7), ["@", "--to", SOCKET, "close-window", "--match", "id:7"])
})

test("without remote control every kitty command is unavailable", () => {
	assert.equal(kittyBaseArgs({}), undefined)
	assert.equal(buildLaunchArgs({}), undefined)
	assert.equal(buildLsArgs({}), undefined)
	assert.equal(buildSendTextArgs({}, 7, "x"), undefined)
	assert.equal(buildSendKeyArgs({}, 7, "Enter"), undefined)
	assert.equal(buildCloseWindowArgs({}, 7), undefined)
})

test("the launch output is read back as the window id", () => {
	assert.equal(parseWindowId("7\n"), 7)
	assert.equal(parseWindowId("  42 "), 42)
	assert.equal(parseWindowId("not-a-window"), undefined)
	assert.equal(parseWindowId(""), undefined)
})

test("personas are discovered under the project and the agent home", () => {
	assert.deepEqual(personaSearchDirs("/tmp/proyecto", { GENTLE_PI_AGENT_HOME: "/home/dona/.gentle-shell/agent" }), [
		"/tmp/proyecto/.pi/personas",
		"/home/dona/.gentle-shell/agent/personas",
	])
	assert.deepEqual(personaIds(["dona.md", "polar.md", "notes.txt", ".hidden.md"]), ["dona", "polar"])
})
