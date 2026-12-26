# Sesiones de herdr desde el socket API

Objetivo: que `session-monitor` y `session-state` descubran las sesiones vivas desde el socket de herdr (`herdr api snapshot` / `herdr pane list`) en vez de escanear el store de sesiones de Gentle Shell; el store queda solo como fuente del último texto del asistente y de los avisos propios de gs-monitor.

## Specs

- S1: «Read live sessions from the herdr socket API (`herdr api snapshot` / `herdr pane list`) instead of scanning the Gentle Shell session store». `session-monitor` y `session-state` listan las sesiones desde el snapshot del socket cuando hay socket de herdr.
- S2: campos por pane del snapshot: `pane_id`, `tab_id`, `workspace_id`, `agent`, `agent_status`, `cwd`, `foreground_cwd`, `terminal_title`, `revision` y `state_change_seq`; `terminal_title` da persona y tópico, y `agent_status` da idle/working/done. No se inventan endpoints.
- S3: «`session-monitor` and `session-state` list sessions from the socket, honoring the per-workspace scope already derived from `HERDR_WORKSPACE_ID`». Con `HERDR_WORKSPACE_ID` presente solo se listan los panes de ese `workspace_id`.
- S4: «The socket read is read-only and degrades to a `no disponible` line with the cause when the socket is missing or unreadable; it never breaks the session.»
- S5: «The Gentle Shell session store is still used for the last assistant text and notice records.» La detección de espera de entrada (issue #45) sigue en el camino del store.
- S6: «Behavior outside herdr (no socket available) keeps the current store-scan path unchanged.» Sin `HERDR_SOCKET_PATH` (y sin `HERDR_ENV=1`) el camino de escaneo del store no cambia.
- S7: «Covered by tests with simulated socket payloads; `node --test tests/` stays green and README is updated.»
- S8: variables del socket: `HERDR_SOCKET_PATH` activa la lectura del socket (su ausencia fuera de herdr mantiene el store), `HERDR_BIN_PATH` elige el binario de herdr y `GS_MONITOR_HERDR_TIMEOUT_MS` acota la lectura.

## Tasks

- T1 · S1-S8 · gentle-ai-worker · `feat/52-herdr-socket-sessions` · nuevo `extensions/lib/herdr-socket.ts`, integración en `extensions/lib/session-state.ts`, `extensions/session-monitor.ts` y `extensions/session-state.ts`, tests nuevos en `tests/herdr-socket.test.ts` y README; verificado con `node --test tests/`.

## Log

- L1 (encargo, verbatim): «Encargo: issue #52 de gs-monitor — "feat(monitor): read herdr sessions from the socket API instead of scanning the Gentle Shell session store".»
- L2 (evidencia): RED observado en `node --test tests/herdr-socket.test.ts` (módulo ausente y sin lectura del socket) antes de implementar; GREEN con 5/5 en `tests/herdr-socket.test.ts` y `node --test tests/` 320/320 en verde; S1-S8 cubiertos en `extensions/lib/herdr-socket.ts`, `extensions/lib/session-state.ts`, `extensions/session-monitor.ts`, `extensions/session-state.ts`, `tests/herdr-socket.test.ts` y `README.md`.
