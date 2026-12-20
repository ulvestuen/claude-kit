// Text rendering of a swarm, shared by `/swarm plan` (coordinator.ts) and the terminal viewer panes (viewer.mjs): the
// workflow graph, the board, and a worker's worklog. Dependency-free plain JavaScript so `node viewer.mjs` runs without
// a TypeScript loader. Styling is injected: `/swarm plan` renders plain text, the viewer passes ANSI.
// Types: workflow.d.mts.

export const COORDINATOR = "coordinator";
const OUTSIDE = new Set([COORDINATOR, "human", "system", "all"]);
const id = (s) => s;

/** Remove terminal escape sequences and control characters from untrusted text (board posts, briefs, transcripts). */
export function clean(text, singleLine = false) {
  let s = String(text ?? "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]?/g, "")
    .replace(/\t/g, "  ")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, "");
  if (singleLine) s = s.replace(/\s*\n\s*/g, " ").trim();
  return s;
}

/** Terminal columns of one code point: 0 for combining marks, 2 for wide CJK and emoji, else 1. */
export function charWidth(ch) {
  const c = ch.codePointAt(0);
  if ((c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || (c >= 0xfe00 && c <= 0xfe0f)) return 0;
  if ((c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd)) return 2;
  return 1;
}

/** Visible columns of plain text. */
export function width(text) {
  let n = 0;
  for (const ch of text) n += charWidth(ch);
  return n;
}

/** Pad or cut plain text to exactly `cols` columns. */
export function fit(text, cols) {
  if (cols <= 0) return "";
  if (width(text) <= cols) return text + " ".repeat(cols - width(text));
  let out = "";
  let n = 0;
  for (const ch of text) {
    const w = charWidth(ch);
    if (n + w > cols - 1) break;
    out += ch;
    n += w;
  }
  return out + "…" + " ".repeat(Math.max(0, cols - 1 - n));
}

/** Cut a styled line to `width` visible columns, keeping escape sequences and resetting style at the end. */
export function truncateAnsi(line, max) {
  let out = "";
  let cols = 0;
  for (let i = 0; i < line.length; ) {
    if (line[i] === "\u001b") {
      const m = /^\u001b\[[0-?]*[ -/]*[@-~]/.exec(line.slice(i));
      if (m) {
        out += m[0];
        i += m[0].length;
        continue;
      }
    }
    const ch = String.fromCodePoint(line.codePointAt(i));
    if (cols + charWidth(ch) > max) break;
    out += ch;
    cols += charWidth(ch);
    i += ch.length;
  }
  return out + "\u001b[0m";
}

/** Cut or pad a styled line to exactly `cols` visible columns. */
export function padAnsi(line, cols) {
  const cut = truncateAnsi(line, cols);
  const visible = width(cut.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ""));
  return cut + " ".repeat(Math.max(0, cols - visible));
}

/** Word-wrap plain text to `width` columns; hard-breaks long words. Keeps blank lines. */
export function wrap(text, cols) {
  const out = [];
  cols = Math.max(2, cols);
  for (const para of clean(text).split("\n")) {
    let line = "";
    for (const word of para.split(/ +/)) {
      let piece = word;
      while (width(piece) > cols) {
        if (line) {
          out.push(line);
          line = "";
        }
        let head = "";
        for (const ch of piece) {
          if (width(head + ch) > cols) break;
          head += ch;
        }
        out.push(head);
        piece = piece.slice(head.length);
      }
      if (!line) line = piece;
      else if (width(line) + 1 + width(piece) <= cols) line += " " + piece;
      else {
        out.push(line);
        line = piece;
      }
    }
    out.push(line);
  }
  return out;
}

/**
 * Merge the plan, the live roster, and observed board handoffs into stages. A worker's stage is the longest chain of
 * handoffs that leads to it; a review loop (builder → verifier → builder) keeps the direction found first.
 */
export function workflowModel({ plan, members = [], board = [] } = {}) {
  const nodes = new Map();
  const node = (name) => {
    if (!nodes.has(name)) nodes.set(name, { name, role: "", brief: "", planned: false, targets: new Map() });
    return nodes.get(name);
  };
  for (const w of plan?.workers ?? []) {
    if (OUTSIDE.has(w.name)) continue;
    const n = Object.assign(node(w.name), { role: w.role ?? "", brief: w.brief ?? "", harness: w.harness ?? "claude", workspace: w.workspace ?? "inherit", model: w.model, effort: w.effort, planned: true });
    for (const t of w.handoff ?? []) if (t !== w.name) n.targets.set(t, { planned: true, messages: 0 });
  }
  for (const m of members) {
    if (OUTSIDE.has(m.name)) continue;
    const n = node(m.name);
    Object.assign(n, { state: m.state, harness: m.harness ?? n.harness ?? "claude", workspace: m.workspace ?? n.workspace, branch: m.branch, model: m.model ?? n.model, effort: m.effort ?? n.effort, problem: m.problem });
  }
  for (const msg of board) {
    const from = nodes.get(msg.from);
    if (!from || msg.kind === "system") continue;
    for (const t of msg.mentions ?? []) {
      if (t === msg.from || !(nodes.has(t) || t === COORDINATOR || t === "human")) continue;
      const edge = from.targets.get(t) ?? { planned: false, messages: 0 };
      edge.messages++;
      from.targets.set(t, edge);
    }
  }
  const list = [...nodes.values()];
  const next = (n) => [...n.targets.keys()].filter((t) => nodes.has(t));
  const incoming = new Set(list.flatMap(next));
  const roots = [...list.filter((n) => !incoming.has(n.name)), ...list];
  const seen = new Map();
  const back = new Set();
  const visit = (name) => {
    seen.set(name, 1);
    for (const t of next(nodes.get(name))) {
      if (seen.get(t) === 1) back.add(`${name}>${t}`);
      else if (!seen.has(t)) visit(t);
    }
    seen.set(name, 2);
  };
  for (const n of roots) if (!seen.has(n.name)) visit(n.name);
  const level = new Map(list.map((n) => [n.name, 0]));
  for (let i = 0; i < list.length; i++) {
    for (const n of list) for (const t of next(n)) if (!back.has(`${n.name}>${t}`)) level.set(t, Math.max(level.get(t), level.get(n.name) + 1));
  }
  const stages = [];
  for (const n of list) (stages[level.get(n.name)] ??= []).push(n);
  const coordinator = members.find((m) => m.name === COORDINATOR);
  return { stages: stages.filter(Boolean), nodes: list, status: plan?.status, summary: plan?.summary ?? "", coordinatorState: coordinator?.state };
}

const STATE_TONE = { working: "warn", waiting: "ok", blocked: "warn", failed: "err", killed: "err", stopped: "muted", planned: "accent", starting: "muted" };
const HARNESS = { pi: "Pi", claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

function shortModel(model) {
  if (!model) return "";
  const slash = model.indexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

/**
 * Render the model as one row of boxes per stage, top to bottom, between the coordinator that briefs the workers and
 * the coordinator that collects results. Returns styled lines and each worker's box (0-based line `y`, column `x`)
 * so a viewer can map mouse clicks to workers.
 */
export function layoutWorkflow(model, cols, options = {}) {
  const st = { accent: id, dim: id, muted: id, ok: id, warn: id, err: id, bold: id, ...options.style };
  const tone = (state, text) => (st[STATE_TONE[state]] ?? id)(text);
  const total = Math.max(16, cols);
  const lines = [];
  const boxes = [];
  const head = st.bold(st.accent(`@${COORDINATOR}`)) + (model.coordinatorState ? " " + tone(model.coordinatorState, model.coordinatorState) : "");
  const count = model.nodes.length;
  lines.push(head + st.dim(count ? ` briefs ${count} worker${count === 1 ? "" : "s"}` : " has not planned any workers yet"));
  const perRow = Math.max(1, Math.floor((total + 1) / 27));
  model.stages.forEach((stage, s) => {
    lines.push(st.muted(`  │ stage ${s + 1}${s === 0 ? "" : " (after a handoff)"}`));
    for (let i = 0; i < stage.length; i += perRow) {
      const row = stage.slice(i, i + perRow);
      const boxW = Math.min(44, Math.floor((total - (row.length - 1)) / row.length));
      const cw = Math.max(1, boxW - 4);
      const top = lines.length;
      // Compact boxes drop the harness/model line and merge the role with the handoff, for short terminals.
      const compact = Boolean(options.compact);
      const height = compact ? 4 : 6;
      const rows = Array.from({ length: height }, () => []);
      row.forEach((n, j) => {
        const selected = options.selected === n.name;
        const border = selected ? (t) => st.bold(st.accent(t)) : n.state === "working" ? st.warn : st.muted;
        const state = n.state ?? (n.planned ? (model.status === "approved" ? "starting" : "planned") : "");
        const showState = state && cw > state.length + 4;
        const name = fit("@" + n.name, showState ? cw - state.length - 1 : cw);
        const line1 = (selected ? st.bold(st.accent(name)) : st.bold(name)) + (showState ? " " + tone(n.state ?? state, state) : "");
        const where = n.workspace === "worktree" ? "worktree" : "shared";
        const meta = [HARNESS[n.harness ?? "claude"] ?? n.harness, where, shortModel(n.model) + (n.effort ? ` (${n.effort})` : "")].filter(Boolean).join(" · ");
        const role = clean(n.problem || n.role || n.brief || "", true) || "—";
        const targets = [...n.targets].map(([t, e]) => `@${t}${e.messages ? " ✓" : ""}`).join(" ");
        const handoff = targets ? "→ " + targets : "→ (no handoff)";
        const body = compact
          ? [line1, st.muted(fit(`${HARNESS[n.harness ?? "claude"] ?? n.harness} · ${where} ${handoff}`, cw))]
          : [line1, st.dim(fit(meta, cw)), (n.problem ? st.warn : id)(fit(role, cw)), st.muted(fit(handoff, cw))];
        rows[0].push(border("┌" + "─".repeat(boxW - 2) + "┐"));
        body.forEach((b, k) => rows[k + 1].push(border("│ ") + b + border(" │")));
        rows[height - 1].push(border("└" + "─".repeat(boxW - 2) + "┘"));
        boxes.push({ name: n.name, x: j * (boxW + 1), y: top, w: boxW, h: height });
      });
      for (const r of rows) lines.push(r.join(" "));
    }
  });
  lines.push(st.muted("  ▼"));
  lines.push(st.bold(st.accent(`@${COORDINATOR}`)) + st.dim(" collects results, merges branches, reports"));
  return { lines, boxes };
}

/** The worker whose box contains (x, y), if any. */
export function hitTest(boxes, x, y) {
  return boxes.find((b) => x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)?.name;
}

export function clock(ts) {
  const d = new Date(ts);
  return isNaN(d.getTime()) ? "" : d.toTimeString().slice(0, 8);
}

/** Board messages as wrapped, styled lines, oldest first. */
export function boardLines(messages, cols, style = {}) {
  const st = { accent: id, dim: id, muted: id, warn: id, bold: id, ...style };
  const out = [];
  for (const m of messages) {
    const to = m.mentions?.length ? " → " + m.mentions.map((x) => "@" + x).join(" ") : "";
    const sender = m.from === "system" ? st.muted("@system") : m.from === COORDINATOR || m.from === "human" ? st.bold(st.accent("@" + m.from)) : st.bold("@" + m.from);
    out.push(`${st.dim(`#${m.id} ${clock(m.ts)}`)} ${sender}${st.accent(to)}${m.kind !== "message" ? st.dim(` [${m.kind}]`) : ""}`);
    for (const line of wrap(m.body, cols - 2)) out.push("  " + (m.from === "system" ? st.muted(line) : line));
    out.push("");
  }
  return out;
}

const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "");
const oneLine = (v, n) => fit(clean(typeof v === "string" ? v : JSON.stringify(v) ?? "", true), n).trimEnd();

/** A worker's transcript records as wrapped, styled lines, like the web UI's transcript drawer. */
export function worklogLines(records, cols, style = {}, live = "") {
  const st = { accent: id, dim: id, muted: id, ok: id, warn: id, err: id, bold: id, ...style };
  const w = Math.max(10, cols);
  const out = [];
  const label = (text, tone = st.dim) => out.push(tone(fit(text, w).trimEnd()));
  const body = (text, tone = id, indent = 2) => {
    for (const line of wrap(text, w - indent)) out.push(" ".repeat(indent) + tone(line));
  };
  for (const r of records) {
    switch (r?.type) {
      case "wake": {
        const headers = clean(r.text).split("\n").filter((l) => l.startsWith("--- #"));
        label(`▸ woken ${clock(r.ts)} with ${headers.length} board message${headers.length === 1 ? "" : "s"}`, st.accent);
        for (const h of headers.slice(-6)) body(h.slice(4).replace(/^(#\d+) (\S+)/, (_m, n, ts) => `${n} ${clock(ts)}`), st.dim);
        break;
      }
      case "tool_execution_start":
        label(`  tool ${r.toolName} ${oneLine(r.args, w)}`, st.muted);
        break;
      case "tool_execution_end": {
        const first = clean(textOf(r.result?.content)).split("\n").find((l) => l.trim()) ?? "(no text output)";
        label(`  ${r.isError ? "error" : "result"} ${r.toolName}${r.durationMs != null ? ` ${Math.round(r.durationMs)}ms` : ""}: ${first}`, r.isError ? st.err : st.dim);
        break;
      }
      case "message_end": {
        const m = r.message;
        if (m?.role !== "assistant") break;
        label(`assistant ${clock(r.ts)}${m.errorMessage ? " · " + clean(m.errorMessage, true) : ""}`, m.errorMessage ? st.err : (t) => st.bold(st.accent(t)));
        for (const c of m.content ?? []) {
          if (c.type === "text" && c.text?.trim()) body(c.text);
          else if (c.type === "thinking" && c.thinking) label(`  (thinking: ${oneLine(c.thinking, w)})`, st.muted);
          else if (c.type === "toolCall") label(`  → calls ${c.name}`, st.muted);
        }
        break;
      }
      case "agent_settled":
        label(`— turn settled${r.aborted ? " (aborted)" : ""} · waiting ${clock(r.ts)}`, st.ok);
        out.push("");
        break;
      case "agent_start":
        label(`worker started ${clock(r.ts)}`, st.muted);
        break;
      case "turn_cancelled":
        label(`— turn cancelled ${clock(r.ts)}`, st.warn);
        out.push("");
        break;
      case "native_session":
        label(`${r.resumed ? "native session resumed" : "native session started"} ${clock(r.ts)}`, st.muted);
        break;
      case "turn_failed":
        label(`— turn failed [${r.failure}]`, st.err);
        body(r.reason ?? "", st.err);
        out.push("");
        break;
      case "exit":
      case "extension_error":
      case "auto_retry_start":
        label(`${r.type}: ${oneLine({ ...r, type: undefined, ts: undefined }, w)}`, st.warn);
        break;
    }
  }
  if (!out.length) out.push(st.muted("No activity yet."));
  if (live.trim()) {
    label("assistant (streaming)", st.accent);
    body(live.slice(-4000), st.dim);
  }
  return out;
}
