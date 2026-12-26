/**
 * Read/write view of the pending prompt announcements, and the rules that turn an orchestrator reply into one
 * alternative of a prompt.
 *
 * ## The channel this uses, and the one it cannot use
 *
 * A blocking prompt is announced by its own session, because that is the process where `ui_prompt_start` fires, and
 * the announcement has to leave that process to reach the orchestrator. The extension API offers no cross-session
 * call to do it: `ExtensionAPI` (`dist/core/extensions/types.d.ts:1237-1466`) can `sendMessage` to *its own* session
 * (line 1312), run a shell command (line 1339) and list tool metadata (line 1343), and the one way to run another
 * tool, `executeTool` (line 306), exists only on `ExtensionToolContext` — a tool's own context — and can only call the
 * tools that context declares. `orchestrator_send_message` (`extensions/gentle-agents.ts:3367`) is registered as a
 * model-facing tool, so an extension cannot call it.
 *
 * The reachable channel is the one the rest of this package already uses: a shared store every session can read.
 * Each announcement is one JSON record under `<sessions root>/.gs-monitor/prompts/<session id>.json` (or
 * `GS_MONITOR_PROMPTS_DIR`), written once when the prompt starts and removed when it ends. Any session running the
 * monitor — the orchestrator's among them — reads those records and reports them, which is what makes the
 * announcement observable from the orchestrator's side. Nothing is ever written to a session file: the session store
 * stays read-only, and the record directory is ignored by both store scans (they only look at `*.jsonl` files).
 *
 * ## The reply
 *
 * The reply travels the other way through the one inbound cross-session channel Gentle Shell has: a
 * `custom`/`gentle-agents.orchestrator-message` message (`extensions/gentle-agents.ts:1102`) whose `details.gentleAgents`
 * carries the sender's `message`. `orchestratorReplyText` reads that field, falls back to the rendered
 * `Session message from … (correlation …): …` content, and returns `undefined` for every other message.
 *
 * ## The rules
 *
 * - `matchAlternative` accepts a number (1-based, also `opción N` / `option N` / `#N`) or a label, exactly or by a
 *   unique containment; anything else is not applicable and no key is pressed (S16).
 * - `highRiskItem` names the six harness items and scans two independent term classes — the destructive verbs and the
 *   persisted surfaces — over the chosen alternative's label and description; a match means the alternative is not
 *   applied and the human decides (S17). It is a safety net over wording, not a proof of an option's effect.
 * - `isRddConsent` recognises the RDD review-consent prompt — by the schema marker in its title or by the
 *   `gentle_review` call left open in the session — so it is reported as a human decision and never answered (S18).
 */

import { mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { MonitorEnv } from "./env.ts"
import { firstLine, sessionMessage } from "./monitor.ts"
import { resolveSessionsRoot } from "./sessions.ts"
import { resolveWorkspaceStoreRoot } from "./workspace.ts"

/** Record schema of one announcement, so a reader can tell its own records from anything else in the directory. */
export const PROMPT_RECORD_SCHEMA = "gs-monitor.prompt/v1"

/** Root of the announcement records; defaults to `<sessions root>/.gs-monitor/prompts`. */
export const PROMPT_WATCH_DIR_ENV = "GS_MONITOR_PROMPTS_DIR"

/** The custom-message type a pending prompt is delivered to the orchestrator as. */
export const PROMPT_MESSAGE_TYPE = "gs-monitor.prompt"

/** The RDD review-consent schema marker the consent prompt carries (S18). */
export const RDD_CONSENT_MARKER = "gentle-ai.review-integration.consent/"

/** The tool whose own consent UI is a human decision: the `ui.select` it opens is the RDD consent (S18). */
export const RDD_CONSENT_TOOL = "gentle_review"

/** An announcement older than this is a ghost of a process that died while its prompt was open. */
export const PROMPT_ANNOUNCEMENT_MAX_AGE_MS = 30 * 60_000

/** One alternative a prompt offers: the label the human reads, and the description when the prompt carried one. */
export interface PromptAlternative {
	label: string
	description?: string
}

/** What one watched session announced about its pending prompt. */
export interface PromptAnnouncement {
	sessionId: string
	persona?: string
	/** The Pi prompt kind: `select`, `confirm`, `input`, `editor` or `custom`. */
	kind: string
	title: string
	/** The alternatives as they arrived; empty when the prompt offered none that could be read. */
	alternatives: PromptAlternative[]
	/** S18: a human decision only — never announced as decidable and never answered. */
	humanOnly: boolean
	announcedAtMs: number
	/**
	 * The session that must receive the announcement: the orchestrator that launched this one, when the subagent
	 * task store names it. A prompt of a session nobody delegated has no recipient, so only its own mark shows.
	 */
	orchestratorSessionId?: string
}

export interface PromptRecordFailure {
	scope: string
	cause: string
}

export interface PromptAnnouncementScan {
	announcements: PromptAnnouncement[]
	failures: PromptRecordFailure[]
}

/** One of the six harness items an answer can touch (S11, S17). */
export interface HighRiskItem {
	item: number
	name: string
}

/** One classified risk term: the word, and the harness item it implies. */
export interface RiskTerm {
	term: string
	item: number
}

/**
 * The six harness items, in the order the delegation rules name them.
 *
 * ## The gate is a safety net, not a proof
 *
 * It judges the wording of an alternative — its label and the description the ask tool recorded — and nothing here
 * can know what an option really does. Two independent term classes are scanned, both over label and description:
 *
 * - (a) {@link DESTRUCTIVE_VERBS}: verbs that destroy, replace, revoke or ship something irreversible;
 * - (b) {@link PERSISTED_SURFACES}: the persisted or consumed surfaces those verbs act on (a table, credentials, a
 *   published contract, a deployment).
 *
 * A hit in either class refuses the answer and hands the alternatives to the human, so the gate **fails closed**: a
 * benign sentence that happens to name a file (`abre el archivo`) is refused too, while an option whose real effect
 * is destructive but is worded with none of these terms is not caught. Classifying an option's effect is the
 * orchestrator's S11 duty; this list only refuses the answers whose wording already shows the risk.
 */
export const HIGH_RISK_ITEMS: readonly HighRiskItem[] = [
	{ item: 1, name: "datos irreversibles" },
	{ item: 2, name: "seguridad" },
	{ item: 3, name: "contratos que otros consumen" },
	{ item: 4, name: "concurrencia" },
	{ item: 5, name: "entrega o entorno" },
	{ item: 6, name: "sin prueba que detecte la regresión" },
]

/**
 * Class (a): the destructive, replacing and shipping verbs, Spanish and English, inflected as a person writes them.
 * The item is the one the action implies: destroying data is item 1, touching credentials is item 2, shipping,
 * installing or deploying is item 5.
 */
export const DESTRUCTIVE_VERBS: readonly RiskTerm[] = [
	// Destroying or replacing stored data (item 1).
	...[
		"delete", "deletes", "deleted", "remove", "removes", "removed", "drop", "drops", "truncate", "truncates",
		"purge", "purges", "overwrite", "overwrites", "wipe", "wipes", "erase", "erases", "reset", "resets",
		"restore", "restores", "revert", "reverts", "destroy", "destroys", "force", "forces", "migrate", "migrates",
		"vaciar", "vacía", "vacia", "trunca", "truncar", "limpia", "limpiar", "borra", "borrar", "borrado", "elimina",
		"eliminar", "eliminado", "sobrescribe", "sobrescribir", "purga", "purgar", "resetea", "resetear", "restaura",
		"restaurar", "revierte", "revertir", "destruye", "destruir", "forzar", "migra", "migrar",
	].map((term) => ({ term, item: 1 })),
	// Touching credentials or permissions (item 2).
	...["rotate", "rotates", "revoke", "revokes", "chmod", "sudo", "encrypt", "decrypt", "sanitize", "rota", "rotar", "revoca", "revocar"].map(
		(term) => ({ term, item: 2 }),
	),
	// Shipping, publishing, installing or deploying (item 5).
	...["deploy", "deploys", "publish", "publishes", "install", "installs", "push", "pushes", "release", "releases", "despliega", "desplegar", "publica", "publicar", "instala", "instalar"].map(
		(term) => ({ term, item: 5 }),
	),
]

/**
 * Class (b): the persisted or consumed surfaces, in the item they belong to — stored data (1), credentials and
 * permissions (2), published contracts and branches (3), delivery, releases and dependencies (5). A bare surface is
 * enough: the gate refuses rather than guessing what the verb would do to it.
 */
export const PERSISTED_SURFACES: readonly RiskTerm[] = [
	...[
		"tabla", "tablas", "table", "tables", "base de datos", "database", "datos", "data", "fila", "filas", "row",
		"rows", "registro", "registros", "record", "records", "archivo", "archivos", "file", "files", "usuarios",
		"user", "users", "cuenta", "cuentas", "account", "accounts", "historial", "history", "migración",
		"migraciones", "migration", "migrations",
	].map((term) => ({ term, item: 1 })),
	...[
		"credencial", "credenciales", "credential", "credentials", "contraseña", "contraseñas", "password",
		"passwords", "permiso", "permisos", "permission", "permissions", "secreto", "secretos", "secret", "secrets",
		"token", "tokens", "clave", "claves", "key", "keys", "certificado", "certificates", "certificate",
	].map((term) => ({ term, item: 2 })),
	...[
		"esquema", "schema", "contrato", "contratos", "contract", "contracts", "interfaz", "interface", "protocolo",
		"protocol", "rama", "ramas", "branch", "branches",
	].map((term) => ({ term, item: 3 })),
	...[
		"producción", "production", "prod", "despliegue", "despliegues", "deployment", "deployments", "dependencia",
		"dependencias", "dependency", "dependencies", "entorno", "environment",
	].map((term) => ({ term, item: 5 })),
]

/**
 * The wording that is neither a verb of class (a) nor a surface of class (b): the concurrency and missing-test items
 * (4 and 6) have no surface of their own, and a few words belong to one item only.
 */
const ITEM_TERMS: readonly RiskTerm[] = [
	...["destructive", "irreversible"].map((term) => ({ term, item: 1 })),
	...["auth", "authentication", "seguridad"].map((term) => ({ term, item: 2 })),
	...["api", "breaking", "public"].map((term) => ({ term, item: 3 })),
	...["concurrency", "concurrent", "race", "lock", "mutex", "thread", "parallel", "atomic", "deadlock", "concurrencia", "bloqueo"].map(
		(term) => ({ term, item: 4 }),
	),
	...["network", "docker", "staging", "ci"].map((term) => ({ term, item: 5 })),
	...["no test", "without test", "without tests", "untested", "no coverage", "sin prueba", "sin pruebas", "sin test", "sin cobertura"].map(
		(term) => ({ term, item: 6 }),
	),
]

/** The custom message type Gentle Shell raises for a cross-session message (`extensions/gentle-agents.ts:101`). */
export const ORCHESTRATOR_MESSAGE_TYPE = "gentle-agents.orchestrator-message"

/** How Gentle Shell renders an inbound cross-session message as custom-message content (`gentle-agents.ts:1102`). */
const ORCHESTRATOR_MESSAGE_PREFIX = /^Session message from \S+ \(correlation [^)]*\):\s*/

const RECORD_SUFFIX = ".json"

/**
 * Where announcement records live: `GS_MONITOR_PROMPTS_DIR` when set, else `.gs-monitor/prompts` inside the sessions
 * root the monitor already watches. Inside that root the directory is invisible to both scans — every scan looks only
 * at `*.jsonl` files — so the session store itself is still only read.
 */
export function resolvePromptWatchRoot(options: { env?: MonitorEnv; sessionsRoot?: string; homeDir?: string } = {}): string {
	const override = options.env?.[PROMPT_WATCH_DIR_ENV]?.trim()
	if (override !== undefined && override.length > 0) return override
	const sessionsRoot = options.sessionsRoot ?? resolveSessionsRoot({ env: options.env, homeDir: options.homeDir ?? homedir() })
	return resolveWorkspaceStoreRoot({ env: options.env, sessionsRoot, kind: "prompts", overrideEnv: PROMPT_WATCH_DIR_ENV })
}

/** The record file of one session; the session id decides the name, and nothing outside it can escape the root. */
export function promptRecordPath(root: string, sessionId: string): string {
	return join(root, `${recordName(sessionId)}${RECORD_SUFFIX}`)
}

function recordName(sessionId: string): string {
	const name = sessionId.replace(/[^A-Za-z0-9._-]/g, "_")
	return name.length > 0 ? name : "sin-id"
}

/**
 * Builds the announcement of one prompt: the alternatives the ask call left in the session file, the `Yes`/`No` of a
 * confirmation, and the human-only rule of an RDD consent prompt.
 */
export function announcementOf(options: {
	sessionId: string
	persona?: string
	kind: string
	title: string
	openTool?: string
	openAsk?: { tool: string; items: { text: string; options: { label: string; description?: string }[] }[] }
	orchestratorSessionId?: string
	nowMs: number
}): PromptAnnouncement {
	const title = firstLine(options.title)
	const humanOnly = isRddConsent({ title: options.title, openTool: options.openTool })
	const alternatives = humanOnly ? [] : alternativesOf(options.kind, options.openAsk)
	const announcement: PromptAnnouncement = {
		sessionId: options.sessionId,
		kind: options.kind.length > 0 ? options.kind : "prompt",
		title: title.length > 0 ? title : "sin título",
		alternatives,
		humanOnly,
		announcedAtMs: options.nowMs,
	}
	if (options.persona !== undefined && options.persona.length > 0) announcement.persona = options.persona
	if (options.orchestratorSessionId !== undefined && options.orchestratorSessionId.length > 0) {
		announcement.orchestratorSessionId = options.orchestratorSessionId
	}
	return announcement
}

/**
 * The alternatives the prompt offers: the ask call's options, flattened in the order the prompt shows them, each
 * with the description it recorded. The description is part of what the prompt offered — `ask_user_choice` requires
 * one per option — and it is the normal place where an option's risk is named, so it travels with the alternative
 * (S17) instead of being dropped here.
 */
function alternativesOf(
	kind: string,
	openAsk: { items: { options: { label: string; description?: string }[] }[] } | undefined,
): PromptAlternative[] {
	const options = (openAsk?.items ?? []).flatMap((item) => item.options)
	const alternatives: PromptAlternative[] = []
	for (const option of options) {
		const label = option.label.trim()
		if (label.length === 0 || alternatives.some((alternative) => alternative.label === label)) continue
		const alternative: PromptAlternative = { label }
		const description = option.description?.trim()
		if (description !== undefined && description.length > 0) alternative.description = description
		alternatives.push(alternative)
	}
	if (alternatives.length > 0) return alternatives
	// A confirmation offers exactly these two, whether or not the session file recorded anything.
	return kind === "confirm" ? [{ label: "Yes" }, { label: "No" }] : []
}

/** S18: the RDD review consent is a human decision; its title carries the schema or the `gentle_review` call is open. */
export function isRddConsent(options: { title?: string; openTool?: string }): boolean {
	const title = options.title ?? ""
	if (title.includes(RDD_CONSENT_MARKER)) return true
	return options.openTool === RDD_CONSENT_TOOL
}

/** Writes one announcement record, creating the record directory when it is the first one. */
export function writePromptAnnouncement(root: string, announcement: PromptAnnouncement): void {
	mkdirSync(root, { recursive: true, mode: 0o700 })
	const record = { schema: PROMPT_RECORD_SCHEMA, ...announcement }
	writeFileSync(promptRecordPath(root, announcement.sessionId), `${JSON.stringify(record, null, "\t")}\n`, { mode: 0o600 })
}

/** Removes the record of a session; a record that is already gone is not a failure. */
export function clearPromptAnnouncement(root: string, sessionId: string): void {
	try {
		unlinkSync(promptRecordPath(root, sessionId))
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		throw error
	}
}

/**
 * Every announcement in the record directory, newest first. A directory that does not exist yet means nothing was
 * ever announced, which is not a failure; an unreadable or invalid record becomes its own failure and the readable
 * ones are still returned.
 */
export function parsePromptAnnouncements(root: string): PromptAnnouncementScan {
	const failures: PromptRecordFailure[] = []
	let names: string[]
	try {
		names = readdirSync(root)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { announcements: [], failures }
		throw error
	}
	const announcements: PromptAnnouncement[] = []
	for (const name of names.filter((entry) => entry.endsWith(RECORD_SUFFIX)).sort()) {
		try {
			const parsed = JSON.parse(readFileSync(join(root, name), "utf8")) as unknown
			announcements.push(announcementFrom(parsed))
		} catch (error) {
			failures.push({ scope: name, cause: causeOf(error) })
		}
	}
	return { announcements: announcements.sort((left, right) => right.announcedAtMs - left.announcedAtMs), failures }
}

/** One record, or a throw naming what about it cannot be used. */
function announcementFrom(value: unknown): PromptAnnouncement {
	if (value === null || typeof value !== "object") throw new Error("el registro no es un objeto")
	const record = value as Record<string, unknown>
	if (record.schema !== PROMPT_RECORD_SCHEMA) throw new Error(`esquema desconocido (${String(record.schema)})`)
	const sessionId = text(record.sessionId)
	if (sessionId === undefined) throw new Error("sin sessionId")
	const kind = text(record.kind)
	if (kind === undefined) throw new Error("sin kind")
	const title = text(record.title)
	if (title === undefined) throw new Error("sin title")
	const announcedAtMs = record.announcedAtMs
	if (typeof announcedAtMs !== "number" || !Number.isFinite(announcedAtMs)) throw new Error("sin announcedAtMs")
	const alternatives = Array.isArray(record.alternatives) ? record.alternatives.map(alternativeOf) : []
	const announcement: PromptAnnouncement = {
		sessionId,
		kind,
		title,
		alternatives,
		humanOnly: record.humanOnly === true,
		announcedAtMs,
	}
	const persona = text(record.persona)
	if (persona !== undefined) announcement.persona = persona
	const orchestratorSessionId = text(record.orchestratorSessionId)
	if (orchestratorSessionId !== undefined) announcement.orchestratorSessionId = orchestratorSessionId
	return announcement
}

function alternativeOf(value: unknown): PromptAlternative {
	const record = value as Record<string, unknown> | null
	const label = text(record?.label)
	if (label === undefined) throw new Error("una alternativa no tiene etiqueta")
	const alternative: PromptAlternative = { label }
	const description = text(record?.description)
	if (description !== undefined) alternative.description = description
	return alternative
}

/** The announcements one session must deliver: addressed to it, and not yet aged out. */
export function promptRecordsFor(
	scan: PromptAnnouncementScan,
	orchestratorSessionId: string,
	nowMs: number,
): PromptAnnouncement[] {
	return scan.announcements.filter(
		(announcement) =>
			announcement.orchestratorSessionId === orchestratorSessionId &&
			nowMs - announcement.announcedAtMs < PROMPT_ANNOUNCEMENT_MAX_AGE_MS,
	)
}

/**
 * The line delivered to the orchestrator for a pending prompt: its type, its title and the alternatives it offered,
 * or the one line that says the decision is the human's alone (S15, S18).
 */
export function formatPromptMessage(announcement: PromptAnnouncement, command = "session-monitor"): string {
	const head = `${command} · prompt de ${announcement.sessionId} (${announcement.kind}): ${announcement.title}`
	const body = announcement.humanOnly
		? `${head} · ${humanOnlyReason()}`
		: announcement.alternatives.length === 0
			? `${head} · sin alternativas legibles: no se contesta`
			: // The orchestrator decides whether the answer is its own or the human's (S11), so it reads the alternatives as
				// they arrived: label and the description that explains it.
				`${head} · ${alternativesText(announcement.alternatives, { descriptions: true })}`
	return sessionMessage(announcement.persona, announcement.sessionId, body)
}

/**
 * The status line of the session whose prompt is pending: the mark S15 adds while the prompt blocks, and the same
 * wording the other monitors use, so a degraded monitor and a pending prompt read the same way.
 */
export function pendingMarkLine(announcement: PromptAnnouncement, command = "session-monitor"): string {
	if (announcement.humanOnly) return `${command} · prompt pendiente: ${humanOnlyReason()} · ${announcement.title}`
	const detail =
		announcement.alternatives.length === 0
			? "sin alternativas legibles"
			: alternativesText(announcement.alternatives)
	return `${command} · prompt pendiente: ${announcement.kind} · ${announcement.title} · ${detail}`
}

/** `decisión humana exclusiva de revisión RDD (S18)`, used both by the announcement and by the mark. */
export function humanOnlyReason(): string {
	return "decisión humana exclusiva de revisión RDD (S18)"
}

/**
 * `alternativas: 1 a · 2 b`, the same shape the session report uses. With `descriptions` the alternatives are
 * presented as they arrived — label and the description that explains it — which is what S17 asks for.
 */
export function alternativesText(
	alternatives: readonly PromptAlternative[],
	options: { descriptions?: boolean } = {},
): string {
	const shown = alternatives.map((alternative, index) => {
		const label = `${index + 1} ${alternative.label}`
		return options.descriptions === true && alternative.description !== undefined
			? `${label} — ${alternative.description}`
			: label
	})
	return `alternativas: ${shown.join(" · ")}`
}

/**
 * The alternative a reply names, by number (1-based, also `opción N` / `option N` / `#N`) or by label: exactly, else
 * by a containment that only one label satisfies. `undefined` means no offered alternative was named, so no key is
 * pressed and the reply is reported as not applicable (S16).
 */
export function matchAlternative(
	reply: string,
	alternatives: readonly PromptAlternative[],
): PromptAlternative | undefined {
	if (alternatives.length === 0) return undefined
	const normalized = normalize(reply)
	if (normalized.length === 0) return undefined

	// A reply that starts with an in-range number names that alternative, whatever follows it: `2`, but also
	// `2 Abrir PR` or `opción 2: abrir pr`. Only a reply that numbers one alternative and names a different one is
	// ambiguous, and then nothing is applied.
	const numbered = numberedOf(normalized)
	if (numbered !== undefined) {
		const byNumber = alternatives[numbered.index - 1]
		if (byNumber !== undefined) {
			const named = labelIn(numbered.rest, alternatives)
			return named === undefined || named === byNumber ? byNumber : undefined
		}
	}

	return labelIn(normalized, alternatives)
}

/** The label a text names, exactly or by a containment only one label satisfies. */
function labelIn(normalized: string, alternatives: readonly PromptAlternative[]): PromptAlternative | undefined {
	if (normalized.length === 0) return undefined
	const exact = alternatives.find((alternative) => normalize(alternative.label) === normalized)
	if (exact !== undefined) return exact
	const contained = alternatives.filter((alternative) => {
		const label = normalize(alternative.label)
		return label.length >= 3 && (normalized.includes(label) || label.includes(normalized))
	})
	return contained.length === 1 ? contained[0] : undefined
}

/**
 * The 1-based alternative number a reply starts with, and the text that follows it. A number outside the offered
 * range is not recognized here, so a reply like `9 Cancelar` still resolves through its label.
 */
function numberedOf(normalized: string): { index: number; rest: string } | undefined {
	const match = /^(?:opción|opcion|option|choice|#|n[°º])?\s*(\d{1,2})(?:[.):]|\s|$)\s*(.*)$/.exec(normalized)
	if (match === null) return undefined
	return { index: Number(match[1]), rest: (match[2] ?? "").trim() }
}

/**
 * The high-risk item the chosen alternative touches, or `undefined` when its wording touches none (S17). The label
 * and the description the ask tool recorded are scanned together, class (a) first — a destructive verb is the
 * clearest signal — then the persisted surfaces of class (b), then the remaining item wording.
 */
export function highRiskItem(alternative: PromptAlternative, description?: string): HighRiskItem | undefined {
	const haystack = normalize(
		[alternative.label, alternative.description, description].filter((part) => typeof part === "string").join(" "),
	)
	for (const term of [...DESTRUCTIVE_VERBS, ...PERSISTED_SURFACES, ...ITEM_TERMS]) {
		if (!containsWord(haystack, normalize(term.term))) continue
		return HIGH_RISK_ITEMS.find((item) => item.item === term.item)
	}
	return undefined
}

/** A whole-word (or whole-phrase) match, so `push` matches "push to main" and not "pushing" a boundary it does not own. */
function containsWord(haystack: string, needle: string): boolean {
	if (needle.length === 0) return false
	const pattern = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(needle)}($|[^\\p{L}\\p{N}])`, "u")
	return pattern.test(haystack)
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * The text of an inbound cross-session orchestrator message, or `undefined` for every other message. The structured
 * `details.gentleAgents.message` is preferred; the rendered `Session message from … : …` content is the fallback.
 */
export function orchestratorReplyText(message: unknown): string | undefined {
	if (message === null || typeof message !== "object") return undefined
	const record = message as Record<string, unknown>
	if (record.role !== "custom" || record.customType !== ORCHESTRATOR_MESSAGE_TYPE) return undefined
	const details = record.details as Record<string, unknown> | undefined
	const gentle = details?.gentleAgents as Record<string, unknown> | undefined
	const structured = typeof gentle?.message === "string" ? gentle.message : undefined
	const text = structured ?? contentText(record.content)
	if (text === undefined) return undefined
	const stripped = structured !== undefined ? text : text.replace(ORCHESTRATOR_MESSAGE_PREFIX, "")
	const trimmed = stripped.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

function contentText(content: unknown): string | undefined {
	if (typeof content === "string") return content
	if (!Array.isArray(content)) return undefined
	const parts = content
		.map((part) => {
			const record = part as Record<string, unknown> | null
			return record?.type === "text" && typeof record.text === "string" ? record.text : ""
		})
		.filter((part) => part.length > 0)
	return parts.length > 0 ? parts.join("\n") : undefined
}

function normalize(text: string): string {
	return text.replace(/\s+/g, " ").trim().toLowerCase()
}

function text(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const line = firstLine(value)
	return line.length === 0 ? undefined : line
}

function causeOf(error: unknown): string {
	return firstLine(error instanceof Error ? error.message : String(error)) || "causa desconocida"
}
