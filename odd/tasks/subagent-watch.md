# Subagent watch: interrumpir un subagente pegado o en idle

Objetivo: que el orquestador de la tarea detecte subagentes sin avance y los interrumpa, sin matar el espacio de trabajo.
Alcance de T1: la señal visible en la sesión del orquestador; la acción de interrumpir sigue siendo del orquestador.

## Specs

- S1: El orquestador debe poder interrumpir un subagente que esté «pegado o en idle», sin cancelar la tarea a ciegas ni perder su evidencia parcial.
- S2: La detección es pasiva y local: se lee el store de tareas de subagentes `~/.gentle-shell/agent/gentle-agents/tasks/*.json`, sin escribir en él ni son dear procesos. Un subagente está *idle* cuando su estado sigue `running` y su última actividad supera un umbral configurable; está *pegado* cuando la actividad se detuvo dentro de una llamada de herramienta. El escritor fija la distinción leyendo el esquema real del store y la documenta.
- S3: Si un subagente sobrepasa 5 minutos sin avanzar en su tarea, se cancela el worker. El umbral es configurable por entorno y 5 minutos es el valor por defecto. Antes de cancelar se envía `subagent_send_message` con `urgent: true`; si el estado no cambia dentro del mismo umbral, se llama a `subagent_cancel`.
- S4: Actividad significa cualquier cambio observable del store de tareas (estado, último paso, mtime); una llamada de herramienta en curso debe registrarse al inicio y al final, para que un build largo no cuente como pegado.
- S5: Tras cancelar, la sesión reporta en qué quedó: tarea, último paso observado, minutos sin avance y evidencia parcial disponible. Nunca se presenta como éxito ni se reintenta la misma tarea ciega.
- S6: Con ese reporte, el orquestador vuelve a delegar subdividiendo el trabajo en un listado TODO explícito para los workers que llame la sesión.
- S7: Todo fallo (store ilegible, directorio ausente, JSON inválido) degrada a una línea «no disponible» con la causa, igual que el resto de los monitores, y nunca rompe la sesión.
- S8: `gs-monitor` es el vigilante del orquestador: reporta al orquestador el estado de las sesiones, no solo de los subagentes. Cada sesión aparece con su estado, su tarea actual y los minutos sin avance.
- S9: Cuando una sesión tiene una pregunta, el reporte la incluye y la pregunta debe ofrecer alternativas concretas y cumplibles, nunca una pregunta abierta. Una pregunta sin alternativas se reporta como defecto de la sesión, no se responde.
- S10: El orquestador responde esa pregunta eligiendo una de las alternativas ofrecidas, nunca inventando una salida nueva fuera de ellas.
- S11: Si la respuesta tiene impacto grande — cualquiera de los seis ítems de riesgo del arnés: datos irreversibles, seguridad, contratos que otros consumen, concurrencia, entrega o entorno, o ausencia de prueba que detecte la regresión — el orquestador no responde y espera la respuesta del humano, presentándole las alternativas tal como llegaron.
- S12: La vigilancia completa se activa con `/gs-monitor on` y se detiene con `/gs-monitor off`. `on` deja en on a `session-monitor` y a `pr-monitor`, con su comportamiento actual sin cambios, y activa además la vigilancia de subagentes y de preguntas; `off` los deja en off a todos, cancela los temporizadores y borra las líneas. Los comandos existentes (`/session-monitor`, `/pr-monitor`) siguen válidos como alias y no cambian su comportamiento.
- S13: La vigilancia cubre sesiones de gentle-shell en otros worktrees de Git, no solo la sesión actual. La fuente es el store global `~/.gentle-shell/agent/sessions/<slug>/*.jsonl`, con un directorio por `cwd` y la cabecera de cada sesión con su `cwd`; el reporte muestra el slug del proyecto y el `cwd`/worktree, para distinguir dos worktrees del mismo repositorio. Nunca se limita al repositorio actual, y un directorio ilegible degrada sin ocultar los legibles.
- S14: `gs-monitor` busca únicamente las sesiones que tengan `session-persona`. La persona elegida se persiste en el store como entrada personalizada `pi-session-personas-gs.persona` y su nombre pasa a ser el nombre de la sesión. El reporte incluye solo esas sesiones, identificadas por su persona; una sesión sin esa entrada no se lista ni se cuenta. Si no hay ninguna, se muestra una sola línea neutra que lo dice.

## Tasks

- T1 · S1-S7 · gentle-ai-worker · `e25c44c` `feat(monitor): watch subagent tasks and report stalled ones` · edición en `extensions/`, `tests/`, `README.md`.
- T2 · S8-S11 y S13 · gentle-ai-worker · `cc5991c` `feat(monitor): report session state across worktrees and pending questions` · edición en `extensions/`, `tests/`, `README.md`, `package.json`.
- T3 · S12 · gentle-ai-worker · `415d575` `feat(monitor): add /gs-monitor on|off aggregator` · edición en `extensions/`, `tests/`, `README.md`, `package.json`.
- T4 · S14 · gentle-ai-worker · `03cdd87` `feat(monitor): report only persona sessions` · edición en `extensions/`, `tests/`, `README.md`; 160 tests en verde y spot check propio con exit 0.

## Log

- L1 (verbatim): «mmmmm, no sera mas facil instalar herdr o tmux para realizar la comunicacion entre sesiones por que igual requiero que se interrumpa el avance de una sesion o existe alguna otra herramienta que mejore eso?»
- L2 (verbatim): «eso es lo que quiero que el orquestador de la tarea para interrumpir a un subagente que este pegado o en idle»
- L3 (decisión del orquestador): la interrupción real vive en las tools de subagente (`subagent_send_message` con `urgent`, `subagent_cancel`); tmux o herdr quedan solo para observar y teclear a mano.
- L4 (verbatim): «si sobrepasa los 5 minutos de un estado en el que el worker no avanza con su tarea, se cancela el worker, y la sesion reporta en que quedo, para que el orquestador delegue las tareas y que las subdivida, entregandole un listado de TODO a la sesion que deben ser cumplidas por los workers que llame la sesion»
- L5 (decisión del orquestador): S3 deja de ser «nunca cancela sola»; el umbral de 5 minutos y la cancelación automática son decisión del humano y prevalecen.
- L6 (verbatim): «gs-monitor es el vigilante de orquestador, quien reporta al orquestador del estado de las sesiones, si existen alguna pregunta de parte de las sesiones la debe responder el orquestador, dependiendo del impacto de la respuesta, la pregunta siempre debe ofrecer alternativas concretas y que se puedan puedan cumplir, para que el orquestador pueda responderlas, y si su impacto es grande debe esperar la respuesta del humano»
- L7 (verbatim): «quiero que se active con el comando /gs-monitor on»
- L8 (decisión del orquestador): `/gs-monitor on` enciende todo el paquete con una sola orden y los comandos por monitor siguen válidos como alias; cualquier otro argumento degrada al mismo mensaje de uso.
- L9 (verbatim): «gs-monitor on: deja en on a session-monitor y a pr-monitor»
- L10 (decisión del orquestador): T1 entregado (`/subagent-watch`, 117 tests en verde) salvo que la extensión no puede cancelar subagentes: eso queda como acción del orquestador, con la secuencia exacta impresa en la línea.
- L11 (verbatim): «pero recuerda que esto vigiliara sesiones de gentle-shell que estaran en otros worktrees de git»
- L12 (decisión del orquestador): S13 exige barrer todos los slugs del store global y mostrar el `cwd` de cada sesión; avisé al worker de T2 con esa restricción mientras corría.
- L13 (decisión del humano): tres commits, uno por tarea (T1, T2, T3); quedaron en `e25c44c`, `cc5991c` y `415d575`.
- L14 (decisión del orquestador): el trabajo previo sin commitear (kitty tabs, `prompt-autoanswer`) se capturó aparte en `841e32a` en vez de barrerse dentro de un commit de tarea.
- L15 (verbatim): «gs-monitor, debe utilizar a las sesiones que estan creadas para session-persona, se entiende?»
- L16 (decisión del orquestador): se interpreta como identificar y vigilar las sesiones que llevan entrada de persona en el store, con la persona como nombre visible, y resumir el resto en una línea; pendiente de que el humano lo confirme.
- L17 (verbatim): «si solo debe buscar las sesiones que tengan session-persona»
- L18 (decisión del humano): el filtro es excluyente: solo sesiones con persona, nada más, ni contadas; T4 entregado en `03cdd87`.
- L19 (verbatim): «saltate la revision nativa» — el humano deja T3 sin revisión nativa; el lineage `review-1c5ba5309c373505` queda sin autoridad quemada y los worktrees temporales de revisión se eliminaron.
