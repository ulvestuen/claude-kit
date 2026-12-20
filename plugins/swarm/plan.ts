// The swarm plan: the workers the coordinator proposes and who hands off to whom. The user approves or adjusts it in a
// dialog (an MCP elicitation, coordinator.ts) before any worker exists; on approval the swarm spawns the workers in stage order.

import { COORDINATOR, HUMAN, validName } from "./router.ts";
import { HARNESSES, type Harness } from "./worker.ts";
import { clean, workflowModel } from "./workflow.mjs";

export type PlanStatus = "proposed" | "approved" | "cancelled";

export interface PlannedWorker {
  name: string;
  role: string;
  brief: string;
  workspace: "inherit" | "worktree";
  harness: Harness;
  model?: string;
  effort?: string;
  /** Members this worker hands its result to: other planned workers, coordinator, or human. */
  handoff: string[];
}

export interface SwarmPlan {
  revision: number;
  status: PlanStatus;
  summary: string;
  workers: PlannedWorker[];
  feedback?: string;
}

export interface PlanInput {
  summary?: string;
  workers: Array<{ name: string; role?: string; brief: string; workspace?: string; harness?: string; model?: string; effort?: string; handoff?: string[] }>;
}

/** Normalize and check a proposed plan; throws with every problem so the coordinator can fix them in one go. */
export function validatePlan(input: PlanInput, options: { maxWorkers: number; taken?: string[]; isRepo: boolean }): Omit<SwarmPlan, "revision" | "status"> {
  const problems: string[] = [];
  const workers: PlannedWorker[] = [];
  const names = new Set<string>();
  const list = Array.isArray(input?.workers) ? input.workers : [];
  if (!list.length) problems.push("Plan at least one worker.");
  if (list.length > options.maxWorkers) problems.push(`The plan has ${list.length} workers; the limit is ${options.maxWorkers}.`);
  for (const raw of list) {
    const name = String(raw?.name ?? "").trim().toLowerCase().replace(/^@/, "");
    if (!validName(name)) problems.push(`Invalid worker name "${raw?.name}": use 1-31 lowercase letters, digits, or dashes, starting with a letter (reserved: coordinator, human, system, all).`);
    else if (names.has(name)) problems.push(`@${name} appears twice.`);
    else if (options.taken?.includes(name)) problems.push(`@${name} already exists in this swarm; choose another name.`);
    names.add(name);
    const harness = (raw?.harness ?? "claude") as Harness;
    if (!HARNESSES.includes(harness)) problems.push(`@${name}: unsupported harness ${raw?.harness}. Choose ${HARNESSES.join(", ")}.`);
    const workspace = raw?.workspace ?? "inherit";
    if (workspace !== "inherit" && workspace !== "worktree") problems.push(`@${name}: workspace must be "inherit" or "worktree".`);
    if (workspace === "worktree" && !options.isRepo) problems.push(`@${name}: workspace "worktree" needs a git repository.`);
    const brief = String(raw?.brief ?? "").trim();
    if (!brief) problems.push(`@${name}: brief is required.`);
    const handoff = [...new Set((Array.isArray(raw?.handoff) ? raw.handoff : []).map((h) => String(h).trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
    workers.push({
      name,
      role: String(raw?.role ?? "").trim(),
      brief,
      workspace: workspace as PlannedWorker["workspace"],
      harness,
      model: raw?.model?.trim() || undefined,
      effort: raw?.effort?.trim() || undefined,
      handoff: handoff.length ? handoff : [COORDINATOR],
    });
  }
  for (const w of workers) {
    for (const h of w.handoff) {
      if (h === w.name) problems.push(`@${w.name} hands off to itself.`);
      else if (h !== COORDINATOR && h !== HUMAN && !names.has(h) && !options.taken?.includes(h)) problems.push(`@${w.name} hands off to @${h}, which is not in the plan.`);
    }
  }
  if (problems.length) throw new Error(`The plan needs changes:\n- ${problems.join("\n- ")}`);
  return { summary: String(input.summary ?? "").trim(), workers };
}

/** Workers in the order they should be spawned: earlier stages first. */
export function spawnOrder(plan: Pick<SwarmPlan, "workers">): PlannedWorker[] {
  const byName = new Map(plan.workers.map((w) => [w.name, w]));
  return spawnOrder.stages(plan).flat().map((name) => byName.get(name)!).filter(Boolean);
}

/** Worker names per stage. Stage one wakes on its brief; later stages wake on the handoff that reaches them. */
spawnOrder.stages = (plan: Pick<SwarmPlan, "workers">): string[][] => workflowModel({ plan: { workers: plan.workers } }).stages.map((s) => s.map((n) => n.name));

/** The brief posted to the board: the coordinator's text plus the approved handoff, so routing matches the plan. */
export function briefFor(worker: PlannedWorker): string {
  // Reporting to @coordinator is already in every worker's rules; spell out only peer handoffs.
  if (worker.handoff.every((h) => h === COORDINATOR)) return worker.brief;
  const missing = worker.handoff.filter((h) => !new RegExp(`(^|[^\\w@])@${h}\\b`).test(worker.brief));
  if (!missing.length) return worker.brief;
  return `${worker.brief}\n\nWhen your part is done, hand over with board_post mentioning ${worker.handoff.map((h) => "@" + h).join(" and ")}.`;
}

/** The plan as editable JSON (the dialog's "edit" choice writes it to a file). */
export function planToText(plan: Pick<SwarmPlan, "summary" | "workers">): string {
  const workers = plan.workers.map(({ name, role, workspace, harness, model, effort, handoff, brief }) => ({ name, role, workspace, harness, ...(model ? { model } : {}), ...(effort ? { effort } : {}), handoff, brief }));
  return JSON.stringify({ summary: plan.summary, workers }, null, 2) + "\n";
}

export function textToPlan(text: string): PlanInput {
  let data: any;
  try {
    data = JSON.parse(text);
  } catch (error: any) {
    throw new Error(`The edited plan is not valid JSON: ${error.message}`);
  }
  if (!data || !Array.isArray(data.workers)) throw new Error('The edited plan needs a "workers" array.');
  return data;
}

/** Plain-text plan for the approval dialog and the tool result. */
export function describePlan(plan: Pick<SwarmPlan, "summary" | "workers">): string {
  const lines = plan.summary ? [plan.summary, ""] : [];
  for (const w of spawnOrder(plan)) {
    const selection = [w.harness, w.workspace, w.model, w.effort && `(${w.effort})`].filter(Boolean).join(" ");
    lines.push(`@${w.name} — ${w.role || "worker"} [${selection}] → ${w.handoff.map((h) => "@" + h).join(", ")}`);
  }
  return lines.join("\n");
}

const HARNESS_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity CLI", pi: "Pi" };

/** The approval dialog's text: the workflow by stage, then every worker's selection, handoff, and full brief. */
export function planReviewText(goal: string, plan: SwarmPlan): string {
  const byName = new Map(plan.workers.map((w) => [w.name, w]));
  const lines = [`Approve swarm plan r${plan.revision}? Nothing runs before you approve.`, `Goal: ${clean(goal, true)}`];
  if (plan.summary) lines.push(`Plan: ${clean(plan.summary, true)}`);
  lines.push("", "@coordinator briefs:");
  spawnOrder.stages(plan).forEach((stage, i) => {
    lines.push("", `Stage ${i + 1}${i === 0 ? " (starts at once)" : " (starts on a handoff)"}`);
    for (const w of stage.map((n) => byName.get(n)!).filter(Boolean)) {
      const selection = [HARNESS_NAMES[w.harness] ?? w.harness, w.workspace === "worktree" ? "worktree" : "shared checkout", w.model, w.effort && `effort ${w.effort}`].filter(Boolean).join(" · ");
      lines.push(`  @${w.name}${w.role ? ` — ${clean(w.role, true)}` : ""}`, `    ${selection} → ${w.handoff.map((h) => "@" + h).join(", ")}`);
      for (const line of clean(w.brief).split("\n")) lines.push(`    ${line}`);
    }
  });
  lines.push("", "@coordinator collects results, merges branches, and reports.");
  return lines.join("\n");
}
