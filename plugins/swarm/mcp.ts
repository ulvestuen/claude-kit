#!/usr/bin/env node
// The plugin's stdio MCP server (newline-delimited JSON-RPC). It hosts the running swarm for one Claude Code session and
// stops its workers when the session ends (stdin closes). Inside a swarm worker it exposes nothing: workers get their
// board tools from the per-worker swarm_board server instead, and they cannot start nested swarms. swarm_plan asks the user to
// approve the first plan through an MCP elicitation (a form dialog in Claude Code), a request this server sends to the client.

import { LineSplitter } from "./driver.ts";
import { Coordinator, INSTRUCTIONS, TOOLS, type Elicit } from "./coordinator.ts";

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

// Requests this server sends to Claude Code (elicitation dialogs), answered by responses on stdin.
let canElicit = false;
let protocol = PROTOCOLS.at(-1);
let nextRequest = 0;
const pending = new Map<string, { resolve: (result: any) => void; reject: (error: Error) => void }>();
const elicit: Elicit = (message, requestedSchema) =>
  new Promise((resolve, reject) => {
    const id = `swarm-${++nextRequest}`;
    pending.set(id, { resolve, reject });
    send({ id, method: "elicitation/create", params: { ...(protocol === "2025-11-25" ? { mode: "form" } : {}), message, requestedSchema } });
  });

function answer(rpc: any) {
  const request = pending.get(String(rpc.id));
  if (!request) return;
  pending.delete(String(rpc.id));
  if (rpc.error) request.reject(new Error(`The approval dialog failed: ${rpc.error.message ?? "unknown error"}`));
  else request.resolve(rpc.result ?? { action: "cancel" });
}

async function handle(rpc: any) {
  if (rpc?.jsonrpc === "2.0" && rpc.method === undefined && rpc.id !== undefined) return answer(rpc);
  if (rpc?.jsonrpc !== "2.0" || typeof rpc.method !== "string" || rpc.id === undefined) return;
  const respond = (result: unknown) => send({ id: rpc.id, result });
  switch (rpc.method) {
    case "initialize": {
      const requested = rpc.params?.protocolVersion;
      // Form elicitation: `elicitation: {}` (form implied) or `elicitation: { form: {} }`.
      const capability = rpc.params?.capabilities?.elicitation;
      canElicit = Boolean(capability) && (capability.form !== undefined || capability.url === undefined);
      protocol = PROTOCOLS.includes(requested) ? requested : PROTOCOLS.at(-1);
      return respond({
        protocolVersion: protocol,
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
      const result = await coordinator.call(String(rpc.params?.name ?? ""), rpc.params?.arguments ?? {}, canElicit ? { elicit } : {});
      return respond({ isError: Boolean(result.isError), content: [{ type: "text", text: result.text }] });
    }
    default:
      return send({ id: rpc.id, error: { code: -32601, message: "Method not found" } });
  }
}

let closing: Promise<void> | undefined;
const shutdown = () => {
  for (const request of pending.values()) request.reject(new Error("Claude Code closed the session."));
  pending.clear();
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
