# claude-kit

Claude Code plugins, starting with ports of [pi-kit](https://github.com/ulvestuen/pi-kit) extensions.

```text
claude-kit (plugin marketplace)
└─ plugins/swarm/   /swarm → coordinator + @mention board + local web UI
```

## Install locally

claude-kit is not published. You install it into your own Claude Code from a
local clone, and Claude Code then reads the plugin straight from that folder.

Requirements: Claude Code, Node.js 22.18 or later on `PATH` (`node --version`),
and Git. macOS, Linux, and Windows are supported. On Windows, run the commands
below in PowerShell with `$HOME` in place of `~` (for example
`claude plugin marketplace add $HOME\Code\ulvestuen\claude-kit`).

1. Clone the repository (any location works; this README uses `~/Code/ulvestuen/claude-kit`):

   ```sh
   git clone https://github.com/ulvestuen/claude-kit.git ~/Code/ulvestuen/claude-kit
   ```

2. Register the clone as a local marketplace and install the plugin, for every
   project (user scope):

   ```sh
   claude plugin marketplace add ~/Code/ulvestuen/claude-kit
   claude plugin install swarm@claude-kit
   ```

   Or, inside a Claude Code session, with the absolute path to your clone (no
   shell expands `~` there):

   ```text
   /plugin marketplace add /Users/<you>/Code/ulvestuen/claude-kit
   /plugin install swarm@claude-kit
   ```

3. Check it:

   ```sh
   claude plugin list      # swarm@claude-kit … Read from: <your clone>/plugins/swarm … enabled
   ```

4. Start a new interactive `claude` session (or run `/reload-plugins` in an
   open one), then run `/swarm help`. Use an interactive session: the swarm's
   wake-up monitor does not run under `claude -p`.

Optional: to skip the permission prompt for each coordinator tool call, add
`"mcp__plugin_swarm_swarm__*"` to `permissions.allow` in
`~/.claude/settings.json`.

### Update

The plugin runs from your clone, not from a copy. To update it, pull and start a
new session (or `/reload-plugins`):

```sh
git -C ~/Code/ulvestuen/claude-kit pull
```

Local edits in the clone take effect the same way. Do not move or delete the
clone while the plugin is installed. If you move it, uninstall and repeat
step 2 with the new path.

### Try without installing

```sh
claude --plugin-dir ~/Code/ulvestuen/claude-kit/plugins/swarm
```

This loads the plugin for that one session only.

### Uninstall

```sh
claude plugin uninstall swarm@claude-kit
claude plugin marketplace remove claude-kit
```

## Plugins

- [`plugins/swarm/`](./plugins/swarm/) – `/swarm <goal>` makes the session the coordinator of headless Claude Code, Codex, Antigravity CLI, and Pi workers on an `@mention` board with a local web UI. Workers [auto-approve tools and run without isolation](./plugins/swarm/#harnesses).

## Verification

```sh
npm ci
npm run verify   # typecheck + tests
claude plugin validate .
```
