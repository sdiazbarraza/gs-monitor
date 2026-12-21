import { test } from "node:test"
import assert from "node:assert/strict"
import { monitorRegistry as primary } from "../extensions/lib/registry.ts"

test("every extension entry point shares one monitor registry even when each load evaluates its own module copy", async () => {
	const left = await import("../extensions/lib/registry.ts?extension=left")
	const right = await import("../extensions/lib/registry.ts?extension=right")
	assert.equal(left.monitorRegistry, primary, "a second evaluation must reuse the process-wide registry")
	assert.equal(right.monitorRegistry, left.monitorRegistry)

	let started = 0
	left.monitorRegistry.register({
		name: "shared-registry-probe",
		async start() {
			started += 1
		},
		stop() {},
	})
	try {
		const seen = right.monitorRegistry.get("shared-registry-probe")
		assert.ok(seen, "a monitor registered by one extension copy must be visible to the /gs-monitor aggregator copy")
		await right.monitorRegistry.start("shared-registry-probe", {
			ui: { notify() {}, setStatus() {}, setWidget() {} },
			cwd: process.cwd(),
		})
		assert.equal(started, 1)
	} finally {
		right.monitorRegistry.stop("shared-registry-probe")
	}
})
