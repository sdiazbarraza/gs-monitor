# gs-monitor

Pi package with two independent monitors for Gentle Shell. Each one is switched on with its own command and refreshed in the background, so the session keeps answering while it polls.

| Command | What it shows |
|---|---|
| `/session-monitor on` | How many Pi sessions had activity during the last refresh interval, and the identity of each one: project and last-activity time |
| `/pr-monitor on` | The open pull requests of the Git repository of the current directory: number, title and check state |

`/session-monitor off` and `/pr-monitor off` stop the matching timer and clear its lines. The two extensions share nothing: turning one off never touches the other.

## Commands

```
/session-monitor on      # activate, refresh every 30 s
/session-monitor off     # deactivate, cancel the timer, clear the status line
/pr-monitor on           # activate, refresh every 60 s
/pr-monitor off          # deactivate, cancel the timer, clear the status line
```

With no argument, or with an argument other than `on` / `off`, the command prints its usage and changes nothing. Both words are trimmed and case-insensitive (`/pr-monitor ON` works).

Every activation refreshes once immediately, so the first lines appear as soon as the command returns; the timer then repeats the same read. Activation is per session and never written to disk: every new Gentle Shell session starts with both monitors off.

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

The session store is read-only: the monitor lists `*.jsonl` files one level under the sessions root, stats them, and reads the first 8 KiB of a recently touched file only to find the header `cwd`. It never writes, moves or deletes a session.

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

## Degradation

Both monitors stay active when a read fails. The failure becomes a single line carrying the cause, the timer keeps running, and the next refresh clears it if the cause is gone:

```text
pr-monitor · no disponible: gh no está instalado
pr-monitor · no disponible: /home/dona/Proyectos/x no es un repositorio Git (fatal: not a git repository …)
pr-monitor · no disponible: gh pr list falló: HTTP 401: Requires authentication (https://api.github.com/graphql)
pr-monitor · no disponible: gh pr list no respondió en 20000 ms
session-monitor · no disponible: ENOENT: no such file or directory, scandir '…'
```

Nothing here throws into the conversation. `gh` runs once per refresh with a timeout (5 s for `git rev-parse --show-toplevel`, 20 s for `gh pr list`) and its output is parsed defensively; the whole monitor writes neither to the repository nor to your home.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `GS_MONITOR_SESSIONS_INTERVAL_MS` | `30000` | Refresh interval of `session-monitor`, and its activity window |
| `GS_MONITOR_PR_INTERVAL_MS` | `60000` | Refresh interval of `pr-monitor` |
| `GS_MONITOR_SESSIONS_DIR` | the store of the current session | Sessions root to watch instead of `~/.gentle-shell/agent/sessions` |

A value that is not a positive number is ignored and the default applies.

The sessions root is, in order of precedence: `GS_MONITOR_SESSIONS_DIR`, the parent of the directory `ctx.sessionManager.getSessionDir()` reports (the current project's folder under the store), and finally `~/.gentle-shell/agent/sessions`.

## Requirements

- Node 22 or newer (the extension only uses Node builtins; `@earendil-works/pi-coding-agent` is a peer dependency that Pi itself provides).
- `git` on `PATH`, and `gh` authenticated (`gh auth login`) for `pr-monitor`. Both are read-only uses of the repository.
- Gentle Shell with the Pi extension API that exposes `ctx.ui.setStatus`, `ctx.ui.setWidget` and `registerCommand`.

## Install

From this checkout, add the package to the `packages` array of `~/.gentle-shell/agent/settings.json`:

```json
"packages": ["/home/dona/Proyectos/gs-monitor"]
```

Then restart Gentle Shell, or run `/reload`, so both extensions load. The same package can be installed from a published remote with `gentle-shell install git+https://github.com/sdiazbarraza/gs-monitor`.

Either extension can also be tried alone without installing the package:

```bash
pi -e ./extensions/session-monitor.ts
pi -e ./extensions/pr-monitor.ts
```

## Test

```bash
node --test tests/
```

Node runs the TypeScript tests directly (type stripping), with no install step. The suite covers the command grammar (`on`, `off`, no argument, an unknown argument, the usage text), the interval and sessions-root overrides, the sessions scan (window, count, header `cwd`, fallback label, non-JSONL files, unreadable directory), the pull-request formatting (every check state, failure over pending, unknown states, singular and empty lists, unparseable `gh` output), the exact `git` / `gh` commands, and both extensions end to end through a stub `pi` object with injected timers: first refresh on activation, periodic refresh, `off` clearing timer and status, usage printing without a state change, degradation keeping the monitor active, and `session_shutdown` leaving no live timer.

## Layout

```text
gs-monitor/
├── package.json                  declares both extensions in pi.extensions
├── extensions/
│   ├── session-monitor.ts        /session-monitor, session-store reader wiring
│   ├── pr-monitor.ts             /pr-monitor, gh reader wiring
│   └── lib/
│       ├── command.ts            on/off/usage grammar
│       ├── env.ts                environment overrides
│       ├── exec.ts               bounded command runner (git, gh)
│       ├── monitor.ts            shared periodic refresh, render and degradation
│       ├── prs.ts                gh pr list reader and check-state formatting
│       └── sessions.ts           session-store scan and formatting
├── tests/
│   ├── command.test.ts
│   ├── monitor.test.ts
│   ├── prs.test.ts
│   └── sessions.test.ts
└── README.md
```

## Licence

MIT
