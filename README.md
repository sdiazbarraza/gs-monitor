# gs-monitor

Pi package with four independent monitors, one prompt auto-answer extension and a kitty tab launcher for Gentle Shell. `/gs-monitor on` turns on all four monitors at once; each one also has its own command, and every monitor refreshes in the background so the session keeps answering while it polls.

| Command | What it does |
|---|---|
| `/gs-monitor on` | Turns on all four monitors of the package, each with its own timer, status line and widget |
| `/gs-monitor off` | Turns them all off, cancels their timers and clears their lines |

Each monitor also keeps its own command, and both entry points drive the same monitor:

| Monitor command | What it shows |
|---|---|
| `/session-monitor on` | How many Pi sessions had activity during the last refresh interval, and the identity of each one: project and last-activity time |
| `/pr-monitor on` | The open pull requests of the Git repository of the current directory: number, title and check state |
| `/subagent-watch on` | Which subagent tasks are still `running` without an observable change past the stall threshold, where each one stopped, and the exact `subagent_send_message` / `subagent_cancel` call the orchestrator has to run |
| `/session-state on` | The state of every persona session of the store — its persona, project, worktree, recorded task, minutes without activity, phase — and, for a session waiting on a question, the question with its alternatives (or the defect that makes it unanswerable) |

`/session-monitor off`, `/pr-monitor off`, `/subagent-watch off` and `/session-state off` stop the matching timer and clear its lines, and they stay valid as aliases of the aggregator: turning one monitor off through its own command never touches the other three.

`prompt-autoanswer` has no command: it loads with the package and answers two of the blocking prompts Gentle Shell asks the human (see [below](#what-prompt-autoanswer-answers)).

`bin/gs-tab <persona>` is the launcher for a new kitty tab running Gentle Shell with a persona already active (see [below](#launching-a-persona-in-a-new-kitty-tab)).

## Commands

```
/gs-monitor on           # activate all four monitors of the package
/gs-monitor off          # deactivate all four, cancel their timers, clear their lines
/session-monitor on      # activate, refresh every 30 s
/session-monitor off     # deactivate, cancel the timer, clear the status line
/pr-monitor on           # activate, refresh every 60 s
/pr-monitor off          # deactivate, cancel the timer, clear the status line
/subagent-watch on       # activate, refresh every 30 s, stall threshold 5 min
/subagent-watch off      # deactivate, cancel the timer, clear the status line
/session-state on        # activate, refresh every 30 s, stall threshold 5 min
/session-state off       # deactivate, cancel the timer, clear the status line
```

With no argument, or with an argument other than `on` / `off`, the command prints its usage and changes nothing. Both words are trimmed and case-insensitive (`/pr-monitor ON` works).

Every activation refreshes once immediately, so the first lines appear as soon as the command returns; the timer then repeats the same read. Activation is per session and never written to disk: every new Gentle Shell session starts with every monitor off.

### The aggregator and the registry

`/gs-monitor` is an aggregator, not a replacement. Each monitor module registers a named start/stop pair in `extensions/lib/registry.ts`, and both its own command and `/gs-monitor` drive that same pair, so there is exactly one code path per monitor: a monitor turned on through `/gs-monitor` is the same monitor `/session-monitor off` stops, and nothing is ever started twice.

- **Idempotent** — `on` twice keeps four timers, not eight; `off` twice, and `off` with nothing running, are no-ops.
- **Isolated start-up** — a monitor that cannot start (an unreadable store, a timer that refuses) degrades to its own `no disponible` line carrying the cause, and the other three still start. The activation line says how many started: `gs-monitor activado: 3 de 4 monitores; no arrancó session-state (<causa>).`
- **Nothing shared beyond the registry** — each monitor keeps its own timers, its own status key and its own widget; `off` clears all four.

## Launching a persona in a new kitty tab

```bash
bin/gs-tab dona          # new kitty tab with gentle-shell, then /gentle:session-persona dona
```

`gs-tab` takes exactly one argument: the id of a persona markdown file. Personas are discovered like the persona package discovers them: `<cwd>/.pi/personas/*.md` first, then `$GENTLE_PI_AGENT_HOME/personas/*.md` (`~/.gentle-shell/agent/personas`). With no argument, an unknown persona or more than one argument it prints the usage to stderr and opens nothing.

With a valid persona it runs `kitten @ launch --type=tab gentle-shell`, waits (bounded to 20 s) until the new window is listed and its screen is non-empty and stable, then sends the persona command followed by `Enter` into that window with `kitten @ send-text` and `kitten @ send-key`. Every kitty command has a 5 s timeout. If anything fails after the tab exists, the launcher closes that window again and prints one line to stderr with a non-zero exit, so it never leaves a half-open session behind. It uses Node builtins only and needs `KITTY_LISTEN_ON` in its environment, which kitty exports to the sessions it starts once `listen_on` is configured.

The launch command is `bin/gs-tab` in this package; link or install it on `PATH` to call it from anywhere.

## What `session-monitor` shows

The footer status line carries the count, and the widget above the editor lists each session:

```text
session-monitor · 2 sesiones con actividad
koru · 15:09
dona · 15:04
```

- **Count** — sessions whose last activity falls inside the last refresh interval (30 s by default). The window follows the interval, so the monitor answers exactly "which sessions were active during the last interval".
- **Project** — the `cwd` recorded in the session header, shown as its basename. A session whose header cannot be parsed is labelled with the dashes-stripped name of the folder it lives in (`home-dona-Proyectos-koru`), which cannot be decoded back into a path unambiguously.
- **Last activity** — the local wall clock (`HH:MM`) of the session file modification time, most recent first.
- **Empty** — with no activity in the window the line reads `session-monitor · sin actividad en el último intervalo`.
- **kitty tabs** — when the session runs under kitty with remote control configured, the widget also gets one line per kitty tab, in the same `prefix · detail` shape: its title and whether it is the active tab.

```text
session-monitor · 2 sesiones con actividad
koru · 15:09
dona · 15:04
kitty · gentle-shell · activa
kitty · logs · inactiva
```

A kitty that is configured but does not answer adds one line carrying the cause (`kitty · no disponible: …`) and leaves the session lines untouched. Outside a controllable kitty the widget keeps only the session lines.

The session store is read-only: the monitor lists `*.jsonl` files one level under the sessions root, stats them, and reads the first 8 KiB of a recently touched file only to find the header `cwd`. It never writes, moves or deletes a session. The kitty read is `kitten @ ls --output-format json`, one command per refresh.

## What `pr-monitor` shows

```text
pr-monitor · 2 pull requests abiertos
#12 · Fix the flaky login test · checks: ok
#13 · Add PR monitor · checks: pendiente
```

Each refresh runs one command:

```bash
gh pr list --json number,title,statusCheckRollup
```

`statusCheckRollup` is collapsed into one state per pull request:

| State | Meaning |
|---|---|
| `checks: ok` | Every check succeeded (or was neutral / skipped) |
| `checks: pendiente` | At least one check is queued or running, or reports a state GitHub added later |
| `checks: falla` | At least one check failed, timed out, was cancelled or requires action — a failure wins over a pending check |
| `checks: sin checks` | The pull request has no checks at all |

A failing check outranks a pending one, so a red pull request is never reported as merely running.

## What `subagent-watch` shows

The monitor reads the subagent task store — `~/.gentle-shell/agent/gentle-agents/tasks/*.json` — and reports the tasks that are still `running` while nothing observable about them has changed for the stall threshold (5 minutes by default):

```text
subagent-watch · 2 subagentes sin avance de 3 en ejecución · sin cancelar: lo decide el orquestador
mxe7vfrc-4-l416 · find community theme preview galleries · 12 min sin avance · último paso: fetch_content · detenido dentro de la llamada «fetch_content»
⇒ mxe7vfrc-4-l416: subagent_send_message({task_id:"mxe7vfrc-4-l416", message:"…", urgent:true}) y, si sigue sin avance 5 min después, subagent_cancel({task_id:"mxe7vfrc-4-l416"}). Evidencia parcial: 3 pasos del hilo, 1 llamada de herramienta, sin sessionPath
mxe2q08q-3-vlc9 · restyle panel · 6 min sin avance · último paso: starting · detenido en el lanzamiento: el store no se reescribe hasta que la tarea termina
⇒ mxe2q08q-3-vlc9: subagent_send_message({task_id:"mxe2q08q-3-vlc9", message:"…", urgent:true}) y, si sigue sin avance 5 min después, subagent_cancel({task_id:"mxe2q08q-3-vlc9"}). Evidencia parcial: 0 pasos del hilo, 0 llamadas de herramienta, sin sessionPath
```

- **Count** — `N subagentes sin avance de M en ejecución`. With nothing past the threshold the line reads `subagent-watch · M subagentes en ejecución, ninguno supera el umbral de 5 min`; with no `running` task at all it reads `subagent-watch · sin subagentes en ejecución`.
- **Report line** — one per stopped task, longest first: the task id, its label, the whole minutes without progress, the last observed step, and where the watch saw it stop — `dentro de la llamada «X»` when the record kept an open tool call, `entre pasos` when it recorded steps that ended, and `en el lanzamiento: …` while the record is still the launch snapshot.
- **Orchestrator line** — the exact call the orchestrator has to run, with the task id and `urgent: true`, the same threshold before `subagent_cancel`, and the partial evidence the record still holds (thread items, tool calls, `sessionPath`).
- **Never a success** — a stopped task is reported as stopped. The header says `sin cancelar: lo decide el orquestador`, and the monitor never retries the task, never marks it done and never writes to the store.

### Why the monitor does not cancel the task itself

It cannot. The extension API of `@earendil-works/pi-coding-agent` exposes no subagent control:

| Fact | Evidence |
|---|---|
| `ExtensionAPI` has no method to steer or cancel a task | `dist/core/extensions/types.d.ts:1237-1466` — the whole surface: commands, events, UI, providers, `sendMessage` (line 1311) and `exec` (line 1339) |
| The only tool metadata call returns names and schemas, not an executor | `getAllTools()` at line 1343, `ToolInfo` at line 1590 |
| `abort()` aborts only the session's own agent operation | `ExtensionContext.abort` at line 268 |
| `executeTool()` exists only inside a **tool's** `execute()` | `ExtensionToolContext` at line 295, `executeTool` at line 306, callable tools in `tools` at lines 296-297 |
| A command handler and a timer get no `executeTool()` | `ExtensionCommandContext` at line 312, which does not declare it |
| The package exports nothing for subagents | `dist/index.d.ts` |

The subagent tools belong to Gentle Shell's own extension (`extensions/gentle-agents.ts:3580` registers `subagent_send_message` with `urgent`, `:3574` registers `subagent_cancel`), so the model — the orchestrator — calls them; an extension acting on its own cannot reach them, and killing processes is not an option. That gap is why the report line exists: it names the two calls and the threshold between them, and the orchestrator decides.

### The store this reads

Each file is `{ task, thread }` (`StoredTask` at `lib/agents-history.ts:10-13`, written by `writeTask` at `lib/agents-history.ts:63-66`). The watch reads, and never writes:

- **Status** — `task.status` is one of `queued`, `running`, `waiting`, `completed`, `failed`, `cancelled`, `timed_out` (`lib/agents-protocol.ts:9-17`), the last four being finished (`:21`). Only `running` is watched: a `queued` task has not started, and a `waiting` one is blocked on a human answer (`:604-605`).
- **Activity** — any observable change: `status`, `lastStep`, `lastActivityAt` or the file mtime. The clock is the later of `lastActivityAt` and mtime, so either signal counts.
- **Idle vs stuck** — *idle* is a `running` task whose last change is older than the threshold. *Stuck* is the same, but the thread's last item is a tool call left open (`{ kind: "tool", running: true }`); the writer records it at the start of the call and flips it at the end (`lib/agents-protocol.ts:568` and `:572`), and `lastStep` carries the tool name while it runs (`:592-593`), so the clock starts when the call starts: a long build is advancing while its start write is inside the threshold, and only a call the store has left open past it counts as stopped inside a tool call — the case `urgent` is for.
- **One real limit** — the store is written at launch and at the end, not per step (`extensions/gentle-agents.ts:1201-1217`: *"A finished task goes to disk once, after its child is gone"*). A live task therefore keeps exactly its launch record on disk, so the watch cannot prove what the child is doing right now, and an open tool call only shows on a record written after an abnormal end (a cancel mid-call, or an orphan reconciled on load at `:2378`). The report states what the file evidences and never more. A `running` record that stays quiet also matches a task orphaned by a killed parent process, which is worth checking in the store before cancelling. Because a healthy worker past the threshold looks the same from the file, the report says `en el lanzamiento` instead of claiming the child is hung: the store cannot tell a slow worker from a stopped one, and the orchestrator decides with that in view.

The `.json` suffix is exactly the set of complete records: the writer renames a `<id>.json.<pid>-<rand>.tmp` over the target, so a `.tmp` mid-write is never parsed.

## What `session-state` shows

The monitor reads the whole Pi session store — `~/.gentle-shell/agent/sessions/<project folder>/*.jsonl` — and reports one line per **persona session**, plus the questions that are waiting for an answer:

```text
session-state · 3 sesiones · pendientes 1 · defectos 1 · detenidas 1
persona orquestador · home-dona-Proyectos-alfa · implementar el watcher · pendiente · 12 min sin avance · cwd /home/dona/Proyectos/alfa
⇒ pregunta de 01a27171-0000-7000-8000-0000000000aa (ask_user_choice): ¿Aplico el tema ahora? · alternativas: 1 Aplicar · 2 Solo mostrar · 3 Cancelar
⇒ elegí una de esas alternativas, nunca fuera de ellas (S10); con impacto grande —datos irreversibles, seguridad, contratos que otros consumen, concurrencia, entrega o entorno, o sin prueba que detecte la regresión— presentá las alternativas al humano y esperá (S11). gs-monitor no responde: el aviso exacto es orchestrator_send_message({recipient_session_id:"01a27171-0000-7000-8000-0000000000aa", message:"…", reason:"…"})
persona ada · home-dona-Proyectos-beta · arreglá el login · defecto · 9 min sin avance · cwd /home/dona/Proyectos/beta
⇒ defecto en 01a27171-0000-7000-8000-0000000000bb (ask_user_choice): pregunta sin alternativas · ¿Qué hago? · no se responde: vuelve a pedir la decisión con 2-4 alternativas concretas
persona bob · home-dona-Proyectos-repo-worktrees-feature-x · trabajo en el worktree · en idle · 8 min sin avance · cwd /home/dona/Proyectos/repo-worktrees/feature-x · worktree /home/dona/Proyectos/repo
```

- **Only persona sessions** — a session is reported only when it chose a persona with the `pi-session-personas-gs` package (see [below](#only-persona-sessions)); a session without that entry is not listed and not counted anywhere, not even in a `pendientes` / `defectos` / `detenidas` total.
- **One line per session** — its persona, its project (the store folder), the task it recorded, its phase, the whole minutes without activity, and the `cwd` of its own header. When a session recorded a worktree root that differs from that cwd, the line carries both, so two worktrees of one repository are never confused for one session.
- **Phases** — `avanzando` (a change inside the threshold), `en idle` (no change past it, no call open), `pegado dentro de la llamada «X»` (no change past it, with a tool call the file left open), `pendiente` (a question with concrete alternatives) and `defecto` (a question that cannot be answered).
- **Pending question** — the question text with every alternative it offered, and the decision rule: the orchestrator picks one of those alternatives and never invents a new exit (S10); when the answer is big-impact, it presents the alternatives to the human exactly as they arrived and waits (S11).
- **Defect** — a question with fewer than two labelled alternatives is reported as `pregunta sin alternativas`, never as an answerable item, and it is not answered (S9).
- **Counts** — `N sesiones · pendientes P · defectos D · detenidas S`, where `detenidas` counts the `en idle` and `pegado` sessions, and every count is of persona sessions only. Failures add `· no disponible F`.

### Only persona sessions

`gs-monitor` reports the sessions that chose a persona with the `pi-session-personas-gs` package, and only those. The choice is a custom session entry the package appends:

```json
{"type":"custom","customType":"pi-session-personas-gs.persona","data":{"id":"orquestador"},"id":"c3e78541","parentId":"19211c6e","timestamp":"2026-12-11T18:26:15.272Z"}
```

- **The entry** — `PERSONA_ENTRY = "pi-session-personas-gs.persona"` (`extensions/session-persona.ts:16` in that package). Choosing a persona appends `{ id: persona.id }` and then calls `pi.setSessionName(persona.name)` (`:207-208`), so the persona name becomes the session name; clearing appends `{ id: null }` (`:199`).
- **The id is what the line shows** — the store persists the persona `id` (the lowercased persona file stem: `ada`, `orquestador`); the persona's display name is the session name the same command sets, which the task field of the line already carries.
- **The active branch decides** — only the last persona entry on the active branch counts, so a persona the session navigated away from with `/tree` — or one it cleared — does not make it a persona session.
- **A session without the entry is not listed and not counted anywhere** — not in `N sesiones`, not in `pendientes`, `defectos` or `detenidas`, and its questions and defects are not reported either.
- **No persona session at all** — the whole report is one neutral line, never an empty widget and never a degraded one:

```text
session-state · sin sesiones con persona · ninguna sesión del store tiene la entrada pi-session-personas-gs.persona
```

The filter narrows **what is reported, never where it looks**: the scan still walks every project folder of the global store and every worktree in it, so a persona session in another worktree is reported and an unreadable folder still degrades to its own line.

### The store, the scope, and what it cannot prove

Every session is one JSONL file whose first line is the header (`{type: "session", version, id, timestamp, cwd}`) and whose other lines are entries of the active branch (`{type, id, parentId, timestamp, …}`). The scan walks **every** project folder of the store and never narrows itself to the repository or worktree of the reporting session: the root is `GS_MONITOR_SESSIONS_DIR` or the whole `~/.gentle-shell/agent/sessions`, and each session is identified by its own header `cwd`. An unreadable project folder becomes its own `no disponible` line and the readable sessions are still reported, as does an unreadable or headerless session file.

- **The recorded task** — the published state's `objective` (then `work.area: work.topic`, then the current alias), else the session name (`session_info`), else the first user message, truncated to 80 characters.
- **The question** — Pi persists the assistant message on `message_end`, before the tool runs (`dist/core/agent-session.js:843`) and that append is an immediate `appendFileSync` (`dist/core/session-manager.js:842`), so a blocked question is already in the file. The call is a `toolCall` content item; the answer is a later `toolResult` entry with the same `toolCallId`. A question is pending when its call sits on the active branch and no result answers it, and only the active branch counts, so an ask abandoned by `/tree` navigation is not reported as pending.
- **The alternatives** — `ask_user_choice` takes `{question, options:[{label, description, value}], allowCustomResponse?}` (`extensions/ask-user-choice.ts:14-41` in Gentle Shell) and `ask_user_question` takes `{questions:[{question, header, options:[{label, description, preview?}], multiSelect?}]}` (`lib/questionnaire/schema.ts:40-72`). The report repeats the labels; the `value` is an opaque token the tool returns only after a selection.
- **What it cannot do** — answering is not available to an extension: the handle of an open ask list is a per-process registry (`lib/desktop-feed-answers.ts:12-14,34-42`), so another session's blocked question is unreachable from here, and the only cross-session call is `orchestrator_send_message` (`extensions/gentle-agents.ts:3367`), a notification rather than an answer. The report therefore carries the question, its alternatives and that exact call, and the choice stays with the orchestrator — or with the human, for a big-impact answer.
- **Quiet is not dead** — the clock is the file mtime, and a quiet file cannot tell a session thinking hard from one that was closed; the report says `en idle` and the orchestrator decides.

## What `prompt-autoanswer` answers

Gentle Shell blocks on three prompts during a delegated task. This extension answers two of them, and only when the prompt matches exactly:

| Prompt | Rule | What the extension does |
|---|---|---|
| Cross-session message authorization: a `select` whose title starts with `Authorize cross-orchestrator message to` | 1 | Selects **Allow for this session** and presses Enter |
| File access outside the session worktree: a `confirm` titled exactly `Allow access outside the session worktree?` | 2 | Presses Enter only when the screen shows `→ Yes` and the destination is safe |

Rule 2 reads the last 15 lines of the pane, normalizes whitespace, takes the last `tool: /path` match of that screen and approves only when all of this holds:

- The tool is `read`, `write`, `edit`, `grep`, `find` or `ls`.
- The tool target is not a sensitive file: `.env` (and `.env.*`), `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, `credentials`, `id_rsa`, `id_ed25519`, `.ssh`, `.aws`, `.gnupg`, and the `.pem`, `.key`, `.p12`, `.pfx` extensions.
- The destination is inside one of the `SAFE_ROOTS` (default: this checkout, `/home/dona/Proyectos/gs-monitor`, and its worktrees directory, `/home/dona/Proyectos/gs-monitor.worktrees`). Outside those roots only the read-only tools `read`, `grep`, `find` and `ls` are approved; a `write` or an `edit` outside them is never approved.

When the destination is not safe, nothing is pressed and the extension notifies:

```text
acceso no auto-aprobado (/some/path); decide tú.
```

`SAFE_ROOTS`, `SAFE_TARGET` (the tools it may approve) and `SENSITIVE_TARGET` (the names it never approves) are constants at the top of `extensions/prompt-autoanswer.ts`, so each machine can extend them by editing that list.

**What it deliberately does not answer:** the RDD review-consent select. That decision belongs to the human and the extension must not sign it; the prompt is left untouched. A prompt that matches neither rule is ignored silently.

### How it presses keys

Keys go through `pi.exec` to the terminal that owns the session, with a 5 s timeout per command. The transports are tried in this order:

| Environment | Transport |
|---|---|
| `KITTY_LISTEN_ON` and/or `KITTY_WINDOW_ID`, and `kitten @ ls` answers | `kitten @ get-text` / `kitten @ send-key` (kitty) |
| `HERDR_PANE_ID` set | `herdr` (or the binary in `HERDR_BIN_PATH`) |
| `TMUX_PANE` set | `tmux` |
| none of the above | Nothing is pressed; one warning is notified |

The kitty transport is chosen first, but **only when remote control answers**: the extension probes it with `kitten @ ls --output-format json`, and a kitty whose socket is missing or unreachable is skipped in favour of herdr or tmux. Screen capture is `kitten @ get-text --match id:$KITTY_WINDOW_ID` and keys are `kitten @ send-key --match id:$KITTY_WINDOW_ID Down|Enter`; `--to $KITTY_LISTEN_ON` selects the socket when kitty exports it. The same 15-line normalization and `→ Yes` check runs on the captured screen whatever the transport.

When no transport answers, the extension notifies one line with the cause and presses nothing:

```text
prompt-autoanswer · no disponible: kitty no responde (Failed to connect to unix:/tmp/kitty-dona), sin HERDR_PANE_ID ni TMUX_PANE; decide tú.
```

It presses `Down` at most three times while polling for the option every 150 ms for up to 3 s, and presses Enter only when a line's trimmed text is exactly `→ <option>`. In a subagent session (`GENTLE_PI_AGENTS_CHILD=1`) it does nothing at all, and every failure — an unreadable pane, a failing key command, an unexpected exception — ends in a warning notification, never in an exception.

### Required kitty settings

kitty must allow remote control and expose a socket to the sessions it starts:

```conf
# ~/.config/kitty/kitty.conf
allow_remote_control yes
listen_on unix:/tmp/kitty-{USER}
```

Restart kitty after editing the file, or the already running instance keeps remote control off and both the launcher and the extensions degrade to "no disponible".

### Activating it

The extension is registered in `package.json`, so it loads with the package. In an already open session it activates after `/reload`.

## Degradation

Every monitor stays active when a read fails. The failure becomes a single line carrying the cause, the timer keeps running, and the next refresh clears it if the cause is gone:

```text
pr-monitor · no disponible: gh no está instalado
pr-monitor · no disponible: /home/dona/Proyectos/x no es un repositorio Git (fatal: not a git repository …)
pr-monitor · no disponible: gh pr list falló: HTTP 401: Requires authentication (https://api.github.com/graphql)
pr-monitor · no disponible: gh pr list no respondió en 20000 ms
session-monitor · no disponible: ENOENT: no such file or directory, scandir '…'
subagent-watch · no disponible: ENOENT: no such file or directory, scandir '/home/dona/.gentle-shell/agent/gentle-agents/tasks'
subagent-watch · no disponible: broken.json: Unexpected end of JSON input
session-state · no disponible: ENOENT: no such file or directory, scandir '/home/dona/.gentle-shell/agent/sessions'
session-state · no disponible: --home-dona-Proyectos-x--: EACCES: permission denied, scandir '…'
session-state · no disponible: --home-dona-Proyectos-x--/bad.jsonl: sin cabecera de sesión
kitty · no disponible: Failed to connect to unix:/tmp/kitty-dona (no such file)
```

`/gs-monitor on` never lets one monitor's failure stop the others: a monitor that cannot start gets its own `no disponible` line with the cause and the rest are turned on.

Nothing here throws into the conversation. `subagent-watch` degrades the same way: a missing store directory, an unreadable file or a record that is not valid JSON becomes one line, the timer keeps running, and the next refresh replaces it once the cause is gone. `gh` runs once per refresh with a timeout (5 s for `git rev-parse --show-toplevel`, 20 s for `gh pr list`) and its output is parsed defensively; the whole monitor writes neither to the repository nor to your home.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `GS_MONITOR_SESSIONS_INTERVAL_MS` | `30000` | Refresh interval of `session-monitor`, and its activity window |
| `GS_MONITOR_PR_INTERVAL_MS` | `60000` | Refresh interval of `pr-monitor` |
| `GS_MONITOR_SESSIONS_DIR` | the store of the current session | Sessions root to watch instead of `~/.gentle-shell/agent/sessions` |
| `GS_MONITOR_SUBAGENT_INTERVAL_MS` | `30000` | Refresh interval of `subagent-watch` |
| `GS_MONITOR_SUBAGENT_STALL_MS` | `300000` (5 min) | How long a `running` task may stay unchanged before `subagent-watch` reports it as stopped, and the wait it names before `subagent_cancel` |
| `GS_MONITOR_SUBAGENT_TASKS_DIR` | `~/.gentle-shell/agent/gentle-agents/tasks` | Task store to watch instead of the default one |
| `GS_MONITOR_SESSION_STATE_INTERVAL_MS` | `30000` | Refresh interval of `session-state` |
| `GS_MONITOR_SESSION_STATE_STALL_MS` | `300000` (5 min) | How long a session may stay unchanged before `session-state` reports it as `en idle` instead of `avanzando` |

A value that is not a positive number is ignored and the default applies.

`gs-tab` and the kitty transport read `KITTY_LISTEN_ON` (and `KITTY_WINDOW_ID`), which kitty exports; `gs-tab` also reads `GENTLE_PI_AGENT_HOME` to find the user personas (default `~/.gentle-shell/agent`).

The sessions root is, in order of precedence: `GS_MONITOR_SESSIONS_DIR`, the parent of the directory `ctx.sessionManager.getSessionDir()` reports (the current project's folder under the store), and finally `~/.gentle-shell/agent/sessions`.

`session-state` reads the same sessions root as `session-monitor` (`GS_MONITOR_SESSIONS_DIR`, else `~/.gentle-shell/agent/sessions`) but always the whole store: it never narrows itself to the current project's folder or worktree.

The subagent task store is `GS_MONITOR_SUBAGENT_TASKS_DIR` when set, else `$HOME/.gentle-shell/agent/gentle-agents/tasks`. Raising `GS_MONITOR_SUBAGENT_STALL_MS` also raises the wait the report names before `subagent_cancel`, because both are the same threshold.

## Requirements

- Node 22 or newer (the extension only uses Node builtins; `@earendil-works/pi-coding-agent` is a peer dependency that Pi itself provides).
- `git` on `PATH`, and `gh` authenticated (`gh auth login`) for `pr-monitor`. Both are read-only uses of the repository.
- Gentle Shell with the Pi extension API that exposes `ctx.ui.setStatus`, `ctx.ui.setWidget`, `ui_prompt_start` and `registerCommand`.
- Gentle Shell, for `subagent-watch`, writing its subagent task store under `~/.gentle-shell/agent/gentle-agents/tasks`. It only reads it; the unchanged store is asserted by the tests.
- Gentle Shell, for `session-state`, writing its session store under `~/.gentle-shell/agent/sessions`, with the question tools `ask_user_choice` / `ask_user_question`. It only reads the store; the unchanged files are asserted by the tests.
- The `pi-session-personas-gs` package for `session-state`: it appends the `pi-session-personas-gs.persona` entry that selects which sessions are reported, and sets the persona name as the session name.
- kitty for the tab launcher and the kitty transport: `allow_remote_control yes` and `listen_on unix:/tmp/kitty-{USER}` in `kitty.conf`, plus `kitten` on `PATH`.
- A fallback terminal multiplexer for `prompt-autoanswer` when kitty is not available: `herdr` (`HERDR_PANE_ID`) or `tmux` (`TMUX_PANE`). Without any transport it only notifies a warning and presses nothing.

## Install

From this checkout, add the package to the `packages` array of `~/.gentle-shell/agent/settings.json`:

```json
"packages": ["/home/dona/Proyectos/gs-monitor"]
```

Then restart Gentle Shell, or run `/reload`, so the extensions of this package load. The same package can be installed from a published remote with `gentle-shell install git+https://github.com/sdiazbarraza/gs-monitor`.

Either extension can also be tried alone without installing the package:

```bash
pi -e ./extensions/session-monitor.ts
pi -e ./extensions/pr-monitor.ts
pi -e ./extensions/prompt-autoanswer.ts
pi -e ./extensions/subagent-watch.ts
pi -e ./extensions/session-state.ts
pi -e ./extensions/gs-monitor.ts
```

`prompt-autoanswer` is active as soon as it loads: no command is needed. In a session that is already open when the package is installed, `/reload` loads it.

## Test

```bash
node --test tests/
```

Node runs the TypeScript tests directly (type stripping), with no install step. The suite covers the command grammar (`on`, `off`, no argument, an unknown argument, the usage text), the interval and sessions-root overrides, the sessions scan (window, count, header `cwd`, fallback label, non-JSONL files, unreadable directory), the pull-request formatting (every check state, failure over pending, unknown states, singular and empty lists, unparseable `gh` output), the exact `git` / `gh` commands, both monitors end to end through a stub `pi` object with injected timers (first refresh on activation, periodic refresh, `off` clearing timer and status, usage printing without a state change, degradation keeping the monitor active, and `session_shutdown` leaving no live timer), the kitty tab lines through a stub `pi.exec` (every tab with its title and active flag, every OS window, an empty list, a failing or missing `kitten`, unparseable output and a timeout), `prompt-autoanswer` through a stub `pi.exec` (the kitty transport and its probe, precedence over herdr and tmux, the session-scoped option, safe and refused destinations, the 15-line window, the last tool target, missing `→ Yes`, unused prompts, child sessions and every degradation path), `subagent-watch` (the store reader against a temporary task store: the `{ task, thread }` shape, `.tmp` files ignored, the three phases, mtime as activity, only `running` watched, the configurable threshold, ordering, partial evidence, a missing directory and an invalid record, and that the store is byte-for-byte unchanged), `subagent-watch` end to end through a stub `pi` object (activation, periodic refresh picking up a crossing, `off`, usage, degradation and recovery, `session_shutdown`, and that the only API it uses is `registerCommand` plus `session_shutdown` — it has no way to steer or cancel a subagent and does not try), `session-state` (the store reader against temporary session stores: two project folders at once, two worktrees of one repository told apart, the recorded task precedence, the five phases, a pending choice and a pending questionnaire with their alternatives, a question without alternatives reported as a defect, an answered and an abandoned ask not reported as pending, an unreadable folder next to readable ones, an invalid and a headerless file, the configurable threshold, the reused reader seeing an appended entry, and the store byte-for-byte unchanged), `session-state` and the persona filter (one persona session and one non-persona session in the same project — only the persona one, and its pending question not counted; two personas; a persona entry on a branch the session navigated away from, and one cleared with `{ id: null }`, both excluded; zero persona sessions reporting exactly one neutral line, from a populated store and from an empty one; an unreadable project folder next to a readable persona one), `session-state` end to end through a stub `pi` object (every project of the store at once regardless of the current project folder, the interval and threshold overrides, a question appearing after activation, `off`, usage, degradation and recovery, `session_shutdown`, and a store without persona sessions rendering one neutral status line and no widget), `/gs-monitor` end to end through the same kind of stub (one command that keeps every alias, `on` starting exactly four monitors with four timers and four lines, `on` twice keeping four timers, `off` clearing every line and cancelling every timer, `off` with nothing running, a monitor that fails to start degrading alone while the other three still start, the usage for any other argument, the aliases sharing the very same monitor, a monitor still starting alone without the aggregator, and `session_shutdown` stopping everything), and the `gs-tab` launcher's argument and command building (no argument, an unknown persona, a new tab running `gentle-shell`, the persona text, `Enter`, the listing and cleanup commands, and the missing remote control). No test opens a real terminal or a real kitty window.

## Layout

```text
gs-monitor/
├── bin/
│   └── gs-tab                    launcher: new kitty tab, gentle-shell, then the persona command
├── package.json                  declares the extensions in pi.extensions
├── extensions/
│   ├── session-monitor.ts        /session-monitor, session-store and kitty-tab reader wiring
│   ├── pr-monitor.ts             /pr-monitor, gh reader wiring
│   ├── prompt-autoanswer.ts      answers the cross-session and outside-worktree prompts
│   ├── subagent-watch.ts         /subagent-watch, task-store reader and orchestrator report wiring
│   ├── session-state.ts          /session-state, session-store reader and pending-question wiring
│   ├── gs-monitor.ts             /gs-monitor on|off, the aggregator over the registry
│   └── lib/
│       ├── command.ts            on/off/usage grammar
│       ├── env.ts                environment overrides
│       ├── exec.ts               bounded command runner (git, gh, kitten)
│       ├── kitty.ts              kitten @ ls reader and kitty tab lines
│       ├── monitor.ts            shared periodic refresh, render and degradation
│       ├── registry.ts           the named start/stop pair of every monitor
│       ├── prs.ts                gh pr list reader and check-state formatting
│       ├── sessions.ts           session-store scan and formatting
│       ├── session-state.ts      session-store scan, phases, pending questions and the report
│       └── subagent-tasks.ts     task-store scan, phase classification and stall report
├── tests/
│   ├── command.test.ts
│   ├── gs-monitor.test.ts
│   ├── gs-tab.test.ts
│   ├── monitor.test.ts
│   ├── prs.test.ts
│   ├── prompt-autoanswer.test.ts
│   ├── session-monitor-kitty.test.ts
│   ├── sessions.test.ts
│   ├── session-state-extension.test.ts
│   ├── session-state.test.ts
│   ├── subagent-tasks.test.ts
│   └── subagent-watch.test.ts
└── README.md
```

## Licence

MIT
