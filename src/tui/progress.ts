// Progress screen: profile/reason, plan, stage states, review/verifier counters,
// mean task time, ETA, tokens and cost from retained task events.
import type { KeyEvent } from "@opentui/core";
import { renderCacheDiagnostic } from "../output/summary.ts";
import type { TuiState } from "./events.ts";
import { isHelp, isQuit } from "./keys.ts";
import { type Line, wrapLines } from "./view.ts";

export type ProgressAction = { type: "help" } | { type: "quit" } | { type: "none" };

export function handleProgressKey(key: KeyEvent): ProgressAction {
  if (isQuit(key)) return { type: "quit" };
  if (isHelp(key)) return { type: "help" };
  return { type: "none" };
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

function taskTokens(task: TuiState["tasks"][number]): number {
  if (task.reused) return 0;
  const u = task.usage;
  if (u) return u.input + u.cache_read + u.cache_write + u.output + u.reasoning;
  return task.tokens_est ?? 0;
}

export interface ProgressTotals {
  tokens: number;
  costUsd: number | null;
  costComplete: boolean;
  meanTaskMs: number | null;
  etaMs: number | null;
}

export function computeTotals(state: TuiState): ProgressTotals {
  const tasks = state.tasks;
  const tokens = tasks.reduce((sum, t) => sum + taskTokens(t), 0);
  const priced = tasks.filter((t) => t.cost_usd !== undefined && t.cost_usd !== null);
  const costUsd =
    tasks.length > 0 && (priced.length > 0 || tasks.some((t) => t.reused))
      ? priced.reduce((sum, t) => sum + (t.cost_usd ?? 0), 0)
      : null;
  const costComplete = tasks.length > 0 && tasks.every((t) => t.reused || priced.includes(t));
  const durations = tasks.map((t) => t.duration_ms).filter((n): n is number => typeof n === "number");
  const meanTaskMs = durations.length > 0 ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
  const last = tasks[tasks.length - 1];
  const etaMs = !state.terminal && last ? last.remaining_est_ms : null;
  return { tokens, costUsd, costComplete, meanTaskMs, etaMs };
}

function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const STAGE_LABEL: Record<TuiState["stages"][string]["state"], string> = {
  running: "▶ running",
  completed: "✓ done",
};

function liveTurnsSummary(state: TuiState): string | undefined {
  if (state.terminal) return undefined;
  const entries = Object.values(state.liveTurns).sort(
    (a, b) => a.reviewer.localeCompare(b.reviewer) || a.turns - b.turns,
  );
  if (entries.length === 0) return undefined;
  return entries
    .map((lt) =>
      entries.length > 1
        ? `${lt.reviewer} ${lt.turns}/${lt.max_turns} turns`
        : `${lt.turns}/${lt.max_turns} turns`,
    )
    .join(", ");
}
export function progressLines(
  state: TuiState,
  width: number,
  height?: number,
  measure: (text: string) => number = Bun.stringWidth,
): Line[] {
  const lines: Line[] = [];
  const run = state.run;
  lines.push({ text: "revu — progress", fg: "heading", bold: true });
  if (!run) {
    lines.push({ text: "Waiting for run to start…", fg: "muted" });
    return height === undefined ? lines : wrapLines(lines, width, measure).slice(0, Math.max(0, height));
  }
  lines.push({ text: `${run.repo}  ${run.mode}  profile:${run.profile} (${run.reason})` });
  lines.push({
    text: `plan: ${run.plan.chunks} chunks · ${run.plan.reviewers.join(",")} · ${run.plan.review_runs} review runs`,
  });
  lines.push({ text: "" });
  lines.push({ text: "Stages", bold: true });
  const stageNames = Object.keys(state.stages);
  if (stageNames.length === 0) lines.push({ text: "  (none started)" });
  for (const name of stageNames) {
    const s = state.stages[name];
    if (!s) continue;
    const dur = s.duration_ms !== undefined ? `  ${fmtMs(s.duration_ms)}` : "";
    lines.push({
      text: `  ${pad(name, 12)}${STAGE_LABEL[s.state]}${dur}`,
      fg: s.state === "completed" ? "success" : "warning",
    });
  }
  lines.push({ text: "" });
  const turns = liveTurnsSummary(state);
  lines.push({
    text: `review ${state.review.completed}/${state.review.total}   verifier ${state.verifier.completed}/${state.verifier.total}${turns ? `   ${turns}` : ""}`,
  });
  if (state.retries > 0) lines.push({ text: `retries: ${state.retries}`, fg: "warning" });
  const totals = computeTotals(state);
  lines.push({ text: "" });
  const mean = totals.meanTaskMs !== null ? fmtMs(totals.meanTaskMs) : "n/a";
  const eta = totals.etaMs !== null ? fmtMs(totals.etaMs) : state.terminal ? "-" : "n/a";
  lines.push({ text: `mean task time: ${mean}   ETA: ${eta}` });
  const cost =
    totals.costUsd === null
      ? `tokens: ${totals.tokens}`
      : `tokens: ${totals.tokens}   cost: $${totals.costUsd.toFixed(4)}${totals.costComplete ? "" : " (partial, unpriced model present)"}`;
  lines.push({ text: cost });
  const cacheLine = state.terminal
    ? renderCacheDiagnostic(
        state.terminal.stats.cache,
        state.terminal.stats.tasks_reused,
        state.terminal.stats.tasks_total,
      )
    : undefined;
  if (cacheLine)
    lines.push({
      text: cacheLine,
      fg: ["active", "written"].includes(state.terminal?.stats.cache?.status ?? "") ? "success" : "warning",
    });
  lines.push({ text: "" });
  const statusStart = lines.length;
  if (state.terminal) {
    const t = state.terminal;
    const partial = t.type === "run.completed" && t.status === "partial";
    const aborted = t.type === "run.failed" && t.status === "aborted";
    const skipped = state.skipped;
    const label =
      t.type === "run.completed"
        ? skipped
          ? `skipped: ${skipped.reason}`
          : partial
            ? "partial"
            : "completed"
        : aborted
          ? `aborted: ${t.error}`
          : `failed: ${t.error}`;
    lines.push({
      text: `status: ${label}`,
      fg: t.type === "run.completed" ? (skipped || partial ? "warning" : "success") : "error",
      bold: true,
    });
    const counts = t.stats.task_counts;
    if (counts)
      lines.push({
        text: `tasks: planned ${counts.planned}  completed ${counts.completed}  successful ${counts.successful}  failed ${counts.failed}`,
        fg: partial ? "warning" : "success",
      });
  } else {
    lines.push({ text: "status: incomplete (live) — no terminal event yet", fg: "warning", bold: true });
  }
  // Legacy model callers retain logical lines; the mounted viewport uses
  // physical wrapped rows so flex shrinking cannot overlap status and totals.
  if (height === undefined) return lines;
  const rows = Math.max(0, Math.floor(height));
  const body = wrapLines(lines.slice(0, statusStart), width, measure);
  const summary = wrapLines(lines.slice(statusStart), width, measure);
  if (body.length + summary.length <= rows) return [...body, ...summary];
  const visibleSummary = summary.slice(0, Math.max(0, rows - 1));
  const bodyRows = rows - visibleSummary.length;
  if (bodyRows < 3) return [...body.slice(0, bodyRows), ...visibleSummary];
  return [
    ...body.slice(0, bodyRows - 1),
    ...wrapLines([{ text: "… progress details omitted", fg: "muted" }], width, measure).slice(0, 1),
    ...visibleSummary,
  ];
}
