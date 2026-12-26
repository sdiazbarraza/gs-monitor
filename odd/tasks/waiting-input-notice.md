# Aviso de sesión en espera de input

Objetivo: detectar cuando una sesión viva queda en estado «waiting for input» y emitir como aviso su último texto del asistente, sin que el heartbeat periódico lo tape ni lo reemplace, e informar en el heartbeat que la sesión espera input en lugar de «avanzando».
Alcance: solo `gs-monitor` (`extensions/`, `tests/`, `README.md`).

## Specs

- S1: «Detectar el estado «waiting for input» de una sesión viva.»
- S2: «Emitir el aviso con el texto final del asistente (la pregunta o bloqueo real), sin que el heartbeat periódico lo tape ni lo reemplace.»
- S3: «Mientras la sesión espera input, el heartbeat no debe decir «avanzando»: debe informar que espera input.»
- S4: «Mantén los stores de Gentle Shell en solo lectura; todo fallo degrada a «no disponible» con la causa y nunca rompe la sesión.»
- S5: «Actualiza el README con el comportamiento y la variable si agregas alguna.»
- S6: «Cubierto por tests con stores y eventos simulados; `node --test tests/` completo en verde (315 tests actuales).»
- S7: issue #45 acceptance criteria (verbatim):
  - «A live session in `waiting for input` produces a notice whose text is the session's final assistant text, not the heartbeat line.»
  - «The heartbeat never overwrites a waiting-for-input notice.»
  - «While waiting for input, the heartbeat reports the waiting state instead of "avanzando".»
  - «Covered by tests with simulated session stores and events; `node --test tests/` stays green.»

## Tasks

- T1 · S1-S7 · gentle-ai-worker · edición en `extensions/session-monitor.ts`, `extensions/lib/idle-notice.ts`, `extensions/lib/session-progress.ts`, `extensions/lib/session-state.ts` (solo si hace falta), `tests/session-monitor-progress.test.ts` y tests nuevos si corresponde, `README.md`.

## Log

- L1 (verbatim, mensaje del orquestador): «Encargo: issue #45 de gs-monitor — "fix(monitor): report waiting-for-input sessions without the heartbeat masking them".

Repo: /home/dona/Proyectos/gs-monitor.worktrees/issue-45-waiting-input (rama fix/45-waiting-input-heartbeat, sale de master d6f2f2b). Lee la issue con `gh issue view 45 --repo sdiazbarraza/gs-monitor`.

Qué hay que resolver:
1. Detectar el estado «waiting for input» de una sesión viva.
2. Emitir el aviso con el texto final del asistente (la pregunta o bloqueo real), sin que el heartbeat periódico lo tape ni lo reemplace.
3. Mientras la sesión espera input, el heartbeat no debe decir «avanzando»: debe informar que espera input.

Cómo trabajar (ODD, repo gs-monitor):
- Crea odd/tasks/waiting-input-notice.md con Specs (S# citando la issue y el pedido del humano), Tasks y Log, e impleméntalo con test-first: RED observado antes de escribir, GREEN, y `node --test tests/` completo en verde (315 tests actuales).
- Mantén los stores de Gentle Shell en solo lectura; todo fallo degrada a «no disponible» con la causa y nunca rompe la sesión.
- Actualiza el README con el comportamiento y la variable si agregas alguna.
- Commit en tu rama fix/45-waiting-input-heartbeat con Conventional Commit, línea `Spec: odd/tasks/waiting-input-notice.md, T1, S<n>` y `Risk: item N (motivo)` o `Risk: none`. No hagas push, PR ni merge: eso lo hace el orquestador.
- Reporta al orquestador el resultado con `orchestrator_send_message` (sesión actual de gs-monitor), con archivos tocados, S# cubiertos y la salida observada de los tests.»
- L2 (decisión del orquestador): el trabajo se hace en el worktree `/home/dona/Proyectos/gs-monitor.worktrees/issue-45-waiting-input`, rama `fix/45-waiting-input-heartbeat`, desde master `d6f2f2b`. Sin push, PR ni merge.
- L3 (corrección tras verificación independiente): `gentle-ai-verify` aprobó S1-S7 pero bloqueó una regresión S8 (una tarea delegada `completed` cuya sesión queda `waiting` perdía el heartbeat final `finished: true`) y observó un advisory S3 (el recordatorio de heartbeat de sesión `waiting` decía «sigue trabajando»). El writer corrigió ambos con 3 tests nuevos y RED observado: `node --test --test-name-pattern="finished delegated task whose waiting|waiting session that already sent|tool-assisted turn waits" tests/session-monitor-progress.test.ts tests/session-state.test.ts` -> RED tests 3 · pass 1 · fail 2; GREEN tests 3 · pass 3 · fail 0.
- L4 (evidencia de verificación final): `node --test tests/` -> tests 322 · pass 322 · fail 0 · cancelled 0 · skipped 0 (baseline 315 + 7 tests nuevos). Veredicto `gentle-ai-verify`: S1-S7 met, sin blockers ni unverified relevantes.
- L5 (evidencia de commit): el commit de la rama `fix/45-waiting-input-heartbeat` con asunto `fix(monitor): report waiting-for-input sessions without the heartbeat masking them`; archivos: `extensions/lib/session-state.ts`, `extensions/lib/session-progress.ts`, `extensions/lib/idle-notice.ts`, `extensions/session-monitor.ts`, `tests/session-monitor-progress.test.ts`, `tests/session-state.test.ts`, `README.md`, `odd/tasks/waiting-input-notice.md`.
- L6 (tamaño y entrega): el commit de la unidad registra 449 líneas autorizadas sobre la base `d6f2f2b`, por encima del corte de ~400; el límite de slice queda en la unidad completa (código, tests y README de un mismo comportamiento) y la forma de entrega (PR único o PRs encadenados) la decide el orquestador al publicar. `gentle_review assess` (base `d6f2f2b`, committedOnly) dio riesgo medium y `reviewDue: false` (`under_budget`).
