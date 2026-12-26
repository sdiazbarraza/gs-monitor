# Review advisory — gs-monitor workspace scope (lineage review-4a443bd758be7a4f)

Estado: review nativo aprobado y autoridad quemada (`gentle-ai.review-acknowledged/v1`), commit `7b52559`, base `2750a7b`.
Veredicto del verificador independiente: S1-S6 cumplidos; stores de Gentle Shell sin tocar; 297 tests en verde.

Statement del proveedor (verbatim): "This review is approved and its receipt stands. Every finding listed here is non-blocking: none opened a correction, none reopens this review, and no correction transition is offered for this candidate. Treat them as separate later work, never as a reason to re-run review on this candidate."

## Findings

| id | lens | location | severity |
|---|---|---|---|
| R1-empty-registry-silent | risk | extensions/lib/workspace.ts:161 | WARNING |
| R1-session-filename-collision | risk | extensions/lib/workspace.ts:90-93 | WARNING |
| R1-workspace-dir-collision | risk | extensions/lib/workspace.ts:30-33 | WARNING |
| R2-01 | readability | extensions/lib/workspace.ts:132-138 | WARNING |
| R2-02 | readability | extensions/lib/workspace.ts:30-33 | WARNING |
| R2-03 | readability | extensions/lib/workspace.ts:89-93 | SUGGESTION |
| R2-04 | readability | extensions/lib/workspace.ts:239-247 | SUGGESTION |
| R2-05 | readability | extensions/lib/workspace.ts:52-53 | SUGGESTION |
| R2-06 | readability | extensions/session-monitor.ts:324 | SUGGESTION |
| R2-07 | readability | extensions/lib/pr-notice.ts:190-192 | SUGGESTION |
| R2-08 | readability | extensions/lib/idle-notice.ts:857 | SUGGESTION |
| R2-09 | readability | extensions/lib/workspace.ts:128-139 | SUGGESTION |
| R3-001 | reliability | extensions/lib/workspace.ts:29-32 | WARNING |
| R3-002 | reliability | extensions/lib/workspace.ts:88-91 | WARNING |
| R3-003 | reliability | extensions/pr-monitor.ts:171-181 | WARNING |
| R3-004 | reliability | extensions/lib/workspace.ts:150-180 | SUGGESTION |
| R3-005 | reliability | extensions/lib/workspace.ts:163-168 | SUGGESTION |

## Claims (verbatim, reviewer text)

- R1-empty-registry-silent: When HERDR_WORKSPACE_ID is present but the workspace sessions directory does not exist (for example the session_start registration failed silently or ran under an older build), the scope is returned as active with an empty id set and no failure, so session-monitor, session-state, subagent-watch and pr-monitor filter the whole session scan down to nothing; baseline-valid sessions disappear from the reports with no 'no disponible' cause line, while the documented contract says an unreadable workspace registry degrades with its cause.
- R1-session-filename-collision: Two distinct session ids that sanitize to the same safe name (any id containing a separator or other stripped character colliding with the underscore-substituted form, or both reducing to 'sin-id') map to the same registry record file, so the later session_start write silently overwrites the earlier record; workspaceSessionScope then reports only the surviving id and workspace-scoped monitors hide sessions and tasks that were visible at the baseline.
- R1-workspace-dir-collision: Distinct HERDR_WORKSPACE_ID values that differ only in characters outside [A-Za-z0-9._-] (for example an id containing a slash versus the same id with an underscore, or the literal id 'sin-id' versus a dot-only id) sanitize to the same directory name, so two different herdr workspaces can share one store root and writer, defeating the per-workspace isolation the task (S1/S3) asked for; one workspace's progress, notices, prompts or PR records become readable/writable by the other workspace's monitors.
- R2-01: The catch comment asserts that a failed registry write is reported by the monitors as an unreadable store, but the most common failure path is not reported at all: if the write fails before the registry directory exists, the scope reader hits its missing-directory branch, returns an active scope with an empty session-id set, and every monitor then filters to zero sessions with no 'no disponible' line. The comment therefore hides a silent-empty-report path and will steer a maintainer away from the real degraded behavior.
- R2-02: The safe-name mapping is many-to-one: distinct workspace ids that differ only in characters outside the allowed set (for example one containing a space and one containing a slash) sanitize to the same directory, so two workspaces silently share one store root and each reads the other's registry records as permanent workspace-mismatch failure lines. The name 'workspaceDirectoryName' and the README's '<safe id>' phrasing imply a unique directory per workspace, which the code does not guarantee; this defeats the store isolation the task (S1) asks for and makes the sanitization unsafe to change without understanding the collision.
- R2-03: workspaceSessionFileName re-implements the exact sanitize rules of workspaceDirectoryName (same character class, same 'sin-id' fallback) only to append '.json'; the two copies can drift, and a future rule change in one would make registry file names diverge from the directory-name scheme with no test forcing them to agree.
- R2-04: sessionIdFromPath encodes an undocumented naming convention: the child session id is whatever follows the last underscore of a .jsonl stem. Nothing in the file or README explains that convention, and any real task path that does not follow it (for example an id that itself contains an underscore) silently yields a wrong id, so the task is filtered out of its own workspace with no failure line. The heuristic needs a comment naming the convention it assumes, or a stronger extraction.
- R2-05: resolveWorkspaceStoreRoot re-checks the same environment override that each of its three callers (the notices, prompts and progress resolvers in extensions/lib/idle-notice.ts, extensions/lib/prompt-watch.ts and extensions/lib/session-progress.ts) has already checked and early-returned on one line earlier; the duplicated check is dead at every current call site and obscures where override precedence actually lives. Either drop the callers' early return or the resolver's parameter check.
- R2-06: session-monitor recomputes workspaceSessionScope (a full directory read plus JSON parse of every registry record) at four separate points per refresh cycle — the main refresh, the turn-notice refresh, the delegation lookup and the orchestrator lookup — with no cache, while the session-store scan it feeds has a dedicated TTL cache. The repeated identical reads are duplicated logic scattered through the file and hide the real per-refresh cost of the registry.
- R2-07: In workspace mode resolvePrNoticeRoot now builds its root directly from the workspace root, bypassing resolveNoticeRoot; outside workspace mode it still chains through it. The asymmetry is uncommented: with only the notices override set, PR notices used to live under that override plus 'prs' and no longer do inside herdr, and nothing in the function or README explains that the chaining is intentionally dropped only in workspace mode.
- R2-08: After moving writeFileAtomicSync into extensions/lib/atomic.ts, the old module keeps a re-export shim, leaving two public import paths for the same helper. If no caller still imports it from the notices module, this is dead surface that misleadingly suggests the notices module still owns atomic writes; keep the shim only with a comment saying who still consumes it, or drop it.
- R2-09: The same registration side effect is wired independently from six entry points (extensions/gs-monitor.ts, extensions/pr-monitor.ts, extensions/session-monitor.ts, extensions/session-state.ts, extensions/subagent-watch.ts, extensions/prompt-autoanswer.ts), so one session_start in a session with several of these extensions active performs several identical mkdir-plus-atomic-write sequences of the same record. Centralizing the registration, or making the per-extension hooks share one idempotent guard, would give the behavior a single owner instead of six copies to keep in sync.
- R3-001: workspaceDirectoryName maps distinct workspace ids onto the same safe directory name (e.g. ids differing only in characters outside [A-Za-z0-9._-], such as a slash form and an underscore form of the same label, or 'a b' vs 'a_b'), so two different herdr workspaces can share one derived store root and one session registry, defeating the isolation S1 promises; the code cannot detect or report the collision.
- R3-002: workspaceSessionFileName sanitizes session ids with the same collision hazard: two distinct session ids differing only in unsafe characters (or an id that sanitizes to an existing record's name) write the same <session id>.json, and the atomic overwrite silently drops the earlier live session from its workspace registry, so session-monitor/session-state/subagent-watch filtering by sessionIds stops listing it with no degraded line.
- R3-003: The new workspace-scoped behavior of pr-monitor — passing scope.sessionIds to the orchestrator-session scan and appending scope failure lines — has no test anywhere in the changed test files; tests/workspace-scope.test.ts covers session-monitor, session-state and subagent-watch only, so whether pr-monitor correctly locates its orchestrator (or degrades) under a workspace registry is unproved candidate behavior.
- R3-004: registerWorkspaceSession only ever creates registry records; nothing in the candidate prunes records for closed or restarted sessions, so workspaces/<safe id>/sessions grows without bound and stale cwds permanently match tasks by cwd in filterTasksForWorkspace, keeping dead-session task rows visible inside a workspace indefinitely.
- R3-005: The registry record captures cwd once at session_start via sessionManager.getCwd; a session that later moves to a different directory keeps its stale cwd forever, so the cwd-based fallback in filterTasksForWorkspace matches new tasks against the old directory and misses ones in the current one (parent/child id matching still covers the common delegation case).

## Regresión durable ofrecida por el verificador

El verificador propone `tests/herdr-workspace-probe.test.ts` (sondas independientes S1-S5) en su reporte de tarea `my3lu0nj-2-74wo`; no se aplicó todavía.

## Nota del verificador

Con workspace activo y solo `GS_MONITOR_NOTICES_DIR` definido, los avisos de PR resuelven a `workspaces/<id>/prs` (su propio `GS_MONITOR_PR_NOTICES_DIR` sigue ganando); el README lo documenta.

# Review advisory — T2 (lineage review-a37adb9361dbc94c)

Estado: review nativo aprobado y autoridad quemada (`gentle-ai.review-acknowledged/v1`), commit `c3a8987`, base `636fe43`.
Verificador independiente: S7-S9 cumplidos, 303/303 tests en verde, sin cambios sin `HERDR_WORKSPACE_ID`.

Statement del proveedor (verbatim): "This review is approved and its receipt stands. Every finding listed here is non-blocking: none opened a correction, none reopens this review, and no correction transition is offered for this candidate. Treat them as separate later work, never as a reason to re-run review on this candidate."

| id | lens | location | severity |
|---|---|---|---|
| R1-hash-truncation-doc | risk | extensions/lib/workspace.ts:42-44 | SUGGESTION |
| R1-store-rename-orphan | risk | extensions/lib/workspace.ts:34-38 | WARNING |
| R2-001 | readability | extensions/lib/workspace.ts:235-243 | SUGGESTION |
| R2-002 | readability | extensions/lib/workspace.ts:47 | SUGGESTION |
| R2-003 | readability | tests/workspace-scope.test.ts:621 | SUGGESTION |
| R3-001 | reliability | extensions/lib/workspace.ts:34-39 | WARNING |
| R3-002 | reliability | extensions/lib/workspace.ts:42-44 | SUGGESTION |
| R3-003 | reliability | tests/workspace-scope.test.ts:513-736 | SUGGESTION |

## Claims (verbatim, reviewer text)

- R1-hash-truncation-doc: The collision-free guarantee is implemented as a 12-hex-character (48-bit) sha256 prefix, so 'two distinct ids never share one directory' (README and task S7) is probabilistic, not absolute; reaching a collision needs roughly tens of millions of distinct ids and ids are exported by Gentle Shell itself rather than attacker-controlled input, so there is no reachable exploit here — only an over-broad documentation claim.
- R1-store-rename-orphan: Renaming sanitized ids to '<base>-<hash>' orphans every derived store and registry record already written at the baseline under the plain sanitized name (e.g. a workspace id containing a space or colon previously wrote progress/prompts/notices/PR notices and session records under <safe id> with no suffix); the new code never reads or prunes the old directory, so baseline-era prompt/progress/idle-notice and registry files remain on disk as stale, unreachable residue for workspace ids that needed sanitization.
- R2-001: The 'current session's own id always counts as inside its workspace' rule is now implemented twice in parallel: workspaceSessionFilterIds unions the own id into the scan-filter set, while filterTasksForWorkspace re-derives the same rule (trim, emptiness check, own-id equality) inside its inWorkspace closure. Keeping these two copies in sync is a manual invariant; a future edit that canonicalizes or extends one copy but not the other would silently make the session scan and the task filter disagree about which sessions exist, with no compile-time or test signal tying them together.
- R2-002: The workspaceDirectoryName doc promises a name that is 'never colliding with another id', but the scheme in scopedName only guarantees collision-freedom among ids that needed sanitizing: a valid id whose text literally equals the scoped name of a different id (the sanitized form of the other id plus '-' plus that id's 12-hex stableHash) still keeps its plain name and maps to the same directory or record file. The doc's 'never' overstates the guarantee and hides this residual case from maintainers; a phrasing scoped to 'ids that had to be sanitized' (as README.md:55 already uses) would not mislead.
- R2-003: Two of the new tests hardcode the derived directory name 'ws-alfa' when constructing the workspace registry directory (this line and the corrupt-registry pr-monitor test near tests/workspace-scope.test.ts:689) instead of calling workspaceDirectoryName("ws-alfa") as every sibling test does. This duplicates the sanitize rule into the tests: if scopedName's rule changes, these two tests silently write their fixtures to a directory the code no longer reads, and their corrupt-record scenarios fail with a confusing name-mismatch instead of testing what they claim.
- R3-001: Workspace ids that already required sanitization at the baseline (ids with spaces, slashes or other characters outside [A-Za-z0-9._-], e.g. a herdr id like one containing a space) now resolve to a new directory name with a -<hash> suffix instead of the baseline sanitized name, so their pre-existing derived stores (progress, prompts, notices, prs and the session registry) under the old <safe id> directory are orphaned. Pending records written at the baseline — for example an idle notice for a session that is still stuck across the upgrade — are no longer reported and never cleared, and nothing in the output announces the move; only the registry dir is loud, and it self-heals on the next session_start. This is a silent regression on store state that was valid at the baseline, though it is transient for reports that regenerate each refresh.
- R3-002: The collision-freedom guarantee is probabilistic, not absolute: the suffix is 12 hex characters of sha256 (48 bits), so two distinct ids collide only with roughly 2^-48 probability, and an adversarially chosen id could be crafted to hit another valid id's plain name. The doc wording on scopedName and in README says ids 'never' share a directory; a softer wording (or a longer suffix) would match the actual guarantee.
- R3-003: The new own-session branch in filterTasksForWorkspace (a task whose parent or child session id equals the current session's own id is kept even when that id is not in the workspace registry) is not exercised by any test: the missing-registry and corrupt-registry tests cover session listing and pr-monitor, but no test seeds a subagent task whose parentSessionId is the current session while the registry is missing or lacks that id, so that candidate behavior remains unproved.

## Sondas durables ofrecidas por el verificador (no aplicadas)

Dos pruebas para `tests/workspace-scope.test.ts`: estabilidad cross-proceso del nombre saneado con `execFileSync`, y degradación ENOTDIR de los cuatro monitores conservando la sesión propia; el detalle está en el reporte de la tarea `my3mw36w-4-fq0i`.
