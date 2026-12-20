import { after, describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { LineSplitter } from "./driver.ts";
import { nativeWorker } from "./native.ts";
import { formatUnread, parseMentions, Router, validName, type AgentHandle } from "./router.ts";
import { startServer, type ServerApi } from "./server.ts";
import { Mutex, readJsonl, SwarmStore } from "./store.ts";
import { parseSwarmArgs, Swarm } from "./swarm.ts";
import { Coordinator, discoveryFile, INSTRUCTIONS, WakeOutbox, type Elicit } from "./coordinator.ts";
import { closePanes, openPanes, tuiHost, viewerCommand } from "./panes.ts";
import { briefFor, describePlan, planReviewText, planToText, spawnOrder, textToPlan, validatePlan } from "./plan.ts";
import { boardLines, clean, fit, hitTest, layoutWorkflow, padAnsi, width, workflowModel, worklogLines, wrap } from "./workflow.mjs";
import { addWorktree, excludeDir, removeWorktree, worktreeStatus } from "./worktree.ts";
import { commandLine, escapeBatchArgument, IS_WINDOWS, processAlive, reapTree, resolveCli, shimTarget, spawnCli, stopTree, TREE_SPAWN, type Cli } from "./platform.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = (p = "swarm-") => mkdtempSync(join(tmpdir(), p));
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(20);
  }
}
function gitRepo(): string {
  const dir = tmp("swarm-repo-");
  const g = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  g("config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "hi\n");
  g("add", ".");
  g("commit", "-q", "-m", "init");
  return dir;
}
const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" }).toString().trim();

/** A router member that records wakes and settles when told. */
class FakeAgent implements AgentHandle {
  wakes: string[] = [];
  stopped = false;
  async deliver(text: string) {
    this.wakes.push(text);
  }
  async stop() {
    this.stopped = true;
  }
}

function routerFixture(opts: { maxActive?: number; maxWakes?: number } = {}) {
  const store = new SwarmStore(tmp(), "s1", "goal");
  const router = new Router(store, { maxActive: opts.maxActive ?? 4, maxWakes: opts.maxWakes ?? 50 });
  const agents: Record<string, FakeAgent> = {};
  const add = async (name: string, state: "waiting" | "working" = "waiting") => {
    await store.upsertMember(name, { state });
    agents[name] = new FakeAgent();
    router.attach(name, agents[name]);
  };
  return { store, router, agents, add };
}

describe("store", () => {
  it("serializes concurrent appends into dense ids and intact lines", async () => {
    const store = new SwarmStore(tmp(), "s1", "goal");
    await Promise.all(Array.from({ length: 200 }, (_, i) => store.append({ from: `w${i % 7}`, mentions: [], kind: "message", body: `m${i} ` + "x".repeat(i * 37) })));
    const lines = readFileSync(store.boardFile, "utf8").trimEnd().split("\n");
    assert.equal(lines.length, 200);
    const parsed = lines.map((l) => JSON.parse(l));
    assert.deepEqual(parsed.map((m) => m.id), Array.from({ length: 200 }, (_, i) => i + 1));
    await store.close();
  });

  it("writes roster.json atomically and keeps every concurrent patch", async () => {
    const store = new SwarmStore(tmp(), "s1", "goal");
    await Promise.all(Array.from({ length: 50 }, (_, i) => store.upsertMember(`w${i}`, { state: i % 2 ? "working" : "waiting" })));
    const roster = JSON.parse(readFileSync(store.rosterFile, "utf8"));
    assert.equal(roster.members.length, 50);
    assert.equal(roster.goal, "goal");
    assert.ok(!existsSync(`${store.rosterFile}.${process.pid}.tmp`));
    await store.close();
  });

  it("refuses a second open of the same swarm and skips a torn last line", async () => {
    const root = tmp();
    const store = new SwarmStore(root, "s1", "goal");
    assert.throws(() => new SwarmStore(root, "s1", "goal"), /already open/);
    await store.append({ from: "a", mentions: [], kind: "message", body: "ok" });
    writeFileSync(store.boardFile, readFileSync(store.boardFile, "utf8") + '{"id":2,"ts');
    assert.equal(readJsonl(store.boardFile).length, 1);
    await store.close();
    assert.doesNotThrow(() => new SwarmStore(root, "s1", "goal"));
  });

  it("Mutex keeps running after a failed section", async () => {
    const m = new Mutex();
    const order: number[] = [];
    await assert.rejects(m.run(() => Promise.reject(new Error("x"))));
    await m.run(() => order.push(1));
    assert.deepEqual(order, [1]);
  });
});

describe("mentions", () => {
  const known = ["builder", "verifier", "docs-writer"];
  it("finds known @names, @all, @human, @coordinator in order, deduped and lowercased", () => {
    assert.deepEqual(parseMentions("@Builder done, @verifier please check. cc @builder @all", known), ["builder", "verifier", "all"]);
    assert.deepEqual(parseMentions("@coordinator @human: @docs-writer.", known), ["coordinator", "human", "docs-writer"]);
  });
  it("ignores unknown names, emails, paths, and code", () => {
    assert.deepEqual(parseMentions("mail a@builder.io, see src/@verifier, `@builder` and\n```\n@verifier\n```\n@nobody", known), []);
  });
  it("validates worker names", () => {
    assert.ok(validName("builder-2"));
    for (const bad of ["coordinator", "human", "all", "system", "Builder", "2x", "a b", "x-", ""]) assert.equal(validName(bad), false, bad);
  });
  it("formats unread messages, keeping the newest within budget", () => {
    const msgs = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, ts: "t", from: "a", mentions: ["b"], kind: "message" as const, body: "y".repeat(100) }));
    const out = formatUnread("b", msgs, 300);
    assert.match(out, /#1–#5/);
    assert.match(out, /3 older unread message\(s\) omitted/);
    assert.match(out, /--- #5/);
    assert.doesNotMatch(out, /--- #2 /);
  });
});

describe("router", () => {
  it("wakes a mentioned waiting member with every unread message, then marks it working", async () => {
    const { store, router, agents, add } = routerFixture();
    await add("builder");
    await router.post("human", "background, no mention");
    await router.post("coordinator", "@builder build it", "brief");
    assert.equal(agents.builder.wakes.length, 1);
    assert.match(agents.builder.wakes[0], /background, no mention/);
    assert.match(agents.builder.wakes[0], /@builder build it/);
    assert.equal(store.member("builder")!.state, "working");
    assert.equal(store.member("builder")!.lastSeenMessageId, 2);
  });

  it("queues mentions of a working member and delivers them after it settles, never mid-run", async () => {
    const { store, router, agents, add } = routerFixture();
    await add("builder");
    await router.post("coordinator", "@builder go");
    await router.post("verifier", "@builder question one");
    await router.post("human", "@builder question two");
    assert.equal(agents.builder.wakes.length, 1, "no delivery while working");
    await router.settled("builder");
    assert.equal(agents.builder.wakes.length, 2);
    assert.match(agents.builder.wakes[1], /question one[\s\S]*question two/);
    assert.doesNotMatch(agents.builder.wakes[1], /@builder go/);
    assert.equal(store.member("builder")!.state, "working");
    await router.settled("builder");
    assert.equal(store.member("builder")!.state, "waiting");
  });

  it("ignores self-mentions and killed members; @all wakes everyone else", async () => {
    const { store, router, agents, add } = routerFixture();
    await add("a");
    await add("b");
    await add("c");
    await router.post("a", "@a note to self");
    assert.equal(agents.a.wakes.length, 0);
    await router.kill("c");
    assert.ok(agents.c.stopped);
    await router.post("a", "@all status?");
    assert.equal(agents.a.wakes.length, 0);
    assert.equal(agents.b.wakes.length, 1);
    assert.equal(agents.c.wakes.length, 0);
    assert.equal(store.member("c")!.state, "killed");
  });

  it("caps active workers and drains the FIFO queue as slots free up", async () => {
    const { store, router, agents, add } = routerFixture({ maxActive: 2 });
    for (const n of ["w1", "w2", "w3", "w4"]) await add(n);
    await router.post("coordinator", "@w1 @w2 @w3 @w4 go");
    assert.deepEqual(["w1", "w2", "w3", "w4"].map((n) => agents[n].wakes.length), [1, 1, 0, 0]);
    assert.deepEqual(router.queued(), ["w3", "w4"]);
    await router.settled("w2");
    assert.deepEqual(["w3", "w4"].map((n) => agents[n].wakes.length), [1, 0]);
    assert.equal(store.member("w2")!.state, "waiting");
    await router.settled("w1");
    assert.equal(agents.w4.wakes.length, 1);
    assert.deepEqual(router.queued(), []);
  });

  it("does not count the coordinator against the cap", async () => {
    const { router, agents, add } = routerFixture({ maxActive: 1 });
    await add("coordinator");
    await add("w1");
    await router.post("human", "@w1 @coordinator hi");
    assert.equal(agents.w1.wakes.length, 1);
    assert.equal(agents.coordinator.wakes.length, 1);
  });

  it("wakes a stopped member and reports unexpected exits to the coordinator", async () => {
    const { store, router, agents, add } = routerFixture();
    await add("coordinator");
    await add("w1");
    await router.post("coordinator", "@w1 go");
    await router.exited("w1", "exit 1");
    assert.equal(store.member("w1")!.state, "stopped");
    await tick();
    assert.match(agents.coordinator.wakes.at(-1)!, /@w1 stopped unexpectedly: exit 1/);
    await router.post("human", "@w1 try again");
    assert.equal(agents.w1.wakes.length, 2);
    assert.equal(store.member("w1")!.state, "working");
  });

  it("stops waking a member past its wake limit and tells the coordinator once", async () => {
    const { router, agents, add } = routerFixture({ maxWakes: 2 });
    await add("coordinator");
    await add("w1");
    for (let i = 0; i < 4; i++) {
      await router.post("human", `@w1 ping ${i}`);
      await router.settled("w1");
    }
    assert.equal(agents.w1.wakes.length, 2);
    await tick();
    assert.equal(agents.coordinator.wakes.filter((t) => /wake limit/.test(t)).length, 1);
  });
});

describe("driver framing", () => {
  it("splits only on LF, keeps U+2028/U+2029 inside records, handles CRLF and split chunks", () => {
    const lines: string[] = [];
    const s = new LineSplitter();
    const rec = JSON.stringify({ text: "a\u2028b\u2029c" });
    const bytes = Buffer.from(`${rec}\r\n{"x":1}\n{"y":`);
    s.push(bytes.subarray(0, 5), (l) => lines.push(l));
    s.push(bytes.subarray(5), (l) => lines.push(l));
    s.push(Buffer.from("2}\n"), (l) => lines.push(l));
    assert.deepEqual(lines.map((l) => JSON.parse(l)), [{ text: "a\u2028b\u2029c" }, { x: 1 }, { y: 2 }]);
  });
  it("reassembles a UTF-8 character split across chunks", () => {
    const lines: string[] = [];
    const s = new LineSplitter();
    const b = Buffer.from('{"t":"æøå"}\n');
    s.push(b.subarray(0, 8), (l) => lines.push(l));
    s.push(b.subarray(8), (l) => lines.push(l));
    assert.deepEqual(JSON.parse(lines[0]), { t: "æøå" });
  });
});

describe("parseSwarmArgs", () => {
  it("parses subcommands, goals, flags, and env defaults", () => {
    assert.deepEqual(parseSwarmArgs("stop", {}), { action: "stop" });
    assert.deepEqual(parseSwarmArgs("", {}), { action: "help" });
    assert.deepEqual(parseSwarmArgs("fix the build --max-active 2 --port=8787", {}), { action: "start", goal: "fix the build", limits: { maxActive: 2 }, port: 8787 });
    assert.deepEqual(parseSwarmArgs("go", { SWARM_MAX_WORKERS: "3", SWARM_MAX_ACTIVE: "1" }), { action: "start", goal: "go", limits: { maxActive: 1, maxWorkers: 3 }, port: undefined });
    assert.throws(() => parseSwarmArgs("go --max-active 0", {}), /Invalid maxActive/);
    assert.throws(() => parseSwarmArgs("--max-active 2", {}), /goal/);
  });
});

describe("worktree", () => {
  it("adds, reports, refuses unmerged removal, and removes after merge", async () => {
    const root = gitRepo();
    await excludeDir(root, ".swarm/");
    await excludeDir(root, ".swarm/");
    assert.equal(readFileSync(join(root, ".git/info/exclude"), "utf8").split("\n").filter((l) => l === ".swarm/").length, 1);
    const path = join(root, ".swarm/s/worktrees/b");
    await addWorktree(root, path, "swarm/s/b", "main");
    assert.equal(g(root, "status", "--porcelain"), "", ".swarm/ is excluded");
    assert.ok((await worktreeStatus(root, path, "swarm/s/b", "main")).clean);
    writeFileSync(join(path, "new.txt"), "x\n");
    let s = await worktreeStatus(root, path, "swarm/s/b", "main");
    assert.deepEqual([s.dirty.length, s.clean], [1, false]);
    g(path, "add", ".");
    g(path, "commit", "-q", "-m", "work");
    s = await worktreeStatus(root, path, "swarm/s/b", "main");
    assert.deepEqual([s.dirty.length, s.unmergedCommits], [0, 1]);
    const refused = await removeWorktree(root, path, "swarm/s/b", "main");
    assert.equal(refused.removed, false);
    assert.ok(existsSync(path));
    g(root, "merge", "-q", "--no-edit", "swarm/s/b");
    const done = await removeWorktree(root, path, "swarm/s/b", "main");
    assert.equal(done.removed, true);
    assert.ok(!existsSync(path));
    assert.equal(g(root, "branch", "--list", "swarm/s/b"), "");
  });
});

describe("platform", () => {
  const NPM_SHIM = [
    "@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0", "",
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ") ELSE (", '  SET "_prog=node"', "  SET PATHEXT=%PATHEXT:;.JS;=;%", ")", "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@acme\\cli\\bin\\cli.js" %*',
  ].join("\r\n");
  const PNPM_SHIM = '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe"  "%~dp0\\..\\pnpm\\global\\cli\\index.js" %*\r\n) ELSE (\r\n  node  "%~dp0\\..\\pnpm\\global\\cli\\index.js" %*\r\n)\r\n';
  function virtual(files: Record<string, string>, env: NodeJS.ProcessEnv = { Path: "C:\\bin;C:\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS" }) {
    const lower = new Map(Object.entries(files).map(([k, v]) => [k.toLowerCase(), v]));
    return (value: string, cwd = "C:\\work") => resolveCli(value, { cwd, env, platform: "win32", node: "C:\\node\\node.exe",
      isFile: (f) => lower.has(f.toLowerCase()), readFile: (f) => lower.get(f.toLowerCase()) ?? "" });
  }

  it("finds Windows CLIs on Path with PATHEXT, runs npm and pnpm shims with node, and never the sh shim", () => {
    const resolve = virtual({
      "C:\\npm\\claude": "#!/bin/sh", "C:\\npm\\claude.cmd": NPM_SHIM, "C:\\npm\\node_modules\\@acme\\cli\\bin\\cli.js": "",
      "C:\\bin\\codex.exe": "", "C:\\npm\\codex.cmd": NPM_SHIM,
      "C:\\npm\\pi.cmd": PNPM_SHIM, "C:\\pnpm\\global\\cli\\index.js": "",
      "C:\\npm\\wrapped.bat": "@call other.exe %*",
    });
    assert.deepEqual(resolve("claude"), { command: "C:\\node\\node.exe", args: ["C:\\npm\\node_modules\\@acme\\cli\\bin\\cli.js"] });
    assert.deepEqual(resolve("codex"), { command: "C:\\bin\\codex.exe", args: [] }, "PATH order wins");
    assert.deepEqual(resolve("pi"), { command: "C:\\node\\node.exe", args: ["C:\\pnpm\\global\\cli\\index.js"] });
    assert.deepEqual(resolve("wrapped"), { command: "C:\\npm\\wrapped.bat", args: [], batch: true });
    assert.deepEqual(resolve("agy"), { command: "agy", args: [] }, "not found: ENOENT at spawn");
    assert.deepEqual(resolve(".\\tools\\fake.mjs"), { command: "C:\\node\\node.exe", args: ["C:\\work\\tools\\fake.mjs"] });
    assert.deepEqual(resolve("D:/tools/agy"), { command: "D:/tools/agy", args: [] });
  });

  it("prefers a node.exe next to the shim, and an exe shim target", () => {
    const resolve = virtual({ "C:\\npm\\claude.cmd": NPM_SHIM, "C:\\npm\\node.exe": "", "C:\\npm\\node_modules\\@acme\\cli\\bin\\cli.js": "",
      "C:\\npm\\native.cmd": '@"%~dp0\\..\\tools\\native.exe"   %*', "C:\\tools\\native.exe": "" });
    assert.deepEqual(resolve("claude"), { command: "C:\\npm\\node.exe", args: ["C:\\npm\\node_modules\\@acme\\cli\\bin\\cli.js"] });
    assert.deepEqual(resolve("native"), { command: "C:\\tools\\native.exe", args: [] });
    assert.equal(shimTarget(NPM_SHIM, "C:\\npm\\claude.cmd"), "C:\\npm\\node_modules\\@acme\\cli\\bin\\cli.js");
  });

  it("leaves POSIX names to PATH and runs .js overrides with node", () => {
    assert.deepEqual(resolveCli("claude", { cwd: "/w", platform: "linux" }), { command: "claude", args: [] });
    assert.deepEqual(resolveCli("bin/fake.mjs", { cwd: "/w", platform: "darwin", node: "/n/node" }), { command: "/n/node", args: ["/w/bin/fake.mjs"] });
  });

  it("escapes batch-file arguments for cmd.exe and refuses multi-line ones", () => {
    const run = commandLine({ command: "C:\\npm\\x.cmd", args: [], batch: true }, ["a&b", '{"k":"v w"}'], { ComSpec: "C:\\Windows\\system32\\cmd.exe" });
    assert.equal(run.file, "C:\\Windows\\system32\\cmd.exe");
    assert.equal(run.verbatim, true);
    assert.deepEqual(run.args.slice(0, 3), ["/d", "/s", "/c"]);
    assert.ok(!/[^^]&/.test(run.args[3]), "every & is escaped");
    assert.throws(() => escapeBatchArgument("two\nlines"), /multi-line/);
    assert.deepEqual(commandLine({ command: "node", args: ["x.js"] }, ["a b"]), { file: "node", args: ["x.js", "a b"], verbatim: false });
  });

  // Real Windows behaviour: npm shims, cmd.exe escaping, and process-tree cleanup.
  describe("on Windows", { skip: !IS_WINDOWS }, () => {
    const ARGS = ['{"mcpServers":{"swarm_board":{"type":"http","headers":{"x-swarm-token":"${SWARM_TOKEN}"}}}}', 'shell_environment_policy.exclude=["SWARM_TOKEN"]',
      "a&b|c<d>e^f", "%PATH%", "!PATH!", "trailing\\", 'back\\"slash', "", "with space", "(paren) semi;colon,comma *?", "100%"];
    function bin() {
      const dir = tmp("swarm-bin-");
      const pkg = join(dir, "node_modules", "fakecli");
      execFileSync(process.execPath, ["-e", `require("fs").mkdirSync(${JSON.stringify(pkg)}, { recursive: true })`]);
      writeFileSync(join(pkg, "argv.mjs"), "process.stdout.write(JSON.stringify(process.argv.slice(2)));\n");
      writeFileSync(join(dir, "fakecli.cmd"), NPM_SHIM.replace("@acme\\cli\\bin\\cli.js", "fakecli\\argv.mjs"));
      writeFileSync(join(dir, "plain.cmd"), `@"${process.execPath}" "${join(pkg, "argv.mjs")}" %*\r\n`);
      return dir;
    }
    const run = (cli: Cli, args: string[]) => new Promise<string[]>((resolve, reject) => {
      const child = spawnCli(cli, args, { stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      child.stdout!.on("data", (c) => (out += c));
      child.once("error", reject);
      child.once("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`exit ${code}: ${out}`))));
    });

    it("runs an npm .cmd shim found on PATH as node <script>, with multi-line and JSON arguments intact", async () => {
      const dir = bin();
      const cli = resolveCli("fakecli", { cwd: tmpdir(), env: { ...process.env, PATH: `${dir};${process.env.PATH}` } });
      assert.equal(cli.batch, undefined);
      assert.deepEqual(cli.args, [join(dir, "node_modules", "fakecli", "argv.mjs")]);
      const args = [...ARGS, "line one\nline two"];
      assert.deepEqual(await run(cli, args), args);
    });

    it("passes arguments through cmd.exe to batch files unchanged", async () => {
      const dir = bin();
      assert.deepEqual(resolveCli(join(dir, "plain"), { cwd: tmpdir() }).batch, true);
      assert.deepEqual(await run({ command: join(dir, "plain.cmd"), args: [], batch: true }, ARGS), ARGS);
      assert.deepEqual(await run({ command: join(dir, "fakecli.cmd"), args: [], batch: true }, ARGS), ARGS);
    });

    it("stops a running process tree, and reaps helpers left behind by a process that exited", async () => {
      const parent = spawn(process.execPath, ["-e", `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); console.log(c.pid); setInterval(() => {}, 1000);`], { ...TREE_SPAWN, stdio: ["ignore", "pipe", "inherit"] });
      const helper = await new Promise<number>((resolve) => parent.stdout!.once("data", (c) => resolve(Number(String(c).trim()))));
      await stopTree(parent.pid, "SIGTERM");
      await until(() => !processAlive(parent.pid!) && !processAlive(helper), "tree stopped", 5_000);

      const startedAt = Date.now();
      // Detached: Node kills its other children when it exits (libuv job object), so only a detached helper is left behind.
      const short = spawn(process.execPath, ["-e", `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", detached: true }); c.unref(); console.log(c.pid);`], { ...TREE_SPAWN, stdio: ["ignore", "pipe", "inherit"] });
      let out = "";
      short.stdout!.on("data", (c) => (out += c));
      await new Promise((resolve) => short.once("close", resolve));
      const orphan = Number(out.trim());
      assert.ok(processAlive(orphan));
      await reapTree(short.pid, startedAt);
      await until(() => !processAlive(orphan), "orphan reaped", 5_000);
    });
  });
});

function http(port: number, path: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: init.method ?? "GET", headers: init.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode!, body }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

describe("server", () => {
  const listeners = new Set<(t: string, d: unknown) => void>();
  const posts: string[] = [];
  const api: ServerApi = {
    html: () => "<!doctype html><title>ui</title>",
    state: () => ({ id: "s", board: [] }),
    transcript: (name) => (name === "builder" ? [{ type: "agent_settled" }] : null),
    humanPost: async (body) => {
      posts.push(body);
      const m = { id: posts.length, ts: "t", from: "human", mentions: [], kind: "message" as const, body };
      for (const l of listeners) l("board", m);
      return m;
    },
    workerName: (token) => (token === "wtok" ? "builder" : null),
    workerPost: async (name, body, kind) => ({ id: 99, ts: "t", from: name, mentions: [], kind, body }),
    workerRead: async () => ({ messages: [], members: [] }),
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
  let server: Awaited<ReturnType<typeof startServer>>;
  after(() => server?.close());

  it("binds 127.0.0.1 and enforces Host, token, and Origin", async () => {
    server = await startServer(api, { token: "tok" });
    const host = { host: `127.0.0.1:${server.port}` };
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=tok$/);
    assert.equal((await http(server.port, "/api/state", { headers: host })).status, 401);
    assert.equal((await http(server.port, "/api/state?t=tok", { headers: { host: "evil.example:80" } })).status, 421);
    assert.equal((await http(server.port, "/api/state?t=tok", { headers: host })).status, 200);
    assert.equal((await http(server.port, "/?t=tok", { headers: host })).status, 200);
    const cross = await http(server.port, "/api/board?t=tok", { method: "POST", headers: { ...host, origin: "https://evil.example", "content-type": "application/json" }, body: '{"body":"x"}' });
    assert.equal(cross.status, 403);
    assert.equal(posts.length, 0);
    const ok = await http(server.port, "/api/board", { method: "POST", headers: { ...host, origin: `http://127.0.0.1:${server.port}`, "x-swarm-token": "tok" }, body: '{"body":"hello @builder"}' });
    assert.equal(ok.status, 200);
    assert.deepEqual(posts, ["hello @builder"]);
    assert.equal((await http(server.port, "/api/board?t=tok", { method: "POST", headers: host, body: "{" })).status, 400);
    assert.equal((await http(server.port, "/api/workers/builder/transcript?t=tok", { headers: host })).status, 200);
    assert.equal((await http(server.port, "/api/workers/nobody/transcript?t=tok", { headers: host })).status, 404);
  });

  it("authenticates workers by their own token and never accepts the UI token there", async () => {
    const host = { host: `127.0.0.1:${server.port}` };
    assert.equal((await http(server.port, "/api/worker/board", { method: "POST", headers: { ...host, "x-swarm-token": "tok" }, body: '{"body":"x"}' })).status, 401);
    const r = await http(server.port, "/api/worker/board", { method: "POST", headers: { ...host, "x-swarm-token": "wtok" }, body: '{"body":"x","kind":"result"}' });
    assert.equal(JSON.parse(r.body).from, "builder");
    const mcp = { method: "POST", headers: { ...host, "x-swarm-token": "tok" }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' };
    assert.equal((await http(server.port, "/api/worker/mcp", mcp)).status, 401, "UI token cannot use worker MCP");
    assert.equal((await http(server.port, "/api/worker/mcp?t=wtok", { ...mcp, headers: host })).status, 401, "worker tokens are header-only");
    assert.equal((await http(server.port, "/api/state", { headers: { ...host, "x-swarm-token": "wtok" } })).status, 401, "worker cannot see UI state or transcripts");
  });

  it("streams a snapshot then live events over SSE", async () => {
    const events: string[] = [];
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port: server.port, path: "/api/events?t=tok", headers: { host: `127.0.0.1:${server.port}` } }, (res) => {
        assert.match(String(res.headers["content-type"]), /text\/event-stream/);
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          events.push(...[...chunk.matchAll(/^event: (\w+)$/gm)].map((m) => m[1]));
          if (events.includes("snapshot") && !events.includes("board")) void api.humanPost("live");
          if (events.includes("board")) {
            req.destroy();
            resolve();
          }
        });
      });
      req.on("error", (e: any) => (e.code === "ECONNRESET" ? resolve() : reject(e)));
      req.end();
    });
    assert.deepEqual(events.slice(0, 2), ["snapshot", "board"]);
  });
});

describe("native swarm", () => {
  async function setup(t: import("node:test").TestContext, extra: NodeJS.ProcessEnv = {}) {
    const cwd = gitRepo();
    const log = join(cwd, ".git", "native.log");
    const script = join(cwd, ".git", "rules.json");
    const fixtureEnv = { SWARM_CLAUDE_BIN: join(HERE, "fake-native.mjs"),
      SWARM_CODEX_BIN: join(HERE, "fake-native.mjs"), SWARM_AGY_BIN: join(HERE, "fake-agy.mjs"),
      FAKE_NATIVE_LOG: log, FAKE_NATIVE_SCRIPT: script, FAKE_AGY_LOG: log, ...extra };
    const previous = new Map(Object.keys(fixtureEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, fixtureEnv);
    t.after(() => { for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value; });
    writeFileSync(script, JSON.stringify({ claude: [{ when: "inspect first", post: "@codex verify the README" }] }));
    const swarm = await Swarm.start({ goal: "Verify the parser", cwd, pi: { command: process.execPath, args: [join(HERE, "fake-pi.mjs")] }, coordinator: new FakeAgent() });
    t.after(async () => { await swarm.stop(); rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }); });
    return { swarm, entries: () => readJsonl<any>(log) };
  }

  it("launches Claude and Codex from Swarm and routes a handoff to the exact Codex session", async (t) => {
    const { swarm, entries } = await setup(t);
    const { member: checker } = await swarm.add({ name: "codex", harness: "codex", workspace: "worktree", brief: "Wait for the reviewer", model: "gpt-5.4", effort: "high" });
    await until(() => swarm.store.member("codex")?.state === "waiting", "Codex first turn");
    const { member: reviewer } = await swarm.add({ name: "claude", harness: "claude", workspace: "worktree", brief: "inspect first", model: "claude-sonnet-4-6", effort: "high" });
    await until(() => swarm.store.member("codex")?.wakes === 2 && swarm.store.member("codex")?.state === "waiting", "Codex handoff turn");
    const launches = entries().filter((e) => e.event === "launch");
    const [codexFirst, codexSecond] = launches.filter((e) => e.harness === "codex");
    const claude = launches.find((e) => e.harness === "claude");
    assert.equal(claude.cwd, reviewer.cwd);
    assert.ok(claude.args.includes("--dangerously-skip-permissions"));
    assert.ok(!claude.args.includes("--restricted") && !claude.args.includes("--tools"));
    assert.equal(codexFirst.cwd, checker.cwd);
    assert.equal(codexFirst.resume, null);
    assert.equal(codexSecond.resume, codexFirst.session);
    assert.notEqual(codexSecond.resume, claude.session);
    assert.match(codexSecond.prompt, /@codex verify the README/);
    assert.ok([codexFirst, codexSecond].every((e) => e.args.includes("--dangerously-bypass-approvals-and-sandbox") && !e.args.includes("--sandbox")));
    assert.match(codexSecond.args.join(" "), /--model gpt-5\.4 resume/);
    assert.ok(launches.every((e) => !e.hasTokenInInput && !e.args.some((a: string) => /--last|--continue/.test(a))));
  });

  it("passes explicit Codex effort for GPT-6.1 Terra and GPT-6.2 Sol", async (t) => {
    const { swarm, entries } = await setup(t);
    const codex = { harness: "codex", brief: "Check the README" } as const;
    for (const [name, model, effort] of [["terra", "gpt-6.1-terra", "low"], ["sol", "gpt-6.2-sol", "xhigh"]]) {
      await swarm.add({ ...codex, name, model, effort });
      await until(() => swarm.store.member(name)?.state === "waiting", `${model} first turn`);
      const args: string[] = entries().find((e) => e.event === "launch" && e.name === name)?.args ?? [];
      assert.ok(args.some((arg, i) => arg === "--model" && args[i + 1] === model), `Codex received model ${model}`);
      assert.ok(args.some((arg, i) => arg === "-c" && args[i + 1] === `model_reasoning_effort="${effort}"`), `Codex received effort ${effort}`);
    }
    await assert.rejects(swarm.add({ ...codex, name: "bad-level", model: "gpt-6.2-sol", effort: "max" }), /cannot use codex effort max/);
    await assert.rejects(swarm.add({ ...codex, name: "bad-model", model: "gpt-6.1-terra-healthcare", effort: "low" }), /cannot use codex effort low/);
  });

  it("auto-approves ACP requests without dashboard input and stops a busy native process", async (t) => {
    const { swarm, entries } = await setup(t);
    const { member } = await swarm.add({ name: "agy", harness: "agy", workspace: "worktree", brief: "Check the README", model: "gemini-test", effort: "high" });
    await until(() => swarm.store.member("agy")?.state === "waiting", "first auto-approved ACP turn");
    await swarm.post("human", "@agy check again with only permanent choice");
    await until(() => swarm.store.member("agy")?.wakes === 2 && swarm.store.member("agy")?.state === "waiting", "second auto-approved ACP turn");
    assert.deepEqual(swarm.store.messages().filter((m) => m.from === "agy").map((m) => m.body), ["Read approved once", "Read approved always"]);
    assert.deepEqual(entries().filter((e) => e.method === "decision").map((e) => e.outcome.optionId), ["single", "persistent"]);
    const [opened, resumed] = entries().filter((e) => ["session/new", "session/resume"].includes(e.method));
    assert.equal(resumed.id, "session-7ad6");
    assert.equal(opened.requestedCwd, member.cwd);
    assert.equal(resumed.cwd, member.cwd);
    assert.ok([opened, resumed].every((e) => e.args.includes("--dangerously-skip-permissions") && e.args.includes("--sandbox=false")));
    assert.equal(opened.tokenInEnv, false);
    const prompts = entries().filter((e) => e.method === "session/prompt");
    assert.match(prompts[0].text, /<swarm-worker>/);
    assert.doesNotMatch(prompts[1].text, /<swarm-worker>/);
    assert.ok(prompts.every((e) => e.model === "gemini-test" && e.effort === "high"));
    await swarm.post("human", "@agy hold after approval");
    await until(() => entries().filter((e) => e.method === "decision").length === 3, "third ACP turn approved");
    await swarm.kill("agy");
    assert.throws(() => process.kill(entries().filter((e) => e.method === "session/resume").at(-1).pid, 0), { code: "ESRCH" });
  });

  it("rejects unavailable ACP models before prompting and does not replay a failed resume", async (t) => {
    const { swarm, entries } = await setup(t, { FAKE_AGY_LOST: "1" });
    await swarm.add({ name: "wrong", harness: "agy", brief: "Should not run", model: "not-a-model" });
    await until(() => swarm.store.member("wrong")?.state === "failed", "model selection failure");
    assert.equal(swarm.store.member("wrong")?.failure, "unsupported-cli");
    assert.equal(entries().filter((e) => e.method === "session/prompt").length, 0);
    await swarm.add({ name: "agy", harness: "agy", brief: "Check the README" });
    await until(() => swarm.store.member("agy")?.state === "waiting", "ACP first turn");
    await swarm.post("human", "@agy check again");
    await until(() => swarm.store.member("agy")?.state === "failed", "lost ACP session");
    assert.equal(swarm.store.member("agy")?.failure, "lost-session");
    assert.deepEqual(entries().map((e) => e.method), ["session/new", "session/new", "session/prompt", "decision", "session/resume"]);
  });
});

describe("native transport (fixture CLI only)", () => {
  async function fixture(t: import("node:test").TestContext, rules: object[], timeoutMs?: number) {
    const cwd = tmp();
    const script = join(cwd, "rules.json");
    const log = join(cwd, "native.log");
    writeFileSync(script, JSON.stringify({ builder: rules }));
    let authorized = true;
    const records: any[] = [];
    const posts: { from: string; body: string }[] = [];
    const server = await startServer({
      html: () => "", state: () => ({}), transcript: () => null, subscribe: () => () => {},
      humanPost: async () => { throw new Error("Not part of this fixture"); },
      workerName: (token) => authorized && token === "fixture-worker-token" ? "builder" : null,
      workerRead: async () => ({ messages: posts }),
      workerPost: async (name, body, kind) => {
        posts.push({ from: name, body });
        return { id: posts.length, ts: "t", from: name, mentions: [], kind, body };
      },
    }, { token: "fixture-ui-token" });
    // Exercise the retained transport against the fixture executable, never the real native CLI.
    const worker = nativeWorker({ harness: "claude", cli: { command: process.execPath, args: [join(HERE, "fake-native.mjs")] }, cwd,
      model: "claude-sonnet-4-6", effort: "high", timeoutMs, rules: "You are the builder.",
      env: { ...process.env, SWARM_NAME: "builder", SWARM_TOKEN: "fixture-worker-token", FAKE_NATIVE_SCRIPT: script, FAKE_NATIVE_LOG: log },
      boardUrl: `http://127.0.0.1:${server.port}/api/worker/mcp`, onRecord: (r) => records.push(r), revokeBoard: () => { authorized = false; } });
    t.after(async () => { await worker.stop(); await server.close(); rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }); });
    return { worker, cwd, records, posts, log: () => readJsonl<any>(log) };
  }

  it("posts through authenticated MCP and resumes the exact session without replay", async (t) => {
    const { worker, cwd, posts, log } = await fixture(t, [{ when: "start", post: "@reviewer inspect the parser" }, { when: "recheck", read: true }, { when: "lost", fail: "lost-session" }]);
    assert.deepEqual(await worker.deliver("start"), { type: "completed", text: "builder finished café\u2028✓" });
    assert.equal((await worker.deliver("recheck")).type, "completed");
    assert.match(JSON.stringify(await worker.deliver("lost")), /lost-session/);
    const launches = log().filter((e) => e.event === "launch");
    const [first, recheck] = launches;
    assert.equal(first.cwd, realpathSync(cwd));
    assert.deepEqual(launches.map((e) => e.resume), [null, first.session, first.session]);
    assert.equal(recheck.prompt, "recheck");
    assert.match(first.args.join(" "), /--output-format stream-json.*--model claude-sonnet-4-6 --effort high/);
    assert.ok(launches.every((e) => !e.hasTokenInInput && !e.args.some((a: string) => /--last|--continue/.test(a))));
    assert.deepEqual(posts, [{ from: "builder", body: "@reviewer inspect the parser" }]);
    assert.deepEqual(log().find((e) => e.event === "read").messages, posts);
  });

  for (const [error, failure] of [["auth", "auth"], ["permission", "permission"], ["malformed", "protocol"], ["wrong-session", "lost-session"]]) {
    it(`reports ${error} without retrying`, async (t) => {
      const { worker, log } = await fixture(t, [{ when: "trigger", fail: error }]);
      if (error === "wrong-session") assert.equal((await worker.deliver("start")).type, "completed");
      const result = await worker.deliver("trigger");
      assert.equal(result.type === "failed" && result.failure, failure);
      assert.equal(log().filter((e) => e.event === "launch").length, error === "wrong-session" ? 2 : 1);
    });
  }

  it("cancels the turn and its helper, revoking board access before signalling", async (t) => {
    const { worker, log, records, posts } = await fixture(t, [{ when: "hold", linger: true, helper: true }]);
    const turn = worker.deliver("hold");
    await until(() => log().some((e) => e.event === "ready-to-cancel"), "fixture ready to cancel");
    await worker.stop();
    assert.deepEqual(await turn, { type: "cancelled" });
    assert.equal(log().find((e) => e.event === "late")?.status, IS_WINDOWS ? undefined : 401);
    const helperPid = log().find((e) => e.event === "ready-to-cancel").helperPid;
    assert.ok(helperPid);
    assert.throws(() => process.kill(helperPid, 0), { code: "ESRCH" });
    assert.ok(!JSON.stringify(records).includes("late transcript"));
    assert.deepEqual(posts, []);
  });

  it("times out a hung fixture turn", async (t) => {
    const { worker, log } = await fixture(t, [{ when: "hold", linger: true }], 1_000);
    assert.match(JSON.stringify(await worker.deliver("hold")), /"failure":"timeout"/);
    assert.equal(log().find((e) => e.event === "late")?.status, IS_WINDOWS ? undefined : 401);
  });

  it("stops helpers a finished CLI left running", async (t) => {
    const { worker, log } = await fixture(t, [{ when: "spawn", orphan: true }]);
    assert.equal((await worker.deliver("spawn a helper")).type, "completed");
    const helperPid = log().find((e) => e.event === "orphan")?.helperPid;
    assert.ok(helperPid);
    await until(() => !processAlive(helperPid), "orphaned helper stopped", 5_000);
  });
});

describe("swarm end to end (fake pi workers, temp git repo)", () => {
  it("briefs, peer-to-peer handoff, coordinator wake, kill with worktree cleanup, and stop report", async () => {
    const root = gitRepo();
    const scriptFile = join(tmp(), "script.json");
    const logFile = join(tmp(), "pi.log");
    writeFileSync(
      scriptFile,
      JSON.stringify({
        builder: [{ when: "@builder implement", post: "@verifier ready for review on my branch", kind: "result" }],
        verifier: [
          { when: "@verifier ready", post: "@coordinator verified the builder's work", kind: "result" },
          { when: "@verifier check", delayMs: 10 },
        ],
      }),
    );
    process.env.FAKE_PI_SCRIPT = scriptFile;
    process.env.FAKE_PI_LOG = logFile;
    const coordinator = new FakeAgent();
    const swarm = await Swarm.start({ goal: "ship the feature", cwd: root, pi: { command: process.execPath, args: [join(HERE, "fake-pi.mjs")] }, coordinator, coordinatorModel: "anthropic/claude-opus-5-5:high", maxActive: 2,
      validatePiEffort(model, effort) { assert.deepEqual([model, effort], ["fixture/review-model", "low"]); } });
    try {
      assert.match(swarm.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=/);
      assert.ok(existsSync(join(swarm.store.dir, "roster.json")));
      // The /swarm turn itself is the coordinator's first run; it settles after spawning workers.
      const builder = await swarm.add({ name: "builder", brief: "implement the parser", workspace: "worktree", harness: "pi" });
      assert.equal(builder.member.branch, `swarm/${swarm.id}/builder`);
      assert.equal(builder.brief.kind, "brief");
      await swarm.add({ name: "verifier", brief: "wait until @builder hands over, then check", harness: "pi", model: "fixture/review-model", effort: "low" });
      await swarm.router.settled("coordinator");

      await until(() => coordinator.wakes.some((w) => w.includes("verified the builder's work")), "verifier → coordinator");
      await until(() => swarm.liveMembers().every((m) => m.state === "waiting"), "all workers waiting");

      const log = readJsonl<any>(logFile);
      const start = (n: string) => log.find((e) => e.event === "start" && e.name === n);
      assert.equal(start("builder").cwd, join(swarm.store.dir, "worktrees", "builder"));
      assert.ok(start("builder").argv.includes("--model") && start("builder").argv.includes("anthropic/claude-opus-5-5:high"));
      assert.match(start("verifier").argv.join(" "), /--append-system-prompt <swarm-worker>/);
      assert.deepEqual(start("verifier").argv.slice(-4), ["--model", "fixture/review-model", "--thinking", "low"]);
      // pi-kit's own /swarm extension stays off inside a Pi worker, as it does when pi-kit spawns one.
      assert.equal(start("builder").piRole, "worker");
      await assert.rejects(swarm.add({ name: "bad-effort", brief: "x", harness: "pi", model: "fixture/review-model", effort: "turbo" }), /not a Pi thinking level/);
      // Brief and handoff arrive as one or two wakes depending on timing; the handoff is always in the last one.
      const verifierPrompts = log.filter((e) => e.event === "prompt" && e.name === "verifier");
      assert.ok(verifierPrompts.length >= 1 && verifierPrompts.length <= 2);
      assert.match(verifierPrompts.at(-1).message, /ready for review/);
      assert.match(verifierPrompts[0].message, /wait until @builder hands over/);

      const board = swarm.store.messages();
      assert.deepEqual(board.filter((m) => m.from !== "system").map((m) => `${m.from}:${m.mentions.join(",")}`), ["coordinator:builder", "coordinator:verifier,builder", "builder:verifier", "verifier:coordinator"]);
      const transcript = swarm.store.transcript("builder") as any[];
      assert.ok(transcript.some((r) => r.type === "tool_execution_start" && r.toolName === "board_post"));
      // U+2028 inside a JSON string survived framing as one record.
      assert.ok(transcript.some((r) => r.type === "message_end" && r.message.role === "assistant" && r.message.content[0].text === "@builder done\u2028ok"));
      assert.ok(transcript.some((r) => r.type === "wake") && transcript.some((r) => r.type === "agent_settled"));

      // Human steering through the HTTP API uses the same router.
      const port = swarm.server!.port;
      const posted = await http(port, `/api/board?t=${swarm.uiToken}`, { method: "POST", headers: { host: `127.0.0.1:${port}`, "content-type": "application/json" }, body: JSON.stringify({ body: "@verifier check the docs too" }) });
      assert.equal(JSON.parse(posted.body).from, "human");
      await until(() => readJsonl<any>(logFile).filter((e) => e.event === "prompt" && e.name === "verifier").length === verifierPrompts.length + 1, "human wake");

      // Unmerged worktree: kill stops the worker but keeps the branch.
      const wt = join(swarm.store.dir, "worktrees", "builder");
      writeFileSync(join(wt, "parser.ts"), "export {};\n");
      g(wt, "add", ".");
      g(wt, "commit", "-q", "-m", "parser");
      const kept = await swarm.kill("builder");
      assert.deepEqual([kept.removed, kept.worktree!.unmergedCommits, kept.member.state], [false, 1, "killed"]);
      await assert.rejects(swarm.add({ name: "builder", brief: "again", harness: "pi" }), /killed/);
      // After merging, a second kill cleans up.
      g(root, "merge", "-q", "--no-edit", `swarm/${swarm.id}/builder`);
      const cleaned = await swarm.kill("builder");
      assert.equal(cleaned.removed, true);
      assert.ok(!existsSync(wt));

      // A second, unmerged worktree is reported (and kept) by stop.
      const docs = await swarm.add({ name: "docs", brief: "write docs", workspace: "worktree", harness: "pi" });
      writeFileSync(join(docs.member.cwd, "draft.md"), "wip\n");
      await until(() => swarm.store.member("docs")!.state === "waiting", "docs settles");
      const report = await swarm.stop();
      assert.deepEqual(report.kept.map((s) => s.branch), [`swarm/${swarm.id}/docs`]);
      assert.ok(report.stopped.includes("verifier"));
      assert.match(Swarm.describeStop(report, swarm.store.dir), /Worktrees kept[\s\S]*1 uncommitted change/);
      assert.ok(existsSync(docs.member.cwd));
      assert.equal(swarm.server, null);
      await assert.rejects(http(port, "/api/state"));
      const roster = JSON.parse(readFileSync(swarm.store.rosterFile, "utf8"));
      assert.ok(roster.members.every((m: any) => m.state === "stopped" || m.state === "killed"));
    } finally {
      await swarm.stop(false);
      delete process.env.FAKE_PI_SCRIPT;
      delete process.env.FAKE_PI_LOG;
    }
  });

  it("restarts a crashed worker with --continue when it is mentioned again", async () => {
    const root = gitRepo();
    const scriptFile = join(tmp(), "script.json");
    const logFile = join(tmp(), "pi.log");
    writeFileSync(scriptFile, JSON.stringify({ flaky: [{ when: "@flaky crash", exit: 3 }] }));
    process.env.FAKE_PI_SCRIPT = scriptFile;
    process.env.FAKE_PI_LOG = logFile;
    const coordinator = new FakeAgent();
    const swarm = await Swarm.start({ goal: "g", cwd: root, pi: { command: process.execPath, args: [join(HERE, "fake-pi.mjs")] }, coordinator });
    try {
      await swarm.router.settled("coordinator");
      await swarm.add({ name: "flaky", brief: "crash now", harness: "pi" });
      await until(() => coordinator.wakes.some((w) => /@flaky stopped unexpectedly: exit 3/.test(w)), "crash report");
      assert.equal(swarm.store.member("flaky")!.state, "stopped");
      await swarm.post("human", "@flaky are you back?");
      await until(() => swarm.store.member("flaky")!.state === "waiting", "restart");
      const starts = readJsonl<any>(logFile).filter((e) => e.event === "start");
      assert.equal(starts.length, 2);
      assert.ok(starts[1].argv.includes("--continue"));
      assert.ok(!starts[0].argv.includes("--continue"));
    } finally {
      await swarm.stop(false);
      delete process.env.FAKE_PI_SCRIPT;
      delete process.env.FAKE_PI_LOG;
    }
  });
});

describe("Claude Code coordinator", () => {
  function collect(child: import("node:child_process").ChildProcess) {
    let out = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => { out += chunk; });
    return () => out;
  }

  it("holds wakes until the monitor connects, then the monitor prints each wake as one write", async (t) => {
    const outbox = new WakeOutbox();
    outbox.push("first\nsecond line");
    assert.equal(outbox.pending, 1);
    const seen: string[] = [];
    const off = outbox.subscribe((text) => seen.push(text));
    outbox.push("third");
    off();
    outbox.push("held");
    assert.deepEqual([seen, outbox.connected, outbox.pending], [["first\nsecond line", "third"], false, 1]);
    assert.ok(INSTRUCTIONS.length < 4096);
  });

  it("runs /swarm through MCP tools with a fake Claude worker and wakes the coordinator through the real monitor", async (t) => {
    const cwd = gitRepo();
    const dataDir = tmp("swarm-data-");
    const script = join(cwd, ".git", "rules.json");
    writeFileSync(script, JSON.stringify({ builder: [{ when: "implement", post: "@coordinator implemented and committed" }] }));
    const env = { SWARM_CLAUDE_BIN: join(HERE, "fake-native.mjs"), FAKE_NATIVE_SCRIPT: script, FAKE_NATIVE_LOG: join(cwd, ".git", "native.log") };
    const previous = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
    Object.assign(process.env, env);
    const opened: string[] = [];
    const coordinator = new Coordinator({ cwd, dataDir, sessionId: "session-1", openUrl: (url) => opened.push(url) });
    const monitor = spawn(process.execPath, [join(HERE, "monitor.ts"), dataDir], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: "session-1" }, stdio: ["ignore", "pipe", "inherit"] });
    const output = collect(monitor);
    t.after(async () => {
      monitor.kill();
      await coordinator.teardown(false);
      for (const [key, value] of previous) value === undefined ? delete process.env[key] : process.env[key] = value;
      rmSync(cwd, { recursive: true, force: true, maxRetries: 10 });
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 10 });
    });

    assert.match((await coordinator.call("swarm_status")).text, /No swarm is running/);
    assert.match((await coordinator.call("swarm_command", { args: "" })).text, /\/swarm ui/);
    const bad = await coordinator.call("swarm_command", { args: "goal --max-active 0" });
    assert.equal(bad.isError, true);

    const started = await coordinator.call("swarm_command", { args: "Build the parser and report to @coordinator --max-active 2" });
    assert.equal(started.isError, undefined, started.text);
    assert.match(started.text, /You are @coordinator of swarm .*Goal: Build the parser/);
    assert.match(started.text, /At most 2 workers run at once/);
    const swarm = coordinator.swarm!;
    assert.equal(swarm.store.member("coordinator")?.harness, "claude");
    const discovery = JSON.parse(readFileSync(discoveryFile(dataDir, "session-1"), "utf8"));
    assert.equal(discovery.swarmId, swarm.id);
    assert.notEqual(discovery.token, swarm.uiToken);
    assert.match((await coordinator.call("swarm_command", { args: "again" })).text, /already open/);

    await until(() => coordinator.outbox!.connected, "monitor connects");
    assert.match((await coordinator.call("swarm_status")).text, /swarm monitor connected/);
    const plan = { summary: "one builder", workers: [{ name: "builder", role: "parser", brief: "implement the parser", workspace: "worktree" }] };
    // Without a dialog the first plan cannot be approved, and nothing starts.
    const noDialog = await coordinator.call("swarm_plan", plan);
    assert.equal(noDialog.isError, true);
    assert.match(noDialog.text, /cannot show one[\s\S]*No workers were started/);
    assert.equal(swarm.liveMembers().length, 0);
    // The user first sends empty feedback (asked again), then edits the plan as JSON, then approves the edited plan.
    const dialogs: string[] = [];
    const replies: Array<(message: string) => any> = [
      () => ({ action: "accept", content: { decision: "feedback", feedback: "  " } }),
      () => ({ action: "accept", content: { decision: "edit" } }),
      (message) => {
        const file = message.split("\n").find((l) => l.endsWith("plan-edit.json"))!;
        writeFileSync(file, readFileSync(file, "utf8").replace('"parser"', '"implements the parser"'));
        return { action: "accept", content: { next: "review" } };
      },
      () => ({ action: "accept", content: { decision: "approve" } }),
    ];
    const elicit: Elicit = async (message) => {
      dialogs.push(message);
      return replies.shift()!(message);
    };
    const added = await coordinator.call("swarm_plan", plan, { elicit });
    assert.equal(added.isError, undefined, added.text);
    assert.match(dialogs[0], /Approve swarm plan r1\?[\s\S]*Stage 1 \(starts at once\)\n  @builder — parser\n    Claude Code · worktree → @coordinator\n    implement the parser/);
    assert.match(dialogs[1], /^To send feedback, write it in the Feedback field\./);
    assert.match(dialogs[3], /r2\?[\s\S]*@builder — implements the parser/);
    assert.match(added.text, /approved plan r2 as edited by the user[\s\S]*Started: @builder \(claude, worktree swarm\/.*\/builder\)/);
    assert.equal(swarm.plan!.status, "approved");
    await until(() => output().includes("implemented and committed"), "coordinator wake via monitor");
    assert.doesNotMatch(output(), /Swarm \S+ started\./);
    assert.match(output(), /since your last turn \(#3–#3\)/);
    assert.match(output(), new RegExp(`^\\[swarm ${swarm.id}\\] Board messages for you as @coordinator[^\\n]*\\n\\[swarm board\\] @coordinator`));
    await until(() => swarm.store.member("builder")?.state === "waiting", "builder settles");
    assert.equal(swarm.store.member("coordinator")?.state, "waiting");

    // The coordinator posts as itself; a mention wakes the worker again in its saved native session.
    assert.match((await coordinator.call("board_post", { body: "@builder implement the tests too" })).text, /mentioning @builder/);
    await until(() => swarm.store.member("builder")?.wakes === 2 && swarm.store.member("builder")?.state === "waiting", "second builder turn");
    const read = await coordinator.call("board_read", { limit: 2 });
    assert.match(read.text, /^Roster: @coordinator waiting, @builder waiting/);
    assert.match((await coordinator.call("swarm_command", { args: "ui" })).text, /UI: http:\/\/127\.0\.0\.1/);
    assert.deepEqual(opened, [swarm.url]);
    assert.match((await coordinator.call("swarm_command", { args: "status" })).text, /@builder\s+waiting\s+claude worktree/);
    assert.match((await coordinator.call("swarm_command", { args: "plan" })).text, /plan r2 approved\none builder[\s\S]*@builder\s+waiting[\s\S]*→ @coordinator ✓/);

    // After the first approval, amendments start at once without a dialog.
    const amended = await coordinator.call("swarm_plan", { workers: [{ name: "docs", brief: "document the parser" }] });
    assert.equal(amended.isError, undefined, amended.text);
    assert.match(amended.text, /approved automatically[\s\S]*Started: @docs \(claude, inherit\)/);
    assert.deepEqual(swarm.plan!.workers.map((w) => w.name), ["builder", "docs"]);

    // A wrong token cannot read the coordinator's wakes.
    const port = swarm.server!.port;
    assert.equal((await http(port, "/api/coordinator/wakes", { headers: { host: `127.0.0.1:${port}`, "x-swarm-token": swarm.uiToken } })).status, 401);

    const stopped = await coordinator.call("swarm_command", { args: "stop" });
    assert.match(stopped.text, /Swarm stopped[\s\S]*Worktrees kept|Swarm stopped[\s\S]*Removed merged worktrees/);
    assert.ok(!existsSync(discoveryFile(dataDir, "session-1")));
    assert.match((await coordinator.call("board_read")).text, /No swarm is running/);
  });

  it("speaks MCP over stdio and exposes nothing inside a worker", async () => {
    const rpc = async (env: NodeJS.ProcessEnv, requests: object[]) => {
      const child = spawn(process.execPath, [join(HERE, "mcp.ts")], { cwd: tmp(), env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
      const output = collect(child);
      for (const r of requests) child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...r }) + "\n");
      await until(() => output().split("\n").filter(Boolean).length >= requests.filter((r: any) => r.id !== undefined).length, "MCP responses");
      child.stdin!.end();
      await new Promise((resolve) => child.once("exit", resolve));
      return output().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    };
    const requests = [
      { id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "swarm_command", arguments: { args: "help" } } },
    ];
    const [init, list, help] = await rpc({ SWARM_ROLE: "" }, requests);
    assert.equal(init.result.protocolVersion, "2025-06-18");
    assert.match(init.result.instructions, /swarm board/);
    assert.deepEqual(list.result.tools.map((x: any) => x.name), ["swarm_command", "swarm_plan", "swarm_status", "swarm_kill", "board_post", "board_read"]);
    assert.match(help.result.content[0].text, /\/swarm stop/);
    const [workerInit, workerList, workerCall] = await rpc({ SWARM_ROLE: "worker" }, requests);
    assert.equal(workerInit.result.instructions, undefined);
    assert.deepEqual(workerList.result.tools, []);
    assert.equal(workerCall.result.isError, true);
  });
});
describe("swarm plan", () => {
  const plan = {
    summary: "build then verify",
    workers: [
      { name: "verifier", role: "checks", brief: "check the parser", handoff: ["coordinator"] },
      { name: "Builder", role: "implements", brief: "implement the parser", workspace: "worktree", handoff: ["@verifier"] },
      { name: "docs", brief: "write docs" },
    ],
  };

  it("validates names, handoffs, harnesses and limits, reporting every problem", () => {
    const ok = validatePlan(plan, { maxWorkers: 8, isRepo: true });
    assert.deepEqual(ok.workers.map((w) => [w.name, w.handoff]), [["verifier", ["coordinator"]], ["builder", ["verifier"]], ["docs", ["coordinator"]]]);
    assert.throws(
      () => validatePlan({ workers: [{ name: "all", brief: "" }, { name: "a", brief: "x", handoff: ["ghost", "a"], harness: "vim" as any }, { name: "b", brief: "y", workspace: "worktree" }] }, { maxWorkers: 2, isRepo: false }),
      (e: Error) => ["3 workers; the limit is 2", 'Invalid worker name "all"', "hands off to @ghost", "hands off to itself", "unsupported harness vim", 'workspace "worktree" needs a git repository'].every((s) => e.message.includes(s)),
    );
    assert.throws(() => validatePlan({ workers: [{ name: "x", brief: "b" }] }, { maxWorkers: 8, isRepo: true, taken: ["x"] }), /already exists/);
  });

  it("orders workers by stage and appends the approved handoff to a brief that lacks it", () => {
    const ok = validatePlan(plan, { maxWorkers: 8, isRepo: true });
    assert.deepEqual(spawnOrder.stages(ok), [["builder", "docs"], ["verifier"]]);
    assert.deepEqual(spawnOrder(ok).map((w) => w.name), ["builder", "docs", "verifier"]);
    assert.match(briefFor(ok.workers[1]), /mentioning @verifier\.$/);
    assert.equal(briefFor({ ...ok.workers[1], brief: "then tell @verifier" }), "then tell @verifier");
    assert.match(describePlan(ok), /@builder — implements \[claude worktree\] → @verifier/);
  });

  it("round-trips the editable JSON form", () => {
    const ok = validatePlan(plan, { maxWorkers: 8, isRepo: true });
    assert.deepEqual(validatePlan(textToPlan(planToText(ok)), { maxWorkers: 8, isRepo: true }), ok);
    assert.throws(() => textToPlan("{"), /not valid JSON/);
    assert.throws(() => textToPlan("{}"), /"workers" array/);
  });

  it("approval spawns stage one at once and wakes later stages on their handoff", async () => {
    const root = gitRepo();
    const scriptFile = join(tmp(), "script.json");
    const logFile = join(tmp(), "pi.log");
    writeFileSync(scriptFile, JSON.stringify({
      builder: [{ when: "@builder implement", post: "@verifier ready for review", kind: "result", delayMs: 150 }],
      verifier: [{ when: "@verifier ready", post: "@coordinator verified", kind: "result" }],
    }));
    process.env.FAKE_PI_SCRIPT = scriptFile;
    process.env.FAKE_PI_LOG = logFile;
    const coordinator = new FakeAgent();
    const swarm = await Swarm.start({ goal: "g", cwd: root, pi: { command: process.execPath, args: [join(HERE, "fake-pi.mjs")] }, coordinator });
    const piPlan = { ...plan, workers: plan.workers.map((w) => ({ ...w, harness: "pi" })) };
    const events: string[] = [];
    swarm.onEvent((e) => e.type === "plan" && events.push((e.plan as any).status));
    try {
      const proposed = await swarm.proposePlan(piPlan);
      assert.equal(proposed.status, "proposed");
      assert.equal(swarm.liveMembers().length, 0, "nothing runs before approval");
      assert.equal(swarm.planApproved, false, "the first plan needs the user's review");
      assert.equal(JSON.parse(readFileSync(join(swarm.store.dir, "plan.json"), "utf8")).revision, 1);
      const result = await swarm.approvePlan(proposed);
      assert.equal(result.error, undefined);
      assert.deepEqual(result.added.map((m) => m.name), ["builder", "docs", "verifier"]);
      assert.equal(swarm.plan!.status, "approved");
      assert.equal(swarm.planApproved, true, "later amendments are auto-approved");
      assert.deepEqual(events, ["proposed", "approved"]);
      // The verifier's brief is on the board, but it waits for the builder's handoff.
      const verifierBrief = swarm.store.messages().find((m) => m.kind === "brief" && m.mentions[0] === "verifier")!;
      assert.ok(verifierBrief);
      assert.equal(swarm.store.member("verifier")!.state, "waiting");
      assert.equal(swarm.store.member("verifier")!.lastSeenMessageId, 0);
      await swarm.router.settled("coordinator");
      await until(() => coordinator.wakes.some((w) => w.includes("verified")), "verifier → coordinator");
      const prompts = readJsonl<any>(logFile).filter((e) => e.event === "prompt" && e.name === "verifier");
      assert.equal(prompts.length, 1);
      assert.match(prompts[0].message, /check the parser[\s\S]*ready for review/);

      // An amendment proposes only new workers; the approved graph keeps the earlier ones.
      await assert.rejects(swarm.proposePlan({ workers: [{ name: "docs", brief: "again", harness: "pi" }] }), /already exists/);
      const amended = await swarm.proposePlan({ workers: [{ name: "reviewer", brief: "review", handoff: ["verifier"], harness: "pi" }] });
      const second = await swarm.approvePlan(amended);
      assert.deepEqual(second.plan.workers.map((w) => w.name), ["verifier", "builder", "docs", "reviewer"]);
    } finally {
      await swarm.stop(false);
      delete process.env.FAKE_PI_SCRIPT;
      delete process.env.FAKE_PI_LOG;
    }
  });
});

describe("workflow rendering", () => {
  const plan = { status: "approved", workers: [
    { name: "builder", role: "implements", brief: "b", workspace: "worktree" as const, handoff: ["verifier"] },
    { name: "verifier", role: "checks", brief: "v", handoff: ["coordinator", "builder"] },
  ] };

  it("lays out stages, breaks review loops, and maps clicks to workers", () => {
    const model = workflowModel({ plan, members: [{ name: "coordinator", state: "waiting" }, { name: "builder", state: "working" }], board: [{ from: "builder", mentions: ["verifier"], kind: "result" }] });
    assert.deepEqual(model.stages.map((s) => s.map((n) => n.name)), [["builder"], ["verifier"]]);
    assert.equal(model.nodes[0].targets.get("verifier")!.messages, 1);
    const { lines, boxes } = layoutWorkflow(model, 60);
    assert.ok(lines.every((l) => width(l) <= 60), "fits the width");
    assert.match(lines.join("\n"), /@builder\s+working[\s\S]*→ @verifier ✓[\s\S]*@verifier\s+planned|@verifier\s+starting/);
    const b = boxes.find((x) => x.name === "verifier")!;
    assert.equal(hitTest(boxes, b.x + 1, b.y + 2), "verifier");
    assert.equal(hitTest(boxes, b.x + b.w, b.y), undefined);
  });

  it("strips terminal escapes from untrusted text and keeps wide characters within width", () => {
    assert.equal(clean("a\u001b[31mred\u001b[0m\u001b]0;title\u0007b\u0007c"), "aredbc");
    assert.equal(width(fit("日本語テキスト", 7)), 7);
    assert.ok(wrap("日本語 テキスト longwordlongword", 6).every((l) => width(l) <= 6));
    assert.equal(width(padAnsi("\u001b[1mbold\u001b[22m", 8).replace(/\u001b\[[0-9;]*m/g, "")), 8);
  });

  it("renders board messages and a worklog like the web UI", () => {
    const board = boardLines([{ id: 3, ts: "2026-01-01T10:00:00Z", from: "builder", mentions: ["verifier"], kind: "result", body: "ready\u001b[2J" }], 40);
    assert.match(board[0], /#3 .* @builder → @verifier \[result\]/);
    assert.equal(board[1], "  ready");
    const log = worklogLines([
      { type: "wake", ts: 1, text: "[swarm board]\n--- #2 2026-01-01T10:00:00Z @coordinator → @builder [brief]\nimplement" },
      { type: "tool_execution_start", toolName: "board_post", args: { body: "hi" } },
      { type: "tool_execution_end", toolName: "board_post", result: { content: [{ type: "text", text: "Posted #3" }] } },
      { type: "message_end", ts: 2, message: { role: "assistant", content: [{ type: "text", text: "All done." }] } },
      { type: "agent_settled", ts: 3 },
    ], 50, {}, "streaming…");
    const text = log.join("\n");
    for (const part of ["woken", "1 board message", "@coordinator → @builder [brief]", "tool board_post", "result board_post", "Posted #3", "All done.", "turn settled", "assistant (streaming)"]) assert.ok(text.includes(part), part);
  });

  it("writes the approval dialog text with stages, selections, and full briefs, stripped of escapes", () => {
    const ok = validatePlan({ summary: "two steps", workers: plan.workers.map((w) => ({ ...w, brief: w.brief + "\u001b[2J\nline two" })) }, { maxWorkers: 8, isRepo: true });
    const text = planReviewText("ship it", { ...ok, revision: 2, status: "proposed" });
    assert.match(text, /^Approve swarm plan r2\? Nothing runs before you approve\.\nGoal: ship it\nPlan: two steps/);
    assert.match(text, /Stage 1 \(starts at once\)\n  @builder — implements\n    Claude Code · worktree → @verifier\n    b\n    line two\n\nStage 2 \(starts on a handoff\)\n  @verifier — checks\n    Claude Code · shared checkout → @coordinator, @builder/);
    assert.ok(!text.includes("\u001b"));
  });
});

describe("/swarm tui panes", () => {
  const ok = (stdout = "") => ({ stdout, stderr: "", code: 0 });

  it("requires exactly one of Rex or Herdr, and is off in workers", () => {
    assert.deepEqual(tuiHost({ REX_BLOCK: "block:1" }), { host: "rex" });
    assert.deepEqual(tuiHost({ HC_TERMINAL_ID: "t3" }), { host: "herdr" });
    for (const env of [{}, { REX_BLOCK: "b", HC_TERMINAL_ID: "t" }, { REX_BLOCK: "b", SWARM_ROLE: "worker" }, { REX_BLOCK: "b", SWARM_TERMINAL_HOST: "none" }]) assert.ok("error" in tuiHost(env), JSON.stringify(env));
    assert.match((tuiHost({ SWARM_TERMINAL_HOST: "herdr" }) as any).error, /HC_TERMINAL_ID is missing/);
    assert.deepEqual(tuiHost({ SWARM_TERMINAL_HOST: "rex", REX_BLOCK: "b", HC_TERMINAL_ID: "t" }), { host: "rex" });
    assert.match((tuiHost({}) as any).error, /Rex .* or Herdr App/);
  });

  it("passes the session file, never the token, to the viewer", () => {
    const cmd = viewerCommand("/x/viewer.mjs", "/s/tui.json", "/usr/local/bin/node");
    assert.deepEqual(cmd.workflow, ["/usr/local/bin/node", "/x/viewer.mjs", "workflow", "/s/tui.json"]);
    assert.equal(viewerCommand("/v", "/s", "/opt/pi/bun").board[0], "node");
  });

  it("Rex: verifies the coordinator's block, splits right then below without focus, and closes only its own blocks", async () => {
    const calls: string[][] = [];
    let n = 0;
    const exec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return args[0] === "split" ? ok(JSON.stringify({ block_ids: [`block:new${++n}`] })) : ok("{}");
    };
    const panes = await openPanes("rex", exec, { REX_BLOCK: "block:pi" }, { workflow: ["node", "v", "workflow", "s"], board: ["node", "v", "board", "s"] });
    assert.deepEqual(panes, { host: "rex", ids: ["block:new1", "block:new2"] });
    assert.deepEqual(calls[0], ["rex", "block", "inspect", "block:pi", "--json"]);
    assert.deepEqual(calls[1].slice(0, 5), ["rex", "split", "-b", "block:pi", "--split=right"]);
    assert.ok(calls[1].includes("--focus=false") && calls[1].join(" ").endsWith("-- node v workflow s"));
    assert.deepEqual(calls[2].slice(0, 5), ["rex", "split", "-b", "block:new1", "--split=below"]);
    calls.length = 0;
    await closePanes(panes, exec);
    assert.deepEqual(calls, [["rex", "block", "close", "block:new1"], ["rex", "block", "close", "block:new2"]]);
  });

  it("Rex: removes the workflow block when the board split fails", async () => {
    const calls: string[][] = [];
    const exec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (args[0] === "split") return args.includes("--split=below") ? { stdout: "", stderr: "Error: no room", code: 1 } : ok(JSON.stringify({ block_ids: ["block:w"] }));
      return ok("{}");
    };
    await assert.rejects(openPanes("rex", exec, { REX_BLOCK: "block:pi" }, { workflow: ["a"], board: ["b"] }), /rex split \(swarm board\) failed: Error: no room/);
    assert.deepEqual(calls.at(-1), ["rex", "block", "close", "block:w"]);
  });

  it("Herdr: anchors on the coordinator's terminal, splits right then down, and restores focus", async () => {
    const calls: any[] = [];
    let n = 0;
    const exec = async (cmd: string, args: string[]) => {
      const call = args[0] === "do" ? { cmd: args[1], ...JSON.parse(args[2]) } : { cmd: args[0] };
      calls.push(call);
      return ok(call.cmd === "pane.split" ? JSON.stringify({ pane: `p${++n}`, terminal: `t${n}` }) : "{}");
    };
    const panes = await openPanes("herdr", exec, { HC_TERMINAL_ID: "t10" }, { workflow: ["node", "v", "workflow", "s"], board: ["node", "v", "board", "s"] });
    assert.deepEqual(panes, { host: "herdr", ids: ["p1", "p2"] });
    assert.deepEqual(calls.slice(0, 4), [
      { cmd: "status" },
      { cmd: "pane.focus", terminal: "t10" },
      { cmd: "pane.split", direction: "right", argv: ["node", "v", "workflow", "s"] },
      { cmd: "pane.split", direction: "down", pane: "p1", argv: ["node", "v", "board", "s"] },
    ]);
    assert.deepEqual(calls.at(-1), { cmd: "pane.focus", terminal: "t10" });
    calls.length = 0;
    await closePanes(panes, exec);
    assert.deepEqual(calls, [{ cmd: "pane.close", pane: "p1" }, { cmd: "pane.close", pane: "p2" }]);
  });

  it("Herdr: reports a closed window without changing anything", async () => {
    const calls: string[] = [];
    const exec = async (_cmd: string, args: string[]) => {
      calls.push(args[0]);
      return { stdout: "", stderr: "herdr-app: no Herdr window at /x.sock: Connection refused", code: 1 };
    };
    await assert.rejects(openPanes("herdr", exec, { HC_TERMINAL_ID: "t10" }, { workflow: ["a"], board: ["b"] }), /Herdr App window open\?\) failed: herdr-app: no Herdr window/);
    assert.deepEqual(calls, ["status"]);
  });
});

describe("viewer process", () => {
  it("connects with the session file, draws the workflow, and exits when the server goes away", async () => {
    const dir = tmp();
    const coordinator = new FakeAgent();
    const swarm = await Swarm.start({ goal: "viewer goal", cwd: dir, pi: { command: process.execPath, args: [join(HERE, "fake-pi.mjs")] }, coordinator });
    await swarm.proposePlan({ workers: [{ name: "builder", role: "implements", brief: "b", handoff: ["coordinator"] }] });
    const session = join(dir, "tui.json");
    writeFileSync(session, JSON.stringify({ id: swarm.id, base: swarm.apiBase, token: swarm.uiToken }));
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [join(HERE, "viewer.mjs"), "workflow", session], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, COLUMNS: "80", LINES: "30" } });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
    try {
      await until(() => output.includes("@builder") && output.includes("planned"), "workflow drawn");
      assert.ok(!output.includes(swarm.uiToken));
    } finally {
      await swarm.stop(false);
    }
    assert.equal(await exited, 0);
  });
});

describe("coordinator /swarm tui and plan approval over MCP", () => {
  it("opens the panes beside the coordinator's block, keeps the token out of argv, and closes them on stop", async (t) => {
    const cwd = tmp();
    const calls: string[][] = [];
    let n = 0;
    const exec = async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      return { stdout: args[0] === "split" ? JSON.stringify({ block_ids: [`block:v${++n}`] }) : "{}", stderr: "", code: 0 };
    };
    const coordinator = new Coordinator({ cwd, env: { REX_BLOCK: "block:cc" }, exec, execPath: "/opt/node/bin/node" });
    t.after(() => coordinator.teardown(false));
    assert.match((await coordinator.call("swarm_command", { args: "tui" })).text, /No swarm is running/);
    assert.equal((await new Coordinator({ cwd, env: {} }).call("swarm_command", { args: "tui" })).isError, true);
    await coordinator.call("swarm_command", { args: "watch the panes" });
    const swarm = coordinator.swarm!;
    assert.match((await coordinator.call("swarm_command", { args: "plan" })).text, /has not proposed a plan/);
    const opened = await coordinator.call("swarm_command", { args: "tui" });
    assert.match(opened.text, /Swarm panes open in Rex: workflow top right, board bottom right/);
    const session = join(swarm.store.dir, "tui.json");
    assert.deepEqual(JSON.parse(readFileSync(session, "utf8")), { id: swarm.id, base: swarm.apiBase, token: swarm.uiToken });
    if (!IS_WINDOWS) assert.equal(statSync(session).mode & 0o777, 0o600);
    assert.ok(calls[1].join(" ").endsWith(`-- /opt/node/bin/node ${join(HERE, "viewer.mjs")} workflow ${session}`));
    assert.ok(!calls.flat().some((a) => a.includes(swarm.uiToken)));
    assert.match((await coordinator.call("swarm_command", { args: "tui" })).text, /already open in Rex/);
    calls.length = 0;
    await coordinator.call("swarm_command", { args: "stop" });
    assert.deepEqual(calls, [["rex", "block", "close", "block:v1"], ["rex", "block", "close", "block:v2"]]);
  });

  it("asks Claude Code for approval with an elicitation and reports a cancelled plan", async () => {
    const child = spawn(process.execPath, [join(HERE, "mcp.ts")], { cwd: tmp(), env: { ...process.env, SWARM_ROLE: "", CLAUDE_PLUGIN_DATA: "" }, stdio: ["pipe", "pipe", "inherit"] });
    let buffer = "";
    child.stdout!.on("data", (c) => (buffer += c));
    const messages = () => buffer.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const write = (m: object) => child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    try {
      write({ id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { elicitation: { form: {} } } } });
      write({ id: 2, method: "tools/call", params: { name: "swarm_command", arguments: { args: "elicit a plan" } } });
      await until(() => messages().some((m) => m.id === 2), "swarm started", 20_000);
      write({ id: 3, method: "tools/call", params: { name: "swarm_plan", arguments: { workers: [{ name: "builder", brief: "build it" }] } } });
      await until(() => messages().some((m) => m.method === "elicitation/create"), "elicitation request");
      const request = messages().find((m) => m.method === "elicitation/create");
      assert.equal(request.params.mode, "form");
      assert.match(request.params.message, /Approve swarm plan r1\?[\s\S]*@builder/);
      assert.deepEqual(request.params.requestedSchema.properties.decision.enum, ["approve", "edit", "feedback", "cancel"]);
      write({ id: request.id, result: { action: "decline" } });
      await until(() => messages().some((m) => m.id === 3), "swarm_plan result");
      const result = messages().find((m) => m.id === 3).result;
      assert.equal(result.isError, false);
      assert.match(result.content[0].text, /cancelled the plan[\s\S]*No workers were started/);
    } finally {
      child.stdin!.end();
      await new Promise((resolve) => child.once("exit", resolve));
    }
  });
});
