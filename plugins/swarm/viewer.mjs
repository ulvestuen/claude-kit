#!/usr/bin/env node
// Terminal viewer for `/swarm tui`, run in a Rex block or Herdr pane beside the coordinator's Claude Code:
//   node viewer.mjs workflow <session-file>   the workflow graph; click a worker (or arrows + Enter) for its worklog
//   node viewer.mjs board <session-file>      the live message board
// The session file (.swarm/<id>/tui.json, mode 0600) holds the local API base and the UI token, so the token never
// appears in argv. The viewer exits when the swarm's server goes away, which closes its pane. Dependency-free.

import { readFileSync } from "node:fs";
import { boardLines, clean, hitTest, layoutWorkflow, padAnsi, truncateAnsi, workflowModel, worklogLines } from "./workflow.mjs";

const [mode, sessionFile] = process.argv.slice(2);
if (!["workflow", "board"].includes(mode) || !sessionFile) {
  process.stderr.write("usage: viewer.mjs workflow|board <session-file>\n");
  process.exit(2);
}
const session = JSON.parse(readFileSync(sessionFile, "utf8"));
const headers = { "x-swarm-token": session.token };

const sgr = (on, off) => (t) => `\u001b[${on}m${t}\u001b[${off}m`;
const style = { accent: sgr(36, 39), dim: sgr(2, 22), muted: sgr(90, 39), ok: sgr(32, 39), warn: sgr(33, 39), err: sgr(31, 39), bold: sgr(1, 22) };
const inverse = sgr(7, 27);

const state = { id: session.id, goal: "", roster: { members: [] }, board: [], plan: null, connected: false };
const ui = { selected: undefined, scroll: 0, follow: true, boxes: [], graphTop: 1, log: null };

// ---- terminal ----
const out = process.stdout;
const cols = () => out.columns || 80;
const rows = () => out.rows || 24;
let pending = false;
function render() {
  if (pending) return;
  pending = true;
  setTimeout(() => {
    pending = false;
    draw();
  }, 16);
}
function draw() {
  const w = cols();
  const h = rows();
  const screen = mode === "workflow" ? workflowScreen(w, h) : boardScreen(w, h);
  if (ui.log) overlayLog(screen, w, h);
  out.write("\u001b[?2026h\u001b[H" + screen.slice(0, h).map((l) => truncateAnsi(l, w) + "\u001b[K").join("\r\n") + "\u001b[J\u001b[?2026l");
}

function headerLine(title, w) {
  const conn = state.connected ? style.ok("●") : style.err("●");
  return `${conn} ${style.bold(title)} ${style.dim(clean(state.goal, true))}`.slice(0, w * 4);
}

function scrolled(lines, height) {
  const max = Math.max(0, lines.length - height);
  if (ui.follow) ui.scroll = max;
  ui.scroll = Math.min(Math.max(0, ui.scroll), max);
  if (ui.scroll >= max) ui.follow = true;
  return lines.slice(ui.scroll, ui.scroll + height);
}

function workflowScreen(w, h) {
  const model = workflowModel({ plan: state.plan, members: state.roster.members, board: state.board });
  const names = model.stages.flat().map((n) => n.name);
  if (ui.selected && !names.includes(ui.selected)) ui.selected = undefined;
  const { lines, boxes } = layoutWorkflow(model, w, { style, selected: ui.selected });
  const body = h - 2;
  const max = Math.max(0, lines.length - body);
  ui.scroll = Math.min(Math.max(0, ui.scroll), max);
  ui.graphTop = 1 - ui.scroll;
  ui.boxes = boxes;
  const plan = state.plan ? style.dim(` plan r${state.plan.revision} ${state.plan.status}`) : style.dim(" no plan yet");
  const view = lines.slice(ui.scroll, ui.scroll + body);
  while (view.length < body) view.push("");
  return [headerLine(`swarm ${state.id} workflow`, w) + plan, ...view, style.muted(names.length ? "click a worker or ←/→ Enter: worklog · wheel/↑↓ scroll" : "waiting for the coordinator's plan")];
}

function boardScreen(w, h) {
  const lines = boardLines(state.board, w, style);
  const body = h - 2;
  const view = scrolled(lines, body);
  while (view.length < body) view.push("");
  const queued = state.queued?.length ? ` · queued ${state.queued.map((n) => "@" + n).join(" ")}` : "";
  return [headerLine(`swarm ${state.id} board`, w), ...view, style.muted(`${state.board.length} messages${queued} · wheel/PgUp/PgDn scroll${ui.follow ? "" : " · End: follow"}`)];
}

// ---- worklog dialog ----
function overlayLog(screen, w, h) {
  const log = ui.log;
  const left = w >= 60 ? 2 : 0;
  const top = h >= 16 ? 1 : 0;
  const bw = w - 2 * left;
  const bh = h - 2 * top;
  const inner = Math.max(4, bw - 4);
  const member = state.roster.members.find((m) => m.name === log.name);
  const lines = log.loading ? [style.muted("Loading…")] : worklogLines(log.records, inner, style, log.live);
  const height = Math.max(1, bh - 2);
  const max = Math.max(0, lines.length - height);
  if (log.follow) log.scroll = max;
  log.scroll = Math.min(Math.max(0, log.scroll), max);
  if (log.scroll >= max) log.follow = true;
  const view = lines.slice(log.scroll, log.scroll + height);
  while (view.length < height) view.push("");
  const pad = " ".repeat(left);
  const title = ` @${log.name} worklog · ${member?.harness ?? "claude"} · ${member?.state ?? "unknown"} `;
  const hint = ` ${log.follow ? "following" : `${log.scroll + height}/${lines.length}`} · wheel/↑↓ scroll · Esc or click outside closes `;
  const edge = (t) => style.accent(t);
  const bar = (label, l, r) => edge(l + "─") + padAnsi(style.bold(clean(label, true)), bw - 4).replace(/ +$/, (s) => edge("─".repeat(s.length))) + edge("─" + r);
  const box = [bar(title, "┌", "┐"), ...view.map((l) => edge("│ ") + padAnsi(l, inner) + edge(" │")), bar(hint, "└", "┘")];
  for (let i = 0; i < box.length && top + i < screen.length; i++) screen[top + i] = pad + box[i] + (left ? " ".repeat(left) : "");
  ui.logRect = { x: left, y: top, w: bw, h: box.length };
}

async function openLog(name) {
  ui.log = { name, records: [], live: "", loading: true, scroll: 0, follow: true };
  render();
  try {
    const res = await fetch(`${session.base}/api/workers/${encodeURIComponent(name)}/transcript`, { headers });
    const data = await res.json();
    if (ui.log?.name === name) Object.assign(ui.log, { records: [...(data.records ?? []), ...ui.log.records], loading: false });
  } catch (error) {
    if (ui.log?.name === name) Object.assign(ui.log, { records: [{ type: "turn_failed", failure: "viewer", reason: String(error?.message ?? error) }], loading: false });
  }
  render();
}

// ---- live data ----
function apply(type, data) {
  if (type === "snapshot") {
    Object.assign(state, { id: data.id, goal: data.goal, roster: data.roster, board: data.board, plan: data.plan ?? null, queued: data.queued ?? [] });
  } else if (type === "board") {
    if (!state.board.some((m) => m.id === data.id)) state.board.push(data);
  } else if (type === "roster") {
    state.roster.members = data.members;
    state.queued = data.queued ?? [];
  } else if (type === "plan") {
    state.plan = data;
  } else if (type === "transcript") {
    const log = ui.log;
    if (!log || data.name !== log.name) return;
    const r = data.record;
    if (r?.type === "delta") {
      if (r.kind === "text_delta") log.live = (log.live + r.delta).slice(-8000);
    } else {
      if (r?.type === "message_end" || r?.type === "agent_settled") log.live = "";
      log.records.push(r);
    }
  }
  render();
}

async function stream() {
  let failures = 0;
  for (;;) {
    try {
      const res = await fetch(`${session.base}/api/events`, { headers });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      failures = 0;
      state.connected = true;
      render();
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let type = "message";
          const data = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) type = line.slice(7);
            else if (line.startsWith("data: ")) data.push(line.slice(6));
          }
          if (data.length) apply(type, JSON.parse(data.join("\n")));
        }
      }
    } catch {
      failures++;
    }
    state.connected = false;
    render();
    // The server closes with the swarm: stop retrying and let the pane close.
    if (failures >= 3) quit();
    await new Promise((r) => setTimeout(r, 1000));
    failures = Math.max(failures, 1);
  }
}

// ---- input ----
function select(delta) {
  const names = workflowModel({ plan: state.plan, members: state.roster.members, board: state.board }).stages.flat().map((n) => n.name);
  if (!names.length) return;
  const i = names.indexOf(ui.selected);
  const from = i < 0 ? (delta > 0 ? -1 : 0) : i;
  ui.selected = names[(from + delta + names.length) % names.length];
}

function scroll(delta) {
  if (ui.log) {
    ui.log.follow = false;
    ui.log.scroll += delta;
  } else {
    ui.follow = false;
    ui.scroll += delta;
  }
}

function onMouse(button, x, y, press) {
  if (!press) return;
  if (button === 64) return scroll(-3);
  if (button === 65) return scroll(3);
  if (button !== 0) return;
  if (ui.log) {
    const r = ui.logRect;
    if (!r || x < r.x || x >= r.x + r.w || y < r.y || y >= r.y + r.h) ui.log = null;
    return;
  }
  if (mode !== "workflow") return;
  const name = hitTest(ui.boxes, x, y - ui.graphTop);
  if (name) {
    ui.selected = name;
    void openLog(name);
  }
}

function onKey(key) {
  const page = Math.max(1, rows() - 4);
  if (key === "\u0003") return quit();
  if (ui.log && (key === "\u001b" || key === "q")) ui.log = null;
  else if (key === "\u001b[A" || key === "k") scroll(-1);
  else if (key === "\u001b[B" || key === "j") scroll(1);
  else if (key === "\u001b[5~") scroll(-page);
  else if (key === "\u001b[6~") scroll(page);
  else if (key === "\u001b[F" || key === "\u001b[4~" || key === "G") {
    if (ui.log) ui.log.follow = true;
    else ui.follow = true;
  } else if (mode === "workflow" && !ui.log && (key === "\u001b[C" || key === "\t" || key === "l")) select(1);
  else if (mode === "workflow" && !ui.log && (key === "\u001b[D" || key === "\u001b[Z" || key === "h")) select(-1);
  else if (mode === "workflow" && !ui.log && (key === "\r" || key === " ") && ui.selected) void openLog(ui.selected);
}

function onInput(data) {
  const text = data.toString("utf8");
  const mouse = /\u001b\[<(\d+);(\d+);(\d+)([Mm])/g;
  let rest = text;
  for (const m of text.matchAll(mouse)) onMouse(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - 1, m[4] === "M");
  rest = text.replace(mouse, "");
  for (const key of rest.match(/\u001b\[[0-9;]*[~A-Za-z]|\u001b.?|[^\u001b]/gs) ?? []) onKey(key);
  render();
}

let done = false;
function quit() {
  if (done) return;
  done = true;
  out.write("\u001b[?1000l\u001b[?1006l\u001b[?25h\u001b[?1049l");
  process.exit(0);
}

out.write("\u001b[?1049h\u001b[?25l\u001b[?1000h\u001b[?1006h\u001b[2J");
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", onInput);
process.stdin.resume();
out.on("resize", () => draw());
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);
render();
void stream();
