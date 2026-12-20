/**
 * Pending PR notices: one durable record per open pull request watched by `pr-monitor` (S21-S24).
 *
 * ## Why a record per PR
 *
 * `pr-monitor` used to be only an announcement of the list of open pull requests. Now every watched PR owns a record
 * carrying the observed state — PR number, branch, head, check state, changed lines, requested review and conflict —
 * with a renewable observation clock and a registered closure that keeps the observed evidence.
 *
 * ## Rubric (S23)
 *
 * The record classifies the PR in priority order:
 *
 * 1. red checks or conflict -> `act` (actionable);
 * 2. more than 400 changed lines -> `split` into chained PRs (actionable);
 * 3. requested review or pending RDD review consent -> `escalate` to the human (actionable);
 * 4. checks still running -> `wait` without looping, renewing the observation (not actionable);
 * 5. nothing to do -> close the record with the observed evidence.
 *
 * ## Obligation and decision (S22)
 *
 * While a PR record addressed to the orchestrator session is actionable, the `turn_end` guard of `pr-monitor` does
 * not let the turn close; it re-injects the exact reminder as hidden context (`display: false`). The orchestrator
 * closes the record through the `resolvePrDecision` tool with action, reason, next step and evidence, or with
 * `type: "escalate"` carrying the question and alternatives exactly as they arrived. Validation runs before any
 * write, so a rejected call leaves the record intact.
 *
 * ## Store and failures (S24)
 *
 * Records live in one append-only log per PR (`pr-<number>.jsonl`) under `GS_MONITOR_PR_NOTICES_DIR`, else
 * `<notices root>/prs`. Writes are crash-consistent (temporary file, fsync, atomic rename) and fenced with the same
 * single-writer lease as the idle notice store. Any unreadable record degrades to a `no disponible` line with its
 * cause; the monitor is never broken.
 */

import { mkdirSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { MonitorEnv } from "./env.ts"
import {
	acquireMonitorNoticeWriter,
	writeFileAtomicSync,
	verifyNoticeWriter,
	type NoticeWriterLease,
} from "./idle-notice.ts"
import { firstLine } from "./monitor.ts"
import { resolveNoticeRoot } from "./idle-notice.ts"
import type { CheckSummary } from "./prs.ts"

/** Schema of one pending/closed PR notice record. */
export const PR_NOTICE_SCHEMA = "gs-monitor.pr-notice/v1"
/** Schema of the decision object stored inside a resolved PR notice. */
export const PR_DECISION_SCHEMA = "gs-monitor.pr-decision/v1"
/** The custom-message type the PR reminder is injected as (hidden context). */
export const PR_NOTICE_MESSAGE_TYPE = "gs-monitor.pr-notice"
/** Root override of the PR notice records; defaults to `<notices root>/prs`. */
export const PR_NOTICE_DIR_ENV = "GS_MONITOR_PR_NOTICES_DIR"
/** The tool the orchestrator calls to close an actionable PR notice with its decision (S22). */
export const RESOLVE_PR_DECISION_TOOL = "resolvePrDecision"
/** A PR with more than this many changed lines must split into chained PRs (S23). */
export const PR_SPLIT_LINES = 400

const LOG_SUFFIX = ".jsonl"
const MAX_LOG_ENTRIES = 16
const KEEP_LOG_ENTRIES = 8

/** The best-continuation rubric for PRs (S23), in priority order. */
export const PR_RUBRIC = [
	"1 · checks rojos o conflicto: actuar",
	"2 · PR de más de 400 líneas: dividir en PRs encadenados",
	"3 · revisión pedida o consentimiento de review RDD pendiente: escalar al humano",
	"4 · checks todavía corriendo: esperar sin bucle con la observación renovada",
	"5 · nada que hacer: cerrar el registro con la evidencia observada",
] as const
