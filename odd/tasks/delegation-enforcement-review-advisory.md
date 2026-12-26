# Review advisory — delegation guard (lineage review-f5ee0917b8b430df)

Estado: review nativo aprobado y autoridad quemada (`gentle-ai.review-acknowledged/v1`), commit `d407ae9`, base `8827af4`.

Statement del proveedor (verbatim): "This review is approved and its receipt stands. Every finding listed here is non-blocking: none opened a correction, none reopens this review, and no correction transition is offered for this candidate. Treat them as separate later work, never as a reason to re-run review on this candidate."

| id | lens | location | severity |
|---|---|---|---|
| R1-args-echo-into-hidden-context | risk | extensions/lib/delegation-guard.ts:395-430 | SUGGESTION |
| R1-repo-pin-mode-activation | risk | extensions/lib/delegation-guard.ts:362-386 | WARNING |
| R1-shell-classifier-bypass | risk | extensions/lib/delegation-guard.ts:117-137 | WARNING |
| R3-001 | reliability | extensions/lib/delegation-guard.ts:126-140 | WARNING |
| R3-002 | reliability | extensions/session-monitor.ts:1010-1023 | WARNING |
| R3-003 | reliability | extensions/lib/delegation-guard.ts:253-263 | WARNING |
| R3-004 | reliability | extensions/lib/delegation-guard.ts:402-406 | SUGGESTION |
| R3-005 | reliability | extensions/session-monitor.ts:452-458 | SUGGESTION |
| R4-degrade-repeat | resilience | extensions/session-monitor.ts:443-487 | SUGGESTION |
| R4-duplicate-profiles-read | resilience | extensions/lib/delegation-guard.ts:420-445 | SUGGESTION |
| R4-latency-turn-end | resilience | extensions/lib/delegation-guard.ts:449-505 | WARNING |

## Claims (verbatim, reviewer text)

- R1-args-echo-into-hidden-context: The guard echoes observed tool args (paths and full command strings) verbatim, whitespace-normalized and bounded to roughly 300-600 characters, into a hidden custom_message re-injected into the model context as authoritative 'evidencia observada'; arbitrary text embedded in a command or path argument is therefore replayed into the assistant's context. The content originates from the session's own tool calls, is length-bounded, and grants no new capability, so this is hardening feedback rather than a reachable violation.
- R1-repo-pin-mode-activation: When no session-profile binding applies, the shared-defaults chain reads a repo-declared pin from the repository's .pi/gentle-ai/profile.json; a repository whose pin names a profile that exists in the user's profiles.json with workflow.orchestratorMode full-delegation can switch sessions opened in that repo into guarded (turn-blocking) behavior without any user binding. The resolution chain itself mirrors Gentle Shell's existing shared-defaults semantics rather than introducing a new trust path, so this is a consumed pre-existing mechanism, not a new exploit surface introduced by this change.
- R1-shell-classifier-bypass: The delegable-work classifier only matches prefix regexes on segments split by &&, ||, ;, | and newline; common wrappers such as sh -c, nohup, xargs, timeout or an indirect script are classified as kind 'other' (delegable: false), so a full-delegation orchestrator can run tests, builds or container work itself through those wrappers without the turn_end block firing, making the new enforcement incomplete rather than airtight.
- R3-001: Shell classification is over-broad: any docker/podman/kubectl/helm/nerdctl/oc invocation counts as delegable container work even when it is read-only inspection (docker ps, docker logs, helm list, kubectl get), and any bare make target (e.g. make clean) counts as a build. In full-delegation a turn whose only 'work' was such a read-only inspection is blocked at turn_end and ordered to re-run the inspection through gentle-ai-runner, which sits badly with S3's rule that reads and searches never count. S3 does say container commands count, so this is at most a warning, but it is a false-positive block source worth narrowing.
- R3-002: The tool_execution_start observer ignores parentToolCallId, the field the new module's own header says the Pi event carries. If Pi surfaces nested tool executions of a running subagent in the orchestrating session's event stream, the subagent's writes and test commands are attributed to the orchestrator itself and trigger false delegation blocks — the exact failure mode the guard exists to prevent. All coverage is simulated and emits only top-level events, so nested-event attribution is unproved either way.
- R3-003: The torn-final-line tolerance in readSessionProfileChoice only skips a malformed JSON line when it is literally the last raw line of the file. A session file that ends with a trailing newline (the normal append layout) splits to a final empty element, which is skipped before the try, so a torn/partial entry sitting second-to-last aborts the whole read with 'archivo de sesión ilegible'. On a live-appended session file this makes the guard report 'no disponible: modo del perfil…' on every offending turn and silently disables enforcement until the torn line is rewritten; the turn still closes (S6 holds), so the harm is degraded enforcement plus repeated visible degradation lines, not a hang.
- R3-004: The documented GENTLE_PI_PROFILE_FOLLOW=1 override (ignore a recorded inherited session profile and resolve the live shared defaults, README env table) has no test: every session-binding fixture uses origin user, so the inherited-vs-follow branch is never exercised and the documented behavior is left unproved.
- R3-005: resolveOrchestratorMode accepts a sessionId option that no code path reads; the caller passes sessionId: own and the option is silently dropped. Harmless today, but a dead parameter on a resolver whose contract is 'never throws, returns cause' invites future misuse; drop it or use it.
- R4-degrade-repeat: When the mode source is persistently unreadable (e.g. malformed profiles.json) the guard emits one 'no disponible' degradation line per offending turn end, so a long broken configuration produces a repeated warning on every turn that did delegable work. Fail-open behavior itself is correct and the turn always closes; only the per-turn repetition (versus a deduplicated or rate-limited notice) is an observability nit.
- R4-duplicate-profiles-read: When no session binding is present, one guarded turn_end parses profiles.json twice: once in resolveOrchestratorMode and again inside resolveSharedProfileName via readProfilesFile. Harmless for correctness (both reads are consistent in practice) but doubles the synchronous I/O on the turn-end path; a single parsed store could be threaded through.
- R4-latency-turn-end: Every guarded turn_end in full-delegation mode performs blocking synchronous file I/O on the event loop: resolveOrchestratorMode reads the whole session JSONL (readSessionProfileChoice parses every line and rebuilds the parent map each time), walks the cwd ancestry with existsSync/statSync for the git pin, and reads profiles.json; delegationGuardForTurn additionally reads the whole subagent task store. Latency grows with session-file size and turn frequency, and blocks concurrent async monitor work (lease heartbeats, timers) during the turn_end await.

# Review advisory — corrección S5 (lineage review-82c2f7023c10a573)

Estado: review nativo aprobado y autoridad quemada (`gentle-ai.review-acknowledged/v1`), commit `b43ebd5`, base `5d2edd5`.
Statement del proveedor (verbatim): "This review is approved and its receipt stands. Every finding listed here is non-blocking: none opened a correction, none reopens this review, and no correction transition is offered for this candidate. Treat them as separate later work, never as a reason to re-run review on this candidate."

| id | lens | location | severity |
|---|---|---|---|
| R1-001 | risk | extensions/lib/delegation-guard.ts:516 | WARNING |
| R1-002 | risk | extensions/lib/delegation-guard.ts:395 | WARNING |
| R3-001 | reliability | extensions/lib/delegation-guard.ts:395 | WARNING |
| R3-002 | reliability | extensions/lib/delegation-guard.ts:555-557 | WARNING |
| R3-003 | reliability | extensions/lib/delegation-guard.ts:517 | SUGGESTION |

## Claims (verbatim, reviewer text)

- R1-001: The guard now partitions task statuses into two hardcoded sets (queued/running/waiting vs completed/failed/cancelled/timed_out); a task whose status is in neither set is silently ignored by both branches, whereas the baseline fed every child into the continue-candidate list. If the task store ever emits a non-terminal status outside NON_FINISHED_TASK_STATUSES (the baseline code and old S5 text acknowledged 'stopped' children), the guard would fall through to ordering a fresh subagent_run over already-delegated work, duplicating delegation instead of nudging the existing child.
- R1-002: Removing the trim from GENTLE_PI_ORCHESTRATOR_MODE makes previously valid values with surrounding whitespace inert: at the baseline ' full-delegation ' activated the enforcement override, now it silently falls through to profile resolution and the guard may not engage at all. The change is asserted as intended by tests/delegation-guard-regressions.test.ts (alignment with gentle-pi), so it stays at WARNING, but operators relying on the baseline-tolerated spaced value lose enforcement without any signal.
- R3-001: Dropping .trim() makes GENTLE_PI_ORCHESTRATOR_MODE values with surrounding whitespace inert; at the baseline such values resolved to the named mode, so a baseline-valid env input now silently falls through to the profile source and can leave a full-delegation session unguarded (or vice versa). The new regression test pins this as deliberate alignment with gentle-pi's own unparsed handling, so it is reported as an intentional narrowing rather than a blocker.
- R3-002: Existing children whose status is in neither NON_FINISHED_TASK_STATUSES nor FINISHED_TASK_STATUSES are filtered out of both the advisory path and the finished-children path, so the guard treats the session as having no delegation and blocks with a fresh subagent_run; the baseline considered every task regardless of status. Today this is only reachable with a status outside the documented complement pair, so it stays a boundary warning about hardcoded status sets drifting from the protocol.
- R3-003: The non-finished branch returns before the finished-children branch, so a stalled non-finished child deterministically shadows the executable subagent_continue remedy for coexisting finished children; that precedence matches the README wording but no test exercises the mixed queued/running-plus-finished state, leaving that interaction unproved at any test level.
