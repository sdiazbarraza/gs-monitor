# Prompt pendiente re-inyectado al orquestador

Objetivo: que una sesión bloqueada en una pregunta abierta genere un aviso pendiente re-inyectado al orquestador en cada turno hasta que la pregunta se responda o la sesión se relance; que una sesión que termina su turno idle sin usar `orchestrator_send_message` entregue su último texto del asistente como aviso pendiente; y que el monitor reporte el estado de cada sesión de forma periódica aunque no cambie.
Alcance: solo `gs-monitor` (`extensions/`, `tests/`, `README.md`).

## Specs

- S1: «hoy una sesión bloqueada en una pregunta abierta (ask_user_choice/ask_user_question, «espera decisión: sí») se anuncia una sola vez y nunca se re-inyecta. Implementá que esa sesión genere un aviso pendiente (reusando idle-notice/prompt-watch) re-inyectado al orquestador en cada turno hasta que la pregunta se responda o la sesión se relance».
- S2: «con test de regresión (RED/GREEN)».
- S3: «npm test verde».
- S4: «README actualizado».
- S5: «Trabajá solo en gs-monitor; reportá con orchestrator_send_message».
- S6: «cuando una sesión termina su turno y queda idle sin haber usado orchestrator_send_message, el monitor debe entregar al orquestador su último texto del asistente como aviso (con el texto completo o acotado), para que una respuesta que se quedó en su pestaña no se pierda. Reusá el canal de avisos pendientes de session-monitor; con test de regresión y npm test verde».
- S7: «no solo preguntas abiertas o idle; el monitor debe reportar el estado de cada sesión al orquestador de forma constante (un reporte periódico con persona, fase, último paso y minutos, p.ej. cada 2 minutos, aunque no cambie), además de los avisos pendientes que ya re-inyecta. Test de regresión y npm test verde».
- S8: «cuando el orquestador delega una tarea a una sesión, esa sesión debe reportar continuidad periódicamente al orquestador (heartbeat de progreso cada N minutos mientras trabaja y al terminar), no solo cuando queda idle o bloqueada. Implementá el aviso/re-inyección correspondiente con test y npm test verde».
- S9: «Aclaración del humano: el reporte periódico de estado de sesiones debe salir con el mismo formato que los reportes de pr-monitor: un mensaje [session-monitor] que lista, por cada sesión, sus campos estructurados (persona, worktree, rama, issue, tarea, estado/fase, minutos, último paso) y se refresca cada N minutos aunque no cambie nada. Ajustá la unidad a ese formato».

## Tasks

- T1 · S1-S9 · gentle-ai-worker (reanudado en sesión Chongo) · edición en `extensions/session-monitor.ts`, `extensions/lib/idle-notice.ts`, `extensions/lib/session-state.ts`, `extensions/lib/session-progress.ts`, `tests/session-monitor-progress.test.ts`, `README.md`.

## Log

- L1 (verbatim): «Nueva unidad en /home/dona/Proyectos/gs-monitor: hoy una sesión bloqueada en una pregunta abierta (ask_user_choice/ask_user_question, «espera decisión: sí») se anuncia una sola vez y nunca se re-inyecta. Implementá que esa sesión genere un aviso pendiente (reusando idle-notice/prompt-watch) re-inyectado al orquestador en cada turno hasta que la pregunta se responda o la sesión se relance; con test de regresión (RED/GREEN), npm test verde y README actualizado. Trabajá solo en gs-monitor; reportá con orchestrator_send_message.»
- L2 (decisión del orquestador): el worktree original `/home/dona/Proyectos/gs-monitor` tiene WIP sin commitear de `feat/session-scan-ttl`; el trabajo va en un worktree aparte `gs-monitor.worktrees/feat-prompt-pending-notice` rama `feat/prompt-pending-notice` desde `origin/master` (`cb7a1c3`).
- L3 (verbatim, mensaje del orquestador): «Agregá a tu unidad de gs-monitor: cuando una sesión termina su turno y queda idle sin haber usado orchestrator_send_message, el monitor debe entregar al orquestador su último texto del asistente como aviso (con el texto completo o acotado), para que una respuesta que se quedó en su pestaña no se pierda. Reusá el canal de avisos pendientes de session-monitor; con test de regresión y npm test verde.»
- L4 (verbatim, mensaje del orquestador): «Ampliá tu unidad de gs-monitor: no solo preguntas abiertas o idle; el monitor debe reportar el estado de cada sesión al orquestador de forma constante (un reporte periódico con persona, fase, último paso y minutos, p.ej. cada 2 minutos, aunque no cambie), además de los avisos pendientes que ya re-inyecta. Test de regresión y npm test verde.»
- L5 (verbatim, mensaje del orquestador): «Sumá a la unidad de gs-monitor: cuando el orquestador delega una tarea a una sesión, esa sesión debe reportar continuidad periódicamente al orquestador (heartbeat de progreso cada N minutos mientras trabaja y al terminar), no solo cuando queda idle o bloqueada. Implementá el aviso/re-inyección correspondiente con test y npm test verde, y contame en qué estado está lo anterior (reporte periódico de estado y preguntas abiertas).»
- L6 (verbatim, mensaje del orquestador): «Aclaración del humano: el reporte periódico de estado de sesiones debe salir con el mismo formato que los reportes de pr-monitor: un mensaje [session-monitor] que lista, por cada sesión, sus campos estructurados (persona, worktree, rama, issue, tarea, estado/fase, minutos, último paso) y se refresca cada N minutos aunque no cambie nada. Ajustá la unidad a ese formato.»
