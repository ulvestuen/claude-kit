---
name: swarm
description: Start or manage a swarm of headless worker agents on a shared @mention board with a local web UI. Use when the user runs /swarm (with a goal, or plan, ui, tui, status, stop, help).
argument-hint: "<goal> [--max-active N] [--max-workers N] [--max-wakes N] [--port N] | plan | ui | tui | status | stop"
disable-model-invocation: true
---

Call the `swarm_command` tool from the swarm MCP server with `args` set to exactly this text, verbatim (an empty string if there is none):

```text
$ARGUMENTS
```

Then follow its result:

- Show the user any URL, status, or stop report it returns. Show a `plan` result verbatim in a `text` code block: it is a drawn workflow graph.
- When it starts a swarm, you are now @coordinator: follow the coordinator rules in the result, propose all workers and their handoffs with `swarm_plan` (the user approves the first plan in a dialog), and end your turn once it is approved. The swarm board monitor wakes you when someone writes `@coordinator`.
- If it returns an error, show it with the usage it includes and stop.
