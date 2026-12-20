export interface PlanWorker {
  name: string;
  role?: string;
  brief?: string;
  workspace?: "inherit" | "worktree";
  harness?: string;
  model?: string;
  effort?: string;
  handoff?: string[];
}

export interface PlanLike {
  status?: string;
  summary?: string;
  workers: PlanWorker[];
}

export interface WorkflowNode {
  name: string;
  role: string;
  brief: string;
  planned: boolean;
  state?: string;
  harness?: string;
  workspace?: string;
  branch?: string;
  model?: string;
  effort?: string;
  problem?: string;
  targets: Map<string, { planned: boolean; messages: number }>;
}

export interface WorkflowModel {
  stages: WorkflowNode[][];
  nodes: WorkflowNode[];
  status?: string;
  summary: string;
  coordinatorState?: string;
}

export type Styler = (text: string) => string;
export interface Style {
  accent?: Styler;
  dim?: Styler;
  muted?: Styler;
  ok?: Styler;
  warn?: Styler;
  err?: Styler;
  bold?: Styler;
}

export interface Box {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export const COORDINATOR: string;
export function clean(text: unknown, singleLine?: boolean): string;
export function charWidth(ch: string): number;
export function width(text: string): number;
export function fit(text: string, cols: number): string;
export function padAnsi(line: string, cols: number): string;
export function truncateAnsi(line: string, max: number): string;
export function wrap(text: string, cols: number): string[];
export function workflowModel(input?: { plan?: PlanLike | null; members?: Array<{ name: string; state?: string; harness?: string; workspace?: string; branch?: string; model?: string; effort?: string; problem?: string }>; board?: Array<{ from: string; mentions?: string[]; kind?: string }> }): WorkflowModel;
export function layoutWorkflow(model: WorkflowModel, cols: number, options?: { style?: Style; selected?: string; compact?: boolean }): { lines: string[]; boxes: Box[] };
export function hitTest(boxes: Box[], x: number, y: number): string | undefined;
export function clock(ts: unknown): string;
export function boardLines(messages: Array<{ id: number; ts: string; from: string; mentions?: string[]; kind: string; body: string }>, cols: number, style?: Style): string[];
export function worklogLines(records: unknown[], cols: number, style?: Style, live?: string): string[];
