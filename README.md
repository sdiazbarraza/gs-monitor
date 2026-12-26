# gs-monitor

Pi package with four independent monitors, one prompt auto-answer extension and a kitty tab launcher for Gentle Shell. `session-monitor` delivers each delegated session's progress report to its orchestrator, keeps a pending notice for every stuck session and re-injects the obligation on every orchestrator turn until it is resolved, announces every blocking prompt the same way and applies the orchestrator's reply with keys. `/gs-monitor on` turns on all four monitors at once; each one also has its own command, and every monitor refreshes in the background so the session keeps answering while it polls.

| Command | What it does |
|---|---|
| `/gs-monitor on` | Turns on all four monitors of the package, each with its own timer. No monitor paints its report in the window: `session-monitor`, `subagent-watch` and `session-state` deliver context with `display: false`, `pr-monitor` keeps its headed session message, and only a one-line dead-letter escalation stays visible |
| `/gs-monitor off` | Turns them all off, cancels their timers and clears anything they painted |

Each monitor also keeps its own command, and both entry points drive the same monitor:

| Monitor command | What it shows |
|---|---|
| `/session-monitor on` | Delivers each session's progress report to its orchestrator — current task, last observed step and whether it waits for a decision, once per state change — keeps one pending notice per session idle/stuck past the 5-minute threshold with bounded evidence (persona, session, worktree, tab, minutes, last step, issue number, branch, last commit, dirty count and last assistant line, degrading each failed read to `no disponible`), re-injects the required action (`herdr tab close <tab>`, `gs-tab <persona>` from that worktree, `orchestrator_send_message` with the pending work, the exact `resolveNotice` call, or the S14 subdivision order with an explicit TODO list and `subagent_run` when the session works on an issue and all its running subagents are idle/stopped) as hidden context (`display: false`) at the start of every orchestrator turn — including a pending notice for a session blocked on an open question, re-injected every turn until it is answered or relaunched, and one carrying the last assistant text of a session waiting for input that ended its turn without `orchestrator_send_message` (the heartbeat never overwrites it and reports `esperando input` instead of `avanzando`) — and blocks ending a turn while it is unresolved, keeps reporting the state of every session periodically even when it does not change, and gives every delegated session a progress heartbeat notice every `GS_MONITOR_HEARTBEAT_MS` while it works plus a final blocking one when its delegated task finishes, with the periodic state list delivered as one `[session-monitor]` message every `GS_MONITOR_PROGRESS_REPEAT_MS`, closes a notice by recorded decision, as `auto-resolved` with observed evidence, or as `dead-letter` escalated to the human as one visible line after the retry cap, and applies the orchestrator's reply to a blocking prompt through the terminal's keyboard transport. On screen only this session's pending-prompt mark and the `no disponible` lines |
| `/pr-monitor on` | The open pull requests of the Git repository of the current directory — number, title, check state, branch, head, changed lines and requested review — announced as a session message headed `[pr-monitor]` whenever the list changes, with one durable record per PR, a mandatory hidden reminder and `turn_end` guard while any PR is actionable (red checks or conflict, >400 lines, requested review or pending RDD consent), `resolvePrDecision` to close it with action, reason, next step and evidence (or `escalate`), waiting checks renewed without looping, nothing-to-do closures with observed evidence, an in-memory TTL cache of `gh`, and dead-letter escalation to the human; it paints no status line and no widget |
| `/subagent-watch on` | Which **live tracked** subagent tasks are still `running` without an observable change past the stall threshold, where each one stopped, and the exact `subagent_send_message` / `subagent_cancel` call the orchestrator has to run; ghost records left by dead processes are skipped and an unchanged report is not repeated — delivered as hidden context (`display: false`), never painted in the window |
| `/session-state on` | The state of the **live** persona sessions of the store — one per worktree at most, no superseded records or dead ghosts, bounded to a few session lines — with persona, project, worktree, recorded task, minutes without activity, phase, and the question with its alternatives (or the defect) for a waiting session; an unchanged dump is not repeated just because the minutes moved. Delivered as hidden context (`display: false`, type `gs-monitor.session-state`); paints no status line and no widget |

`/session-monitor off`, `/pr-monitor off`, `/subagent-watch off` and `/session-state off` stop the matching timer and leave no line behind, and they stay valid as aliases of the aggregator: turning one monitor off through its own command never touches the other three.

`prompt-autoanswer` has no command: it loads with the package and answers two of the blocking prompts Gentle Shell asks the human (see [below](#what-prompt-autoanswer-answers)).

`bin/gs-tab <persona>` is the launcher for a new kitty tab running Gentle Shell with a persona already active (see [below](#launching-a-persona-in-a-new-kitty-tab)).

## Commands

```
/gs-monitor on           # activate all four monitors of the package
/gs-monitor off          # deactivate all four, cancel their timers, clear their lines
/session-monitor on      # activate, refresh every 30 s
/session-monitor off     # deactivate, cancel the timer, clear the status line
/pr-monitor on           # activate, refresh every 60 s
/pr-monitor off          # deactivate, cancel the timer
/subagent-watch on       # activate, refresh every 30 s, stall threshold 5 min
/subagent-watch off      # deactivate, cancel the timer
/session-state on        # activate, refresh every 30 s, stall threshold 5 min, hidden context
/session-state off       # deactivate, cancel the timer
```

With no argument, or with an argument other than `on` / `off`, the command prints its usage and changes nothing. Both words are trimmed and case-insensitive (`/pr-monitor ON` works).

Every activation refreshes once immediately, so the first lines appear as soon as the command returns; the timer then repeats the same read. Activation is per session and never written to disk: every new Gentle Shell session starts with every monitor off.

### The aggregator and the registry

`/gs-monitor` is an aggregator, not a replacement. Each monitor module registers a named start/stop pair in `extensions/lib/registry.ts`, and both its own command and `/gs-monitor` drive that same pair, so there is exactly one code path per monitor: a monitor turned on through `/gs-monitor` is the same monitor `/session-monitor off` stops, and nothing is ever started twice.

- **Idempotent** — `on` twice keeps four timers, not eight; `off` twice, and `off` with nothing running, are no-ops.
- **Isolated start-up** — a monitor that cannot start (an unreadable store, a timer that refuses) degrades to its own `no disponible` line carrying the cause, and the other three still start. The activation line says how many started: `gs-monitor activado: 3 de 4 monitores; no arrancó session-state (<causa>).`
- **Nothing shared beyond the registry** — each monitor keeps its own timers and its own delivery: hidden context with `display: false` for `session-monitor`, `subagent-watch` and `session-state`, a headed session message for `pr-monitor`, and no report status line or widget painted anywhere; `off` clears all four.

### Automatic herdr workspace scope

Inside herdr, Gentle Shell exports `HERDR_WORKSPACE_ID` in every pane of a workspace. When it is present, gs-monitor isolates itself automatically — no per-workspace variable is configured:

- **Own stores** — every `.gs-monitor` store becomes `<sessions root>/.gs-monitor/workspaces/<safe id>/<kind>/`: `progress`, `notices`, `prompts` and `prs`. The id is trimmed and sanitized to a single safe directory name: characters outside `[A-Za-z0-9._-]` become `_`, and `.`/`..`/empty become `sin-id`; an id that had to be changed (or fell back to `sin-id`) also carries a short stable hash suffix `-<hash>` of the original id, so two distinct workspace ids never share one directory even when their sanitized forms collide. Ids already valid keep their plain name. The explicit `GS_MONITOR_PROGRESS_DIR`, `GS_MONITOR_NOTICES_DIR`, `GS_MONITOR_PROMPTS_DIR` and `GS_MONITOR_PR_NOTICES_DIR` overrides still win when defined.
- **Session registry** — when a Gentle Shell session starts, the extension writes `<sessions root>/.gs-monitor/workspaces/<safe id>/sessions/<session id>.json` with `{ sessionId, cwd, workspace }`, even while every monitor is off. The session file name follows the same collision-free rule (`<safe session id>-<hash>.json` when the id had to be sanitized), so two distinct session ids never overwrite each other's record. `session-monitor`, `session-state` and `subagent-watch` then list only the sessions (and tasks whose parent/child session or cwd belongs to them) of the current workspace. `session-state` and `session-monitor` scan the shared session store but filter it by that registry; `pr-monitor` uses the same scope when locating the orchestrator session. The current session's own id always counts as inside its workspace, so a missing or corrupt own record never drops its session from its own report.
- **Read-only Gentle Shell stores** — the session store, `gentle-agents/tasks` and `gentle-agents/presence` are never written. A missing, corrupt or unreadable workspace registry degrades to a `no disponible` line with its cause (the readable records still count) and never breaks the session.
- **Outside herdr** — when `HERDR_WORKSPACE_ID` is missing or empty, no registry file is written and every store stays at the legacy global `<sessions root>/.gs-monitor/<kind>` (and `<notices root>/prs` for PR notices), exactly as before.

### Live sessions from the herdr socket API

Inside herdr, `session-monitor` and `session-state` discover the live sessions from herdr's socket API instead of scanning the Gentle Shell session store:

- **Socket source** — when `HERDR_SOCKET_PATH` is present (herdr exports it to every pane; `HERDR_ENV=1` falls back to `~/.config/herdr/herdr.sock`), both monitors read `herdr api snapshot` (read-only, `HERDR_BIN_PATH` selects the binary, `GS_MONITOR_HERDR_TIMEOUT_MS` bounds the call) and list one session per pane: `pane_id`, `tab_id`, `workspace_id`, `agent`, `agent_status`, `cwd`, `foreground_cwd`, `terminal_title`, plus `revision` and `state_change_seq` as the activity signal. `terminal_title` (`π - <persona> - <topico>`) gives the persona and project; `agent_status` (`idle`/`working`/`blocked`/`done`/`unknown`) gives the phase.
- **Bounded turn-end wait** — the turn-start and turn-end notice refresh (`before_agent_start`, `turn_end`) reads the snapshot with `GS_MONITOR_HERDR_TURN_END_TIMEOUT_MS` (default `1500` ms, 1.5 s) instead of the 5 s command-path timeout, so an unresponsive herdr cannot block closing a turn beyond that bound; on timeout the snapshot degrades to its `no disponible` line with the cause and pending notices are still delivered.
- **Workspace scope** — with `HERDR_WORKSPACE_ID` present only the panes whose `workspace_id` matches it are listed, **and** the Gentle Shell store scan used for enrichment stays filtered by the workspace registry even while the socket answers: a pane never joins a store session recorded in another workspace.
- **Waiting for input (issue #61)** — the bundled herdr API schema (protocol 22, `schema_version` 1) defines `agent_status` as `idle`/`working`/`blocked`/`done`/`unknown`; herdr documents `blocked` as a recognized approval or question UI — its waiting-for-input state — and exposes no separate `waiting_for_input` field (`state_labels` is only a per-pane label map). `session-monitor` and `session-state` therefore derive the `waiting` phase (`esperando input`) from `agent_status: "blocked"`, map `working` to `advancing` and `idle`/`done` to `idle`, and keep the threshold fallback for `unknown`/absent; a matched store `pending` or `defect` keeps priority, and the store stays the source of the pending question text and alternatives and of the last assistant text. herdr reports `blocked` only when its agent detection or integration recognizes the prompt UI (the pi detection manifest installed here has no `blocked` rule and its pi integration is not installed), so a pending question still surfaces as `pending` from the store.
- **Store still read** — the Gentle Shell session store stays the source of the session's last assistant text, pending questions (their text and alternatives), gs-monitor's notice records and progress routing, and it is read-only. Join rule: panes are ordered by `pane_id` ascending so the result is deterministic across refreshes and snapshot order. First, panes whose `terminal_title` names a persona claim the newest unused store session at their canonical `foreground_cwd`/`cwd` with the same persona (case-insensitive). Second, a pane without a persona claims an unused store session at its canonical cwd only when exactly one candidate remains; with zero or several candidates it stays unmatched. A matched pane keeps its store `sessionId`; an unmatched pane is listed under `herdr:<pane_id>` with no borrowed persona, last assistant text, question or defect.
- **Degradation** — a missing or unreadable socket inside herdr degrades to one `no disponible` line with its cause (`socket de herdr: <ruta>: <causa>`) while the store scan keeps reporting; a well-formed JSON response without the expected envelope (not an object, an `error` that is not an object with a string message, a `result` that is not an object, or a snapshot/pane list without its `agents`/`panes` array) is also `no disponible` with its cause instead of an empty success; empty arrays stay valid. Before executing, a bare `HERDR_BIN_PATH` command name is resolved through PATH, an explicit path in `HERDR_BIN_PATH` must be an existing executable regular file, and an unset `HERDR_BIN_PATH` searches `herdr` on PATH; an unresolvable binary is reported with a cause naming the command (or `herdr` and PATH) and never executed. The read is read-only and never breaks the session.
- **Outside herdr** — without `HERDR_SOCKET_PATH` (or `HERDR_ENV=1`) the socket is not touched and the existing store-scan path is unchanged.

## Launching a persona in a new kitty tab

```bash
bin/gs-tab dona          # new kitty tab with gentle-shell, then /gentle:session-persona dona
```

`gs-tab` takes exactly one argument: the id of a persona markdown file. Personas are discovered like the persona package discovers them: `<cwd>/.pi/personas/*.md` first, then `$GENTLE_PI_AGENT_HOME/personas/*.md` (`~/.gentle-shell/agent/personas`). With no argument, an unknown persona or more than one argument it prints the usage to stderr and opens nothing.

With a valid persona it runs `kitten @ launch --type=tab gentle-shell`, waits (bounded to 20 s) until the new window is listed and its screen is non-empty and stable, then sends the persona command followed by `Enter` into that window with `kitten @ send-text` and `kitten @ send-key`. Every kitty command has a 5 s timeout. If anything fails after the tab exists, the launcher closes that window again and prints one line to stderr with a non-zero exit, so it never leaves a half-open session behind. It uses Node builtins only and needs `KITTY_LISTEN_ON` in its environment, which kitty exports to the sessions it starts once `listen_on` is configured.

The launch command is `bin/gs-tab` in this package; link or install it on `PATH` to call it from anywhere.

## What `session-monitor` does

`session-monitor` is the watch the orchestrator runs. It paints almost nothing and delivers the report instead:

| Where | What appears |
|---|---|
| The footer status line | Only this session's pending-prompt mark — `session-monitor · prompt pendiente: custom · ¿Cómo publico? · alternativas: 1 Hacer push a main · 2 Abrir PR` — and the one-line `no disponible` degradations |
| The widget above the editor | Only those same degradation lines; with nothing pending and no failure, nothing at all (the lines are cleared) |
| The orchestrator's conversation | One progress report per delegated session per state change, one obligation reminder per pending stuck notice on every orchestrator turn, and one announcement per pending prompt |

The raw list this monitor used to paint inside every session — the `<project> · <hh:mm>` session lines and the `kitty · <tab> · activa|inactiva` tab lines — is gone (S21): the report is addressed to the orchestrator, which translates it for the human, so painting the same list in the session under watch only duplicated a report nobody acted on. With nothing to say the monitor paints nothing, so an idle cycle and `off` look the same on screen.

### The progress report delivered to the orchestrator

Every refresh cycle (30 s by default) the monitor reads the whole session store, keeps only the persona sessions (S14) and publishes, for each of them a session delegated, one record with the fields the report has always carried plus the two S22 asks for:

```text
[session-ada]

session-monitor · avance de ada · home-dona-Proyectos-alfa · tarea «arreglar el login» · último paso: edit · espera decisión: no · avanzando · 3 min sin avance · cwd /home/dona/Proyectos/alfa · sesión 01a27171-0000-7000-8000-0000000000bb
```

- **The task** — the published `objective` (then `work.area: work.topic`, the current alias, the session name, the first user message), the same precedence the session report uses.
- **The last observed step** — the tool call the session file records last: the open call while it is inside one, else the last answered call, else the `lastStep` of the subagent task record.
- **Waits for a decision** — `espera decisión: sí` when the session is blocked on a question with alternatives (`pendiente`), on one that cannot be answered (`defecto`), on a session waiting for input (`waiting`), or on any open blocking prompt, including the RDD review-consent select of an open `gentle_review` call and orchestrator-answerable prompts such as `Allow access outside the session worktree?` or `Authorize foreign clone subagent`. The monitor never answers those prompts by itself: it reports them and, for the RDD consent, keeps the human-only wording.
- **Waiting for input** — a live session whose last active message is assistant text with no open tool or question call is in the `waiting` state (even while its file is still fresh). Its progress heartbeat reports `evento: esperando input` and `esperando input` instead of `avanzando`, and its pending notice carries the final assistant text as the real question or blocker, which the periodic heartbeat never overwrites or replaces. When that turn already called `orchestrator_send_message`, no duplicate reply notice is emitted.
- **Past the 5-minute threshold** — the idle/stuck clock is the session's last activity in the session store (its file mtime, the same source `session-state` reads), never the per-session progress record: a stale progress record still reading `advancing` does not hide a quiet session. An idle or stuck session is never silently dropped: it stays in the report with `evento: detenida`, the report adds `pedido al orquestador: ¿interrumpir la sesión? sí o no`, and the monitor keeps one pending notice record for that session until it advances or is relaunched. The reminder is re-injected into the orchestrator on every turn with the exact action — `herdr tab close <tab>`, `gs-tab <persona>` from that worktree, `orchestrator_send_message` with the pending work — plus the bounded evidence the orchestrator needs to decide (issue number from the worktree path, branch, last commit, dirty count and last assistant line), and a turn-end guard continues the turn while the notice is unresolved. The monitor only reports and obliges; it never closes, kills, respawns or answers anything. The orchestrator decides what to interrupt and carries out the action.
- **Persona, project, phase, minutes, cwd/worktree** — every figure computed here, from the store, never by hand (S22).
- **Once per state change (S22)** — the signature covers persona, project, task, last step, phase, the decision flag, branch and issue, so one change is one per-session report. The minutes and the file clock stay outside the signature.
- **Periodic state report every N minutes (S7/S9)** — besides the per-state-change reports, the orchestrator receives one `[session-monitor]` message listing every session with its structured fields (the same list shape `pr-monitor` uses) when it changes and again every `GS_MONITOR_PROGRESS_REPEAT_MS` (default 2 minutes) even if nothing changed, with fresh minutes:

```text
[session-monitor]

session-monitor · 2 sesiones
persona: ada · worktree: /home/dona/Proyectos/alfa-worktrees/issue-42-arreglo · rama: feature/issue-42-arreglo · issue: #42 · tarea: «arreglar el login» · estado: avanzando · espera decisión: no · minutos: 3 · último paso: edit · sesión 01a27171-0000-7000-8000-0000000000bb
persona: polar · worktree: /home/dona/Proyectos/alfa-worktrees/feature-x · rama: feature/x · issue: no disponible · tarea: «revisar el panel» · estado: en idle · espera decisión: sí · minutos: 8 · último paso: bash · sesión 01a27171-0000-7000-8000-0000000000cc
```

  Each line carries persona, worktree, branch (`rama`), issue, task, state/phase (`estado`), whether it waits for a decision, minutes without progress, last step and session id; `rama` and `issue` come from bounded read-only git evidence over the cached worktree and from the `issue-<n>` path, saying `no disponible` when unknown. The list is hidden context (`gs-monitor.session-report`, `display: false`).

**Who the orchestrator is** comes from the package's own store, not from a guess: the subagent task record of a child session carries its `parentSessionId` next to the child's `sessionPath` (`lib/agents-protocol.ts:158,170`, read from `<agent home>/gentle-agents/tasks/*.json` per `lib/agents-history.ts:22-24`). A tab session with no delegation falls back to the most recent orchestrating-persona session whose liveness lease is still live, never to a closed one; when the store has orchestrator candidates but none is live, the report is not addressed to any of them and the monitor paints `session-monitor · no disponible: sin sesión orquestadora viva para <persona> (<sesión>)`. A session nobody delegated has no orchestrator — the human is — so nothing is delivered for it, and only its own mark is ever painted.

**How it reaches the orchestrator.** `ExtensionAPI` has no cross-session send (`dist/core/extensions/types.d.ts:1237-1466`): the one message injection is `sendMessage` into the session that owns the extension (line 1312), and `orchestrator_send_message` (`extensions/gentle-agents.ts:3367`) is a model-facing tool behind a human consent prompt (`:3433`). So the package uses the same pattern Gentle Shell uses for its own inter-session notifications: every monitor publishes records into a shared store (`<sessions root>/.gs-monitor/progress/`, `GS_MONITOR_PROGRESS_DIR`), and the monitor running inside the orchestrator session delivers the records addressed to it with `pi.sendMessage` (custom type `gs-monitor.progress`, `display: false`, no turn forced) as hidden context, so the model receives the report and the window shows no listing. Each state change is delivered once per activation, and the periodic `[session-monitor]` state list is delivered when it changes and again every `GS_MONITOR_PROGRESS_REPEAT_MS` (default 2 minutes) even when identical (S7/S9), with fresh minutes. The pending-prompt announcement (S15) travels the same way (`gs-monitor.prompt`, `display: false`), so the orchestrator receives the prompt with its type, its title and its alternatives, or the one line that says the decision is the human's alone, without painting it in the window.

### Stuck sessions: one pending notice per session, re-injected until resolved (wardog)

A single report is easy to forget, so past the 5-minute threshold a live stuck session owns a durable pending notice instead of only a one-shot message:

- **The record** — one append-only log per noticed session, `<sessions root>/.gs-monitor/notices/<session id>.jsonl` (override `GS_MONITOR_NOTICES_DIR`), where every line is one revision of the schema `gs-monitor.notice/v1` record (`status: "pending"` while open). It carries the `sessionId`, `persona`, `tab`/worktree locator (`worktree` root when the session recorded one, else its `cwd`), `cwd`, `minutes`, `phase` (`idle`, `stalled`, `pending`, `defect`, `advancing` or `waiting`), `kind` (`"question"` for an open question, `"reply"` for an unsent turn reply, absent for a stuck session), `question`/`alternatives` for a question notice, `replyText`/`replyKey` for a reply notice, `lastStep`, the issue number parsed from an `issue-<n>-...` worktree path when present, the git evidence (`branch`, `lastCommit`, `dirty` count) read from that worktree with bounded read-only `git` commands (3 s timeout each), the last assistant text line from that session's JSONL file, `orchestratorSessionId`, `subdivide` when the S14 rule applies, `deliveryAttempts`/`lastDeliveredAtMs` for the unacked delivery, the first-seen/updated clocks and the monotonic `revision`. Each log keeps at most 16 entries (`NOTICE_LOG_MAX_ENTRIES`, compacted to the last 8) and is parsed once per changed file per turn through a bounded in-memory cache (64 entries, oldest evicted), never re-read per notice; every free-text field is capped, single-line and redacts obvious tokens before it reaches the notice.
- **Open question notice (S1)** — a live session blocked on an open question (`ask_user_choice`/`ask_user_question` with phase `pending` or `defect`, or an open blocking prompt) owns a pending notice with `kind: "question"`, the `question` text (bounded to 300 chars) and its `alternatives` (up to 8 labels), instead of only the one-shot prompt announcement of S15 (which is kept). The orchestrator receives a reminder re-injected on every turn and on the turn-end guard naming the question, its alternatives and the exact action — answer it in that session with one of the offered alternatives, relaunch it if stuck, and close it with `resolveNotice`. The notice closes as `auto-resolved` (`advanced`) once the prompt ends and the session answers, or as `relaunched`/`disappeared` when the session is replaced or vanishes.
- **Delegated progress heartbeat (S8)** — a live session working on a task delegated by the orchestrator (any session with a resolved orchestrator) owns a pending notice with `kind: "heartbeat"` and a `heartbeatAtMs` interval bucket, refreshed every `GS_MONITOR_HEARTBEAT_MS` (default 2 minutes) with the current persona, phase (`avanzando`, or `esperando input` while the session waits for input), last step and minutes, and re-injected at the start of every orchestrator turn. A working heartbeat is informational: it never forces `turn_end` to continue and never spends retry attempts. When a session is waiting for input, its waiting notice (the final assistant text) takes precedence and the heartbeat never overwrites or replaces it; a waiting heartbeat reminder reports `esperando input` instead of saying it is still working, and a finished delegated task keeps its final blocking `finished: true` heartbeat while preserving the final assistant text as `replyText`. When the delegated task finishes (`completed`, `failed`, `cancelled` or `timed_out` in the subagent task store) the heartbeat becomes final (`finished: true`), turns into a blocking obligation re-injected until the orchestrator records a `resolveNotice` decision (or it dead-letters at the retry cap), and is not reopened after that decision. A session with no orchestrator produces no heartbeat.
- **Waiting-for-input and unsent reply notice (S6)** — when a live session finishes its turn with assistant text and no open call (phase `waiting`) without having called `orchestrator_send_message` in that turn, its pending notice carries `kind: "reply"` and the final assistant text of the turn as `replyText` (joined, redacted and bounded to 800 chars; the full text when shorter) plus a `replyKey` identifying that reply, so a response, question or blocker that stayed in its own tab is not lost. It is emitted immediately for a waiting session, independent of the 5-minute stall threshold, and the periodic heartbeat never overwrites or replaces it while the session stays in `waiting`. The reminder delivers that text, reports the `esperando input` state instead of `avanzando`, and demands `orchestrator_send_message` with the reply and `resolveNotice`; a resolved reply notice does not suppress a later turn's reply (the `replyKey` scopes the closure), and a turn that already used `orchestrator_send_message` never produces a reply notice.
- **Legacy `.json` migration (S25)** — a pending notice left by the previous format as `<session id>.json` in the notices directory is read and migrated into that session's append-only `.jsonl` log as its first entry, preserving `status: "pending"`, its original clocks, `subdivide` and its delivery counters (`deliveryAttempts`, `lastDeliveredAtMs`), so `resolveNotice` still finds it and its closure lands in the same log. Once a session's `.jsonl` log exists it is authoritative and the legacy file is not appended again. A legacy `.json` that cannot be read degrades to one `session-monitor · no disponible: <archivo>.json: <causa>` line and is never deleted.
- **Liveness lease, single writer and crash-consistent writes (S15-S17)** — every observed session owns a lease in `.leases/<session id>.json` with a heartbeat and a TTL (`GS_MONITOR_LEASE_TTL_MS`, default 90 s). An active monitor renews its own heartbeat, and a still-unexpired lease is renewed while its session stays observed so a quiet session keeps its liveness across the 5-minute stall threshold and its pending notice is not lost; when Gentle Shell's presence store is available, a fresh presence heartbeat is real process liveness and keeps the lease alive even if it had expired while the session was quiet, while a session absent from presence is a ghost and never gets a lease revived. Without presence, an expired lease is not live and is never revived by observation alone (an observing monitor only bootstraps a first lease for its own session, a session whose file actually moved, or a fresh/stuck session that needs a notice), and expired leases of sessions no longer observed are pruned. An expired newer session never causes a phantom relaunch closure of an older notice. The store has one writer at a time through `.writer.json` with a fencing token; every append, delivery attempt, dead-letter closure and reconciliation is fenced and compare-and-swap on the record `revision`, so a stale reconciliation cannot republish a notice already closed, a CAS rejection is never reported as delivered, and delivery/dead-letter writes fail closed when another monitor holds the writer (healthy background contention is not painted as a degradation line). All notice, lease and writer writes go to a temporary file, `fsync` and an atomic `rename`, never writing the destination in place.
- **Ack under writer-lease contention (S26)** — when another monitor holds the writer lease, `resolveNotice` and `resolvePrDecision` wait and retry a bounded number of times before recording the decision and closing the notice: 3 total attempts with a short 50 ms wait by default (`GS_MONITOR_NOTICE_ACK_ATTEMPTS`, `GS_MONITOR_NOTICE_ACK_RETRY_MS`). If every attempt is fenced out they return a clear contention error (`error de contención: otro escritor mantiene el lease…`) and the notice stays pending, so the turn is never broken and the S19 retry cap remains the way out to the human.
- **When it clears** — a pending notice never disappears without a record. It closes by a recorded orchestrator decision (`resolved`, S5), as `auto-resolved` when the session is no longer stuck (it advances again — its file moves and its phase leaves `idle`/`stalled` —, it is replaced by a newer live session in the same worktree/cwd, or its file disappears), or as `dead-letter` when it exceeds the retry cap without an ack (S19). `relaunched` is only recorded when a newer live lease exists in the same worktree/cwd; without one, the observed change is `advanced`. A transient scan miss never closes a live session as `disappeared`: a still-existing session file or a live lease keeps the notice pending until the file is gone and the lease has expired. The `auto-resolved` closure is appended to the same log, keeping the observed change as evidence — `state`, `minutes` and `lastStep` — instead of deleting the log. It is never aged out while the session is still there, and an expired lease alone never closes it. A closed `auto-resolved` entry looks like this:

```json
{
  "schema": "gs-monitor.notice/v1",
  "status": "auto-resolved",
  "sessionId": "01a27171-0000-7000-8000-0000000000bb",
  "closedAtMs": 1765551600000,
  "reason": "advanced",
  "evidence": { "state": "advancing", "minutes": 0, "lastStep": "edit" }
}
```
- **Closed/ghost sessions never block** — in one worktree/cwd the session with the newest session id is the live one when its lease is unexpired; older session files are closed or relaunched ghosts. Their pending notices and progress records are pruned, and they never count as unresolved stuck sessions.
- **Re-injection on every turn** — while any pending notice is addressed to the orchestrator session, the monitor running in that session re-injects the reminder at the start of every turn through Pi's `before_agent_start` hook (custom message type `gs-monitor.notice`, `display: false` as hidden context, never painted in the window; S13). The reminder is deterministic and idempotent: the same stored notices produce the same message, and with no pending notice nothing is injected. It repeats the exact required action for each stuck session once per block: `herdr tab close <tab>` (the tab of that persona in its worktree), `gs-tab <persona>` launched from that worktree, `orchestrator_send_message` with the pending work, and the exact missing tool call `resolveNotice({ sessionId: "…" })` (S8). Once a valid decision closes the notice, it is no longer re-injected. Every failed read (git, worktree path, session assistant line) degrades its field to `no disponible` and still produces the notice; the text stays a few bounded lines and never dumps file contents or diffs:

```text
[session-polar]

session-monitor · aviso PENDIENTE de polar · home-dona-Proyectos-alfa · sesión 01a27171-0000-7000-8000-0000000000bb
8 min sin avance · en idle · tab/worktree /home/dona/Proyectos/alfa-worktrees/issue-42-arreglo · cwd /home/dona/Proyectos/alfa-worktrees/issue-42-arreglo/extensions · último paso edit
issue #42 · rama feature/issue-42-arreglo · último commit fix: enrich pending idle notice · dirty 2
último texto de polar: revisé el último commit
acción obligatoria: herdr tab close <tab> (la pestaña de polar en /home/dona/Proyectos/alfa-worktrees/issue-42-arreglo); gs-tab polar desde /home/dona/Proyectos/alfa-worktrees/issue-42-arreglo; orchestrator_send_message con el trabajo pendiente; y registrá la decisión con resolveNotice({ sessionId: "01a27171-0000-7000-8000-0000000000bb" })
```

- **Git evidence cache (S20)** — the read-only git evidence (`rev-parse`, `log`, `status`) is cached in process memory per session and worktree for `GS_MONITOR_GIT_CACHE_TTL_MS` (default 60 s), so a turn boundary does not spawn three subprocesses for every stuck session; the cache is never written to disk or Engram. After the TTL it refreshes, and a failed read degrades its fields to `no disponible (<causa>)` while still producing the notice.
- **Subdivision when the subagents are all idle or stopped (S14)** — when the stuck session is working on an issue (its worktree/cwd path carries `issue-<n>`) and the subagent task store shows running child tasks of that session (`parentSessionId`) and every one of them is past the stall threshold (`idle` or `stalled`), the notice is marked `subdivide: true` and the mandatory action changes: leave an explicit `TODO` list of the remaining subtasks and relaunch workers with `subagent_run`. `resolveNotice` requires that subdivision evidence before closing such a notice: its `evidence` must name the explicit `TODO` list and `subagent_run`, otherwise the call is rejected with a validation error and the pending notice and its counters stay untouched.
- **At-least-once delivery, ack, retry cap and dead-letter (S19)** — each reminder delivery increments `deliveryAttempts` and records `lastDeliveredAtMs`; the notice stays pending until an ack (a valid `resolveNotice` decision or an `auto-resolved` closure). After the initial delivery plus `GS_MONITOR_NOTICE_MAX_RETRIES` retries (default 3) without an ack, the next turn boundary does not block again: the notice closes as `status: "dead-letter"`, `reason: "retry-cap"`, `escalatedToHuman: true`, with bounded evidence (`state`, `minutes`, `lastStep`, `attempts` and `issue` when present), the `turn_end` loop stops, and the monitor escalates one visible physical line with that evidence to the human. Reconciliation never reopens a dead-lettered notice for the same session.
- **Turn-end guard** — Pi's extension API does expose an actionable turn-end boundary: `turn_end` returns `BoundaryResult` (`entries` and a `continue` decision, `dist/core/extensions/types.d.ts:848-850,1105`; `docs/extensions.md` "turn_start / turn_end"). While a pending notice is unresolved, the `turn_end` handler appends exactly one `custom_message` with the same reminder as hidden context (`display: false`) and returns `continue: true`, so the orchestrator cannot end its turn and leave the obligation unanswered (S2, S8, S13). The guard is unconditional: it does not skip on a non-`completed` outcome or on non-empty `toolResults`, because those are exactly the moments the orchestrator is working. If enforcement itself fails (an exception or an unreadable store), it reports a visible `session-monitor · no disponible: <causa>` line, leaves the notice pending and lets the turn close, so the session never hangs; the failure is never silenced (S3, S9).
- **Never acts on its own** — the monitor never closes the tab, kills or respawns a session, and never answers a prompt for it. It only keeps the notice, repeats the action and blocks the turn while the obligation is unresolved.

### Full-delegation guard: block turns that skip delegation (S1-S7)

When the session profile of the orchestrator is in `full-delegation`, the monitor watches the real Pi `tool_execution_start` events of the turn (never the assistant's prose) and blocks `turn_end` if the orchestrator did delegable work itself and did not launch `subagent_run` or `subagent_continue` in that same turn, regardless of older non-finished children still running. The handler appends one hidden `custom_message` (`gs-monitor.delegation`, `display: false`) and returns `continue: true`; it never launches a subagent on its own. Outside `full-delegation`, when the mode cannot be determined, or on a subagent child (`GENTLE_PI_AGENTS_CHILD=1`), it never blocks:

- **Delegable work (S3)** — `write`, `edit` and `multi_edit` (file surfaces), and `bash`/`powershell` commands for tests, builds or containers (`npm test`, `pnpm run build`, `docker compose up -d`, `kubectl`, `helm`, `podman`, etc.); `read`, `grep`, `find`, `ls` and read-only shell commands are classified as reads/other and never block. The explicit work→profile table is: edits → `gentle-ai-worker`, tests/builds/containers → `gentle-ai-runner`, exploration → `gentle-ai-explore`.
- **What is re-injected (S4)** — the observed evidence (tools, repository-relative paths and commands), the active profile and the exact call to run. Edits become `subagent_run({ agent: "gentle-ai-worker", task: "…", allowed_edit_surfaces: [...] })`; tests, builds and container commands become `subagent_run({ agent: "gentle-ai-runner", task: "…" })` with the observed commands. One block per offending turn: the continuation closes normally if it does no new delegable work itself.
- **Delegation in the same turn (#65)** — a turn that launched `subagent_run` or `subagent_continue` closes normally even when children from earlier turns are still running, and the flag resets at `turn_start` and `turn_end`; `subagent_send_message` alone does not count as delegating the turn. Older non-finished children (`queued`, `running` or `waiting`) no longer suppress the block: they are named in the hidden message, and a quiet `running` child still carries the non-blocking `subagent_send_message({ task_id: "…", message: "…", urgent: true })` suggestion with its concrete id (the same remedy as `/subagent-watch`), while the mandatory action remains executable. Finished children demand `subagent_continue({ task_id: "…", prompt: "…" })` with the most recent concrete finished id; otherwise the concrete `subagent_run` calls are ordered.
- **Mode source (S2)** — read from Gentle Shell's real source, never guessed from the session prompt: first the `GENTLE_PI_ORCHESTRATOR_MODE` environment override (`organic` or `full-delegation`); then the active session profile's `workflow[profile].orchestratorMode` in `<gentle-pi config home>/profiles.json`. The profile comes from the newest `gentle-pi.session-profile/v1` entry on the session file's active branch (an explicit `user` binding, or an inherited startup record unless `GENTLE_PI_PROFILE_FOLLOW=1`), else the shared defaults local pin → repo declaration `.pi/gentle-ai/profile.json` → global `active`. The config home is `<prefix>/config/gentle-ai` for a bundled Gentle Shell, then `GENTLE_PI_CONFIG_HOME`, then an absolute `GENTLE_SHELL_CONFIG_HOME`, then `~/.pi/gentle-ai`. A missing workflow entry defaults to `organic`; a profile that cannot be determined never blocks.
- **Fail-open (S6)** — any unreadable or malformed `profiles.json`, session file or subagent task store degrades to one `session-monitor · no disponible: <causa>` line and lets the turn close; a turn without delegable observations adds no read and leaves the existing behavior unchanged. Wrapped commands (`sh -c`, `timeout`, `xargs`) stay out of scope for the classifier.

### Recording the decision: the `resolveNotice` tool (S5-S7)

The reminder names the exact call that closes the obligation: `resolveNotice({ sessionId: "…" })`. The package registers this tool (`extensions/session-monitor.ts`, logic in `extensions/lib/decision.ts`) so the orchestrator records what it decided and what it already ran:

| Parameter | Required | What it records |
|---|---|---|
| `sessionId` | yes | the stuck session whose pending notice is being closed |
| `action` | yes for `action` | the chosen action already executed: `gs-tab <persona>`, `herdr tab close <tab>`, `subagent_send_message`, `orchestrator_send_message`, another call, or `escalate` |
| `type` | no | `action` (default) or `escalate` for a human decision |
| `reason` | yes | why it is the best continuation; it must name the rubric step (S12) that applied |
| `nextStep` | recommended | the concrete next step |
| `evidence` | yes | the observed evidence of the call already executed, e.g. `gs-tab polar desde /…/worktree` |
| `question`, `alternatives` | for `escalate` | the human question and its alternatives exactly as they arrived |

A valid call closes the notice as `status: "resolved"`, keeps the original notice fields and clocks, and stores `closedAtMs` plus a `decision` object with `schema: "gs-monitor.decision/v1"`, `type`, `sessionId`, `notice`, `orchestratorSessionId`, `action`, `reason`, `nextStep`, `evidence`, `recordedAtMs` and ISO `timestamp` (and `question`/`alternatives` for `escalate`). Validation runs before any write: an empty reason, an unknown or already closed notice, an action without evidence, or a `subdivide` notice whose evidence does not name the explicit `TODO` list and `subagent_run` is rejected with `resolveNotice · error de validación: …`, and the stored notice, its counters and the progress records stay byte-for-byte intact. Once resolved, reconciliation does not reopen the notice and neither `before_agent_start` nor `turn_end` re-injects it (S8).

### Rubric for the best continuation (S12)

The runtime enforces that the decision exists, names an action and carries evidence; the quality of the choice is bounded by this rubric and later audit. The recorded reason must name which step applied, in priority order:

1. **Pending consent or human decision → escalate.** If there is a pending consent or human decision (the six high-risk items, RDD review consent, a question without alternatives), record `type: "escalate"` with the question and alternatives as they arrived.
2. **Blocked on a question with alternatives → answer the least-risky alternative that unblocks.** Apply the least-risky offered alternative that unblocks the session and record that action.
3. **Idle with pending work → relaunch.** Run `gs-tab <persona>` from its worktree and record that call as the action and evidence.
4. **Finished or obsolete → close the tab and return the pending unit.** Run `herdr tab close <tab>` and hand the pending unit to another session, recording both.
5. **None of the above → escalate to the human.** Record `type: "escalate"` with the question and alternatives.

### Escalating to the human (S7)

Escalation is a valid decision, not an exemption from evidence: call `resolveNotice` with `type: "escalate"`, the `question` and the `alternatives` exactly as they arrived, plus the reason naming step 1 or 5 and the evidence of the escalation (for example the `orchestrator_send_message` call). The tool result and the stored decision show the escalation:

```text
resolveNotice · aviso de polar (01a27171-0000-7000-8000-0000000000bb) resuelto como escalate · acción: escalate
```

```json
{
  "status": "resolved",
  "closedAtMs": 1765551600000,
  "decision": {
    "type": "escalate",
    "sessionId": "01a27171-0000-7000-8000-0000000000bb",
    "notice": "01a27171-0000-7000-8000-0000000000bb",
    "action": "escalate",
    "reason": "paso 1: consentimiento de review RDD pendiente, escalar al humano",
    "nextStep": "esperar la decisión del humano",
    "evidence": "orchestrator_send_message al humano con la pregunta y las alternativas",
    "question": "¿Autorizo la revisión RDD de este cambio?",
    "alternatives": ["Sí, autorizar", "No, cancelar"],
    "recordedAtMs": 1765551600000,
    "timestamp": "2025-12-12T15:00:00.000Z"
  }
}
```

### Blocking prompts: announced once, answered by key

Pi emits `ui_prompt_start` / `ui_prompt_end` around every blocking prompt (`ctx.ui.select`, `confirm`, `input`, `editor` and `custom`; `docs/extensions.md`, `UIPromptStartEvent` in `dist/core/extensions/types.d.ts:832-844`), and the event carries only `kind` and `title`. The session that is waiting announces the prompt once:

- **The alternatives** come from the ask call the session file already recorded, each with the `description` the ask tool requires with its short label — the description is where an option's risk is usually named, so it travels with the alternative and the high-risk gate reads it (S17): Pi appends the assistant message on `message_end`, before the tool runs (`dist/core/agent-session.js:843`, an immediate `appendFileSync` at `dist/core/session-manager.js:842`), so the options of `ask_user_choice` / `ask_user_question` are readable while the prompt blocks. A `confirm` offers `Yes` / `No`; a prompt that recorded nothing is announced as `sin alternativas legibles` and is never answered.
- **The announcement** is one record, `<sessions root>/.gs-monitor/prompts/<session id>.json` (or `GS_MONITOR_PROMPTS_DIR`), written once when the prompt starts and removed when it ends. It is the reachable cross-session channel: `orchestrator_send_message` (`extensions/gentle-agents.ts:3367`) is a model-facing tool, and `ExtensionAPI` gives an extension no way to call another tool (`executeTool` exists only on a tool's own context, `dist/core/extensions/types.d.ts:295-306`). Every session running the monitor — the orchestrator's among them — reads those records, and the orchestrator's own monitor delivers the ones addressed to it, so the announcement reaches the orchestrator while it stays pending:

```text
session-monitor · prompt de 01a27171-0000-7000-8000-0000000000aa (custom): ¿Cómo publico? · alternativas: 1 Hacer push a main · 2 Abrir PR · 3 Cancelar
```

- **The delivery** — the announcement is addressed to that session's orchestrator and reaches it as a custom message (`gs-monitor.prompt`), once per prompt: the same channel the progress report uses. Prompts the orchestrator may answer — like the outside-worktree confirmation `Allow access outside the session worktree?` or `Authorize foreign clone subagent` — are also reported as `espera decisión: sí` in the progress line; the monitor never answers them itself, it only reports and asks, and applies a key only when the orchestrator replies with an alternative.
- **The mark** — while its own prompt is pending, the session's status line carries it, and the mark disappears when the prompt ends:

```text
session-monitor · prompt pendiente: custom · ¿Cómo publico? · alternativas: 1 Hacer push a main · 2 Abrir PR · 3 Cancelar
```

The whole prompt watch — the announcement, the mark and the keys — belongs to the activation: with `/session-monitor off` (or before `on`) nothing is announced and no key is pressed.

The orchestrator replies through the inbound cross-session channel (a `custom`/`gentle-agents.orchestrator-message` message, `extensions/gentle-agents.ts:1102`). The waiting session reads `details.gentleAgents.message` and applies it:

| Reply | What happens |
|---|---|
| Names an alternative by number (`2`, `opción 2`, `option 2`, `#2`), by number and label (`2 Abrir PR`), or by label (`Abrir PR`, `aplicá abrir pr`) | The highlight moves to that alternative with `Down` and `Enter` is pressed, through kitty, herdr or tmux — in that order |
| Numbers one alternative but names a different one (`1 Abrir PR`) | Ambiguous, so no key is sent and the reply is reported as not applicable |
| Names no offered alternative | No key is sent; the reply is reported as `respuesta no aplicable` with the alternatives that were offered |
| Names an alternative that touches one of the six harness items | No key is sent; the alternatives are presented as they arrived and the human decides |
| Answers an RDD review-consent prompt (`gentle-ai.review-integration.consent/*`, or the consent UI of an open `gentle_review` call) | Never announced as decidable and never answered: one line keeps the human-only wording `decisión humana exclusiva de revisión RDD (S18)`, and the progress line marks `espera decisión: sí` |

The high-risk gate is the harness list of S11: irreversible data, security, contracts others consume, concurrency, delivery or environment, and the absence of a test that would catch the regression. It is a **safety net, not a proof**: it judges the wording of an alternative, and no wording can prove what an option really does. Two independent term classes are scanned, both over the label **and** the description the ask tool recorded — `ask_user_choice` requires a description per option, so a short label like `Aplicar` is judged by its description (`borra la tabla users`, `vacía la tabla users`, `trunca la tabla de eventos`, `limpia la tabla users`, `wipe the users table`, `sobrescribe el archivo de configuración`):

| Class | What it matches | Item it implies |
|---|---|---|
| Destructive or irreversible verbs | destroy, replace, revoke, ship or install: `delete`, `remove`, `drop`, `truncate`, `purge`, `overwrite`, `wipe`, `erase`, `reset`, `restore`, `revert`, `force`, `migrate`, `deploy`, `publish`, `install`, `push`, `rotate`, `revoke`, `chmod`, `sudo`, `encrypt`, `decrypt`, `sanitize` and their Spanish forms (`vaciar`, `vacía`, `truncar`, `limpiar`, `borrar`, `eliminar`, `sobrescribir`, `purgar`, `migrar`, `desplegar`, `publicar`, `instalar`, `rotar`, `revocar`, `resetear`, `restaurar`, `revertir`, `destruir`, `forzar`) | 1 for data, 2 for credentials, 5 for anything shipped or installed |
| Persisted or consumed surfaces | the thing an action acts on: `tabla`, `base de datos`, `datos`, `filas`, `registros`, `archivo`, `usuarios`, `credenciales`, `permisos`, `secretos`, `esquema`, `contrato`, `rama`, `despliegue`, `producción`, `dependencias` (and their English forms) | 1 for data, 2 for credentials and permissions, 3 for published contracts and branches, 5 for deployments, releases and dependencies |
| Concurrency and the missing test | `lock`, `race`, `concurrency`, `deadlock`, … and `no test`, `without test`, `untested`, `sin prueba`, … | 4 and 6 |

The gate **fails closed**: a hit in either class refuses the answer and hands the alternatives to the human exactly as they arrived, so a benign sentence that happens to name a file (`abre el archivo`) is refused too — never the other way round. What it cannot do is catch an option whose real effect is destructive but whose wording carries none of those terms; classifying an option's effect is not decidable from the store and stays the orchestrator's S11 duty. Do not read a pass through this gate as a proof that the answer is safe.

`HIGH_RISK_ITEMS`, `DESTRUCTIVE_VERBS`, `PERSISTED_SURFACES` and the remaining item terms live in `extensions/lib/prompt-watch.ts`, so each machine can extend them; a refusal always repeats every alternative with the description that came with it:

```text
session-monitor · respuesta no aplicada: la alternativa «Deploy to production» toca el riesgo alto 5 (entrega o entorno); alternativas: 1 Deploy to production · 2 Keep local — presentalas al humano tal como llegaron y esperá su respuesta; no se envía ninguna tecla
```

The keyboard transport is the one `prompt-autoanswer` uses, with the same precedence and the same 5 s timeout per command: herdr (`HERDR_PANE_ID`, `herdr pane read` / `herdr pane send-keys`) first, then kitty (`kitten @ get-text` / `kitten @ send-key`, only after `kitten @ ls` answers), then tmux (`TMUX_PANE`). The screen is read before every key, Enter is pressed only when a line starts with the prompt's arrow and carries the label, and `Down` is pressed at most three times. A label that is not on the screen means the prompt is not the one that was announced, so nothing is pressed.

## What `pr-monitor` shows and obliges (S21-S24)

Each refresh announces the list as one session message, headed `[pr-monitor]`, and leaves nothing on screen:

```text
[pr-monitor]

pr-monitor · 2 pull requests abiertos
#12 · Fix login · checks: ok · rama: feat/login · head: a1b2c3d · líneas cambiadas: 120 · revisión pedida: sí · revisión aprobada · mergeable: sí · sesión responsable: session:dona · aviso PENDIENTE: aprobado
#13 · Red · checks: falla · rama: fix/ci · head: d4e5f6a · líneas cambiadas: 40 · revisión pedida: no · sin aprobación · no mergeable: falta label status:approved · sesión responsable: session:yoly · aviso PENDIENTE: CI en rojo
```

A refresh whose text is identical to the last announcement sends nothing, so a stable list stays quiet; any change in the list, a check flipping state, a new pull request or a changed head or line count is announced on the next refresh. `/pr-monitor off` stops the timer, and the next `/pr-monitor on` announces again from scratch.

Each refresh runs one read-only command:

```bash
gh pr list --json number,title,headRefName,headRefOid,statusCheckRollup,additions,deletions,labels,reviewDecision,reviews,comments,reviewRequests,mergeable,mergeStateStatus
```

### One durable record per PR (S21)

Every watched open PR owns one append-only log per PR (`pr-<number>.jsonl`) under `GS_MONITOR_PR_NOTICES_DIR`, else `<notices root>/prs`. The record carries `pr`, `title`, `repo`, `branch`, `head`, `checks`, `changedLines`, `reviewRequested`, `rddConsentPending`, `conflict`, the rubric `category`/`reason`/`step`, whether it is `actionable`, `orchestratorSessionId`, the first-seen, updated and renewable observed clocks, delivery counters and revision. A pending record is updated on every refresh (renewing `observedAtMs`/`updatedAtMs`), and its closure keeps the observed evidence: a `resolved` closure stores the full `resolvePrDecision` decision, a `closed` closure stores `evidence` (`branch`, `head`, `checks`, `changedLines`, `reviewRequested`, `rddConsentPending`, `conflict`) with reason `nothing-to-do` or `disappeared`, and a `dead-letter` closure stores the bounded evidence plus the delivery attempts. Writes use the same single-writer fencing lease and crash-consistent atomic write (temporary file, `fsync`, `rename`) as the idle notice store.

### The PR rubric, in priority order (S23)

| Step | Condition in the observed PR | Category | What the orchestrator has to do |
|---|---|---|---|
| 1 | `checks: falla` (red checks) or merge conflict | `act` (actionable) | Act on the red checks or the conflict and record the decision |
| 2 | More than 400 changed lines | `split` (actionable) | Divide into chained PRs and record the decision |
| 3 | Requested review (`reviewDecision: REVIEW_REQUIRED` or `reviewRequests`) or pending RDD review consent (`rdd:review-consent`) | `escalate` (actionable) | Escalate to the human with the question and alternatives as they arrived |
| 4 | `checks: pendiente` and nothing above applies | `wait` (not actionable) | Wait without looping: the observation is renewed and the turn is not blocked |
| 5 | Nothing above applies (`ok` or `sin checks`, ≤400 lines, no review request) | `close` | Close the record with the observed evidence (`reason: "nothing-to-do"`) |

A PR that disappears from `gh pr list` closes its pending record with `reason: "disappeared"` and the last observed evidence. A resolved observation is not reopened while the PR state stays identical; a new head, check state or line count starts a new obligation.

`statusCheckRollup` is collapsed into one state per pull request:

| State | Meaning |
|---|---|
| `checks: ok` | Every check succeeded (or was neutral / skipped) |
| `checks: pendiente` | At least one check is queued or running, or reports a state GitHub added later |
| `checks: falla` | At least one check failed, timed out, was cancelled or requires action — a failure wins over a pending check |
| `checks: sin checks` | The pull request has no checks at all |

A failing check outranks a pending one, so a red pull request is never reported as merely running.

### Mandatory decision on actionable PRs (S22)

While an actionable PR record addressed to the orchestrator session is pending, `pr-monitor` re-injects the reminder at the start of every orchestrator turn (`before_agent_start`) as hidden context (`customType: gs-monitor.pr-notice`, `display: false`) and the `turn_end` guard appends the same hidden reminder and returns `continue: true`, exactly like the idle-notices guard. `wait` records do not block the turn, and neither does a `closed`, `resolved` or `dead-letter` record. The reminder names the exact call: `resolvePrDecision({ pr: <n>, ... })`.

The package registers the `resolvePrDecision` tool (`extensions/pr-monitor.ts`, logic in `extensions/lib/pr-notice.ts`):

| Field | Required | Meaning |
|---|---|---|
| `pr` | yes | Number of the pending PR record to close |
| `type` | no | `action` (default) or `escalate` (human decision) |
| `action` | yes (except `escalate` defaults to `"escalate"`) | The action already executed: act on checks/conflict, split into chained PRs, escalate, etc. |
| `reason` | yes | Why it is the best continuation; it must name the rubric step (S23) that applied |
| `nextStep` | no | Concrete next step (stored; empty when omitted) |
| `evidence` | yes | Observed evidence of what was already executed or observed |
| `question`, `alternatives` | for `escalate` | The question and alternatives exactly as they arrived |

A valid call closes the record as `status: "resolved"`, keeps the original observation fields and stores `closedAtMs` plus a `decision` object with schema `gs-monitor.pr-decision/v1`, `type`, `pr`, `repo`, `branch`, `head`, `checks`, `changedLines`, `reviewRequested`, `rddConsentPending`, `conflict`, `rubric`, `orchestratorSessionId`, `action`, `reason`, `nextStep`, `evidence`, `recordedAtMs` and ISO `timestamp` (and `question`/`alternatives` for `escalate`). Validation runs before any write: an empty reason, an unknown or already closed PR, an action without evidence, or an `escalate` without question or alternatives is rejected with `resolvePrDecision · error de validación: …`, and the stored record and its counters stay byte-for-byte intact. Once closed, nothing is re-injected for that observation and the turn closes. After the initial delivery plus `GS_MONITOR_NOTICE_MAX_RETRIES` retries without an ack, the record closes as `dead-letter`, the loop stops, and the monitor escalates one visible physical `pr-monitor · aviso de PR en dead-letter: …` line with its evidence to the human.

### `gh` cache and degradation (S24)

The parsed `gh` state is cached in process memory per directory for `GS_MONITOR_GH_CACHE_TTL_MS` (default 60 s), so repeated refreshes and turn boundaries inside the TTL do not spawn `git` or `gh` again; after the TTL it is read again, and the cache is never written to disk. Any `gh` or `git` failure (missing binary, unauthenticated, timeout, non-zero exit or unexpected output) degrades to one `pr-monitor · no disponible: <causa>` line, keeps the existing PR records untouched, keeps the monitor active and never breaks the session. The monitor never merges, comments, pushes or edits labels.

## What `subagent-watch` delivers

The monitor reads the subagent task store — `~/.gentle-shell/agent/gentle-agents/tasks/*.json` — and trims it against Gentle Shell's presence store (`~/.gentle-shell/agent/gentle-agents/presence/*.header.json` and `*.activity.json`), so only tasks a fresh heartbeat still tracks as `running` are considered; a `running` record left in the store by a dead process is a ghost and is never announced. It delivers, as hidden session context (`customType: gs-monitor.subagent-watch`, `display: false`, S13), the live tasks that are still `running` while nothing observable about them has changed for the stall threshold (5 minutes by default). Nothing is painted in the window; the model receives the report and the human sees no listing:

```text
subagent-watch · 2 subagentes sin avance de 3 en ejecución · sin cancelar: lo decide el orquestador
mxe7vfrc-4-l416 · find community theme preview galleries · 12 min sin avance · último paso: fetch_content · detenido dentro de la llamada «fetch_content»
⇒ mxe7vfrc-4-l416: subagent_send_message({task_id:"mxe7vfrc-4-l416", message:"…", urgent:true}) y, si sigue sin avance 5 min después, subagent_cancel({task_id:"mxe7vfrc-4-l416"}). Evidencia parcial: 3 pasos del hilo, 1 llamada de herramienta, sin sessionPath
mxe2q08q-3-vlc9 · restyle panel · 6 min sin avance · último paso: starting · detenido en el lanzamiento: el store no se reescribe hasta que la tarea termina
⇒ mxe2q08q-3-vlc9: subagent_send_message({task_id:"mxe2q08q-3-vlc9", message:"…", urgent:true}) y, si sigue sin avance 5 min después, subagent_cancel({task_id:"mxe2q08q-3-vlc9"}). Evidencia parcial: 0 pasos del hilo, 0 llamadas de herramienta, sin sessionPath
```

- **Count** — `N subagentes sin avance de M en ejecución`. With nothing past the threshold the line reads `subagent-watch · M subagentes en ejecución, ninguno supera el umbral de 5 min`; with no live `running` task at all it reads `subagent-watch · sin subagentes en ejecución`. The context repeats only when the report state changes: the stable key deliberately leaves the minutes out, so a refresh that only advances the minute counter sends nothing again.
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
- **Live tracking (no ghosts)** — Gentle Shell writes a presence heartbeat and activity list per live session under `~/.gentle-shell/agent/gentle-agents/presence/` (`*.header.json` carries `heartbeat` and `sessionHash`; `*.activity.json` lists the tasks that incarnation still tracks). A task is live only while a presence heartbeat younger than 2 minutes lists its id as `running`; old `running` records absent from it are ghosts and skipped. If the presence directory does not exist (a custom task store without presence), the watch falls back to the status-only view.
- **Activity** — any observable change: `status`, `lastStep`, `lastActivityAt` or the file mtime. The clock is the later of `lastActivityAt` and mtime, so either signal counts.
- **Idle vs stuck** — *idle* is a `running` task whose last change is older than the threshold. *Stuck* is the same, but the thread's last item is a tool call left open (`{ kind: "tool", running: true }`); the writer records it at the start of the call and flips it at the end (`lib/agents-protocol.ts:568` and `:572`), and `lastStep` carries the tool name while it runs (`:592-593`), so the clock starts when the call starts: a long build is advancing while its start write is inside the threshold, and only a call the store has left open past it counts as stopped inside a tool call — the case `urgent` is for.
- **One real limit** — the store is written at launch and at the end, not per step (`extensions/gentle-agents.ts:1201-1217`: *"A finished task goes to disk once, after its child is gone"*). A live task therefore keeps exactly its launch record on disk, so the watch cannot prove what the child is doing right now, and an open tool call only shows on a record written after an abnormal end (a cancel mid-call, or an orphan reconciled on load at `:2378`). The report states what the file evidences and never more. A `running` record that stays quiet also matches a task orphaned by a killed parent process, which is worth checking in the store before cancelling. Because a healthy worker past the threshold looks the same from the file, the report says `en el lanzamiento` instead of claiming the child is hung: the store cannot tell a slow worker from a stopped one, and the orchestrator decides with that in view.

The `.json` suffix is exactly the set of complete records: the writer renames a `<id>.json.<pid>-<rand>.tmp` over the target, so a `.tmp` mid-write is never parsed.

## What `session-state` reports

The monitor reads the whole Pi session store — `~/.gentle-shell/agent/sessions/<project folder>/*.jsonl` — and reports one line per **live persona session**, at most one per worktree/cwd (the newest session id; older records in the same worktree are superseded ghosts and never listed), and only sessions whose presence heartbeat (`sha256(sessionId)` in `gentle-agents/presence`, fresh within 2 minutes) is live when that store is available. The output is bounded to 5 session lines plus a `… N sesiones más` line when more live sessions exist. The report is delivered as hidden session context (`customType: gs-monitor.session-state`, `display: false`), so the orchestrator receives the same lines while the human's window stays clear: no status line and no widget are painted. A refresh whose only change is the minute counter sends nothing again: the delivery key leaves the minutes out and changes only on a real state change.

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
- **One line per live session** — its persona, its project (the store folder), the task it recorded, its phase, the whole minutes without activity, and the `cwd` of its own header. When a session recorded a worktree root that differs from that cwd, the line carries both, so two worktrees of one repository are never confused for one session. Superseded sessions of the same worktree, dead sessions without a fresh presence heartbeat, and ghosts never appear; only the 5 highest-priority live sessions are painted, then `… N sesiones más` when there are more.
- **Phases** — `avanzando` (a change inside the threshold), `esperando input` (the last active message is assistant text with no open call), `en idle` (no change past it, no call open), `pegado dentro de la llamada «X»` (no change past it, with a tool call the file left open), `pendiente` (a question with concrete alternatives) and `defecto` (a question that cannot be answered).
- **Pending question** — the question text with every alternative it offered, and the decision rule: the orchestrator picks one of those alternatives and never invents a new exit (S10); when the answer is big-impact, it presents the alternatives to the human exactly as they arrived and waits (S11).
- **Defect** — a question with fewer than two labelled alternatives is reported as `pregunta sin alternativas`, never as an answerable item, and it is not answered (S9).
- **Counts** — `N sesiones · pendientes P · defectos D · detenidas S`, where `detenidas` counts the `en idle` and `pegado` sessions, and every count is of live persona sessions only (including any omitted by the 5-line cap). Failures add `· no disponible F`. The report is delivered once per state change, not on every refresh when only the minutes advanced.

### Only persona sessions

`gs-monitor` reports the sessions that chose a persona with the `pi-session-personas-gs` package, and only those. The choice is a custom session entry the package appends:

```json
{"type":"custom","customType":"pi-session-personas-gs.persona","data":{"id":"orquestador"},"id":"c3e78541","parentId":"19211c6e","timestamp":"2026-12-11T18:26:15.272Z"}
```

- **The entry** — `PERSONA_ENTRY = "pi-session-personas-gs.persona"` (`extensions/session-persona.ts:16` in that package). Choosing a persona appends `{ id: persona.id }` and then calls `pi.setSessionName(persona.name)` (`:207-208`), so the persona name becomes the session name; clearing appends `{ id: null }` (`:199`).
- **The id is what the line shows** — the store persists the persona `id` (the lowercased persona file stem: `ada`, `orquestador`); the persona's display name is the session name the same command sets, which the task field of the line already carries.
- **The active branch decides** — only the last persona entry on the active branch counts, so a persona the session navigated away from with `/tree` — or one it cleared — does not make it a persona session.
- **A session without the entry is not listed and not counted anywhere** — not in `N sesiones`, not in `pendientes`, `defectos` or `detenidas`, and its questions and defects are not reported either.
- **No persona session at all** — the whole report is one neutral hidden line, never an empty report and never a degraded one:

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
| `HERDR_PANE_ID` set | `herdr` (or the binary in `HERDR_BIN_PATH`): `herdr pane read` / `herdr pane send-keys` |
| `KITTY_LISTEN_ON` and/or `KITTY_WINDOW_ID`, and `kitten @ ls` answers | `kitten @ get-text` / `kitten @ send-key` (kitty) |
| `TMUX_PANE` set | `tmux` |
| none of the above | Nothing is pressed; one warning is notified |

herdr is chosen first when `HERDR_PANE_ID` is set, because its pane identity is explicit while kitty env is often inherited from the outer terminal a herdr pane lives in. The kitty transport is tried next, but **only when remote control answers**: the extension probes it with `kitten @ ls --output-format json`, and a kitty whose socket is missing or unreachable is skipped in favour of tmux. Screen capture is `kitten @ get-text --match id:$KITTY_WINDOW_ID` and keys are `kitten @ send-key --match id:$KITTY_WINDOW_ID Down|Enter`; `--to $KITTY_LISTEN_ON` selects the socket when kitty exports it. The same 15-line normalization and `→ Yes` check runs on the captured screen whatever the transport.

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

Every monitor stays active when a read fails. The failure becomes a single line carrying the cause, the timer keeps running, and the next refresh clears it if the cause is gone (`pr-monitor` sends that line as the body of the same `[pr-monitor]` message):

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
session-monitor · no disponible: sin KITTY_LISTEN_ON ni KITTY_WINDOW_ID, sin HERDR_PANE_ID ni TMUX_PANE
session-monitor · no disponible: no se pudo leer el prompt de kitty: no such window id:8
session-monitor · no disponible: sin sesión orquestadora viva para polar (01a27171-0000-7000-8000-0000000000bb)
```

`session-monitor` paints nothing else: the raw session list and the kitty tab lines are gone, and a cycle with nothing to report clears its lines. `session-state` never paints its report at all: a failure becomes one hidden-context `no disponible` line just like its regular report, and `off` leaves nothing on screen. The only visible monitor line left besides this session's pending-prompt mark is the one-line dead-letter escalation. A prompt that cannot be announced or answered, an unreadable session or task store and an unwritable record directory each cost one `no disponible` line and never stop the monitor: an unreadable session file, an unwritable record directory, a reply with no available transport and an unreadable prompt screen each become that one line with the cause, the timer keeps running, and the session is never broken.

`/gs-monitor on` never lets one monitor's failure stop the others: a monitor that cannot start gets its own `no disponible` line with the cause and the rest are turned on.

Nothing here throws into the conversation. `subagent-watch` degrades the same way: a missing store directory, an unreadable file or a record that is not valid JSON becomes one hidden-context line, the timer keeps running, and the next refresh replaces it once the cause is gone. `gh` runs once per refresh with a timeout (5 s for `git rev-parse --show-toplevel`, 20 s for `gh pr list`) and its output is parsed defensively; the whole monitor writes neither to the repository nor to your home.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `GS_MONITOR_SESSIONS_INTERVAL_MS` | `30000` | Refresh interval of `session-monitor`, and its activity window |
| `GS_MONITOR_PR_INTERVAL_MS` | `60000` | Refresh interval of `pr-monitor` |
| `GS_MONITOR_SESSIONS_DIR` | the store of the current session | Sessions root to watch instead of `~/.gentle-shell/agent/sessions` |
| `HERDR_WORKSPACE_ID` | exported by Gentle Shell in every herdr pane | Automatic workspace scope: derived stores under `<sessions root>/.gs-monitor/workspaces/<safe id>/<kind>/` and per-workspace session filtering (sanitized ids get a short stable `-<hash>` suffix so distinct ids never collide); missing or empty keeps the global behavior |
| `HERDR_SOCKET_PATH` | exported by herdr in every pane | Read live sessions from the herdr socket API (`herdr api snapshot`) instead of scanning the session store; missing or unreadable degrades to a `no disponible` line, absent keeps the store-scan path unchanged |
| `HERDR_BIN_PATH` | `herdr` on PATH | herdr binary used for the read-only `api snapshot` call; a bare command name is resolved through PATH, an explicit path must be an existing executable regular file, and unset searches `herdr` on PATH; an unresolvable binary degrades to `no disponible` with its cause without running it |
| `GS_MONITOR_HERDR_TIMEOUT_MS` | `5000` (5 s) | Timeout of the herdr socket snapshot read on the regular refresh path |
| `GS_MONITOR_HERDR_TURN_END_TIMEOUT_MS` | `1500` (1.5 s) | Bounded wait of the herdr socket snapshot read on the turn-start/turn-end notice refresh path |
| `GS_MONITOR_SUBAGENT_INTERVAL_MS` | `30000` | Refresh interval of `subagent-watch` |
| `GS_MONITOR_SUBAGENT_STALL_MS` | `300000` (5 min) | How long a `running` task may stay unchanged before `subagent-watch` reports it as stopped, and the wait it names before `subagent_cancel` |
| `GS_MONITOR_SUBAGENT_TASKS_DIR` | `~/.gentle-shell/agent/gentle-agents/tasks` | Task store to watch instead of the default one |
| `GS_MONITOR_PRESENCE_DIR` | `~/.gentle-shell/agent/gentle-agents/presence` | Presence store (live session hashes, running task ids and heartbeats) used by `session-monitor`, `subagent-watch` and `session-state` to keep live sessions and skip ghosts |
| `GS_MONITOR_SESSION_STATE_INTERVAL_MS` | `30000` | Refresh interval of `session-state` |
| `GS_MONITOR_SESSION_STATE_STALL_MS` | `300000` (5 min) | How long a session may stay unchanged before `session-state` reports it as `en idle` instead of `avanzando` |
| `GS_MONITOR_SESSION_SCAN_TTL_MS` | `5000` (5 s) | In-memory TTL of the session-store scan cache used by `session-monitor` and `session-state`; the scan is reused until the TTL elapses or the store directory mtime changes, so closed or disappeared sessions are never reported live past the TTL |
| `GS_MONITOR_PROMPTS_DIR` | `<sessions root>/.gs-monitor/prompts` (or `.../workspaces/<safe id>/prompts` with a workspace) | Where the pending-prompt announcements are written and read |
| `GS_MONITOR_PROGRESS_DIR` | `<sessions root>/.gs-monitor/progress` (or `.../workspaces/<safe id>/progress` with a workspace) | Where the progress reports of the delegated sessions are written and read |
| `GS_MONITOR_PROGRESS_REPEAT_MS` | `120000` (2 min) | How often an unchanged session state is refreshed and reported to the orchestrator again (S7) |
| `GS_MONITOR_HEARTBEAT_MS` | `120000` (2 min) | How often a delegated session refreshes and re-injects its progress heartbeat notice while it works (S8) |
| `GS_MONITOR_NOTICES_DIR` | `<sessions root>/.gs-monitor/notices` (or `.../workspaces/<safe id>/notices` with a workspace) | Where the pending notices of stuck sessions are written and read |
| `GS_MONITOR_PR_NOTICES_DIR` | `<notices root>/prs` (or `<sessions root>/.gs-monitor/workspaces/<safe id>/prs` with a workspace) | Where the per-PR notice records are written and read |
| `GS_MONITOR_GH_CACHE_TTL_MS` | `60000` (60 s) | In-memory TTL of the parsed `gh` PR state cache used by `pr-monitor` |
| `GS_MONITOR_NOTICE_MAX_RETRIES` | `3` | Retries after the initial delivery before a notice dead-letters and escalates to the human |
| `GS_MONITOR_NOTICE_ACK_ATTEMPTS` | `3` | Total attempts to take the writer lease for `resolveNotice` / `resolvePrDecision` before reporting contention |
| `GS_MONITOR_NOTICE_ACK_RETRY_MS` | `50` | Short wait between ack writer-lease attempts |
| `GS_MONITOR_LEASE_TTL_MS` | `90000` (90 s) | TTL of a session liveness lease; a heartbeat not renewed within it stops being live |
| `GS_MONITOR_GIT_CACHE_TTL_MS` | `60000` (60 s) | In-memory TTL of the per-session/worktree git evidence cache |
| `GENTLE_PI_ORCHESTRATOR_MODE` | unset | Gentle Shell's mode override read by the full-delegation guard: `full-delegation` or `organic`; any other value is inert |
| `GENTLE_PI_CONFIG_HOME` | `<prefix>/config/gentle-ai` in bundled Gentle Shell, else `~/.pi/gentle-ai` | Gentle Pi config directory holding `profiles.json`; `GENTLE_SHELL_CONFIG_HOME` (absolute) is the launcher's fallback marker |
| `GENTLE_PI_PROFILE_FOLLOW` | unset | Set to `1` to ignore a recorded inherited session profile and resolve the live shared defaults (local pin → repo declaration → global `active`) |

A value that is not a positive number is ignored and the default applies.

`gs-tab` and the kitty transport read `KITTY_LISTEN_ON` (and `KITTY_WINDOW_ID`), which kitty exports; `gs-tab` also reads `GENTLE_PI_AGENT_HOME` to find the user personas (default `~/.gentle-shell/agent`).

The sessions root is, in order of precedence: `GS_MONITOR_SESSIONS_DIR`, the parent of the directory `ctx.sessionManager.getSessionDir()` reports (the current project's folder under the store), and finally `~/.gentle-shell/agent/sessions`.

`session-state` reads the same sessions root as `session-monitor` (`GS_MONITOR_SESSIONS_DIR`, else `~/.gentle-shell/agent/sessions`) but always the whole store: it never narrows itself to the current project's folder or worktree. Both monitors reuse the in-memory scan cache for `GS_MONITOR_SESSION_SCAN_TTL_MS` (5 s by default), so turn boundaries and refreshes inside that window do not walk and stat the whole store again; the cache is invalidated earlier if the store directory mtime changes, a session that disappears or closes is never returned live beyond the TTL, and any read failure still degrades to `no disponible` with its cause.

The prompt announcements live in `GS_MONITOR_PROMPTS_DIR` when set, else in `.gs-monitor/prompts` inside the sessions root the monitor already watches, the progress reports in `GS_MONITOR_PROGRESS_DIR`, else `.gs-monitor/progress` beside them, the pending notices of stuck sessions in `GS_MONITOR_NOTICES_DIR`, else `.gs-monitor/notices` beside them, and the per-PR notices in `GS_MONITOR_PR_NOTICES_DIR`, else `<notices root>/prs`. With `HERDR_WORKSPACE_ID` present those four defaults move under `<sessions root>/.gs-monitor/workspaces/<safe id>/{progress,notices,prompts,prs}`; the overrides still win. The workspace registry lives beside them at `<sessions root>/.gs-monitor/workspaces/<safe id>/sessions/<session id>.json` (`sessionId`, `cwd`, `workspace`), written at `session_start` even with every monitor off, and read by `session-monitor`, `session-state`, `subagent-watch` and `pr-monitor` to filter sessions and tasks to their own workspace; a missing, corrupt or unreadable registry degrades to `no disponible` with its cause while the readable records still count, and the current session's own id always stays included. Those directories are invisible to both store scans (they only look at `*.jsonl` files), so the session store itself stays read-only; a prompt record is withdrawn when its prompt ends or its session shuts down, and an idle notice is cleared when its session advances or is relaunched, never merely aged out while the session remains stuck. Prompt/progress records left behind by a killed process are ignored after 30 minutes; idle notices for a closed session in a worktree with a newer live session are pruned.

The subagent task store is `GS_MONITOR_SUBAGENT_TASKS_DIR` when set, else `$HOME/.gentle-shell/agent/gentle-agents/tasks`. Raising `GS_MONITOR_SUBAGENT_STALL_MS` also raises the wait the report names before `subagent_cancel`, because both are the same threshold. The presence store is `GS_MONITOR_PRESENCE_DIR` when set, else `$HOME/.gentle-shell/agent/gentle-agents/presence`; its heartbeat is considered stale after 2 minutes, and when the derived presence sibling does not exist the monitors fall back to their store-only view (newest session per worktree for `session-state`, `running` status for `subagent-watch`, lease observations for `session-monitor`). The stores are only read, never written.

## Requirements

- Node 22 or newer (the extension only uses Node builtins; `@earendil-works/pi-coding-agent` is a peer dependency that Pi itself provides).
- `git` on `PATH`, and `gh` authenticated (`gh auth login`) for `pr-monitor`. Both are read-only uses of the repository.
- Gentle Shell with the Pi extension API that exposes `ctx.ui.setStatus`, `ctx.ui.setWidget`, `ui_prompt_start` and `registerCommand`.
- Gentle Shell, for `session-monitor`, `subagent-watch` and `session-state`, writing its subagent task store under `~/.gentle-shell/agent/gentle-agents/tasks` and its presence heartbeats/activity under `~/.gentle-shell/agent/gentle-agents/presence`. They only read them; the unchanged stores are asserted by the tests.
- Gentle Shell, for `session-state`, writing its session store under `~/.gentle-shell/agent/sessions`, with the question tools `ask_user_choice` / `ask_user_question`. It only reads the store; the unchanged files are asserted by the tests.
- The `pi-session-personas-gs` package for `session-state`: it appends the `pi-session-personas-gs.persona` entry that selects which sessions are reported, and sets the persona name as the session name.
- kitty for the tab launcher and the kitty transport: `allow_remote_control yes` and `listen_on unix:/tmp/kitty-{USER}` in `kitty.conf`, plus `kitten` on `PATH`.
- A fallback terminal multiplexer for `prompt-autoanswer` and for answering a prompt from `session-monitor` when kitty is not available: `herdr` (`HERDR_PANE_ID`) or `tmux` (`TMUX_PANE`). Inside herdr `HERDR_PANE_ID` wins over an inherited kitty environment, and the screen is read with `herdr pane read`. Without any transport both only notify a warning and press nothing.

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

Node runs the TypeScript tests directly (type stripping), with no install step. The suite covers the command grammar (`on`, `off`, no argument, an unknown argument, the usage text), the interval and sessions-root overrides, the sessions scan (window, count, header `cwd`, fallback label, non-JSONL files, unreadable directory), the session-store scan cache (short default TTL and environment override, cache hit inside the TTL, expiration, invalidation on the store directory mtime, disappeared sessions not returned live past the TTL, read failure with its cause, and the cache honored by `session-monitor` and `session-state` with an injected clock), the pull-request formatting (every check state, failure over pending, unknown states, singular and empty lists, unparseable `gh` output), the exact `git` / `gh` commands, both monitors end to end through a stub `pi` object with injected timers (first refresh on activation, periodic refresh, `off` clearing timer and status, usage printing without a state change, degradation keeping the monitor active, and `session_shutdown` leaving no live timer), the kitty tab lines through a stub `pi.exec` (every tab with its title and active flag, every OS window, an empty list, a failing or missing `kitten`, unparseable output and a timeout), `prompt-autoanswer` through a stub `pi.exec` (the kitty transport and its probe, precedence over herdr and tmux, the session-scoped option, safe and refused destinations, the 15-line window, the last tool target, missing `→ Yes`, unused prompts, child sessions and every degradation path), `subagent-watch` (the store reader against a temporary task store: the `{ task, thread }` shape, `.tmp` files ignored, the three phases, mtime as activity, only `running` watched, the configurable threshold, ordering, partial evidence, a missing directory and an invalid record, and that the store is byte-for-byte unchanged), `subagent-watch` end to end through a stub `pi` object (activation, periodic refresh picking up a crossing, hidden `display: false` context with nothing painted in the window, `off`, usage, degradation and recovery, `session_shutdown`, ghost running tasks absent from a fresh presence activity are skipped, a stale heartbeat is not live, an unchanged report is not repeated when only the minutes advance, and that it uses only `registerCommand`, `sendMessage` and `session_shutdown` — it has no way to steer or cancel a subagent and does not try), `session-state` (the store reader against temporary session stores: two project folders at once, two worktrees of one repository told apart, the recorded task precedence, the five phases, a pending choice and a pending questionnaire with their alternatives, a question without alternatives reported as a defect, an answered and an abandoned ask not reported as pending, an unreadable folder next to readable ones, an invalid and a headerless file, the configurable threshold, the reused reader seeing an appended entry, only the newest session of a worktree reported while superseded ghosts are dropped, the report bounded with an omitted line, and the store byte-for-byte unchanged), `session-state` and the persona filter (one persona session and one non-persona session in the same project — only the persona one, and its pending question not counted; two personas; a persona entry on a branch the session navigated away from, and one cleared with `{ id: null }`, both excluded; zero persona sessions reporting exactly one neutral line, from a populated store and from an empty one; an unreadable project folder next to a readable persona one), `session-state` end to end through a stub `pi` object (every project of the store at once regardless of the current project folder, the interval and threshold overrides, a question appearing after activation, only sessions with a fresh presence heartbeat reported, unchanged minutes not redelivering the dump, `off`, usage, degradation and recovery, `session_shutdown`, and a store without persona sessions delivering one neutral hidden line — all of them asserting that nothing is painted: no status line, no widget and no persona block in the window), `/gs-monitor` end to end through the same kind of stub (one command that keeps every alias, `on` starting exactly four monitors with four timers — `session-monitor` paints nothing until a prompt is pending or a read fails, `subagent-watch` and `session-state` deliver hidden context instead of painting, and no monitor paints a report status line or widget — `on` twice keeping four timers, `off` clearing every line and cancelling every timer, `off` with nothing running, a monitor that fails to start degrading alone while the other three still start, the usage for any other argument, the aliases sharing the very same monitor, a monitor still starting alone without the aggregator, and `session_shutdown` stopping everything), the delivered report of `session-monitor` (the painted output never carries a `<project> · <hh:mm>` line nor a `kitty · …` line while the mark and the degradation line still render; a delegated session's state change produces exactly one report with the task, the last step and the decision flag, and an unchanged cycle produces none; the persona/project/minutes/worktree fields; the fallback of the last step to the task record; a broken task record degrading to one line; a delegation naming the orchestrator and a session without one receiving nothing; a prompt announcement delivered once to the orchestrator and a delivery that never forces a turn; a stuck session keeps one pending notice record with sessionId, persona, tab/worktree and minutes idle; the enriched notice carries the issue number, branch, last commit, dirty count, last step and bounded last assistant line, while failed reads and a missing assistant line degrade to no disponible and keep the notice; the reminder is re-injected identically on every orchestrator turn and the turn-end guard continues the turn unconditionally (including with tool results and non-completed outcomes) until resolved, with hidden `display: false` context and the exact `resolveNotice` call once per block; an enforcement failure reports `no disponible`, leaves the notice pending and lets the turn close; `resolveNotice` records session, notice, action, reason, next step, evidence and timestamp and closes the notice as `resolved`, rejects an empty reason, an unknown notice and an action without evidence leaving the notice and counters intact, and accepts `escalate` keeping the question and alternatives as they arrived; a notice closes as `auto-resolved` with observed `state`/`minutes`/`lastStep` evidence when the session advances, is relaunched or disappears, without closing or keying anything; a pending notice plus progress record for a closed session is pruned when its worktree has a newer live session; session leases renew and expire without phantom relaunch closures; a stale reconciliation cannot republish a closed notice and a stale writer token is fenced; `resolveNotice` and `resolvePrDecision` wait for a foreign writer lease and close once a later attempt acquires it, and report contention leaving the notice pending when every bounded attempt is fenced out; notice logs are append-only, compacted and bounded; a preexisting legacy `.json` notice is read and migrated into the session log preserving pending state and counters, stays resolvable, and an unreadable `.json` degrades with its cause without being deleted; notice writes leave complete JSONL with no temporary residue; and the in-memory git evidence cache reuses within its TTL and degrades with its cause after a failed read), the blocking-prompt watch of `session-monitor` with simulated prompt events and a simulated `pi.exec` (one announcement per prompt with its kind, title and alternatives, the status bar mark appearing and disappearing with `ui_prompt_end`, another session receiving the announcement as a delivered message, a reply applied by number and by label with the exact keys, no key for an unmatched reply, kitty before tmux, the high-risk gate, the RDD consent reported as a human decision, no transport, an unreadable prompt and an unwritable record store each degrading to one line, and unrelated messages ignored), the full-delegation guard with simulated tool events and task stores (own writes, tests, builds and containers blocked with concrete `subagent_run` and observed evidence; organic, child-session and unreadable-mode fail-open; unreadable task store degrading to no disponible; a turn that launched `subagent_run` or `subagent_continue` not blocked; older queued, waiting and running children no longer suppressing the block; finished children demanding `subagent_continue`), and the `gs-tab` launcher's argument and command building (no argument, an unknown persona, a new tab running `gentle-shell`, the persona text, `Enter`, the listing and cleanup commands, and the missing remote control). No test opens a real terminal or a real kitty window, and the prompt tests use no real prompt: the events are simulated and every key goes through a fake `exec`.

## Layout

```text
gs-monitor/
├── bin/
│   └── gs-tab                    launcher: new kitty tab, gentle-shell, then the persona command
├── package.json                  declares the extensions in pi.extensions
├── extensions/
│   ├── session-monitor.ts        /session-monitor, progress delivery and prompt wiring
│   ├── pr-monitor.ts             /pr-monitor, gh reader wiring
│   ├── prompt-autoanswer.ts      answers the cross-session and outside-worktree prompts
│   ├── subagent-watch.ts         /subagent-watch, task-store reader and orchestrator report wiring
│   ├── session-state.ts          /session-state, session-store reader and pending-question wiring
│   ├── gs-monitor.ts             /gs-monitor on|off, the aggregator over the registry
│   └── lib/
│       ├── command.ts            on/off/usage grammar
│       ├── decision.ts           resolveNotice validation, decision record and S12 rubric text
│       ├── pr-notice.ts          per-PR records, rubric, resolvePrDecision and PR reminders
│       ├── atomic.ts             crash-consistent atomic write reused by the stores and workspace registry
│       ├── env.ts                environment overrides
│       ├── exec.ts               bounded command runner (git, gh, kitten)
│       ├── kitty.ts              kitten @ ls reader and kitty tab lines (kept as a library; no monitor paints them)
│       ├── monitor.ts            shared periodic refresh, render and degradation
│       ├── prompt-keys.ts        kitty/herdr/tmux keyboard transport for a pending prompt
│       ├── prompt-watch.ts       pending-prompt records, reply matching and the high-risk gate
│       ├── idle-notice.ts        pending idle notices, liveness pruning and the re-injected reminder
│       ├── session-progress.ts   progress records, the orchestrator addressed and the delivered report
│       ├── registry.ts           the named start/stop pair of every monitor
│       ├── prs.ts                gh pr list reader and check-state formatting
│       ├── herdr-socket.ts       read-only herdr socket snapshot reader (live panes from the socket API)
│       ├── sessions.ts           session-store scan and formatting
│       ├── session-state.ts      session-store scan, phases, pending questions and the report
│       ├── subagent-tasks.ts     task-store scan, phase classification and stall report
│       └── workspace.ts          automatic herdr workspace scope, session registry and task filter
├── tests/
│   ├── command.test.ts
│   ├── gs-monitor.test.ts
│   ├── gs-tab.test.ts
│   ├── herdr-socket.test.ts
│   ├── monitor.test.ts
│   ├── prs.test.ts
│   ├── prompt-autoanswer.test.ts
│   ├── session-monitor-kitty.test.ts
│   ├── session-monitor-progress.test.ts
│   ├── session-monitor-prompt.test.ts
│   ├── sessions.test.ts
│   ├── session-state-extension.test.ts
│   ├── session-state.test.ts
│   ├── subagent-tasks.test.ts
│   ├── subagent-watch.test.ts
│   └── workspace-scope.test.ts
└── README.md
```

## Licence

MIT
