import { test } from "node:test"
import assert from "node:assert/strict"
import { parseMonitorArgument } from "../extensions/lib/command.ts"
import { readIntervalMs } from "../extensions/lib/env.ts"

test("/session-monitor on asks for activation", () => {
	assert.deepEqual(parseMonitorArgument("session-monitor", "on"), { action: "on" })
})

test("/pr-monitor off asks for deactivation", () => {
	assert.deepEqual(parseMonitorArgument("pr-monitor", "off"), { action: "off" })
})

test("trims surrounding space and accepts upper case", () => {
	assert.deepEqual(parseMonitorArgument("session-monitor", "  ON  "), { action: "on" })
})

test("no argument returns the usage of that command", () => {
	const parsed = parseMonitorArgument("session-monitor", "")
	assert.ok("usage" in parsed)
	assert.match(parsed.usage, /\/session-monitor on\|off/)
})

test("an undefined argument is the same as no argument", () => {
	const parsed = parseMonitorArgument("pr-monitor", undefined)
	assert.ok("usage" in parsed)
	assert.match(parsed.usage, /\/pr-monitor on\|off/)
})

test("an unknown argument returns the usage naming it", () => {
	const parsed = parseMonitorArgument("pr-monitor", "start")
	assert.ok("usage" in parsed)
	assert.match(parsed.usage, /"start"/)
	assert.match(parsed.usage, /\/pr-monitor on\|off/)
})

test("a valid interval override wins over the default", () => {
	assert.equal(readIntervalMs({ GS_MONITOR_PR_INTERVAL_MS: "5000" }, "GS_MONITOR_PR_INTERVAL_MS", 60_000), 5000)
})

test("interval overrides that are not a positive number fall back to the default", () => {
	for (const raw of ["0", "-5", "abc", "", "  "]) {
		assert.equal(
			readIntervalMs({ GS_MONITOR_PR_INTERVAL_MS: raw }, "GS_MONITOR_PR_INTERVAL_MS", 60_000),
			60_000,
			`override ${JSON.stringify(raw)} should fall back`,
		)
	}
	assert.equal(readIntervalMs({}, "GS_MONITOR_PR_INTERVAL_MS", 60_000), 60_000)
})
