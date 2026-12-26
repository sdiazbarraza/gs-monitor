import { test } from "node:test"
import assert from "node:assert/strict"

const CWD = "/repo/proyecto"

// ---------------------------------------------------------------- S3/S4: explicit classification and profile map

test("S3/S4: tool classification and work-profile map are explicit and cover writes, tests, builds, containers and reads", async () => {
	const guard = (await import("../extensions/lib/delegation-guard.ts")) as unknown as {
		WORK_PROFILES: Record<string, string>
		classifyToolEvent(
			event: { toolName?: string; args?: Record<string, unknown> },
			cwd?: string,
		): { kind: string; delegable: boolean; path?: string; command?: string } | undefined
	}
	assert.equal(guard.WORK_PROFILES.write, "gentle-ai-worker")
	assert.equal(guard.WORK_PROFILES.test, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.build, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.container, "gentle-ai-runner")
	assert.equal(guard.WORK_PROFILES.read, "gentle-ai-explore")

	const write = guard.classifyToolEvent({ toolName: "write", args: { path: `${CWD}/src/a.ts` } }, CWD)
	assert.deepEqual({ kind: write?.kind, delegable: write?.delegable, path: write?.path }, { kind: "write", delegable: true, path: "src/a.ts" })
	const edit = guard.classifyToolEvent({ toolName: "edit", args: { path: "src/b.ts" } }, CWD)
	assert.deepEqual({ kind: edit?.kind, delegable: edit?.delegable, path: edit?.path }, { kind: "write", delegable: true, path: "src/b.ts" })
	const testCall = guard.classifyToolEvent({ toolName: "bash", args: { command: "npm test" } }, CWD)
	assert.deepEqual({ kind: testCall?.kind, delegable: testCall?.delegable, command: testCall?.command }, { kind: "test", delegable: true, command: "npm test" })
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "pnpm build" } }, CWD)?.kind, "build")
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "kubectl get pods" } }, CWD)?.kind, "container")
	const read = guard.classifyToolEvent({ toolName: "read", args: { path: "src/a.ts" } }, CWD)
	assert.equal(read?.kind, "read")
	assert.equal(read?.delegable, false)
	assert.equal(guard.classifyToolEvent({ toolName: "bash", args: { command: "git status" } }, CWD)?.delegable, false)
})
