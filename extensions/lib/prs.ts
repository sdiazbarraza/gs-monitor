/**
 * Read-only view of the open pull requests of the repository of the current directory.
 *
 * `gh pr list --json number,title,statusCheckRollup` runs per refresh with a timeout, and its output is
 * parsed defensively: a missing `gh`, an unauthenticated `gh`, a directory that is not a Git repository
 * or an unexpected payload all degrade to a single "no disponible" line carrying the cause.
 */

import type { Exec, ExecResult } from "./exec.ts"
import { degradedLine, errorCause, firstLine } from "./monitor.ts"

/** Default refresh interval of the pull-request monitor. */
export const PR_INTERVAL_MS = 60_000
export const PR_JSON_FIELDS = "number,title,statusCheckRollup"
export const GIT_TIMEOUT_MS = 5_000
export const GH_TIMEOUT_MS = 20_000

export type CheckSummary = "ok" | "pendiente" | "falla" | "sin checks"

export interface PullRequestSummary {
	number: number
	title: string
	checks: CheckSummary
}

/** Conclusions and status-context states that mean "this check failed". */
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"])
/** Values that mean the check has not finished yet. */
const RUNNING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING"])

/**
 * Collapses `statusCheckRollup` into one state. A failure wins over a pending check, and a value the
 * GitHub API adds later counts as pending rather than as green.
 */
export function summarizeChecks(rollup: unknown): CheckSummary {
	if (!Array.isArray(rollup) || rollup.length === 0) return "sin checks"

	let failed = false
	let running = false
	for (const item of rollup) {
		if (typeof item !== "object" || item === null) continue
		const record = item as Record<string, unknown>
		const status = upper(record.status)
		const outcome = upper(record.conclusion) ?? upper(record.state)

		// A CheckRun that has not completed is running, whatever its (null) conclusion says today.
		if (status !== undefined && status !== "COMPLETED") {
			running = true
			continue
		}
		if (outcome === undefined) {
			// COMPLETED without a conclusion, or an entry with no state at all: not confirmed green.
			if (status === undefined) continue
			running = true
			continue
		}
		if (FAILED.has(outcome)) {
			failed = true
			continue
		}
		if (RUNNING.has(outcome)) {
			running = true
			continue
		}
		if (outcome === "SUCCESS" || outcome === "NEUTRAL" || outcome === "SKIPPED") continue
		running = true
	}

	if (failed) return "falla"
	if (running) return "pendiente"
	return "ok"
}

export interface PullRequestsParse {
	pullRequests: PullRequestSummary[]
}

export interface PullRequestsParseError {
	error: string
}

/** Parses `gh pr list` output; entries without a numeric number are skipped, never rendered as `#undefined`. */
export function parsePullRequests(stdout: string): PullRequestsParse | PullRequestsParseError {
	let value: unknown
	try {
		value = JSON.parse(stdout)
	} catch (error) {
		return { error: `no es JSON (${errorCause(error)})` }
	}
	if (!Array.isArray(value)) return { error: "se esperaba una lista de pull requests" }

	const pullRequests: PullRequestSummary[] = []
	for (const item of value) {
		if (typeof item !== "object" || item === null) continue
		const record = item as Record<string, unknown>
		if (typeof record.number !== "number") continue
		pullRequests.push({
			number: record.number,
			title: typeof record.title === "string" ? record.title.trim() : "",
			checks: summarizeChecks(record.statusCheckRollup),
		})
	}
	return { pullRequests }
}

/** The status line (count) plus one line per pull request (number, title, check state). */
export function formatPullRequestLines(pullRequests: PullRequestSummary[], command = "pr-monitor"): string[] {
	const header =
		pullRequests.length === 0
			? `${command} · sin pull requests abiertos`
			: `${command} · ${pullRequests.length} ${pullRequests.length === 1 ? "pull request abierto" : "pull requests abiertos"}`
	return [
		header,
		...pullRequests.map(
			(pullRequest) =>
				`#${pullRequest.number} · ${pullRequest.title || "(sin título)"} · checks: ${pullRequest.checks}`,
		),
	]
}

export interface LoadPullRequestsOptions {
	cwd: string
	exec: Exec
	command?: string
	gitTimeoutMs?: number
	ghTimeoutMs?: number
}
/** Resolves the repository of `cwd` and lists its open pull requests. Returns lines; never throws. */
export async function loadPullRequests(options: LoadPullRequestsOptions): Promise<string[]> {
	const command = options.command ?? "pr-monitor"
	const exec = options.exec

	const git = await run(exec, "git", ["rev-parse", "--show-toplevel"], options.cwd, options.gitTimeoutMs ?? GIT_TIMEOUT_MS)
	if (git.error?.code === "ENOENT") return [degradedLine(command, "git no está instalado")]
	const repoRoot = git.status === 0 ? git.stdout.trim() : ""
	if (repoRoot.length === 0) {
		const cause = firstLine(git.stderr) || firstLine(git.error?.message ?? "") || `git exit ${git.status ?? "sin código"}`
		return [degradedLine(command, `${options.cwd} no es un repositorio Git (${cause})`)]
	}

	const list = await run(
		exec,
		"gh",
		["pr", "list", "--json", PR_JSON_FIELDS],
		repoRoot,
		options.ghTimeoutMs ?? GH_TIMEOUT_MS,
	)
	if (list.error?.code === "ENOENT") return [degradedLine(command, "gh no está instalado")]
	if (list.error?.timedOut === true) {
		return [degradedLine(command, `gh pr list no respondió en ${options.ghTimeoutMs ?? GH_TIMEOUT_MS} ms`)]
	}
	if (list.status !== 0) {
		const cause = firstLine(list.stderr) || firstLine(list.error?.message ?? "") || `gh exit ${list.status ?? "sin código"}`
		return [degradedLine(command, `gh pr list falló: ${cause}`)]
	}

	const parsed = parsePullRequests(list.stdout)
	if ("error" in parsed) return [degradedLine(command, `gh pr list devolvió una respuesta inesperada: ${parsed.error}`)]

	return formatPullRequestLines(parsed.pullRequests, command)
}

/** One command, with every failure mode folded into a result the caller can report. */
async function run(exec: Exec, command: string, args: string[], cwd: string, timeoutMs: number): Promise<ExecResult> {
	try {
		return await exec(command, args, { cwd, timeoutMs })
	} catch (error) {
		return { status: null, stdout: "", stderr: "", error: { message: errorCause(error) } }
	}
}

function upper(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value.toUpperCase() : undefined
}
