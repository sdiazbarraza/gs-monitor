/**
 * Full-delegation guard for orchestrating sessions.
 *
 * Gentle Shell's real orchestrator mode comes from `lib/orchestrator-mode-policy.ts`: the
 * `GENTLE_PI_ORCHESTRATOR_MODE` environment override first, then the active session profile's
 * `workflow[profile].orchestratorMode` stored in `<gentle-pi config home>/profiles.json`, then the default
 * `organic`. The profile itself is resolved the way Gentle Shell resolves it: an explicit session binding recorded
 * as a `gentle-pi.session-profile/v1` custom entry on the active branch, else the shared defaults local pin → repo
 * declaration → global `active` in `profiles.json`. This module reads those files directly, read-only, and never
 * imports the gentle-pi package.
 *
 * Tool observations come from Pi's real `tool_execution_start` event (`ToolExecutionStartEvent` in
 * `dist/core/extensions/types.d.ts`: `toolName`, `args`, `toolCallId`, optional `parentToolCallId`), never from the
 * assistant's prose. The classification and the work-to-profile table below are explicit and tested.
 */

import { existsSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { MonitorEnv } from "./env.ts"
import { firstLine } from "./monitor.ts"
import { watchSubagentTasks, type SubagentTask } from "./subagent-tasks.ts"

export const DELEGATION_MESSAGE_TYPE = "gs-monitor.delegation"

/** Gentle Shell's real environment override for the orchestrator workflow mode. */
export const ORCHESTRATOR_MODE_ENV = "GENTLE_PI_ORCHESTRATOR_MODE"
/** Gentle Shell's follow mode: ignore a recorded inherited profile and resolve the live defaults. */
export const PROFILE_FOLLOW_ENV = "GENTLE_PI_PROFILE_FOLLOW"

export const ORCHESTRATOR_MODES = ["organic", "full-delegation"] as const
export type OrchestratorMode = (typeof ORCHESTRATOR_MODES)[number]

export type WorkKind = "write" | "test" | "build" | "container" | "read" | "other"
export type DelegableKind = Exclude<WorkKind, "read" | "other">

/** Explicit work→profile table for the subagent_run the guard orders (S3/S4). */
export const WORK_PROFILES: Record<Exclude<WorkKind, "other">, string> = {
	write: "gentle-ai-worker",
	read: "gentle-ai-explore",
	test: "gentle-ai-runner",
	build: "gentle-ai-runner",
	container: "gentle-ai-runner",
}

export interface ToolClassification {
	kind: WorkKind
	delegable: boolean
	path?: string
	command?: string
}

export interface DelegationObservation {
	tool: string
	kind: DelegableKind
	toolCallId?: string
	path?: string
	command?: string
}

export type OrchestratorModeResolution =
	| {
			available: true
			mode: OrchestratorMode
			source: "environment" | "session_profile" | "default"
			profileName?: string
	  }
	| { available: false; cause: string }

interface ParsedProfiles {
	profiles: Record<string, unknown>
	workflow: Record<string, unknown>
	active?: string
}

type ProfilesRead =
	| { status: "missing" }
	| { status: "invalid"; cause: string }
	| { status: "valid"; file: ParsedProfiles; rawProfiles?: Record<string, unknown> }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}

function parseArgs(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value) as unknown
			return isRecord(parsed) ? parsed : {}
		} catch {
			return {}
		}
	}
	return isRecord(value) ? value : {}
}

function textOf(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

/** Repository-relative edit surface when the observed path is under `cwd`; otherwise the observed path itself. */
function editSurfaceOf(raw: string | undefined, cwd?: string): string | undefined {
	const path = textOf(raw)
	if (path === undefined) return undefined
	if (!isAbsolute(path) || cwd === undefined || cwd.length === 0) return path
	const rel = relative(cwd, path)
	if (rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel)) return rel
	return path
}

function commandSegments(command: string): string[] {
	return command
		.split(/(?:&&|\|\||[;|\n])/)
		.map((segment) => segment.trim())
		.map((segment) => segment.replace(/^(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)+/, ""))
		.map((segment) => segment.replace(/^sudo\s+/, ""))
		.filter((segment) => segment.length > 0)
}

const CONTAINER_COMMAND =
	/^(?:docker(?:\s+compose)?|docker-compose|podman(?:\s+compose)?|podman-compose|kubectl|helm|nerdctl|ctr|buildah|skopeo|oc)(?:\s|$)/i
const TEST_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|t)(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:jest|vitest|mocha|ava|tap|tsc)(?:\s|$)|(?:jest|vitest|pytest|phpunit|rspec)(?:\s|$)|node\s+--test(?:\s|$)|python3?\s+-m\s+pytest(?:\s|$)|cargo\s+test(?:\s|$)|go\s+test(?:\s|$)|mvn\s+(?:test|verify)(?:\s|$)|(?:\.\/)?gradlew?\s+test(?:\s|$)|dotnet\s+test(?:\s|$)|deno\s+test(?:\s|$)|make\s+(?:test|check)(?:\s|$))/i
const BUILD_COMMAND =
	/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?:\s|$)|(?:npx|pnpm\s+exec|yarn\s+exec|bunx)\s+(?:tsc|vite\s+build|next\s+build)(?:\s|$)|tsc(?:\s|$)|vite\s+build(?:\s|$)|next\s+build(?:\s|$)|cargo\s+build(?:\s|$)|go\s+build(?:\s|$)|mvn\s+(?:package|install|compile)(?:\s|$)|(?:\.\/)?gradlew?\s+(?:build|assemble|check)(?:\s|$)|dotnet\s+build(?:\s|$)|make(?:\s|$)|cmake\s+--build(?:\s|$))/i

function classifyShell(command: string): ToolClassification {
	for (const segment of commandSegments(command)) {
		if (CONTAINER_COMMAND.test(segment)) return { kind: "container", delegable: true, command }
		if (TEST_COMMAND.test(segment)) return { kind: "test", delegable: true, command }
		if (BUILD_COMMAND.test(segment)) return { kind: "build", delegable: true, command }
	}
	return { kind: "other", delegable: false, command }
}

/**
 * Classifies one real Pi tool event. Writes/edits are delegable to gentle-ai-worker; shell tests, builds and
 * container commands to gentle-ai-runner; reads/searches are classified as read and never delegable (S3).
 */
export function classifyToolEvent(
	event: { toolName?: unknown; args?: unknown },
	cwd?: string,
): ToolClassification | undefined {
	const toolName = textOf(event.toolName)
	if (toolName === undefined) return undefined
	const args = parseArgs(event.args)
	if (toolName === "write" || toolName === "edit" || toolName === "multi_edit") {
		const rawPath = textOf(args.path) ?? textOf(args.file_path)
		const classification: ToolClassification = { kind: "write", delegable: true }
		const surface = editSurfaceOf(rawPath, cwd)
		if (surface !== undefined) classification.path = surface
		return classification
	}
	if (toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls") {
		const rawPath = textOf(args.path)
		const surface = editSurfaceOf(rawPath, cwd)
		return surface === undefined ? { kind: "read", delegable: false } : { kind: "read", delegable: false, path: surface }
	}
	if (toolName === "bash" || toolName === "powershell") {
		const command = textOf(args.command)
		if (command === undefined) return undefined
		return classifyShell(command)
	}
	return { kind: "other", delegable: false }
}

/** Turns one `tool_execution_start` payload into a delegable observation, or undefined for reads/other tools. */
export function observeToolEvent(
	event: { toolName?: unknown; args?: unknown; toolCallId?: unknown },
	cwd?: string,
): DelegationObservation | undefined {
	const classification = classifyToolEvent(event, cwd)
	if (classification?.delegable !== true) return undefined
	const observation: DelegationObservation = {
		tool: textOf(event.toolName) ?? "tool",
		kind: classification.kind as DelegableKind,
	}
	const callId = textOf(event.toolCallId)
	if (callId !== undefined) observation.toolCallId = callId
	if (classification.path !== undefined) observation.path = classification.path
	if (classification.command !== undefined) observation.command = classification.command
	return observation
}

/** Tools whose `tool_execution_start` counts as launching delegation in the current turn (S2). */
const DELEGATION_LAUNCH_TOOLS = new Set(["subagent_run", "subagent_continue"])

/** Whether one real Pi `tool_execution_start` event launched delegation in the current turn. */
export function isDelegationLaunchEvent(event: { toolName?: unknown }): boolean {
	const toolName = textOf(event.toolName)
	return toolName !== undefined && DELEGATION_LAUNCH_TOOLS.has(toolName)
}

// ---------------------------------------------------------------- profile/mode source

/**
 * The gentle-pi config home, matching `resolveGentlePiConfigHome` in Gentle Shell: a bundled prefix's derived
 * `<prefix>/config/gentle-ai`, then `GENTLE_PI_CONFIG_HOME`, then the launcher marker `GENTLE_SHELL_CONFIG_HOME`,
 * then `~/.pi/gentle-ai`.
 */
export function resolveGentleAiConfigHome(options: { env?: MonitorEnv; homeDir?: string } = {}): string {
	const env = options.env ?? process.env
	const home = options.homeDir?.trim() || env.HOME?.trim() || homedir()
	const prefix = env.GENTLE_SHELL_PREFIX?.trim()
	if (prefix !== undefined && prefix.length > 0 && isAbsolute(prefix)) {
		const bundled = join(prefix, "config", "gentle-ai")
		if (existsSync(join(prefix, "versions")) || existsSync(bundled)) return bundled
	}
	const explicit = env.GENTLE_PI_CONFIG_HOME?.trim()
	if (explicit !== undefined && explicit.length > 0) return explicit
	const marker = env.GENTLE_SHELL_CONFIG_HOME?.trim()
	if (marker !== undefined && marker.length > 0 && isAbsolute(marker)) return marker
	return join(home, ".pi", "gentle-ai")
}

function readProfilesFile(path: string): ProfilesRead {
	if (!existsSync(path)) return { status: "missing" }
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"))
	} catch (error) {
		return { status: "invalid", cause: `no se pudo leer ${basename(path)}: ${causeOf(error)}` }
	}
	if (!isRecord(parsed)) return { status: "invalid", cause: `${basename(path)} no es un objeto JSON` }
	const rawProfiles = parsed.profiles
	if (!isRecord(rawProfiles)) return { status: "invalid", cause: `${basename(path)} no tiene profiles` }
	const workflow = isRecord(parsed.workflow) ? parsed.workflow : {}
	return {
		status: "valid",
		file: { profiles: rawProfiles, workflow, ...(textOf(parsed.active) === undefined ? {} : { active: textOf(parsed.active) }) },
		rawProfiles: rawProfiles,
	}
}

type ProfileChoice =
	| { status: "none" }
	| { status: "no-profile" }
	| { status: "named"; name: string; origin: "user" | "inherited" }
	| { status: "failure"; cause: string }

/** Reads the newest session-profile family entry on the session file's active branch. */
function readSessionProfileChoice(file: string | undefined): ProfileChoice {
	if (file === undefined || file.length === 0) return { status: "none" }
	if (!existsSync(file)) return { status: "none" }
	let text: string
	try {
		text = readFileSync(file, "utf8")
	} catch (error) {
		return { status: "failure", cause: `no se pudo leer el archivo de sesión: ${causeOf(error)}` }
	}
	const lines = text.split("\n")
	let lastNonEmpty = -1
	for (let index = 0; index < lines.length; index += 1) {
		if (lines[index].trim().length > 0) lastNonEmpty = index
	}
	const entries: Record<string, unknown>[] = []
	for (let index = 0; index < lines.length; index += 1) {
		const line = lines[index].trim()
		if (line.length === 0) continue
		try {
			const parsed = JSON.parse(line) as unknown
			if (isRecord(parsed)) entries.push(parsed)
		} catch (error) {
			// A live-appended file can end with a torn line before its trailing newline; tolerate only that line.
			if (index === lastNonEmpty) continue
			return { status: "failure", cause: `archivo de sesión ilegible: ${causeOf(error)}` }
		}
	}
	if (entries.length === 0) return { status: "none" }
	const parentOf = new Map<string, string | undefined>()
	let leaf: string | undefined
	for (const entry of entries) {
		const id = typeof entry.id === "string" ? entry.id : undefined
		if (id === undefined) continue
		parentOf.set(id, typeof entry.parentId === "string" ? entry.parentId : undefined)
		leaf = id
	}
	const active = new Set<string>()
	for (let id = leaf; id !== undefined && !active.has(id); id = parentOf.get(id)) active.add(id)
	let newest: Record<string, unknown> | undefined
	for (const entry of entries) {
		const id = typeof entry.id === "string" ? entry.id : undefined
		if (id !== undefined && !active.has(id)) continue
		if (entry.type !== "custom" || typeof entry.customType !== "string") continue
		if (!entry.customType.startsWith("gentle-pi.session-profile/")) continue
		newest = entry
	}
	if (newest === undefined) return { status: "none" }
	if (newest.customType !== "gentle-pi.session-profile/v1") {
		return { status: "failure", cause: `perfil de sesión no soportado: ${String(newest.customType)}` }
	}
	const data = isRecord(newest.data) ? newest.data : undefined
	if (data === undefined) return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	if (data.kind === "clear") {
		return data.startup === "none" ? { status: "no-profile" } : { status: "none" }
	}
	if (data.kind !== "bind") return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	const name = textOf(data.name)
	const origin = data.origin
	if (name === undefined || (origin !== "user" && origin !== "local" && origin !== "repo" && origin !== "global")) {
		return { status: "failure", cause: "entrada de perfil de sesión ilegible" }
	}
	return origin === "user" ? { status: "named", name, origin: "user" } : { status: "named", name, origin: "inherited" }
}

interface GitIdentity {
	root: string
	commonDir?: string
}

function findGitIdentity(cwd: string | undefined): GitIdentity | undefined {
	if (cwd === undefined || cwd.length === 0) return undefined
	let dir = resolve(cwd)
	for (;;) {
		const dotGit = join(dir, ".git")
		if (existsSync(dotGit)) {
			let isDir = false
			try {
				isDir = statSync(dotGit).isDirectory()
			} catch {
				isDir = false
			}
			if (isDir) return { root: dir, commonDir: dotGit }
			try {
				const content = readFileSync(dotGit, "utf8").trim()
				const match = /^gitdir:\s*(.+)$/i.exec(content)
				if (match !== null) {
					const gitDir = resolve(dir, match[1]!.trim())
					const commonFile = join(gitDir, "commondir")
					if (existsSync(commonFile)) {
						const common = readFileSync(commonFile, "utf8").trim()
						return { root: dir, commonDir: resolve(gitDir, common) }
					}
					return { root: dir, commonDir: gitDir }
				}
			} catch {
				// An unreadable .git marker leaves the root known but no pin path.
			}
			return { root: dir }
		}
		const parent = dirname(dir)
		if (parent === dir) return undefined
		dir = parent
	}
}

function readPinProfile(path: string, profiles: Record<string, unknown>): string | undefined {
	if (!existsSync(path)) return undefined
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown
		if (!isRecord(parsed)) return undefined
		if (parsed.kind !== "gentle-pi.agent_model_profile_pin" || parsed.version !== 1) return undefined
		const profile = textOf(parsed.profile)
		if (profile === undefined || !Object.prototype.hasOwnProperty.call(profiles, profile)) return undefined
		return profile
	} catch {
		return undefined
	}
}

function resolveSharedProfileName(
	profiles: Record<string, unknown>,
	options: { cwd?: string; configHome: string },
): { name?: string; failure?: string } {
	const identity = findGitIdentity(options.cwd)
	if (identity?.commonDir !== undefined) {
		const local = readPinProfile(join(identity.commonDir, "gentle-ai", "profile-pin.json"), profiles)
		if (local !== undefined) return { name: local }
	}
	if (identity !== undefined) {
		const repo = readPinProfile(join(identity.root, ".pi", "gentle-ai", "profile.json"), profiles)
		if (repo !== undefined) return { name: repo }
	} else if (options.cwd !== undefined && options.cwd.length > 0) {
		const repo = readPinProfile(join(options.cwd, ".pi", "gentle-ai", "profile.json"), profiles)
		if (repo !== undefined) return { name: repo }
	}
	const store = readProfilesFile(join(options.configHome, "profiles.json"))
	if (store.status === "valid") {
		const active = store.file.active
		if (active !== undefined && Object.prototype.hasOwnProperty.call(profiles, active)) return { name: active }
	}
	return {}
}

/**
 * Resolves the active orchestrator mode from Gentle Shell's real source. Never throws: an unreadable or malformed
 * profile/session source returns `available: false` with its cause so the caller degrades and lets the turn close
 * (S2/S6). A missing profile store without a bound profile means no profile, which resolves to today's `organic`.
 */
export function resolveOrchestratorMode(options: {
	env?: MonitorEnv
	cwd?: string
	sessionId?: string
	sessionFile?: string
	homeDir?: string
} = {}): OrchestratorModeResolution {
	const env = options.env ?? process.env
	const envMode = env[ORCHESTRATOR_MODE_ENV]
	if (envMode === "organic" || envMode === "full-delegation") {
		return { available: true, mode: envMode, source: "environment" }
	}
	const configHome = resolveGentleAiConfigHome({ env, ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }) })
	const choice = readSessionProfileChoice(options.sessionFile)
	if (choice.status === "failure") return { available: false, cause: choice.cause }
	if (choice.status === "no-profile") return { available: true, mode: "organic", source: "default" }
	let profileName: string | undefined
	if (choice.status === "named") {
		if (choice.origin === "user" || env[PROFILE_FOLLOW_ENV] !== "1") {
			profileName = choice.name
		}
	}
	const store = readProfilesFile(join(configHome, "profiles.json"))
	if (store.status === "invalid") return { available: false, cause: store.cause }
	if (store.status === "missing") {
		if (profileName !== undefined) {
			return { available: false, cause: `no se pudo leer profiles.json: no existe en ${configHome}` }
		}
		return { available: true, mode: "organic", source: "default" }
	}
	if (profileName === undefined) {
		const shared = resolveSharedProfileName(store.file.profiles, { ...(options.cwd === undefined ? {} : { cwd: options.cwd }), configHome })
		profileName = shared.name
	}
	if (profileName === undefined) return { available: true, mode: "organic", source: "default" }
	const workflow = store.file.workflow[profileName]
	const rawMode = isRecord(workflow) ? workflow.orchestratorMode : undefined
	const mode: OrchestratorMode = rawMode === "full-delegation" ? "full-delegation" : "organic"
	return { available: true, mode, source: "session_profile", profileName }
}

// ---------------------------------------------------------------- obligation formatting

export interface DelegationGuardDecision {
	content: string
	/** Whether `turn_end` must continue and block closing the turn; false is a non-blocking advisory. */
	block: boolean
	details: Record<string, unknown>
}

/** Gentle Shell's non-terminal task statuses (`FINISHED_STATUSES` is the complement). */
const NON_FINISHED_TASK_STATUSES = new Set(["queued", "running", "waiting"])
/** Gentle Shell's finished task statuses (`lib/agents-protocol.ts` `FINISHED_STATUSES`). */
const FINISHED_TASK_STATUSES = new Set(["completed", "failed", "cancelled", "timed_out"])

function bounded(value: string, max = 400): string {
	const line = value.replace(/\s+/g, " ").trim()
	return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

function evidenceLine(observations: readonly DelegationObservation[]): string {
	const parts = observations.map((observation) => {
		if (observation.kind === "write") return `${observation.tool} ${observation.path ?? "(ruta no disponible)"}`
		return `${observation.tool} \`${observation.command ?? "(comando no disponible)"}\``
	})
	return bounded(parts.join("; "), 600)
}

function observedSummary(observations: readonly DelegationObservation[]): string {
	const writes = [...new Set(observations.filter((o) => o.kind === "write" && o.path !== undefined).map((o) => o.path as string))]
	const commands = [
		...new Set(observations.filter((o) => o.kind !== "write" && o.command !== undefined).map((o) => o.command as string)),
	]
	const parts: string[] = []
	if (writes.length > 0) parts.push(`archivos ${writes.join(", ")}`)
	if (commands.length > 0) parts.push(`comandos ${commands.join("; ")}`)
	return bounded(parts.join(" · "), 300) || "trabajo observado en el turno"
}

function runCalls(observations: readonly DelegationObservation[]): string[] {
	const calls: string[] = []
	const writes = [...new Set(observations.filter((o) => o.kind === "write" && o.path !== undefined).map((o) => o.path as string))]
	if (writes.length > 0) {
		const task = `Retomar y completar los cambios que el orquestador hizo por sí mismo en ${writes.join(", ")}`
		calls.push(
			`subagent_run({ agent: ${JSON.stringify(WORK_PROFILES.write)}, task: ${JSON.stringify(task)}, allowed_edit_surfaces: ${JSON.stringify(writes)} })`,
		)
	}
	for (const kind of ["test", "build", "container"] as const) {
		const commands = [
			...new Set(
				observations
					.filter((o) => o.kind === kind && o.command !== undefined)
					.map((o) => o.command as string),
			),
		]
		if (commands.length === 0) continue
		const task = `Ejecutar y validar ${kind} que el orquestador ejecutó por sí mismo: ${commands.join("; ")}`
		calls.push(`subagent_run({ agent: ${JSON.stringify(WORK_PROFILES[kind])}, task: ${JSON.stringify(task)} })`)
	}
	return calls
}

/**
 * Decides the guard for one turn: no obligation when the mode is not full-delegation, when delegation was launched in
 * this same turn (`subagent_run`/`subagent_continue`), or when no delegable work was observed (S3/S4). A turn with
 * delegable work and no delegation launched in it always blocks, regardless of older non-finished children (`queued`,
 * `running`, `waiting`, S1): finished children demand `subagent_continue` on their most recent concrete id, otherwise
 * the observed work becomes one concrete `subagent_run` per profile (S5). A quiet `running` child still gets the
 * non-blocking `subagent_send_message(... urgent: true)` suggestion with its concrete id inside the blocked message.
 */
export function delegationGuardDecision(options: {
	observations: readonly DelegationObservation[]
	mode: OrchestratorModeResolution
	tasks: readonly SubagentTask[]
	delegatedInTurn?: boolean
	nowMs: number
	thresholdMs?: number
	command?: string
}): DelegationGuardDecision | undefined {
	const command = options.command ?? "session-monitor"
	if (!options.mode.available || options.mode.mode !== "full-delegation") return undefined
	if (options.delegatedInTurn === true) return undefined
	const observations = options.observations.filter((observation) => observation.kind !== undefined)
	if (observations.length === 0) return undefined
	const evidence = evidenceLine(observations)
	const profile = options.mode.profileName === undefined ? "sin perfil" : options.mode.profileName
	const sharedHeader = [
		`perfil activo: ${profile} · fuente del modo: ${options.mode.source}`,
		`evidencia observada: ${evidence}`,
	]
	const nonFinished = [...options.tasks].filter((task) => NON_FINISHED_TASK_STATUSES.has(task.status))
	const unfinishedLines: string[] = []
	if (nonFinished.length > 0) {
		unfinishedLines.push(`subagentes no terminados de esta sesión: ${nonFinished.map((task) => task.id).join(", ")}`)
		const stalled = new Set(
			watchSubagentTasks(nonFinished, {
				nowMs: options.nowMs,
				...(options.thresholdMs === undefined ? {} : { thresholdMs: options.thresholdMs }),
			})
				.filter((watch) => watch.stalled)
				.map((watch) => watch.task.id),
		)
		const quiet = nonFinished
			.filter((task) => stalled.has(task.id))
			.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id))
		const quietCandidate = quiet[0]
		if (quietCandidate !== undefined) {
			const message = `Retomar el trabajo pendiente (${observedSummary(observations)})`
			const action = `subagent_send_message({ task_id: ${JSON.stringify(quietCandidate.id)}, message: ${JSON.stringify(message)}, urgent: true })`
			unfinishedLines.push(`si el subagente ${quietCandidate.id} está quieto y querés intervenir: ${action}`)
		}
	}
	const children = [...options.tasks]
		.filter((task) => FINISHED_TASK_STATUSES.has(task.status))
		.sort((left, right) => right.lastActivityMs - left.lastActivityMs || left.id.localeCompare(right.id))
	const header = [
		`${command} · full-delegation: el orquestador hizo trabajo delegable por sí mismo; no cierres el turno sin delegar`,
		...sharedHeader,
		...unfinishedLines,
	]
	const candidate = children[0]
	if (candidate !== undefined) {
		const prompt = `Retomar el trabajo pendiente que el orquestador hizo por sí mismo (${observedSummary(observations)})`
		const action = `subagent_continue({ task_id: ${JSON.stringify(candidate.id)}, prompt: ${JSON.stringify(prompt)} })`
		return {
			content: [
				...header,
				`subagentes idle o detenidos de esta sesión: ${children.map((task) => task.id).join(", ")}`,
				`acción obligatoria: ${action}`,
			].join("\n"),
			block: true,
			details: {
				gsMonitor: {
					kind: "delegation-guard",
					action: "continue",
					taskId: candidate.id,
					orchestratorMode: options.mode.mode,
					profileName: options.mode.profileName,
					evidence,
				},
			},
		}
	}
	const calls = runCalls(observations)
	if (calls.length === 0) return undefined
	return {
		content: [...header, `acción obligatoria: ${calls.join("; ")}`].join("\n"),
		block: true,
		details: {
			gsMonitor: {
				kind: "delegation-guard",
				action: "run",
				profiles: calls.map((call) => /agent: "([^"]+)"/.exec(call)?.[1]).filter((value): value is string => value !== undefined),
				orchestratorMode: options.mode.mode,
				profileName: options.mode.profileName,
				evidence,
			},
		},
	}
}
