// Cross-platform process plumbing: find a CLI, start it without a shell, and stop it together with everything it started.
//
// POSIX: a CLI is spawned as-is in its own process group, and the group is signalled.
// Windows has no process groups, no signals, and Node refuses to spawn a .cmd/.bat file without a shell. So a CLI is
// looked up on PATH with PATHEXT; an npm (or pnpm) .cmd shim is run as `node <script>` (no cmd.exe, so multi-line and
// JSON arguments pass intact); any other batch file goes through cmd.exe with every metacharacter escaped; a process
// tree is stopped with taskkill /T /F, and helpers a CLI left behind when it exited are found by parent process ID.

import { execFile, spawn, type ChildProcess, type ExecFileOptions, type SpawnOptions } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";

/** How to start a CLI: `command` with `args` before the caller's own; `batch` runs it through cmd.exe (Windows). */
export interface Cli {
  command: string;
  args: string[];
  batch?: boolean;
}

export const IS_WINDOWS = process.platform === "win32";

export interface ResolveOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** The Node.js executable for .js entry points (default: this one). */
  node?: string;
  isFile?: (file: string) => boolean;
  readFile?: (file: string) => string;
}

const isFileOnDisk = (file: string) => {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
};

/** Case-insensitive lookup: a copied Windows environment keeps `Path`, not `PATH`. */
export function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

const SCRIPT = /\.[cm]?js$/i;
const EXECUTABLE = /\.(?:exe|com)$/i;
const BATCH = /\.(?:cmd|bat)$/i;

/**
 * Resolve a command name or path to something `spawnCli` can start without a shell. A .js/.cjs/.mjs path runs with
 * Node.js. On Windows, a bare name is searched on PATH with the spawnable PATHEXT extensions (never the current
 * directory, and never npm's extensionless sh shim). An unresolved name is returned unchanged, so spawning it fails
 * with ENOENT.
 */
export function resolveCli(value: string, options: ResolveOptions): Cli {
  const windows = (options.platform ?? process.platform) === "win32";
  const p = windows ? path.win32 : path.posix;
  const env = options.env ?? process.env;
  const node = options.node ?? process.execPath;
  const isFile = options.isFile ?? isFileOnDisk;
  const hasDir = windows ? /[\\/]/.test(value) : value.includes("/");
  const command = hasDir ? p.resolve(options.cwd, value) : value;
  if (SCRIPT.test(command)) return { command: node, args: [p.resolve(options.cwd, command)] };
  if (!windows) return { command, args: [] };

  const extensions = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((e) => /^\.(?:com|exe|bat|cmd)$/i.test(e));
  const candidates = (base: string) => (EXECUTABLE.test(base) || BATCH.test(base) ? [base] : extensions.map((e) => base + e.toLowerCase()));
  let found: string | undefined;
  if (hasDir) found = candidates(command).find(isFile);
  else {
    for (const entry of (envValue(env, "PATH") ?? "").split(";")) {
      const dir = entry.trim().replace(/^"(.*)"$/, "$1");
      if (!dir || !p.isAbsolute(dir)) continue;
      found = candidates(p.join(dir, command)).find(isFile);
      if (found) break;
    }
  }
  if (!found) return { command: value, args: [] };
  if (!BATCH.test(found)) return { command: found, args: [] };

  let text = "";
  try {
    text = (options.readFile ?? ((file) => readFileSync(file, "utf8")))(found);
  } catch {
    /* unreadable: run it as a batch file */
  }
  const target = shimTarget(text, found, p);
  if (target && isFile(target)) {
    if (EXECUTABLE.test(target)) return { command: target, args: [] };
    if (/\bnode(?:\.exe)?\b/i.test(text)) {
      // The shim prefers a node.exe next to itself; so do we.
      const local = p.join(p.dirname(found), "node.exe");
      return { command: isFile(local) ? local : node, args: [target] };
    }
  }
  return { command: found, args: [], batch: true };
}

/** The script an npm/pnpm .cmd shim forwards its arguments to: the last `"%dp0%\…" %*` (or `"%~dp0\…" %*`). */
export function shimTarget(text: string, shim: string, p: typeof path.win32 = path.win32): string | undefined {
  const matches = [...text.matchAll(/"%(?:~dp0|dp0%)\\?([^"%]+)"\s*%\*/gi)];
  const last = matches.at(-1);
  return last ? p.resolve(p.dirname(shim), last[1]) : undefined;
}

// cmd.exe metacharacters, escaped with ^ (the approach of cross-spawn).
const META = /([()\][%!^"`<>&|;, *?])/g;

/** One argument for cmd.exe running a batch file: quoted for the target's argv parser, then caret-escaped twice (cmd.exe
 * parses the command line, and the batch file parses its `%*` again). */
export function escapeBatchArgument(arg: string): string {
  if (/[\r\n]/.test(arg)) throw new Error("cmd.exe cannot pass a multi-line argument to a batch file. Point the SWARM_*_BIN variable at the CLI's .exe or .js entry point instead.");
  let quoted = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  quoted = `"${quoted}"`;
  return quoted.replace(META, "^$1").replace(META, "^$1");
}

/** The executable, arguments, and verbatim flag that start `cli` with `args` (cmd.exe for a batch file). */
export function commandLine(cli: Cli, args: string[], env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; verbatim: boolean } {
  const all = [...cli.args, ...args];
  if (!cli.batch) return { file: cli.command, args: all, verbatim: false };
  const line = [path.win32.normalize(cli.command).replace(META, "^$1"), ...all.map(escapeBatchArgument)].join(" ");
  return { file: envValue(env, "ComSpec") || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], verbatim: true };
}

/** spawn() for a resolved CLI. Throws synchronously, like spawn, when a batch file cannot carry an argument. */
export function spawnCli(cli: Cli, args: string[], options: SpawnOptions): ChildProcess {
  const run = commandLine(cli, args, options.env ?? process.env);
  return spawn(run.file, run.args, { windowsHide: true, ...options, windowsVerbatimArguments: run.verbatim });
}

/** execFile() for a resolved CLI. */
export function execCli(cli: Cli, args: string[], options: ExecFileOptions, callback: (error: (Error & { code?: string | number | null; killed?: boolean }) | null, stdout: string, stderr: string) => void): ChildProcess {
  const run = commandLine(cli, args, options.env ?? process.env);
  return execFile(run.file, run.args, { windowsHide: true, ...options, encoding: "utf8", windowsVerbatimArguments: run.verbatim }, (error, stdout, stderr) => callback(error as any, String(stdout), String(stderr)));
}

/** Spawn options that let `stopTree` reach everything the child starts: its own process group on POSIX. */
export const TREE_SPAWN: Pick<SpawnOptions, "detached"> = { detached: !IS_WINDOWS };

function system32(file: string): string {
  return path.win32.join(envValue(process.env, "SystemRoot") || "C:\\Windows", "System32", file);
}

/**
 * Signal a child started with TREE_SPAWN and everything it started. POSIX signals the process group; Windows cannot
 * signal, so any signal force-stops the whole tree with taskkill. Resolves when the signal is sent (POSIX) or
 * taskkill has finished (Windows). Never throws.
 */
export function stopTree(pid: number | undefined, signal: NodeJS.Signals): Promise<void> {
  if (!pid) return Promise.resolve();
  if (!IS_WINDOWS) {
    try {
      process.kill(-pid, signal);
    } catch {
      /* the group is gone */
    }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      execFile(system32("taskkill.exe"), ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 }, () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * After a child started with TREE_SPAWN has exited, stop the helpers it left running. POSIX kills its process group.
 * On Windows the exited process has no tree left to walk, so this stops every process whose parent chain leads to
 * `pid`, counting only direct children created while it ran (`startedAt` until now), so a reused PID is never followed.
 */
export function reapTree(pid: number | undefined, startedAt: number): Promise<void> {
  if (!pid) return Promise.resolve();
  if (!IS_WINDOWS) return stopTree(pid, "SIGKILL");
  const script = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    `$from = [DateTimeOffset]::FromUnixTimeMilliseconds(${Math.max(0, startedAt - 2_000)}).LocalDateTime`,
    `$to = [DateTimeOffset]::FromUnixTimeMilliseconds(${Date.now() + 1_000}).LocalDateTime`,
    "$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)",
    `$root = [uint32]${pid}`,
    "$seen = @{}; $queue = New-Object System.Collections.Queue; $queue.Enqueue($root)",
    "while ($queue.Count -gt 0) {",
    "  $parent = $queue.Dequeue()",
    "  foreach ($p in $all) {",
    "    if ($p.ParentProcessId -ne $parent -or $p.ProcessId -eq $parent -or $seen.ContainsKey($p.ProcessId)) { continue }",
    "    if ($parent -eq $root -and ($p.CreationDate -lt $from -or $p.CreationDate -gt $to)) { continue }",
    "    $seen[$p.ProcessId] = $true; $queue.Enqueue($p.ProcessId)",
    "    Stop-Process -Id $p.ProcessId -Force",
    "  }",
    "}",
  ].join("\n");
  return new Promise((resolve) => {
    try {
      execFile(system32("WindowsPowerShell\\v1.0\\powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
        { windowsHide: true, timeout: 30_000 }, () => resolve());
    } catch {
      resolve();
    }
  });
}

/** Whether a process exists (EPERM means it exists but belongs to someone else). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}
