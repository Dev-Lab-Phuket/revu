// Dashboard screen: recent + in-flight runs, per-repo learning counts, doctor summary.
// Pure model + line builders here; app.ts mounts them onto renderables.
import type { KeyEvent } from "@opentui/core";
import type { TaskCounts } from "../types.ts";
import { isDown, isEnter, isHelp, isQuit, isUp } from "./keys.ts";
import type { ThemeToken } from "./theme.ts";
import type { Line } from "./view.ts";

export interface DashboardRunRow {
  id: string;
  repo: string;
  pr: number | null;
  mode: string;
  profile: string;
  status: "running" | "completed" | "partial" | "failed" | "aborted" | "refused";
  findings_n: number;
  tokens: number;
  cost_usd: number | null;
  cost_complete: boolean;
  started_at: string;
  progress?: { completed: number; planned: number };
  task_counts?: TaskCounts;
}

export interface DashboardModel {
  runs: DashboardRunRow[];
  /** repo -> learning count */
  learningCounts: Record<string, number>;
  doctorSummary: string;
}

export type DashboardAction =
  | { type: "move"; index: number }
  | { type: "open"; runId: string }
  | { type: "help" }
  | { type: "quit" }
  | { type: "none" };

export function clampIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(index, 0), count - 1);
}

export function handleDashboardKey(
  model: DashboardModel,
  selectedIndex: number,
  key: KeyEvent,
): DashboardAction {
  const count = model.runs.length;
  if (isQuit(key)) return { type: "quit" };
  if (isHelp(key)) return { type: "help" };
  if (isDown(key)) return { type: "move", index: clampIndex(selectedIndex + 1, count) };
  if (isUp(key)) return { type: "move", index: clampIndex(selectedIndex - 1, count) };
  if (isEnter(key) && count > 0) {
    const row = model.runs[clampIndex(selectedIndex, count)];
    if (row) return { type: "open", runId: row.id };
  }
  return { type: "none" };
}

const STATUS_COLOR: Record<DashboardRunRow["status"], ThemeToken> = {
  running: "warning",
  partial: "warning",
  completed: "success",
  failed: "error",
  aborted: "warning",
  refused: "warning",
};

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function formatCost(row: Pick<DashboardRunRow, "cost_usd" | "cost_complete">): string {
  if (row.cost_usd === null || row.cost_usd === undefined) return "tokens only";
  return `$${row.cost_usd.toFixed(row.cost_usd < 1 ? 4 : 2)}${row.cost_complete ? "" : "*"}`;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function runRowLine(row: DashboardRunRow, selected: boolean, wide: boolean, width: number): Line {
  const id = row.id.slice(0, 8);
  const ref = row.pr !== null ? `#${row.pr}` : "";
  const progress = row.progress ? ` ${row.progress.completed}/${row.progress.planned}` : "";
  const counts = row.task_counts
    ? ` done ${row.task_counts.completed}/${row.task_counts.planned} failed ${row.task_counts.failed}`
    : "";
  const marker = selected ? "▸ " : "  ";
  const text = wide
    ? `${marker + pad(row.status, 9)} ${id}${counts}  ${pad(row.mode, 7)} ${pad(row.profile, 9)} findings:${pad(String(row.findings_n), 3)} tokens:${pad(formatTokens(row.tokens), 6)} cost:${pad(formatCost(row), 11)}${progress}  ${row.repo}${ref}`
    : `${marker + pad(row.status, 9)} ${id}${counts}${progress}  f:${row.findings_n} ${formatTokens(row.tokens)}`;
  // A single run row never wraps: truncate instead so a long repo name
  // cannot overflow past the terminal edge or into the next row.
  const bounded = text.length > width ? text.slice(0, Math.max(0, width)) : text;
  return selected
    ? { text: bounded, fg: "selection_fg", bg: "selection_bg" }
    : { text: bounded, fg: STATUS_COLOR[row.status] };
}

/** Title, doctor summary and the "Runs" heading (or empty-state message) —
 * always shown, never part of the scrollable run list window. */
export function dashboardHeaderLines(model: DashboardModel): Line[] {
  const lines: Line[] = [];
  lines.push({ text: "revu — dashboard", fg: "heading", bold: true });
  lines.push({ text: model.doctorSummary || "doctor: no data", fg: "muted" });
  lines.push({ text: "" });
  if (model.runs.length === 0) {
    lines.push({ text: "No runs yet. Run `revu branch` or `revu staged` to start one." });
  } else {
    lines.push({ text: "Runs (recent + in-flight)", bold: true });
  }
  return lines;
}

/** One row per run — the scrollable part of the dashboard, windowed by the caller. */
export function dashboardRunRows(model: DashboardModel, selectedIndex: number, width: number): Line[] {
  if (model.runs.length === 0) return [];
  const wide = width >= 78;
  const selected = clampIndex(selectedIndex, model.runs.length);
  return model.runs.map((row, i) => runRowLine(row, i === selected, wide, width));
}

/** Per-repo learning counts — always shown, never part of the scrollable window. */
export function dashboardFooterLines(model: DashboardModel): Line[] {
  const lines: Line[] = [];
  lines.push({ text: "" });
  lines.push({ text: "Learnings by repo", bold: true });
  const repos = Object.keys(model.learningCounts).sort();
  if (repos.length === 0) lines.push({ text: "  none recorded" });
  else for (const repo of repos) lines.push({ text: `  ${repo}: ${model.learningCounts[repo]}` });
  return lines;
}

export function dashboardLines(model: DashboardModel, selectedIndex: number, width: number): Line[] {
  return [
    ...dashboardHeaderLines(model),
    ...dashboardRunRows(model, selectedIndex, width),
    ...dashboardFooterLines(model),
  ];
}
