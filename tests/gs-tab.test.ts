import { test } from "node:test"
import assert from "node:assert/strict"
import {
	buildCloseWindowArgs,
	buildHerdrCloseArgs,
	buildHerdrPersonaArgs,
	buildHerdrReadArgs,
	buildHerdrShellArgs,
	buildHerdrTabCreateArgs,
	buildLaunchArgs,
	buildLsArgs,
	buildSendKeyArgs,
	buildSendTextArgs,
	herdrBinary,
	herdrWorkspace,
	kittyBaseArgs,
	parseArguments,
	parseHerdrTab,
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

const HERDR_ENV = { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w1", HERDR_BIN_PATH: "/opt/herdr" }

test("inside a herdr pane the tab, shell, read, persona and close commands target the pane", () => {
	assert.equal(herdrWorkspace(HERDR_ENV), "w1")
	assert.equal(herdrBinary(HERDR_ENV), "/opt/herdr")
	assert.equal(herdrBinary({}), "herdr")
	assert.deepEqual(buildHerdrTabCreateArgs(HERDR_ENV, "/home/dona/Proyectos/koru", "dona"), [
		"tab",
		"create",
		"--workspace",
		"w1",
		"--cwd",
		"/home/dona/Proyectos/koru",
		"--label",
		"dona",
		"--no-focus",
	])
	assert.deepEqual(buildHerdrShellArgs(HERDR_ENV, "w1:p9"), ["pane", "run", "w1:p9", "gentle-shell"])
	assert.deepEqual(buildHerdrReadArgs(HERDR_ENV, "w1:p9"), ["pane", "read", "w1:p9", "--source", "visible"])
	assert.deepEqual(buildHerdrPersonaArgs(HERDR_ENV, "w1:p9", "dona"), [
		"pane",
		"run",
		"w1:p9",
		"/gentle:session-persona dona",
	])
	assert.deepEqual(buildHerdrCloseArgs(HERDR_ENV, "w1:t9"), ["tab", "close", "w1:t9"])
})

test("outside herdr every herdr command is unavailable and kitty stays the transport", () => {
	assert.equal(herdrWorkspace({}), undefined)
	assert.equal(herdrWorkspace({ HERDR_ENV: "1" }), undefined)
	assert.equal(buildHerdrTabCreateArgs({}, "/tmp", "dona"), undefined)
	assert.equal(buildHerdrShellArgs({}, "w1:p9"), undefined)
	assert.equal(buildHerdrReadArgs({}, "w1:p9"), undefined)
	assert.equal(buildHerdrPersonaArgs({}, "w1:p9", "dona"), undefined)
	assert.equal(buildHerdrCloseArgs({}, "w1:t9"), undefined)
})

test("the herdr tab output is read back as the tab and its root pane", () => {
	const stdout = JSON.stringify({
		id: "cli:tab:create",
		result: { tab: { tab_id: "w1:t9" }, root_pane: { pane_id: "w1:p9" } },
	})
	assert.deepEqual(parseHerdrTab(stdout), { tabId: "w1:t9", paneId: "w1:p9" })
	assert.equal(parseHerdrTab("not json"), undefined)
	assert.equal(parseHerdrTab(JSON.stringify({ result: { tab: {} } })), undefined)
})
