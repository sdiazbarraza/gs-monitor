# Ámbito por workspace de herdr en gs-monitor

Objetivo: que dos workspaces de herdr en Gentle Shell tengan monitores aislados, sin compartir escritor de stores.
Alcance: el aislamiento es automático, derivado de `HERDR_WORKSPACE_ID`; fuera de herdr el comportamiento actual no cambia.

## Specs

- S1: «Si tengo 2 workspace en herdr, se puede hacer que gs-monitor, funcione para esos workspace y no compartan el mismo writter?» Los monitores de cada workspace de herdr no comparten el mismo escritor: los stores que gs-monitor escribe (progress, notices, prompts, prs) quedan separados por workspace.
- S2: «si, pero que se haga automatico». El aislamiento no se configura con variables por workspace: se deriva solo de `HERDR_WORKSPACE_ID`, que Gentle Shell exporta en cada pane del workspace. Si la variable falta o está vacía, rige el store global actual sin cambios.
- S3: Los roots derivados de `<sessionsRoot>/.gs-monitor/` (progress, notices, prompts, prs) pasan a `<sessionsRoot>/.gs-monitor/workspaces/<id>/<kind>/` cuando hay workspace, saneando el id a un nombre de directorio seguro; los overrides por entorno (`GS_MONITOR_*_DIR`) siguen ganando cuando están definidos.
- S4: Cada sesión de Gentle Shell registra, al arrancar la extensión, su `sessionId`, su `cwd` y el workspace de herdr en `<sessionsRoot>/.gs-monitor/workspaces/<id>/sessions/<sessionId>.json`, aunque los monitores estén apagados; con eso `session-monitor`, `session-state` y `subagent-watch` listan solo las sesiones de su propio workspace.
- S5: Nada de lo que gs-monitor lee de Gentle Shell se modifica: los stores `sessions`, `gentle-agents/tasks` y `gentle-agents/presence` se siguen leyendo sin escribir. Un store ilegible o un registro de workspace corrupto degrada a la línea «no disponible» con la causa y nunca rompe la sesión.
- S6: Pruebas unitarias con `HERDR_WORKSPACE_ID` simulado por entorno y stores temporales: dos workspaces distintos escriben en directorios distintos, leen solo sus sesiones, y sin la variable todo queda igual que antes. `node --test tests/` en verde y README actualizado con el comportamiento y las variables.
- S7: «si delegalos» (sobre los tres arreglos del advisory). El nombre saneado de un workspace y de un registro de sesión nunca colisiona entre ids distintos: dos ids que difieren en caracteres fuera de `[A-Za-z0-9._-]` (o que reducen a `sin-id`) siguen escribiendo en directorios y registros distintos, con test que lo prueba.
- S8: Un registro de workspace ausente o ilegible no filtra en silencio todas las sesiones a cero: el monitor informa una línea «no disponible» con la causa, igual que la spec S5, y mantiene los registros legibles.
- S9: `pr-monitor` bajo ámbito de workspace tiene test propio: resuelve su sesión orquestadora dentro del workspace y degrada a «no disponible» ante un registro corrupto.

## Tasks

- T1 · S1-S6 · gentle-ai-worker · `7b52559` `feat(monitor): scope stores and sessions per herdr workspace` · edición en `extensions/`, `tests/`, `README.md`; verificado por `gentle-ai-verify` (S1-S6 cumplidos, 297 tests en verde, stores de Gentle Shell sin tocar) y review nativo aprobado (lineage `review-4a443bd758be7a4f`, autoridad quemada); hallazgos informativos en `odd/tasks/herdr-workspace-scope-review-advisory.md`.
- T2 · S7-S9 · gentle-ai-worker · `c3a8987` `fix(monitor): make workspace scope names collision-free and loud when unreadable` · edición en `extensions/`, `tests/`, `README.md`; verificado por `gentle-ai-verify` (S7-S9 cumplidos, 303 tests en verde) y review nativo aprobado (lineage `review-a37adb9361dbc94c`, autoridad quemada); hallazgos informativos en `odd/tasks/herdr-workspace-scope-review-advisory.md`.

## Log

- L1 (humano, verbatim): «Si tengo 2 workspace en herdr, se puede hacer que gs-monitor, funcione para esos workspace y no compartan el mismo writter?»
- L2 (humano, verbatim): «pero son muchas variables, podriamos hacerlo mas simple?»
- L3 (humano, verbatim): «pero recuerda que uso gentle-shell no pi»
- L4 (humano, verbatim): «si, pero que se haga automatico»
- L5 (evidencia): commit `7b52559` sobre `2750a7b`; `node --test tests/` 297/297; verifier independiente S1-S6 cumplidos; review nativo `review-4a443bd758be7a4f` aprobado y quemado, con hallazgos no bloqueantes en `odd/tasks/herdr-workspace-scope-review-advisory.md`.
- L6 (humano, verbatim): «si delegalos» — autoriza delegar los tres arreglos del advisory (colisión de nombres saneados, registro vacío silencioso, test de ámbito de `pr-monitor`).
- L7 (evidencia): commit `c3a8987` sobre `636fe43`; `node --test tests/` 303/303; verifier S7-S9 cumplidos; review nativo `review-a37adb9361dbc94c` aprobado y quemado; hallazgos nuevos en el advisory.
