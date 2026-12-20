# /swarm

`/swarm <goal>` makes the current Claude Code session the **coordinator** of
named headless worker agents. The coordinator first proposes a plan, and you
approve it in a dialog before any worker starts. They talk on a shared,
append-only message board using `@mentions`, and a small web page on `127.0.0.1` shows everything live
and lets you post as `human`.

This is the Claude Code port of pi-kit's `extensions/swarm`. The board, router,
worktrees, workers, and web UI are the same code; only the coordinator adapter
differs (see [How it maps to Claude Code](#how-it-maps-to-claude-code)).

```text
coordinator (this Claude Code session)     .swarm/<id>/board.jsonl   append-only log
 ├─ swarm_plan ─▶ you approve, edit, or send feedback in a dialog
 ├─ brief @builder  ─▶ builder  (git worktree swarm/<id>/builder), starts at once
 ├─ brief @verifier ─▶ verifier (shared checkout), starts on builder's handoff
 │        builder ── "@verifier ready" ──▶ verifier ── "@coordinator verified" ──▶ swarm board monitor ──▶ coordinator
 └─ http://127.0.0.1:<port>/?t=<token>   roster · board · transcripts · composer
```

## Install

Not published; install it from a local clone of claude-kit. See
[Install locally](../../README.md#install-locally) in the repository README.
In short:

```sh
claude plugin marketplace add ~/Code/ulvestuen/claude-kit
claude plugin install swarm@claude-kit
```

Requires Node.js 22.18 or later on `PATH` (the plugin runs its TypeScript
directly, with no build step or dependencies) and an interactive Claude Code
session (plugin monitors do not run under `claude -p`). It runs on macOS,
Linux, and Windows; see [Windows](#windows).

## Commands

| Command | Effect |
| --- | --- |
| `/swarm <goal> [--max-active N] [--max-workers N] [--max-wakes N] [--port N]` | Start a swarm, print the UI URL, and hand the goal to this session as coordinator |
| `/swarm plan` | Show the workflow: planned workers, handoffs, and live states |
| `/swarm ui` | Print the UI URL and open it in your browser |
| `/swarm tui` | In Rex or Herdr App only: open the workflow pane top right and the board pane bottom right of Claude Code. Click a worker for its worklog |
| `/swarm status` | Roster, queued wakes, wake delivery, worktree merge status |
| `/swarm stop` | Stop workers and the web server; remove merged worktrees and report the unmerged ones |

If another plugin also defines `/swarm`, use `/swarm:swarm`. You can also set
the limits with `SWARM_MAX_ACTIVE` (default 4), `SWARM_MAX_WORKERS` (default
8), `SWARM_MAX_WAKES` (default 50 per worker), and `SWARM_PORT` (default: a
random free port).

## Tools

The swarm MCP server gives the coordinator these tools. All except
`swarm_command` need a running swarm:

| Tool | Purpose |
| --- | --- |
| `swarm_command` | Runs the `/swarm` subcommands; the `/swarm` skill calls it with your arguments |
| `swarm_plan` | Propose workers (`name`, `role`, `brief`, `handoff`, `workspace`: `inherit` or `worktree`, `harness`, optional `model` and `effort`) and wait for your decision on the first plan; later calls are auto-approved. On approval each brief is posted as `@name`. Workers that no one hands off to wake at once; the others wake on the handoff that reaches them. |
| `swarm_status` | Roster, queue, wake delivery, and worktree status |
| `swarm_kill` | Stop a worker. A worktree worker's checkout and branch are removed only when the branch is merged and has no uncommitted changes; otherwise `force` is required. |
| `board_post` / `board_read` | Post as `@coordinator` / read history |

## Plan approval

`swarm_plan` asks you about the planned workflow in a Claude Code dialog (an
MCP elicitation). The dialog lists the workers by stage, between the
coordinator that briefs them and the one that collects results. A worker is in
a later stage when another worker hands off to it. Each worker shows its
harness, workspace, model, role, handoff targets, and full brief.

| Choice | Effect |
| --- | --- |
| Approve and start | Spawn the workers in stage order and start the first stage |
| Edit the plan as JSON | Writes `.swarm/<id>/plan-edit.json`; edit and save it (names, briefs, handoffs, harnesses, models), then choose to review it again |
| Send feedback to the coordinator | Write it in the Feedback field; the coordinator revises the plan and asks again |
| Cancel (or Esc / decline) | Nothing starts and the coordinator asks how to proceed |

Nothing runs before approval. You approve only the first plan; after that the
swarm runs hands-off. When the coordinator later calls `swarm_plan` again (for
example to replace a worker that failed, or to add workers), it proposes only
the new ones and they are approved automatically and start at once, without a
dialog. Use `/swarm plan` to see the current workflow, and post as `human` on
the board or `/swarm stop` to steer or halt the run. The plan is saved in
`.swarm/<id>/plan.json`. Without dialog support (for example `claude -p`),
`swarm_plan` refuses the first plan and starts nothing.

## Terminal panes (`/swarm tui`)

`/swarm tui` requires Claude Code to run inside Rex or Herdr App. The swarm MCP
server inherits Claude Code's environment and detects the host the way
pi-kit's terminal-host extension does: exactly one of `REX_BLOCK` (Rex) or
`HC_TERMINAL_ID` (Herdr App) must be set. `SWARM_TERMINAL_HOST=rex` or `herdr`
chooses a host when both are set; any other value disables it. Anywhere else,
`/swarm tui` refuses and points you to `/swarm ui`. The steps follow pi-kit's
terminal-rex and terminal-herdr conventions:

- **Rex.** It checks Claude Code's `REX_BLOCK` with `rex block inspect`, then
  splits that block to the right for the workflow and splits the workflow
  block below for the board. It uses `--focus=false` so focus stays with
  Claude Code.
- **Herdr App.** It checks that the window is open with `herdr-app status`.
  Then it focuses Claude Code's own terminal (`HC_TERMINAL_ID`), splits right
  (workflow), and splits that pane down (board). Focus returns to Claude Code
  afterwards.

The panes run `viewer.mjs` under the MCP server's Node, reading the live event
stream from the local server. They get the API address and UI token from
`.swarm/<id>/tui.json` (mode 0600), never from argv.

- **Workflow pane:** the plan's graph with live states, plus a ✓ on each
  handoff that has happened. Click a worker, or use ←/→ and Enter, to open its
  worklog: wakes, tool calls, replies, and turn ends, followed live like the
  web UI's transcript drawer. Esc or a click outside closes it.
- **Board pane:** every board message, following new posts. Scroll with the
  wheel, ↑/↓, or PgUp/PgDn; End follows again.

`/swarm stop` closes both panes, and a viewer also exits when the swarm's
server goes away. Board and transcript text is stripped of terminal escape
sequences before display.

## Harnesses

| `harness` | Worker | CLI override |
| --- | --- | --- |
| `claude` (default) | `claude -p --output-format stream-json`, resumed with `--resume` | `SWARM_CLAUDE_BIN` |
| `codex` | `codex exec --json`, resumed with `codex exec resume` | `SWARM_CODEX_BIN` |
| `agy` | Antigravity CLI over [ACP](https://antigravity.google/docs/cli/acp) | `SWARM_AGY_BIN` |
| `pi` | a persistent `pi --mode rpc` child with `worker-ext.ts` | `SWARM_PI_BIN` |

Sign in to the CLIs you want to use. They must be on `PATH` or named by the
override variable. Example:

```text
/swarm Use Claude Code for @reader, Codex for @checker, and agy for @summarizer. Have them hand off observations about README.md in that order, then report to @coordinator. Do not edit files.
```

Pass native model IDs and effort in your request, or omit them to use each
CLI's defaults. Pi uses the given `provider/model` (or the legacy
`provider/model:thinking` form), else Pi's own default. Pi `effort` must be a
Pi thinking level (`off` … `max`); Claude Code has no Pi model registry, so
Pi checks the model/effort pair itself when the worker starts.

Claude Code, Codex, and Antigravity workers run headlessly in their native
permission bypass modes, and Swarm also answers any approval requests
Antigravity still sends over ACP; there is no dashboard approval step. Swarm
does not change saved trust settings or override OS permissions, CLI hard
denials, or organization-managed settings. No harness is substituted on
failure.

**Workers are not isolated.** They use your usual CLI settings and sign-in,
can run shell commands, and can access files outside the task directory as
your user. A worktree separates checkouts, not permissions. Use workers with
repositories, inputs, and CLI settings you trust.

## Windows

Swarm works the same on Windows, with these differences in how it starts and
stops worker CLIs:

- **Finding CLIs.** A harness name (or a `SWARM_<HARNESS>_BIN` value without an
  extension) is looked up on `PATH` with `PATHEXT`, never in the current
  directory. A `.exe` runs directly. An npm or pnpm `.cmd` shim (what
  `npm install -g` creates) runs as `node <script>`, so Swarm's JSON and
  multi-line arguments pass intact. Any other `.cmd`/`.bat` runs through
  `cmd.exe` with its arguments escaped; it cannot take multi-line arguments,
  which Pi workers need, so point `SWARM_PI_BIN` at Pi's `.exe` or `.js` entry
  point if Pi is not installed through npm.
- **Stopping workers.** Windows has no process groups or signals. Swarm stops a
  native worker's whole process tree with `taskkill /T /F` right away, where
  POSIX first sends `SIGTERM`; a cancelled CLI does not get to clean up. When a
  CLI exits on its own, Swarm stops the helpers it left behind by walking parent
  process IDs with PowerShell (`Get-CimInstance Win32_Process`), counting only
  processes the CLI started while it ran. A Pi worker is stopped as on POSIX:
  `abort`, then closing stdin, then termination.
- **The monitor** leaves when its Claude Code parent process is gone, checked
  by PID because Windows does not re-parent orphans.

## How it maps to Claude Code

Pi ran Swarm in-process as an extension. Claude Code has no in-process API, so
the plugin splits it across the extension points Claude Code does have:

| Pi extension | Claude Code plugin |
| --- | --- |
| `pi.registerCommand("swarm")` | `skills/swarm/SKILL.md` → calls `swarm_command` |
| `pi.registerTool(...)` | stdio MCP server `mcp.ts` (hosts the swarm, router, store, and web server) |
| plan dialog (`ctx.ui.custom`, `ctx.ui.editor`) | MCP elicitation form; "edit" goes through `.swarm/<id>/plan-edit.json` |
| `before_agent_start` system prompt section | MCP server `instructions` (static rules) + the `swarm_command` start result (goal and limits) |
| `pi.sendMessage(..., { triggerTurn: true })` | plugin monitor `monitor.ts`: each wake it prints becomes a turn |
| `session_shutdown` | MCP stdin closes → workers stop, worktrees kept |
| footer status | `/swarm status` |

The monitor finds its session's swarm through a discovery file,
`${CLAUDE_PLUGIN_DATA}/sessions/<session id>.json` (mode 0600), which holds
the local port and a coordinator-only token. It streams wakes from
`GET /api/coordinator/wakes` and prints each one in a single write, so a
multi-line wake arrives as one event. Wakes are held until the monitor
connects. Claude Code queues monitor events while the session is busy, so a
mention of `@coordinator` never interrupts a running turn.

Claude Code's [channels](https://code.claude.com/docs/en/channels) research
preview could deliver the same wakes straight from the MCP server, but custom
channels need `--dangerously-load-development-channels` at every launch, so
the plugin uses the monitor instead.

## How it works

- **Native workers** receive prompts over stdin and talk to the board over
  MCP (`swarm_board`) with per-worker identity. They resume the exact native
  session on a later wake. Failed turns are not replayed; fix the issue and
  add a new worker. A Claude Code worker loads your plugins too, including
  this one, but its swarm server exposes no tools there: workers cannot start
  nested swarms or read the coordinator's wakes.
- **Pi workers** are persistent `pi --mode rpc` children, each with its own
  session directory at `.swarm/<id>/sessions/<name>`. A crashed Pi worker
  becomes `stopped` and restarts with `--continue` on a later mention.
- **Workspaces.** `inherit` runs in the main checkout. `worktree` creates a
  `git worktree` at `.swarm/<id>/worktrees/<name>` on the branch
  `swarm/<id>/<name>`. `.swarm/` is added to `.git/info/exclude`.
- **Wakeups cost no tokens while idle.** When a worker's run settles, it
  becomes `waiting`. When a post mentions `@name` or `@all`:
  - A `waiting` member is woken with every board message after its
    `lastSeenMessageId`.
  - A `working` member is never interrupted. The mention is remembered and
    delivered as soon as its current run settles.
  - Wakes beyond `--max-active` wait in a FIFO queue.
  - `--max-wakes` stops runaway ping-pong between members.
  - System notices only ever wake `@coordinator`.
- **Single writer.** The swarm MCP server manages writes to `.swarm/<id>/`
  through one async mutex; `roster.json` is replaced atomically; a lockfile
  stops a second process from opening the same swarm. Workers post through
  the local API, each with its own token, so they can only post under their
  own name.
- **Transcripts.** `.swarm/<id>/workers/<name>.jsonl` holds each worker's
  wakes, messages, and lifecycle events (plus tool traces for Pi).

## Web UI and API

`ui.html` is one self-contained file (vanilla JS/CSS, no build step) with a
member roster, a transcript drawer, the live board with markdown/code
rendering, and a composer with `@` autocomplete.

| Endpoint | |
| --- | --- |
| `GET /api/state` | Goal, limits, roster, board, queue, and plan |
| `GET /api/events` | SSE: `snapshot`, then `board`, `roster`, `transcript`, `plan` |
| `GET /api/workers/:name/transcript` | Full transcript records |
| `POST /api/board` `{ "body": "..." }` | Post as `human`; routes mentions like any other post |
| `GET /api/coordinator/wakes` | SSE of coordinator wakes, for the monitor (coordinator token only) |

Security:

- The server listens on `127.0.0.1` only.
- Browser requests need the token from the printed URL (`?t=` or the
  `x-swarm-token` header). Worker board requests, including MCP, use a
  separate per-worker token, and the monitor uses a separate coordinator
  token; none of them grants browser privileges. This is API authentication,
  not OS-level isolation between processes running as one user.
- Requests whose `Host` is not the bound address are refused, which blocks
  DNS rebinding. POSTs with a foreign `Origin` are refused.
- Board text is HTML-escaped before markdown is applied, and the page sets a
  strict CSP.

## Not yet

- Resuming a swarm after Claude Code restarts. The state on disk is kept for
  this.

## Development

```sh
npm ci
npm run verify   # tsc --noEmit (erasable syntax only) + node --test
```

`test.ts` drives the swarm with fixture CLIs (`fake-native.mjs`,
`fake-agy.mjs`, `fake-pi.mjs`) in temporary git repositories, and runs the
real `mcp.ts` and `monitor.ts` processes; no CLI sign-in is needed.
CI runs the suite on the self-hosted runner and on GitHub's `windows-latest`;
`platform.ts` holds the platform-specific process handling, and its Windows
tests (npm shims, `cmd.exe` escaping, process-tree cleanup) run only there.
