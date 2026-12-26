# Advisories del socket de herdr (#60) y espera de input desde el socket (#61)

Issues #60 y #61 de sdiazbarraza/gs-monitor, rama `fix/60-herdr-socket-advisories` (base `ad08c87`).
Advisory completo: `odd/tasks/herdr-socket-review-advisory.md`.

## Specs

- S1: «The workspace scope stays enforced when the herdr socket answers (or the enrichment is explicitly scoped).» (issue #60)
- S2: «A malformed snapshot degrades to `no disponible` with its cause instead of an empty success.» (issue #60)
- S3: «The turn-end path does not block on an unresponsive herdr beyond a bounded, documented wait.» (issue #60)
- S4: «Pane-to-store join is deterministic and documented for panes without persona and for two panes in the same cwd.» (issue #60)
- S5: «The herdr binary taken verbatim from HERDR_BIN_PATH (defaulting to herdr on PATH) is executed on every monitor refresh with no path or existence validation; …. validating or reporting an unresolvable binary would avoid silently running whatever a tampered pane environment points at.» (issue #60, R1-herdr-bin-exec)
- S6: «Regression tests cover the tracker across refreshes and anchor the degraded-cause line; `node --test tests/` stays green and README is updated.» (issue #60)
- S7: «Verify against the real herdr binary and its bundled API schema whether `agent_status` or another socket field reports waiting-for-input; document the answer in the README.» (issue #61)
- S8: «If the socket exposes it, `session-monitor` and `session-state` derive the waiting phase from that field, keeping the store only for the final assistant text and pending questions.» (issue #61)
- S9: «If the socket does not expose it, record that finding in the README and close as not applicable.» (issue #61)
- S10: «Socket failures degrade to `no disponible` with the cause; nothing breaks the session.» (issue #61)
- S11: «Covered by tests with simulated socket payloads; `node --test tests/` stays green.» (issue #61)
- S12: «Test-first en lo que cambie comportamiento: RED observado, GREEN, y `node --test tests/` completo en verde (master tiene 327 tests).» · «Stores de Gentle Shell en solo lectura; todo fallo degrada a «no disponible» con la causa y nunca rompe la sesión. README actualizado.» (encargo del humano)
- S13: «No hagas push, PR ni merge: eso lo hace el orquestador.» (encargo del humano)

## Tasks

- T1 · S1-S6 · gentle-ai-worker · `fix/60-herdr-socket-advisories` · `extensions/lib/herdr-socket.ts`, `extensions/lib/session-state.ts`, `extensions/session-monitor.ts`, `extensions/session-state.ts`, `tests/herdr-socket.test.ts`, `README.md`
- T2 · S7-S11 · gentle-ai-worker · `fix/60-herdr-socket-advisories` · `extensions/lib/session-state.ts`, `tests/herdr-socket.test.ts`, `README.md` (depende de T1)

## Log

- L1 (encargo del humano, verbatim): «Encargo del humano: resolver las issues #60 y #61 de gs-monitor en tu worktree.

Repo: /home/dona/Proyectos/gs-monitor.worktrees/issue-60-61-advisories (rama fix/60-herdr-socket-advisories, sale de master ad08c87). Lee las dos issues con `gh issue view 60 --repo sdiazbarraza/gs-monitor` y `gh issue view 61 --repo sdiazbarraza/gs-monitor`, y el advisory completo en odd/tasks/herdr-socket-review-advisory.md.

Issue #60 (arreglos del socket de herdr):
- el filtro por HERDR_WORKSPACE_ID no debe caerse cuando responde el socket (o el enriquecimiento queda explícitamente acotado);
- un snapshot bien formado pero sin el sobre esperado degrada a «no disponible» con la causa, no a éxito vacío;
- el camino de turn_end no debe bloquearse con un herdr colgado más allá de una espera acotada y documentada;
- emparejamiento pane-store determinista y documentado para panes sin persona y para dos panes en el mismo cwd;
- el binario de HERDR_BIN_PATH se valida o se reporta si no resuelve;
- tests de regresión del tracker entre refrescos y de la línea de causa anclada.

Issue #61: averigua contra el binario real de herdr y su esquema si el socket expone un estado waiting-for-input. Si lo expone, session-monitor y session-state derivan la fase de espera de ese campo (el store queda para el último texto y preguntas pendientes); si no lo expone, documéntalo en el README y cierra la issue como no aplicable.

Cómo trabajar (ODD, repo gs-monitor):
- Crea odd/tasks/herdr-socket-advisories.md con Specs (S# citando #60, #61 y el pedido del humano), Tasks y Log.
- Test-first en lo que cambie comportamiento: RED observado, GREEN, y `node --test tests/` completo en verde (master tiene 327 tests).
- Stores de Gentle Shell en solo lectura; todo fallo degrada a «no disponible» con la causa y nunca rompe la sesión. README actualizado.
- Si el cambio pasa de ~400 líneas, dilo: el orquestador corta en slices al publicar.
- Commit(s) en tu rama fix/60-herdr-socket-advisories con Conventional Commit, línea `Spec: odd/tasks/herdr-socket-advisories.md, T1, S<n>` y `Risk: item N (motivo)` o `Risk: none` (este cambio toca el descubrimiento de sesiones y el turn_end: probablemente ítem 3). No hagas push, PR ni merge: eso lo hace el orquestador.
- Reporta al orquestador (sesión actual de gs-monitor) con archivos tocados, S# cubiertos, salida observada de los tests y qué decidiste en #61.»
- L2 (evidencia #61, contra el binario real `/home/dona/.local/bin/herdr` y `herdr api schema --json`, protocol 22, schema_version 1): `AgentStatus` enum = `idle`, `working`, `blocked`, `done`, `unknown`; `herdr --skill` dice «`blocked` means Herdr recognized an approval or question UI» y «It rejects an agent already waiting at an approval or question dialog with `agent_blocked`». No hay campo `waiting_for_input`; `state_labels` es solo un mapa de etiquetas por pane. Conclusión: el socket sí expone el estado bloqueado por prompt (`agent_status: "blocked"`), así que #61 es aplicable: `blocked` deriva la fase `waiting` («esperando input»), y el store queda para el texto del asistente, la pregunta pendiente con alternativas y los avisos.
- L3 (evidencia T1, commit `eeecf95`): RED/GREEN observados por el worker en `tests/herdr-socket.test.ts` para S1 (6/6), S2 (7/7), S3 (8/8), S4 (10/10) y S5 (11/11); S6 y ancla en 13/13; spot check del orquestador con `node --test tests/herdr-socket.test.ts`: 13/13 en verde, exit 0; suite completa reportada por el worker: `node --test tests/` 335/335 en verde (base 327 + 8 nuevos). Archivos: `extensions/lib/herdr-socket.ts`, `extensions/lib/session-state.ts`, `extensions/session-monitor.ts`, `extensions/session-state.ts`, `tests/herdr-socket.test.ts`, `README.md`. Corte de slice: T1 acumuló 707 líneas autoradas cambiadas en 1 commit, por encima de ~400, para que el orquestador elija la forma de publicación.
- L4 (evidencia T2): RED observado en `tests/herdr-socket.test.ts` (16 tests, 14 pass / 2 fail: `actual: 'idle', expected: 'waiting'`), GREEN 16/16 exit 0; spot check del orquestador con `node --test tests/`: 338/338 en verde, exit 0. Archivos: `extensions/lib/session-state.ts`, `tests/herdr-socket.test.ts`, `README.md`. S7-S8 y S10-S11 cubiertos; S9 no aplica porque el socket sí expone el estado bloqueado (`agent_status: "blocked"`), documentado en README.
