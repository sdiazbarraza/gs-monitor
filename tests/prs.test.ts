import { test } from "node:test"
import assert from "node:assert/strict"
import {
	formatPullRequestLines,
	loadPullRequests,
	parsePullRequests,
	summarizeChecks,
} from "../extensions/lib/prs.ts"
import type { Exec, ExecResult } from "../extensions/lib/exec.ts"

const REPO = "/home/dona/Proyectos/gs-monitor"

interface Call {
	command: string
	args: string[]
	cwd: string
	timeoutMs: number
}

interface StubOptions {
	repoRoot?: string | null
	repoError?: { code?: string; message: string }
	ghMissing?: boolean
	gh?: unknown
	ghStdout?: string
	ghStderr?: string
	ghStatus?: number
	ghThrows?: string
}

function stubExec(options: StubOptions): { exec: Exec; calls: Call[] } {
	const calls: Call[] = []
	const exec: Exec = async (command, args, settings) => {
		calls.push({ command, args: [...args], cwd: settings.cwd, timeoutMs: settings.timeoutMs })
		if (command === "git") {
			if (options.repoError !== undefined) {
				return { status: null, stdout: "", stderr: "", error: options.repoError }
			}
			if (options.repoRoot === null || options.repoRoot === undefined) {
				return {
					status: 128,
					stdout: "",
					stderr: "fatal: not a git repository (or any of the parent directories): .git",
				}
			}
			return { status: 0, stdout: `${options.repoRoot}\n`, stderr: "" } satisfies ExecResult
		}
		if (options.ghThrows !== undefined) throw new Error(options.ghThrows)
		if (options.ghMissing === true) {
			return { status: null, stdout: "", stderr: "", error: { code: "ENOENT", message: "spawn gh ENOENT" } }
		}
		if (options.ghStatus !== undefined && options.ghStatus !== 0) {
			return { status: options.ghStatus, stdout: options.ghStdout ?? "", stderr: options.ghStderr ?? "" }
		}
		const stdout = options.ghStdout ?? JSON.stringify(options.gh ?? [])
		return { status: 0, stdout, stderr: options.ghStderr ?? "" } satisfies ExecResult
	}
	return { exec, calls }
}

test("reads the status of every check run and status context", () => {
	assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "SUCCESS" }]), "ok")
	assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "NEUTRAL" }]), "ok")
	assert.equal(summarizeChecks([{ state: "SUCCESS" }]), "ok")
	assert.equal(summarizeChecks([{ status: "IN_PROGRESS", conclusion: null }]), "pendiente")
	assert.equal(summarizeChecks([{ state: "PENDING" }]), "pendiente")
	assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "FAILURE" }]), "falla")
	assert.equal(summarizeChecks([{ state: "ERROR" }]), "falla")
	assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "CANCELLED" }]), "falla")
	assert.equal(summarizeChecks([]), "sin checks")
	assert.equal(summarizeChecks(undefined), "sin checks")
})

test("a failing check wins over a pending one, and an unknown state counts as pending", () => {
	assert.equal(
		summarizeChecks([{ status: "IN_PROGRESS" }, { status: "COMPLETED", conclusion: "FAILURE" }]),
		"falla",
	)
	assert.equal(summarizeChecks([{ status: "COMPLETED", conclusion: "SOMETHING_NEW" }]), "pendiente")
})

test("parses the gh pr list JSON into number, title and check state", () => {
	const parsed = parsePullRequests(
		JSON.stringify([
			{
				number: 12,
				title: "Fix the flaky login test",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }],
			},
			{
				number: 13,
				title: "Add PR monitor",
				statusCheckRollup: [{ status: "COMPLETED", conclusion: "FAILURE" }],
			},
		]),
	)

	assert.ok("pullRequests" in parsed)
	const anomaly =
		"ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: session:dona, session:yoly, session:polar, session:sombra, session:chongo)"
	assert.deepEqual(parsed.pullRequests, [
		{
			number: 12,
			title: "Fix the flaky login test",
			checks: "ok",
			branch: "",
			head: "",
			changedLines: 0,
			conflict: false,
			reviewRequested: false,
			rddConsentPending: false,
			labels: [],
			approvedByReview: false,
			approvedByLabel: false,
			approved: false,
			mergeable: false,
			commented: false,
			actionReasons: ["missing-session"],
			missingLabel: "status:approved",
			sessionAnomaly: anomaly,
		},
		{
			number: 13,
			title: "Add PR monitor",
			checks: "falla",
			branch: "",
			head: "",
			changedLines: 0,
			conflict: false,
			reviewRequested: false,
			rddConsentPending: false,
			labels: [],
			approvedByReview: false,
			approvedByLabel: false,
			approved: false,
			mergeable: false,
			commented: false,
			actionReasons: ["red-ci", "missing-session"],
			missingLabel: "status:approved",
			sessionAnomaly: anomaly,
		},
	])
})

test("parse refuses output that is not a JSON list of pull requests", () => {
	const notJson = parsePullRequests("gh: not found")
	assert.ok("error" in notJson)
	const notList = parsePullRequests('{"number":1}')
	assert.ok("error" in notList)
})

test("parse skips entries without a numeric number", () => {
	const parsed = parsePullRequests(JSON.stringify([{ title: "no number" }, { number: 7, title: "ok" }]))
	assert.ok("pullRequests" in parsed)
	assert.equal(parsed.pullRequests.length, 1)
	assert.equal(parsed.pullRequests[0]?.number, 7)
})

test("renders one line per pull request under a count line", () => {
	assert.deepEqual(
		formatPullRequestLines([
			{ number: 12, title: "Fix the flaky login test", checks: "ok" },
			{ number: 13, title: "Add PR monitor", checks: "falla" },
		]),
		[
			"pr-monitor · 2 pull requests abiertos",
			"#12 · Fix the flaky login test · checks: ok",
			"#13 · Add PR monitor · checks: falla",
		],
	)
})

test("renders the singular, the empty list and a title-less pull request", () => {
	assert.deepEqual(formatPullRequestLines([{ number: 4, title: "Only one", checks: "sin checks" }]), [
		"pr-monitor · 1 pull request abierto",
		"#4 · Only one · checks: sin checks",
	])
	assert.deepEqual(formatPullRequestLines([]), ["pr-monitor · sin pull requests abiertos"])
})

test("runs git for the repository and gh for the open pull requests", async () => {
	const { exec, calls } = stubExec({
		repoRoot: REPO,
		gh: [{ number: 1, title: "One", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }],
	})

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.deepEqual(calls.map((call) => [call.command, call.args]), [
		["git", ["rev-parse", "--show-toplevel"]],
		[
			"gh",
			[
				"pr",
				"list",
				"--json",
				"number,title,headRefName,headRefOid,statusCheckRollup,additions,deletions,labels,reviewDecision,reviews,comments,reviewRequests,mergeable,mergeStateStatus",
			],
		],
	])
	assert.equal(calls[0]?.cwd, REPO)
	assert.equal(calls[1]?.cwd, REPO)
	assert.deepEqual(lines, [
		"pr-monitor · 1 pull request abierto",
		"#1 · One · checks: ok · rama: no disponible · head: no disponible · líneas cambiadas: 0 · revisión pedida: no · " +
			"sin aprobación · no mergeable: falta label status:approved · " +
			"ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: session:dona, session:yoly, session:polar, session:sombra, session:chongo) · " +
			"aviso PENDIENTE: anomalía de sesión",
	])
})

test("a directory that is not a Git repository degrades to one line with the cause", async () => {
	const { exec, calls } = stubExec({ repoRoot: null })

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.equal(calls.length, 1)
	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^pr-monitor · no disponible: .*no es un repositorio Git/)
	assert.match(lines[0] ?? "", /not a git repository/)
})

test("a missing gh degrades to one line with the cause", async () => {
	const { exec } = stubExec({ repoRoot: REPO, ghMissing: true })

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.deepEqual(lines, ["pr-monitor · no disponible: gh no está instalado"])
})

test("an unauthenticated gh degrades to one line carrying its stderr", async () => {
	const { exec } = stubExec({
		repoRoot: REPO,
		ghStatus: 1,
		ghStderr: "HTTP 401: Requires authentication (https://api.github.com/graphql)\n",
	})

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^pr-monitor · no disponible: gh pr list falló: HTTP 401: Requires authentication/)
})

test("output that is not JSON degrades to one line", async () => {
	const { exec } = stubExec({ repoRoot: REPO, ghStdout: "<html>not json</html>" })

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^pr-monitor · no disponible: /)
})

test("a failing exec never throws out of the loader", async () => {
	const { exec } = stubExec({ repoRoot: REPO, ghThrows: "boom" })

	const lines = await loadPullRequests({ cwd: REPO, exec })

	assert.equal(lines.length, 1)
	assert.match(lines[0] ?? "", /^pr-monitor · no disponible: /)
})
