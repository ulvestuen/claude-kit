# claude-kit

Claude Code plugins, starting with ports of [pi-kit](https://github.com/ulvestuen/pi-kit) extensions.

```text
claude-kit (plugin marketplace)
└─ plugins/swarm/   /swarm → coordinator + @mention board + local web UI
```

## Install

```text
/plugin marketplace add ulvestuen/claude-kit
/plugin install swarm@claude-kit
```

## Plugins

- [`plugins/swarm/`](./plugins/swarm/) – `/swarm <goal>` makes the session the coordinator of headless Claude Code, Codex, Antigravity CLI, and Pi workers on an `@mention` board with a local web UI. Workers [auto-approve tools and run without isolation](./plugins/swarm/#harnesses).

## Verification

```sh
npm ci
npm run verify   # typecheck + tests
claude plugin validate .
```
