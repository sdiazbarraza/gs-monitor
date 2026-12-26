# Bloquear el turno full-delegation que trabajó sin delegar en ese turno

Objetivo: que el guardia de full-delegation bloquee `turn_end` cuando el turno hizo trabajo delegable propio y no lanzó `subagent_run`/`subagent_continue` en ese mismo turno, aunque existan hijos no terminados de turnos anteriores.
Alcance: el guardia vive en gs-monitor y solo actúa en full-delegation; fuera de ese modo, en sesión hija, sin trabajo delegable o con el modo ilegible, el turno cierra como hoy.

## Specs

- S1: «Block `turn_end` when a full-delegation turn performed delegable work itself and did not launch a subagent in that same turn, regardless of older non-finished children.» y «A full-delegation turn with delegable tool work and no `subagent_run`/`subagent_continue` launched in that turn is blocked and re-injected with the concrete delegation call and the observed evidence.»
- S2: «A turn that did delegate in that turn is not blocked, even if children from earlier turns are still running.»
- S3: «Turns with no delegable work, non-full-delegation profiles, child sessions, or unreadable mode keep closing as today (fail-open), degrading to `no disponible` with the cause.»
- S4: «The wrapped-command gap stays out of scope here unless covered separately (`sh -c`, `timeout`, `xargs` wrappers).»
- S5: «Covered by tests with simulated tool events and task stores; `node --test tests/` stays green and README is updated.»
- S6: «Todo fallo degrada a «no disponible» con la causa y nunca rompe la sesión.»

## Tasks

- T1 · S1-S6 · gentle-ai-worker · commit `fix(monitor): block a full-delegation turn that did delegable work without delegating` · edición en `extensions/lib/delegation-guard.ts`, `extensions/session-monitor.ts`, `tests/delegation-enforcement.test.ts`, `tests/delegation-guard-regressions.test.ts`, `README.md`.

## Log

- L1 (issue #65, verbatim): «The full-delegation guard does not block a turn when the session already has any non-finished child task, even if in that same turn the orchestrator did delegable work itself (edits, tests, builds, container commands) without launching a subagent.»
- L2 (encargo del humano, verbatim): «Problema: el guardia de full-delegation no bloquea el turno si la sesión ya tiene cualquier hijo no terminado, aunque en ese mismo turno el orquestador haya hecho trabajo delegable (ediciones, tests, builds, contenedores) sin lanzar subagente. Comportamiento esperado: bloquear turn_end cuando el turno full-delegation hizo trabajo delegable propio y NO lanzó subagent_run/subagent_continue en ese turno, sin importar hijos viejos aún corriendo; no bloquear si sí delegó en ese turno; fail-open como hoy fuera de full-delegation, sin trabajo delegable, en sesión hija o si el modo no se lee.»
- L3 (issue #65, refs): «Refs #46, #51 (guard behavior), review advisory R4-001.»
- L4 (evidencia): RED observado con `node --test tests/delegation-enforcement.test.ts tests/delegation-guard-regressions.test.ts` (5 fallos nuevos antes del cambio); GREEN con 16/16 y suite completa `node --test tests/` con 343/343 en verde.
