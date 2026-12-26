# Sacar de gs-monitor el guardia de full-delegation

Objetivo: retirar de gs-monitor el guardia de full-delegation, que ya vive en pi-warden-gs, dejando intactos los guardias de avisos pendientes y el resto de los monitores.
Alcance: `extensions/`, `tests/` y `README.md` de gs-monitor en la rama `fix/remove-delegation-guard`.

## Specs

- S1: «Elimina de gs-monitor todo lo que implementaba el guardia: extensions/lib/delegation-guard.ts, los hooks tool_execution_start/turn_start/turn_end del guardia en extensions/session-monitor.ts (deja intactos los guardias de avisos pendientes y el resto de los monitores), los tests exclusivos del guardia (tests/delegation-enforcement.test.ts, tests/delegation-guard-regressions.test.ts) y sus entradas en tests/gs-monitor.test.ts si las hubiera.»
- S2: «Quita del README la sección del guardia de full-delegation y sus variables (GENTLE_PI_ORCHESTRATOR_MODE, GENTLE_PI_PROFILE_FOLLOW, etc. si eran solo del guardia), y deja una nota breve de que ese guardia ahora vive en pi-warden-gs.»
- S3: «Ajusta las pruebas que esperaban los hooks del guardia; `node --test tests/` debe quedar en verde con los tests restantes (hoy 343; tras quitar los del guardia bajará).»
- S4: «No toques pi-warden-gs ni la rama master.»
- S5: «crea odd/tasks/remove-delegation-guard.md con Specs (S# citando el pedido), Tasks y Log; commit en la rama con Conventional Commit, línea Spec y Risk (ítem 3 si cambia el contrato de turno observable, o none si solo quita código ya movido). No hagas push, PR, merge ni review: eso lo hace el orquestador.»

## Tasks

- T1 · S1-S5 · gentle-ai-worker · commit `chore(monitor): remove the full-delegation turn guard moved to pi-warden-gs` · edición en `extensions/lib/delegation-guard.ts`, `extensions/session-monitor.ts`, `tests/delegation-enforcement.test.ts`, `tests/delegation-guard-regressions.test.ts`, `tests/gs-monitor.test.ts`, `README.md`.

## Log

- L1 (encargo del orquestador, verbatim): «Encargo del humano: sacar de gs-monitor el guardia de full-delegation, que ya vive en pi-warden-gs (main 550643d, PRs #43-#47 mergeados). Repo: /home/dona/Proyectos/gs-monitor.worktrees/remove-delegation-guard (rama fix/remove-delegation-guard, sale de origin/master).»
- L2 (evidencia): línea base `node --test tests/` 343/343; RED tras quitar el guardia con la expectativa de hooks aún vieja en `tests/gs-monitor.test.ts`: exit 1, 326 pass / 1 fail; GREEN observado por el orquestador con `node --test tests/`: exit 0, 327 pass / 0 fail (tests exclusivos del guardia eliminados: 16).
