#!/usr/bin/env node
// The plugin monitor ("swarm board"). Claude Code runs it for the whole session and delivers each write to stdout as an
// event that starts a turn when the session is idle. It waits for this session's swarm (a discovery file written by the
// MCP server, keyed by CLAUDE_CODE_SESSION_ID), streams the coordinator's wakes from the swarm's 127.0.0.1 server, and
// prints each one in a single write so a multi-line wake arrives as one event. It prints nothing while no swarm runs.

import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";

import { discoveryFile } from "./coordinator.ts";
import { processAlive } from "./platform.ts";

const [dataDir] = process.argv.slice(2);
const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Leave when Claude Code goes away, even if it could not signal us. POSIX reparents an orphan (ppid changes); Windows
// keeps the dead parent's PID, so also check that the parent still exists.
const parent = process.ppid;
setInterval(() => {
  if (process.ppid !== parent || process.ppid === 1 || !processAlive(parent)) process.exit(0);
}, 2_000).unref();
process.stdout.on("error", () => process.exit(0));

interface Discovery { swarmId: string; url: string; token: string; pid: number }

function discover(): Discovery | null {
  if (!dataDir || !sessionId || !/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  const file = discoveryFile(dataDir, sessionId);
  if (!existsSync(file)) return null;
  try {
    const found = JSON.parse(readFileSync(file, "utf8"));
    return processAlive(found.pid) ? found : null;
  } catch {
    return null;
  }
}

/** Stream wakes until the connection ends. node:http, not fetch: a proxy from the environment must never apply. */
function stream(found: Discovery): Promise<void> {
  return new Promise((resolve) => {
    const url = new URL("/api/coordinator/wakes", found.url);
    const req = request(url, { headers: { "x-swarm-token": found.token, accept: "text/event-stream" } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve();
      }
      res.setEncoding("utf8");
      let buffer = "";
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const lines = block.split("\n");
          if (!lines.includes("event: wake")) continue;
          const data = lines.find((line) => line.startsWith("data: "));
          if (!data) continue;
          try {
            process.stdout.write(String(JSON.parse(data.slice(6))).trimEnd() + "\n");
          } catch {
            /* a malformed event is skipped */
          }
        }
      });
      res.on("end", resolve);
      res.on("error", () => resolve());
    });
    req.on("error", () => resolve());
    req.end();
  });
}

if (process.env.SWARM_ROLE === "worker") {
  // A worker's own Claude Code must never read the coordinator's wakes.
  setInterval(() => undefined, 1 << 30);
} else {
  for (;;) {
    const found = discover();
    if (found) await stream(found);
    await sleep(1_000);
  }
}
