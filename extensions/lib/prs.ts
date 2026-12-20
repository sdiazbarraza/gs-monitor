/**
 * Read-only view of the open pull requests of the repository of the current directory.
 *
 * `gh pr list --json number,title,headRefName,headRefOid,statusCheckRollup,additions,deletions,labels,reviewDecision,
 * reviews,comments,reviewRequests,mergeable,mergeStateStatus` runs per refresh with a timeout (cached in process memory
 * for a TTL, S24), and its output is parsed defensively: a missing `gh`, an unauthenticated `gh`, a directory that is
 * not a Git repository or an unexpected payload all degrade to a single "no disponible" line carrying the cause.
 *
 * ## Merge policy (reported, never applied)
 *
 * - A pull request is mergeable ONLY when it carries the label `status:approved`; without it the report says
 *   `no mergeable: falta label status:approved`.
 * - The responsible session comes from the label `session:<name>` (`dona`, `yoly`, `polar`, `sombra`, `chongo`);
 *   only that session merges it. A pull request missing a valid `session:<name>` is reported as a blocking anomaly.
 * - The monitor never merges, comments, pushes or edits labels: it only reads with `gh pr list` and reports.
 */

import type { Exec, ExecResult } from "./exec.ts"
import { degradedLine, errorCause, firstLine } from "./monitor.ts"

/** Default refresh interval of the pull-request monitor. */
export const PR_INTERVAL_MS = 60_000
export const PR_JSON_FIELDS =
	"number,title,headRefName,headRefOid,statusCheckRollup,additions,deletions,labels,reviewDecision,reviews,comments,reviewRequests,mergeable,mergeStateStatus"
export const GIT_TIMEOUT_MS = 5_000
export const GH_TIMEOUT_MS = 20_000
/** TTL of the in-memory gh state cache (S24). */
export const GH_CACHE_TTL_MS = 60_000
/** Environment override of the gh state cache TTL in milliseconds (S24). */
export const GH_CACHE_TTL_ENV = "GS_MONITOR_GH_CACHE_TTL_MS"

/** The only label that makes a pull request mergeable. */
export const APPROVED_LABEL = "status:approved"
/** The label names whose session may merge a pull request. */
export const KNOWN_SESSION_NAMES = ["dona", "yoly", "polar", "sombra", "chongo"] as const
/** The blocking anomaly reported when a pull request lacks a valid `session:<name>` label. */
export const SESSION_LABEL_ANOMALY = `ANOMALÍA BLOQUEANTE: falta label session:<name> (válidas: ${KNOWN_SESSION_NAMES.map((name) => `session:${name}`).join(", ")})`

export type CheckSummary = "ok" | "pendiente" | "falla" | "sin checks"
export type PrActionReason = "approved" | "commented" | "red-ci" | "missing-session"

export interface PullRequestSummary {
	number: number
	title: string
	checks: CheckSummary
	branch: string
	head: string
	changedLines: number
	conflict: boolean
	reviewRequested: boolean
	rddConsentPending: boolean
	labels: string[]
	approvedByReview: boolean
	approvedByLabel: boolean
	approved: boolean
	mergeable: boolean
	missingLabel?: string
	responsibleSession?: string
	sessionAnomaly?: string
	commented: boolean
	commentFingerprint?: string
	actionReasons: PrActionReason[]
}

/** Conclusions and status-context states that mean "this check failed". */
const FAILED = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR", "STALE"])
/** Values that mean the check has not finished yet. */
const RUNNING = new Set(["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "REQUESTED", "WAITING"])
const REASON_ORDER: PrActionReason[] = ["approved", "commented", "red-ci", "missing-session"]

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
		pullRequests.push(pullRequestOf(record))
	}
	return { pullRequests }
}

/** Builds the report view of one pull request: checks, labels, review, comments and merge policy. */
function pullRequestOf(record: Record<string, unknown>): PullRequestSummary {
	const labels = labelsOf(record.labels)
	const lowered = labels.map((label) => label.toLowerCase())
	const approvedByLabel = lowered.includes(APPROVED_LABEL)
	const reviews = arrayOf(record.reviews)
	const reviewDecision = upper(record.reviewDecision)
	const approvedByReview =
		reviewDecision !== undefined
			? reviewDecision === "APPROVED"
			: reviews.some((review) => upper(review.state) === "APPROVED")
	const approved = approvedByReview || approvedByLabel
	const mergeable = approvedByLabel
	const missingLabel = mergeable ? undefined : APPROVED_LABEL
	const responsibleSession = responsibleSessionOf(lowered)
	const sessionAnomaly = responsibleSession === undefined ? SESSION_LABEL_ANOMALY : undefined
	const comments = commentStateOf(record)
	const checks = summarizeChecks(record.statusCheckRollup)
	const additions = nonNegative(record.additions)
	const deletions = nonNegative(record.deletions)
	const changedLines =
		typeof record.changedLines === "number" && Number.isFinite(record.changedLines)
			? Math.max(0, Math.floor(record.changedLines))
			: additions + deletions
	const branch = stringOf(record.headRefName) ?? ""
	const head = stringOf(record.headRefOid) ?? branch
	const mergeableValue = upper(record.mergeable)
	const mergeStateStatus = upper(record.mergeStateStatus)
	const conflict =
		record.conflict === true ||
		record.hasConflict === true ||
		mergeableValue === "CONFLICTING" ||
		mergeStateStatus === "DIRTY"
	const reviewRequests = arrayOf(record.reviewRequests)
	const reviewRequested =
		record.reviewRequested === true || reviewDecision === "REVIEW_REQUIRED" || reviewRequests.length > 0
	const rddConsentPending = record.rddConsentPending === true || lowered.some(isRddConsentLabel)

	const reasons = new Set<PrActionReason>()
	if (approved) reasons.add("approved")
	if (comments.commented) reasons.add("commented")
	if (checks === "falla") reasons.add("red-ci")
	if (responsibleSession === undefined) reasons.add("missing-session")

	const summary: PullRequestSummary = {
		number: record.number as number,
		title: typeof record.title === "string" ? record.title.trim() : "",
		checks,
		branch,
		head,
		changedLines,
		conflict,
		reviewRequested,
		rddConsentPending,
		labels,
		approvedByReview,
		approvedByLabel,
		approved,
		mergeable,
		commented: comments.commented,
		actionReasons: REASON_ORDER.filter((reason) => reasons.has(reason)),
	}
	if (missingLabel !== undefined) summary.missingLabel = missingLabel
	if (responsibleSession !== undefined) summary.responsibleSession = responsibleSession
	if (sessionAnomaly !== undefined) summary.sessionAnomaly = sessionAnomaly
	if (comments.fingerprint !== undefined) summary.commentFingerprint = comments.fingerprint
	return summary
}

function nonNegative(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 0
	return Math.max(0, Math.floor(value))
}

function stringOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

function isRddConsentLabel(label: string): boolean {
	return (
		label === "rdd:review-consent" ||
		label === "rdd-review-consent" ||
		label === "review:rdd-consent" ||
		label.includes("review-consent") ||
		(label.includes("rdd") && label.includes("consent"))
	)
}

function labelsOf(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	const labels: string[] = []
	for (const item of value) {
		if (typeof item === "string") {
			const name = firstLine(item)
			if (name.length > 0) labels.push(name)
			continue
		}
		if (typeof item !== "object" || item === null) continue
		const name = (item as Record<string, unknown>).name
		if (typeof name === "string") {
			const line = firstLine(name)
			if (line.length > 0) labels.push(line)
		}
	}
	return labels
}

function responsibleSessionOf(loweredLabels: readonly string[]): string | undefined {
	for (const label of loweredLabels) {
		if (!label.startsWith("session:")) continue
		const name = label.slice("session:".length).trim()
		if ((KNOWN_SESSION_NAMES as readonly string[]).includes(name)) return name
	}
	return undefined
}

function arrayOf(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) return []
	return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
}

interface CommentState {
	commented: boolean
	fingerprint?: string
}

/**
 * Issue comments (`comments`) plus comment-bearing reviews (`reviews`): a review with state `COMMENTED`,
 * `CHANGES_REQUESTED` or a non-empty body counts as a review comment. The fingerprint changes whenever the comment
 * or review set does, so a pending notice updates on new activity and disappears when the comments go.
 */
function commentStateOf(record: Record<string, unknown>): CommentState {
	const tokens: string[] = []
	const comments = record.comments
	if (Array.isArray(comments)) {
		for (let index = 0; index < comments.length; index += 1) {
			const item = comments[index]
			if (typeof item === "object" && item !== null) {
				const comment = item as Record<string, unknown>
				tokens.push(`issue:${tokenOf(comment, index)}`)
			} else {
				tokens.push(`issue:${index}`)
			}
		}
	} else if (typeof comments === "number" && Number.isFinite(comments) && comments > 0) {
		tokens.push(`issue-count:${Math.floor(comments)}`)
	}
	for (let index = 0; index < arrayOf(record.reviews).length; index += 1) {
		const review = arrayOf(record.reviews)[index]
		const state = upper(review.state)
		const hasBody = typeof review.body === "string" && review.body.trim().length > 0
		if (state !== "COMMENTED" && state !== "CHANGES_REQUESTED" && !hasBody) continue
		tokens.push(`review:${tokenOf(review, index)}`)
	}
	if (tokens.length === 0) return { commented: false }
	const joined = tokens.join("|")
	return {
		commented: true,
		fingerprint: joined.length <= 160 ? joined : `${joined.slice(0, 159)}…`,
	}
}

function tokenOf(record: Record<string, unknown>, index: number): string {
	const id = record.id ?? record.databaseId
	if (typeof id === "string" || typeof id === "number") return String(id)
	const at = record.createdAt ?? record.submittedAt
	if (typeof at === "string") return at
	const state = upper(record.state)
	return [state ?? "", String(index)].filter((part) => part.length > 0).join("-")
}

/** The status line (count) plus one line per pull request (number, title, checks, approval, merge policy, session). */
export function formatPullRequestLines(pullRequests: PullRequestSummary[], command = "pr-monitor"): string[] {
	const header =
		pullRequests.length === 0
			? `${command} · sin pull requests abiertos`
			: `${command} · ${pullRequests.length} ${pullRequests.length === 1 ? "pull request abierto" : "pull requests abiertos"}`
	return [header, ...pullRequests.map((pullRequest) => formatPullRequestLine(pullRequest))]
}

/** One pull request line, with the observation fields, merge policy and responsible session. */
export function formatPullRequestLine(pullRequest: PullRequestSummary): string {
	// Backwards-compatible minimal rendering when callers pass only the original three fields.
	const raw = pullRequest as Partial<PullRequestSummary>
	const legacy = raw.labels === undefined && raw.actionReasons === undefined && raw.branch === undefined
	if (legacy) {
		return `#${pullRequest.number} · ${pullRequest.title || "(sin título)"} · checks: ${pullRequest.checks}`
	}
	const reasons = Array.isArray(pullRequest.actionReasons) ? pullRequest.actionReasons : []
	const parts = [
		`#${pullRequest.number}`,
		pullRequest.title || "(sin título)",
		`checks: ${pullRequest.checks}`,
		`rama: ${pullRequest.branch || "no disponible"}`,
		`head: ${pullRequest.head || "no disponible"}`,
		`líneas cambiadas: ${pullRequest.changedLines ?? 0}`,
		`revisión pedida: ${pullRequest.reviewRequested === true ? "sí" : "no"}`,
		approvalText(pullRequest),
		pullRequest.mergeable
			? "mergeable: sí"
			: `no mergeable: falta label ${pullRequest.missingLabel ?? APPROVED_LABEL}`,
		pullRequest.responsibleSession === undefined
			? (pullRequest.sessionAnomaly ?? SESSION_LABEL_ANOMALY)
			: `sesión responsable: session:${pullRequest.responsibleSession}`,
	]
	if (reasons.length > 0) {
		parts.push(`aviso PENDIENTE: ${reasons.map(reasonLabel).join(", ")}`)
	}
	return parts.join(" · ")
}

/** The human wording of one actionable reason, shared by the report and the pending reminder. */
export function reasonLabel(reason: PrActionReason): string {
	switch (reason) {
		case "approved":
			return "aprobado"
		case "commented":
			return "comentarios nuevos"
		case "red-ci":
			return "CI en rojo"
		case "missing-session":
			return "anomalía de sesión"
	}
}

function approvalText(pullRequest: PullRequestSummary): string {
	if (pullRequest.approvedByReview) return "revisión aprobada"
	if (pullRequest.approvedByLabel) return `label ${APPROVED_LABEL}`
	return "sin aprobación"
}

export interface LoadPullRequestsOptions {
	cwd: string
	exec: Exec
	command?: string
	gitTimeoutMs?: number
	ghTimeoutMs?: number
	/** In-memory TTL cache of the gh state; when omitted every call reads git and gh (S24). */
	cache?: GhStateCache
	nowMs?: number
}

/** In-memory, bounded-TTL cache of the parsed gh state per directory, never written to disk (S24). */
export interface GhStateCache {
	get(key: string, nowMs: number): PullRequestReport | undefined
	set(key: string, nowMs: number, report: PullRequestReport): void
}

/** Creates a gh state cache that lives only in process memory and expires entries after `ttlMs`. */
export function createGhStateCache(ttlMs: number): GhStateCache {
	const entries = new Map<string, { atMs: number; report: PullRequestReport }>()
	return {
		get(key, nowMs) {
			const entry = entries.get(key)
			if (entry === undefined || nowMs - entry.atMs >= ttlMs) return undefined
			return entry.report
		},
		set(key, nowMs, report) {
			entries.set(key, { atMs: nowMs, report })
		},
	}
}

export interface PullRequestReport {
	lines: string[]
	pullRequests: PullRequestSummary[]
	repoRoot?: string
	/** True when the read degraded to one no disponible line: callers keep existing notices untouched. */
	degraded: boolean
}

/** Resolves the repository of `cwd`, lists its open pull requests and returns the lines plus the structured view. */
export async function loadPullRequestReport(options: LoadPullRequestsOptions): Promise<PullRequestReport> {
	const command = options.command ?? "pr-monitor"
	const exec = options.exec
	const nowMs = options.nowMs ?? Date.now()
	const cacheKey = options.cwd
	const cached = options.cache?.get(cacheKey, nowMs)
	if (cached !== undefined) return cached
	const degraded = (lines: string[]): PullRequestReport => ({ lines, pullRequests: [], degraded: true })

	const git = await run(exec, "git", ["rev-parse", "--show-toplevel"], options.cwd, options.gitTimeoutMs ?? GIT_TIMEOUT_MS)
	if (git.error?.code === "ENOENT") return degraded([degradedLine(command, "git no está instalado")])
	const repoRoot = git.status === 0 ? git.stdout.trim() : ""
	if (repoRoot.length === 0) {
		const cause = firstLine(git.stderr) || firstLine(git.error?.message ?? "") || `git exit ${git.status ?? "sin código"}`
		return degraded([degradedLine(command, `${options.cwd} no es un repositorio Git (${cause})`)])
	}

	const list = await run(
		exec,
		"gh",
		["pr", "list", "--json", PR_JSON_FIELDS],
		repoRoot,
		options.ghTimeoutMs ?? GH_TIMEOUT_MS,
	)
	if (list.error?.code === "ENOENT") return degraded([degradedLine(command, "gh no está instalado")])
	if (list.error?.timedOut === true) {
		return degraded([degradedLine(command, `gh pr list no respondió en ${options.ghTimeoutMs ?? GH_TIMEOUT_MS} ms`)])
	}
	if (list.status !== 0) {
		const cause = firstLine(list.stderr) || firstLine(list.error?.message ?? "") || `gh exit ${list.status ?? "sin código"}`
		return degraded([degradedLine(command, `gh pr list falló: ${cause}`)])
	}

	const parsed = parsePullRequests(list.stdout)
	if ("error" in parsed) {
		return degraded([degradedLine(command, `gh pr list devolvió una respuesta inesperada: ${parsed.error}`)])
	}

	const report: PullRequestReport = {
		lines: formatPullRequestLines(parsed.pullRequests, command),
		pullRequests: parsed.pullRequests,
		repoRoot,
		degraded: false,
	}
	options.cache?.set(cacheKey, nowMs, report)
	return report
}

/** Resolves the repository of `cwd` and lists its open pull requests. Returns lines; never throws. */
export async function loadPullRequests(options: LoadPullRequestsOptions): Promise<string[]> {
	return (await loadPullRequestReport(options)).lines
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
