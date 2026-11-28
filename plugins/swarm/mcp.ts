#!/usr/bin/env node
// The plugin's stdio MCP server (newline-delimited JSON-RPC). It hosts the running swarm for one Claude Code session and
// stops its workers when the session ends (stdin closes). Inside a swarm worker it exposes nothing: workers get their
// board tools from the per-worker swarm_board server instead, and they cannot start nested swarms.

import { LineSplitter } from "./driver.ts";
import { Coordinator, INSTRUCTIONS, TOOLS } from "./coordinator.ts";

const PROTOCOLS = ["2025-03-26", "2025-06-18", "2025-11-25"];
const worker = process.env.SWARM_ROLE === "worker";

// stdout carries JSON-RPC only.
console.log = console.error;

const coordinator = new Coordinator({
  cwd: process.env.CLAUDE_PROJECT_DIR || process.cwd(),
  dataDir: process.env.CLAUDE_PLUGIN_DATA || undefined,
  sessionId: process.env.CLAUDE_CODE_SESSION_ID || undefined,
});

const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

async function handle(rpc: any) {
  if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string" || rpc.id === undefined) return;
  const respond = (result: unknown) => send({ id: rpc.id, result });
  switch (rpc.method) {
    case "initialize": {
      const requested = rpc.params?.protocolVersion;
      return respond({
        protocolVersion: PROTOCOLS.includes(requested) ? requested : PROTOCOLS.at(-1),
        capabilities: { tools: {} },
        serverInfo: { name: "swarm", version: "1.0.0" },
        ...(worker ? {} : { instructions: INSTRUCTIONS }),
      });
    }
    case "ping":
      return respond({});
    case "tools/list":
      return respond({ tools: worker ? [] : TOOLS });
    case "tools/call": {
      if (worker) return respond({ isError: true, content: [{ type: "text", text: "Swarm tools are not available inside a swarm worker." }] });
      const result = await coordinator.call(String(rpc.params?.name ?? ""), rpc.params?.arguments ?? {});
      return respond({ isError: Boolean(result.isError), content: [{ type: "text", text: result.text }] });
    }
    default:
      return send({ id: rpc.id, error: { code: -32601, message: "Method not found" } });
  }
}

let closing: Promise<void> | undefined;
const shutdown = () => {
  closing ??= coordinator.teardown(false).then(() => undefined, () => undefined).finally(() => process.exit(0));
  return closing;
};

const splitter = new LineSplitter();
process.stdin.on("data", (chunk: Buffer) => splitter.push(chunk, (line) => {
  let rpc: any;
  try {
    rpc = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  handle(rpc).catch((error: Error) => send({ id: rpc?.id ?? null, error: { code: -32603, message: error.message } }));
}));
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
