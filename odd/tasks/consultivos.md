# Hallazgos consultivos abiertos de las reviews de T1 y T4

Objetivo: cerrar los hallazgos consultivos no bloqueantes de las reviews de T1 (`review-9251776a08ab5432`, L13) y T4 (`review-65775ad05f763c49`) que siguen abiertos tras T1-T7, sin reabrir los ya cubiertos.
Alcance: los arreglos acotados de observabilidad, enrutado, fencing, liveness y documentación descritos en S1-S9; el comportamiento central de S1-S26 de `odd/tasks/gs-monitor-decision-obligatoria.md` queda intacto.

## Specs

- S1 (R3-3): Un cierre `auto-resolved` solo marca `reason: "relaunched"` cuando existe un sucesor vivo (lease vigente) en el mismo worktree/cwd. Si la sesión existe, no está viva y no hay sucesor vivo, el cierre queda como `advanced` con la fase observada como evidencia, nunca `relaunched`.
- S2 (R3-6/R4-route): `orchestratorOf` elige el orquestador solo entre sesiones de persona `orquestador` con lease vivo (o la sesión propia del proceso); si hay candidatas a orquestador pero ninguna viva, no se enruta el reporte a una sesión cerrada y se pinta una única línea `session-monitor · no disponible: sin sesión orquestadora viva para <persona> (<sesión>)`. Con varias orquestadoras vivas elige la de id más nuevo.
- S3 (R3-5/R4-format): El ejemplo del reporte de avance en `README.md` incluye la cabecera de persona exacta que produce `sessionMessage`, `[session-ada]` seguida de una línea en blanco, igual que el test del reporte de avance.
- S4 (R1-001/R4-unfenced-delivery-writes/R3-003): Las escrituras de entrega (`deliveryAttempts`, `lastDeliveredAtMs`) y de cierre `dead-letter` adquieren el lease de escritor único y se verifican con fencing; con otro escritor activo fallan cerradas sin escribir ni cerrar nada. Un rechazo de compare-and-swap no se reporta como entrega ni como dead-letter: la llamada devuelve el aviso en `failures` y el registro queda intacto.
- S5 (R4-ghostclose): Un aviso pendiente no se cierra como `disappeared` mientras el archivo de sesión exista o el lease de esa sesión siga vigente; un fallo transitorio de lectura o de scan no lo borra. Solo cierra `disappeared` cuando el archivo ya no está y el lease no está vivo (vencido o ausente).
- S6 (R1-002/R3-002/R4-lease-revives-dead-session): Un monitor observador no revive un lease vencido por ver el archivo ni crea lease para una sesión ajena quieta y nunca leaseada; solo renueva el latido de su propia sesión, de una sesión cuyo archivo cambió de actividad, o crea un primer lease para una sesión fresca dentro del TTL o detenida que necesita aviso. Una sesión nueva muerta y nunca leaseada no cuenta como sucesora viva ni suprime el aviso anterior.
- S7 (R4-standing-false-degradation-line): La contención normal por el lease de escritor durante la reconciliación de fondo no devuelve ni pinta una línea `no disponible`; el monitor no dueño simplemente omite las escrituras y conserva los registros ya almacenados.
- S8 (R4-lease-dir-unbounded): Los leases vencidos de sesiones que ya no se observan se podan del directorio `.leases` en cada refresco; los leases vivos y los de sesiones observadas se conservan.
- S9 (R4-log-cache-no-eviction): La caché en memoria de logs de avisos tiene un tope acotado (64 entradas) y desaloja la entrada más antigua al llenarse, para que un proceso largo no crezca con cada sesión histórica.

## Tasks

- T1 · S1, S4, S5, S7, S9 · gentle-ai-worker · `extensions/lib/idle-notice.ts` + pruebas de regresión · cierre `auto-resolved` sin `relaunched` fantasma, fencing/CAS de entrega y dead-letter, no cierre por fallo transitorio con lease vivo, contención de fondo sin degradación falsa y caché de logs acotada.
- T2 · S2, S6, S8 · gentle-ai-worker · `extensions/session-monitor.ts` + pruebas de regresión · enrutado solo a orquestadora viva con degradación visible, latidos sin oráculo de liveness y poda de leases vencidos de sesiones no observadas.
- T3 · S3 · gentle-ai-worker · `README.md` + prueba estructural · ejemplo de avance con cabecera de persona y documentación de los comportamientos observables nuevos.

## Log

- L1 (verificación sobre `e6a441d`): ya cubiertos por T1-T7 y sin cambio en este trabajo: R3-1/R4-loopcap (tope de reintentos y `dead-letter` de T3-S19 con corte del bucle en `turn_end`), R3-2 (herramienta `resolveNotice` de T2-S5), R3-4/R4-race (revisión monotónica, CAS y lease de escritor de T4-S16, con prueba de reconciliación obsoleta), R4-atomic (temporal, fsync y rename de T4-S17), R4-gitlat (caché TTL del evidence git de T4-S20), R4-grow (log append-only compactado de T4-S18), R1-003 (`gitError` pasa por `boundedLine` con redacción de tokens) y R4-legacy-json-store-abandoned/R3-001 y R4-writer-lease-blocks-ack (T6-S25 y T7-S26).
- L2 (verificación sobre `e6a441d`): siguen abiertos R3-3 (R3-3 de L13), R3-6/R4-route, R3-5/R4-format, R1-001/R4-unfenced-delivery-writes/R3-003, R4-ghostclose contra el lease actual (el código solo miraba `existsSync(sessionFile)`, no el lease vivo), R1-002/R3-002/R4-lease-revives-dead-session, R4-standing-false-degradation-line, R4-lease-dir-unbounded y R4-log-cache-no-eviction; se convierten en S1-S9.
- L3 (TDD): RED observado en `tests/session-monitor-progress.test.ts` con 9 fallos nuevos (S1, S2 x2, S3, S4, S5, S6, S7, S8) sobre 55 pruebas; GREEN posterior 55/55 tras implementar S1-S9 y ajustar la prueba S4 de desaparición para vencer el lease antes de borrar el archivo.
