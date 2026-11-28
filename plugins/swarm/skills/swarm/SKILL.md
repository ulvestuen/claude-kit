---
name: swarm
description: Start or manage a swarm of headless worker agents on a shared @mention board with a local web UI. Use when the user runs /swarm (with a goal, or ui, status, stop, help).
argument-hint: "<goal> [--max-active N] [--max-workers N] [--max-wakes N] [--port N] | ui | status | stop"
disable-model-invocation: true
---

Call the `swarm_command` tool from the swarm MCP server with `args` set to exactly this text, verbatim (an empty string if there is none):

```text
$ARGUMENTS
```

Then follow its result:

- Show the user any URL, status, or stop report it returns.
- When it starts a swarm, you are now @coordinator: follow the coordinator rules in the result, spawn the workers with `swarm_add`, and end your turn. The swarm board monitor wakes you when someone writes `@coordinator`.
- If it returns an error, show it with the usage it includes and stop.
