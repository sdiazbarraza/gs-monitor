# Review advisory — herdr socket sessions (lineage review-64f5f8fe095a0f96)

Estado: review nativo aprobado y autoridad quemada (`gentle-ai.review-acknowledged/v1`), commit `dc7a789`, base `d6f2f2b`.
Verificador independiente: S1-S8 cumplidos, 320/320 tests. Reparo de mensaje: el `Risk: none` de `dc7a789` debe ser ítem 3; los slices publicados llevan el Risk corregido.

Statement del proveedor (verbatim): "This review is approved and its receipt stands. Every finding listed here is non-blocking: none opened a correction, none reopens this review, and no correction transition is offered for this candidate. Treat them as separate later work, never as a reason to re-run review on this candidate."

| id | lens | location | severity |
|---|---|---|---|
| R1-herdr-bin-exec | risk | extensions/lib/herdr-socket.ts:107 | SUGGESTION |
| R1-herdr-store-scope-drop | risk | extensions/session-monitor.ts:366 | WARNING |
| R3-001 | reliability | extensions/lib/herdr-socket.ts:173-185 | WARNING |
| R3-002 | reliability | extensions/session-monitor.ts:637 | WARNING |
| R3-003 | reliability | extensions/lib/session-state.ts:471-486 | WARNING |
| R3-004 | reliability | extensions/lib/session-state.ts:425-461 | WARNING |
| R3-005 | reliability | extensions/lib/herdr-socket.ts:148-171 | WARNING |
| R3-006 | reliability | tests/herdr-socket.test.ts:397 | SUGGESTION |

## Claims (verbatim, reviewer text)

- R1-herdr-bin-exec: The herdr binary taken verbatim from HERDR_BIN_PATH (defaulting to herdr on PATH) is executed on every monitor refresh with no path or existence validation; the environment is exported by herdr itself and the call passes an argument array without a shell, so no concrete exploit is reachable from the candidate's own inputs, but validating or reporting an unresolvable binary would avoid silently running whatever a tampered pane environment points at.
- R1-herdr-store-scope-drop: When the herdr socket answers, the workspace filter is dropped from the Gentle Shell store scan (the same drop at extensions/session-monitor.ts:636 and extensions/session-state.ts:115), so a herdr pane can be joined by cwd to a store session recorded under a different workspace and the monitor surfaces that session's pending question, defect and last assistant text outside the per-workspace store scope the baseline enforced; README documents this enrichment behavior as intended and the data stays within the same local user's own store, so this is reported as a warning rather than a blocker.
- R3-001: A snapshot response that is well-formed JSON but not the expected envelope (an error field that is a string rather than an object, a result that is not an object, or a result without agents/panes arrays) parses to zero panes and returns status ok, so a broken socket read is reported as an empty success instead of the S4 `no disponible` degradation with its cause, and live panes are dropped silently.
- R3-002: refreshNoticesForTurn now awaits the herdr snapshot read on every turn-end notice refresh; with the socket present but an unresponsive herdr binary each turn close blocks up to GS_MONITOR_HERDR_TIMEOUT_MS (default 5 s) before notices and pending notices are delivered, a wait the baseline turn path did not have. The command path adds the same blocking read at extensions/session-monitor.ts:360.
- R3-003: A pane whose terminal title names no persona is joined to the newest store session at its cwd regardless of that session's persona, so the report can attach another persona's last assistant text and pending question to that pane; the persona guard only protects panes whose title names a persona.
- R3-004: The per-cwd used-set lets only one pane claim a store session, so two panes sharing one cwd (the configuration the new monitor test itself builds) silently leave the second pane unmatched: it is reported under a placeholder pane-derived session id with no last assistant text and no pending question even though a matching store session exists, leaving part of S5 unmet for that pane; because the winner is the lexicographically greatest session id, a newly written store session for the same cwd can also move the join between refreshes and flip which pane gets enriched.
- R3-005: The cross-refresh activity behavior is unasserted: no test drives observe() across two snapshots with an unchanged and then a changed revision/state_change_seq signature to prove that lastActivityMs holds the store-derived fallback and then jumps to the refresh time, so the idle-minutes output the monitors print rests on unproved tracker logic; the stalled branch of the phase mapping (idle beyond threshold with an open tool) is likewise never directly asserted.
- R3-006: The degraded-cause assertion uses an alternation whose second branch matches a bare ENOENT occurrence anywhere in the report, so the test still passes if the socket-degradation line is missing or malformed; anchoring the whole expected line would make the check deterministic.
