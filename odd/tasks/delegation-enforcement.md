# Obligar al orquestador a delegar en full-delegation

Objetivo: que una sesión con el perfil full-delegation no pueda cerrar el turno haciendo ella misma el trabajo delegable.
Alcance: el guardia vive en gs-monitor y solo actúa cuando el modo del perfil es full-delegation; fuera de ese modo no cambia nada.

## Specs

- S1: «yo veo a trabajar por ejemplo la sesión donde de gastos-bchile, que lo hace todo ella, pero no delega a los subagentes, worker, explorer, etc». Con el perfil de la sesión en full-delegation, si la sesión orquestadora ejecuta por sí misma trabajo delegable —escritura o edición de archivos, builds, tests, comandos de contenedor— el monitor bloquea `turn_end` y re-inyecta la obligación de delegar en la siguiente lectura del turno.
- S2: «supuestamente el perfil de la sesión está con full-delegation». El modo del perfil se lee de su fuente real en Gentle Shell y se documenta cuál es; si el perfil no está en full-delegation, o el modo no se puede determinar, el guardia no bloquea nunca (cero falsos positivos que rompan sesiones).
- S3: La detección de trabajo propio usa los eventos de herramienta de la API de Pi (no heurísticas sobre el texto del asistente) y clasifica por herramienta: escrituras/ediciones, ejecución de tests o builds y comandos de contenedor cuentan como delegables; lecturas y búsquedas no.
- S4: Cada bloqueo re-inyecta, como contexto oculto (`display: false`), la obligación con el `subagent_run` concreto a ejecutar —perfil (`gentle-ai-worker`, `gentle-ai-explore`, `gentle-ai-runner`), tarea y superficies de edición— y la evidencia observada de lo que la sesión hizo por sí misma (herramientas, rutas y comandos).
- S5: Si la sesión ya tiene subagentes vivos trabajando en esa unidad, el guardia no bloquea; si sus subagentes están idle o detenidos y el trabajo sigue pendiente, exige `subagent_continue` con el id concreto en vez de `subagent_run`.
- S6: Todo fallo de lectura del modo o de los stores degrada a una línea «no disponible» con la causa, deja el turno cerrar y nunca rompe la sesión. Sin escrituras propias en el turno, el comportamiento actual no cambia.
- S7: Pruebas con eventos de herramienta, perfiles y stores simulados; nada de terminal ni de sesiones reales. `node --test tests/` en verde y README actualizado con el comportamiento, la fuente del modo y las variables.

## Tasks

- T1 · S1-S7 · gentle-ai-worker · commit pendiente `feat(monitor): block orchestration turns that skip delegation` · edición en `extensions/`, `tests/`, `README.md`.

## Log

- L1 (humano, verbatim): «Las sesiones no trabajan con su subagente, como podriamos obligarlo a hacerlo?»
- L2 (humano, verbatim): «es que ademas supuestamente el perfil de la sesion esta con full-delegation, pero yo veo a trabajar por ejemploi la sesion donde de gastos-bcchile, que lo hace todo ella, pero no delega a los subagentes, worker,explorer, etc»
- L3 (humano, verbatim): «si hazlo»
- L4 (evidencia): la sesión de gastos-bchile (01a2a5ef-8b57-74eb-a0e3-fb7b632de924) lleva la tarjeta de full-delegation en su prompt; el perfil no fuerza nada por sí solo.
