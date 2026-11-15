// Pure TUI model tests: reducers and line builders, no renderer required.
import { describe, expect, test } from "bun:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { RGBA } from "@opentui/core";
import type { OutputEvent } from "../src/output/protocol.ts";
import { ASK_MAX_QUESTION_CODE_POINTS, applyAskInputKeystroke } from "../src/tui/app.ts";
import {
  type DashboardModel,
  type DashboardRunRow,
  clampIndex as dClamp,
  dashboardLines,
  dashboardRunRows,
  formatCost,
  formatTokens,
  handleDashboardKey,
} from "../src/tui/dashboard.ts";
import { initialTuiState, reduceEvent } from "../src/tui/events.ts";
import {
  applyFilterKeystroke,
  detailLines,
  clampIndex as fClamp,
  findingsHeaderLines,
  findingsRowLines,
  handleFindingsListKey,
  parseFilter,
  sortFindings,
  visibleFindings,
} from "../src/tui/findings.ts";
import { helpLines } from "../src/tui/help.ts";
import { isCharShift, isHelp } from "../src/tui/keys.ts";
import {
  conflictsLines,
  defaultPatternForScope,
  editLearningLines,
  handleEditInputKey,
  handleLearningsListKey,
  handlePromotionPreviewKey,
  handleRemoveConfirmKey,
  learningRowLine,
  learningsHeaderLines,
  learningsRowLines,
  nextEditField,
  nextLearningScope,
  promotionPreviewLines,
  removeConfirmLines,
  validateLearningPattern,
} from "../src/tui/learnings.ts";
import { computeTotals, progressLines } from "../src/tui/progress.ts";
import { filetypeForPath } from "../src/tui/syntax.ts";
import type { Theme, ThemeColor, ThemeToken } from "../src/tui/theme.ts";
import {
  type ThemePickerOpen,
  handleThemePickerKey,
  themePickerDiagnosticsLines,
  themePickerHint,
  themePickerRowLines,
  themePickerStatusLines,
  themePickerTitleLine,
} from "../src/tui/theme-picker.ts";
import { resolveThemePalette } from "../src/tui/theme-render.ts";
import {
  handleProposalReviewKey,
  handleTriageIdleKey,
  outcomeColor,
  proposalLines,
  triageModalHint,
  triageOutcomeLine,
  triageReceiptLine,
  undoStatusMessage,
} from "../src/tui/triage.ts";
import { clampScroll, keepVisible, windowOf, wrapLine, wrapLines } from "../src/tui/view.ts";
import type { Finding, Learning } from "../src/types.ts";

function key(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    ctrl: false,
    meta: false,
    shift: false,
    sequence: name.length === 1 ? name : "",
    ...extra,
  } as unknown as Parameters<typeof handleDashboardKey>[2];
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: overrides.id ?? "f1",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 10,
    title: "Off by one",
    body: "explanation",
    confidence: 0.9,
    verdict: "real",
    ...overrides,
  };
}

const plan = {
  chunks: 1,
  reviewers: ["correctness"] as const,
  samples: { correctness: 1, guidelines: 0, security: 0 },
  review_runs: 2,
};
function event(type: OutputEvent["type"], value: Record<string, unknown> = {}): OutputEvent {
  return { type, ts: "2026-09-06T00:00:00.000Z", run_id: "r", ...value } as OutputEvent;
}

describe("dashboard model", () => {
  const row: DashboardRunRow = {
    id: "run-12345678",
    repo: "owner/repo",
    pr: 42,
    mode: "pr",
    profile: "standard",
    status: "completed",
    findings_n: 3,
    tokens: 12000,
    cost_usd: 0.5,
    cost_complete: true,
    started_at: "2026-09-06T00:00:00.000Z",
  };
  const model: DashboardModel = {
    runs: [row],
    learningCounts: { "owner/repo": 4 },
    doctorSummary: "doctor: ok",
  };

  test("formats tokens and cost", () => {
    expect(formatTokens(950)).toBe("950");
    expect(formatTokens(12000)).toBe("12.0k");
    expect(formatTokens(2_500_000)).toBe("2.5m");
    expect(formatCost({ cost_usd: null, cost_complete: false })).toBe("tokens only");
    expect(formatCost({ cost_usd: 0.5, cost_complete: true })).toBe("$0.5000");
    expect(formatCost({ cost_usd: 0.5, cost_complete: false })).toBe("$0.5000*");
  });

  test("j/k clamp selection, enter opens the selected run", () => {
    expect(dClamp(5, 1)).toBe(0);
    expect(handleDashboardKey(model, 0, key("j"))).toEqual({ type: "move", index: 0 });
    expect(handleDashboardKey(model, 0, key("return"))).toEqual({ type: "open", runId: "run-12345678" });
    expect(handleDashboardKey(model, 0, key("q"))).toEqual({ type: "quit" });
    expect(handleDashboardKey(model, 0, key("?"))).toEqual({ type: "help" });
  });

  test("renders repo, run row and learning counts", () => {
    const lines = dashboardLines(model, 0, 100).map((l) => l.text);
    expect(lines.some((l) => l.includes("owner/repo#42"))).toBe(true);
    expect(lines.some((l) => l.includes("owner/repo: 4"))).toBe(true);
    expect(lines.some((l) => l.includes("doctor: ok"))).toBe(true);
  });

  test("empty run list still renders a helpful message", () => {
    const lines = dashboardLines({ runs: [], learningCounts: {}, doctorSummary: "" }, 0, 100).map(
      (l) => l.text,
    );
    expect(lines.some((l) => l.includes("No runs yet"))).toBe(true);
  });

  test("run rows never exceed the terminal width, even with a very long repo name", () => {
    const longRepo: DashboardModel = {
      runs: [{ ...row, repo: "owner/".padEnd(200, "x") }],
      learningCounts: {},
      doctorSummary: "",
    };
    const rows = dashboardRunRows(longRepo, 0, 40);
    for (const row of rows) expect(row.text.length).toBeLessThanOrEqual(40);
  });

  test("partial status renders distinctly with exact task counts, no overflow at narrow width", () => {
    const partialRow: DashboardRunRow = {
      ...row,
      status: "partial",
      task_counts: { planned: 8, completed: 5, successful: 3, failed: 2 },
    };
    const wideLines = dashboardRunRows(
      { runs: [row, partialRow], learningCounts: {}, doctorSummary: "" },
      0,
      100,
    );
    expect(wideLines[1]?.text).toContain("partial");
    expect(wideLines[1]?.text).toContain("done 5/8 failed 2");
    expect(wideLines[1]?.fg).toBe("warning");

    const narrowLines = dashboardRunRows(
      { runs: [row, partialRow], learningCounts: {}, doctorSummary: "" },
      0,
      24,
    );
    for (const line of narrowLines) expect(line.text.length).toBeLessThanOrEqual(24);
    expect(narrowLines[1]?.text).toContain("partial");
  });
});

describe("progress model", () => {
  test("computes tokens, cost completeness, mean time and ETA from tasks", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(
      state,
      event("task.completed", {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 100,
        findings_n: 0,
        completed: 1,
        total: 2,
        usage: { input: 1, cache_read: 1, cache_write: 1, output: 1, reasoning: 1, turns: 1 },
        cost_usd: 0.01,
        remaining_est_ms: 100,
      }),
    );
    state = reduceEvent(
      state,
      event("task.completed", {
        reviewer: "correctness",
        chunk: 2,
        sample: 1,
        duration_ms: 200,
        findings_n: 0,
        completed: 2,
        total: 2,
        usage: { input: 2, cache_read: 2, cache_write: 2, output: 2, reasoning: 2, turns: 2 },
        cost_usd: null,
        remaining_est_ms: 0,
      }),
    );
    const totals = computeTotals(state);
    expect(totals.tokens).toBe(5 + 10);
    expect(totals.costUsd).toBe(0.01);
    expect(totals.costComplete).toBe(false);
    expect(totals.meanTaskMs).toBe(150);
    expect(totals.etaMs).toBe(0);
  });

  test("missing terminal event never reads as success", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    const lines = progressLines(state, 100).map((l) => l.text);
    expect(lines.some((l) => l.includes("incomplete (live)"))).toBe(true);
    state = reduceEvent(state, event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 }));
    const doneLines = progressLines(state, 100).map((l) => l.text);
    expect(doneLines.some((l) => l.includes("status: completed"))).toBe(true);
  });

  test("Unicode progress wrapping budgets cells and preserves whole graphemes", () => {
    const reason = "界👩‍💻🙂é".repeat(30);
    const state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "o/r",
        profile: "standard",
        reason,
        plan,
      }),
    );
    for (const width of [1, 2, 7, 60]) {
      const rows = progressLines(state, width, 1000);
      expect(rows.every((row) => Bun.stringWidth(row.text) <= width)).toBe(true);
      const text = rows.map((row) => row.text).join("");
      expect(text).not.toContain("�");
      expect(text.replaceAll("👩‍💻", "")).not.toMatch(/[👩💻\u200d]/u);
      if (width >= 2) expect(text).toContain(reason);
      const bounded = progressLines(state, width, 8);
      expect(bounded.length).toBeLessThanOrEqual(8);
      expect(bounded.every((row) => Bun.stringWidth(row.text) <= width)).toBe(true);
    }
  });

  test("progress viewport wraps before bounding and prioritizes terminal or live status", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "o/r",
        profile: "standard",
        reason: "reason\n".repeat(80),
        plan,
      }),
    );
    for (const height of [0, 1, 2, 5, 10]) {
      const rows = progressLines(state, 60, height);
      expect(rows.length).toBeLessThanOrEqual(height);
      expect(rows.every((row) => !row.text.includes("\n") && row.text.length <= 60)).toBe(true);
      if (height >= 2) expect(rows.map((row) => row.text).join(" ")).toContain("status: incomplete (live)");
    }
    const tinyRows = progressLines(state, 8, 14);
    expect(tinyRows.length).toBeLessThanOrEqual(14);
    expect(tinyRows.every((row) => row.text.length <= 8)).toBe(true);
    state = reduceEvent(
      state,
      event("run.failed", { error: "failure ".repeat(40), stats: { findings_n: 0 } }),
    );
    const rows = progressLines(state, 60, 5);
    expect(rows).toHaveLength(5);
    expect(rows[0]?.text).toBe("revu — progress");
    expect(rows[1]?.text).toContain("status: failed:");
    expect(progressLines(initialTuiState(), 60, 1)).toHaveLength(1);
  });

  test("cache: active shows N/M tasks reused with success styling", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(
      state,
      event("run.completed", {
        stats: {
          findings_n: 0,
          cache: { status: "active", reason: null, reused: 2, total: 5 },
          tasks_reused: 2,
          tasks_total: 5,
        },
        exit_code: 0,
      }),
    );
    const lines = progressLines(state, 100);
    const cacheLine = lines.find((l) => l.text.includes("tasks reused"));
    expect(cacheLine?.text).toBe("local cache: 2/5 tasks reused");
    expect(cacheLine?.fg).toBe("success");
  });

  test("cache: off shows reason with warning styling, no task counts required", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(
      state,
      event("run.completed", {
        stats: { findings_n: 0, cache: { status: "off", reason: "--no-cache", reused: 0, total: 0 } },
        exit_code: 0,
      }),
    );
    const lines = progressLines(state, 100);
    const cacheLine = lines.find((l) => l.text.startsWith("local cache:"));
    expect(cacheLine?.text).toBe("local cache: off (--no-cache)");
    expect(cacheLine?.fg).toBe("warning");
  });

  test("cache: write_skipped preserves reuse counts alongside the reason", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(
      state,
      event("run.completed", {
        stats: {
          findings_n: 0,
          cache: { status: "write_skipped", reason: "backend failure", reused: 3, total: 4 },
          tasks_reused: 3,
          tasks_total: 4,
        },
        exit_code: 0,
      }),
    );
    const lines = progressLines(state, 100);
    const cacheLine = lines.find((l) => l.text.startsWith("local cache:"));
    expect(cacheLine?.text).toBe("local cache: 3/4 tasks reused; write skipped (backend failure)");
    expect(cacheLine?.fg).toBe("warning");
  });

  test("cache: absent (historical run) omits the line entirely, not off", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(state, event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 }));
    const lines = progressLines(state, 100);
    expect(lines.some((l) => l.text.startsWith("local cache:"))).toBe(false);
  });

  test("skipped run shows the retained skip reason distinctly, never as plain completed", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(state, event("run.skipped", { reason: "trivial change: docs only" }));
    state = reduceEvent(state, event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 }));
    const lines = progressLines(state, 100);
    const statusLine = lines.find((l) => l.text.startsWith("status:"));
    expect(statusLine?.text).toBe("status: skipped: trivial change: docs only");
    expect(statusLine?.fg).toBe("warning");
  });

  test("partial terminal status renders distinctly with exact task counts", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(
      state,
      event("run.completed", {
        status: "partial",
        stats: { findings_n: 0, task_counts: { planned: 8, completed: 5, successful: 3, failed: 2 } },
        exit_code: 1,
      }),
    );
    const lines = progressLines(state, 100);
    const statusLine = lines.find((l) => l.text.startsWith("status:"));
    expect(statusLine?.text).toBe("status: partial");
    expect(statusLine?.fg).toBe("warning");
    const countsLine = lines.find((l) => l.text.startsWith("tasks:"));
    expect(countsLine?.text).toBe("tasks: planned 8  completed 5  successful 3  failed 2");
    expect(countsLine?.fg).toBe("warning");
  });

  test("progress line shows compact turns wording for the one active reviewer", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 12, max_turns: 40 }));
    const lines = progressLines(state, 100);
    const reviewLine = lines.find((l) => l.text.startsWith("review "));
    expect(reviewLine?.text).toBe("review 0/2   verifier 0/0   12/40 turns");
  });

  test("progress line disambiguates concurrent reviewers by name, no cross-talk", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 5, max_turns: 40 }));
    state = reduceEvent(state, event("heartbeat", { reviewer: "guidelines", turns: 30, max_turns: 40 }));
    const lines = progressLines(state, 100);
    const reviewLine = lines.find((l) => l.text.startsWith("review "));
    expect(reviewLine?.text).toBe(
      "review 0/2   verifier 0/0   correctness 5/40 turns, guidelines 30/40 turns",
    );
  });

  test("progress line without any heartbeat renders unchanged", () => {
    const state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    const lines = progressLines(state, 100);
    const reviewLine = lines.find((l) => l.text.startsWith("review "));
    expect(reviewLine?.text).toBe("review 0/2   verifier 0/0");
  });

  test("progress line hides live turns once the run has a terminal event", () => {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "o/r", profile: "standard", reason: "why", plan }),
    );
    state = reduceEvent(state, event("heartbeat", { reviewer: "correctness", turns: 12, max_turns: 40 }));
    state = reduceEvent(state, event("run.completed", { stats: { findings_n: 0 }, exit_code: 0 }));
    const lines = progressLines(state, 100);
    const reviewLine = lines.find((l) => l.text.startsWith("review "));
    expect(reviewLine?.text).toBe("review 0/2   verifier 0/0");
  });
});

describe("findings model", () => {
  const findings = [
    finding({ id: "b", severity: "low", file: "z.ts", line: 1, title: "low one" }),
    finding({
      id: "a",
      severity: "critical",
      file: "a.ts",
      line: 1,
      source: "security",
      verdict: "unsure",
      title: "critical one",
    }),
    finding({ id: "c", severity: "critical", file: "a.ts", line: 2, title: "critical two" }),
  ];

  test("sorts by severity then file then line", () => {
    expect(sortFindings(findings).map((f) => f.id)).toEqual(["a", "c", "b"]);
  });

  test("parses severity/source/verdict/file filter tokens", () => {
    expect(parseFilter("severity:critical source:security")).toEqual({
      severity: "critical",
      source: "security",
    });
    expect(parseFilter("verdict:unsure a.ts")).toEqual({ verdict: "unsure", fileSubstring: "a.ts" });
    expect(visibleFindings(findings, { severity: "critical" }).map((f) => f.id)).toEqual(["a", "c"]);
    expect(visibleFindings(findings, { fileSubstring: "z." }).map((f) => f.id)).toEqual(["b"]);
  });

  test("j/k navigate, / opens filter mode, q returns to progress", () => {
    expect(handleFindingsListKey(3, 0, key("j"))).toEqual({ type: "move", index: 1 });
    expect(fClamp(9, 3)).toBe(2);
    expect(handleFindingsListKey(3, 0, key("/"))).toEqual({ type: "filter" });
    expect(handleFindingsListKey(3, 0, key("q"))).toEqual({ type: "quit" });
  });

  test("filter keystrokes accumulate, enter commits, escape cancels", () => {
    let r = applyFilterKeystroke("", key("s"));
    expect(r).toEqual({ input: "s", done: false, cancelled: false });
    r = applyFilterKeystroke("sev", key("backspace"));
    expect(r.input).toBe("se");
    r = applyFilterKeystroke("severity:high", key("return"));
    expect(r).toEqual({ input: "severity:high", done: true, cancelled: false });
    r = applyFilterKeystroke("partial", key("escape"));
    expect(r).toEqual({ input: "partial", done: true, cancelled: true });
  });

  test("list lines render columns and detail pane shows body, suggestion diff, seen_in", () => {
    const header = findingsHeaderLines({}, null).map((l) => l.text);
    const rows = findingsRowLines(sortFindings(findings), 0, 100).map((l) => l.text);
    expect(rows.some((l) => l.includes("critical one"))).toBe(true);
    expect(header.some((l) => l.includes("findings"))).toBe(true);
    const f = finding({ suggestion: "fixed line", seen_in: { count: 2, total: 3 } });
    const detail = detailLines(f, { verifierReason: "matches known pattern" }, 100).map((l) => l.text);
    expect(detail.some((l) => l.includes("explanation"))).toBe(true);
    expect(detail.some((l) => l.includes("+ fixed line"))).toBe(true);
    expect(detail.some((l) => l.includes("Verifier: matches known pattern"))).toBe(true);
    expect(detail.some((l) => l.includes("Seen in 2/3"))).toBe(true);
  });

  test("excerpt failure renders alongside retained rule text and verifier reason", () => {
    const f = finding();
    const detail = detailLines(
      f,
      { ruleText: "no null derefs", verifierReason: "confirmed real", error: "file not found" },
      100,
    ).map((l) => l.text);
    expect(detail.some((l) => l.includes("no null derefs"))).toBe(true);
    expect(detail.some((l) => l.includes("Verifier: confirmed real"))).toBe(true);
    expect(detail.some((l) => l.includes("Excerpt error: file not found"))).toBe(true);
  });

  test("supported excerpts retain complete parser source and syntax metadata", () => {
    expect(filetypeForPath("src/example.ts")).toBe("typescript");
    expect(filetypeForPath("README.md")).toBe("markdown");
    expect(filetypeForPath("src/example.css")).toBe("css");
    const source = "const value = 42;\nvalue += 1;";
    const code = detailLines(
      finding({ file: "src/example.ts" }),
      { excerpt: { startLine: 7, text: source } },
      80,
    ).find((line) => line.code);
    expect(code).toEqual({
      text: source,
      code: { source, filetype: "typescript", startLine: 7, reportedRange: { start: 10, end: 10 } },
    });
  });

  test("excerpt emphasis covers only the inclusive reported range and survives wrapping", () => {
    for (const end of [10, 11]) {
      const rows = detailLines(
        finding({ file: "example.unknown", line: 10, end_line: end }),
        { excerpt: { startLine: 9, text: "before\r\nreported long text\r\nlast\r\nafter" } },
        80,
      ).filter((row) => /^\d/.test(row.text));
      expect(rows.map((row) => row.text)).toEqual([
        "9     before",
        "10   ▸reported long text",
        end === 11 ? "11   ▸last" : "11    last",
        "12    after",
      ]);
      expect(rows.filter((row) => row.fg === "accent")).toHaveLength(end - 9);
      const reported = rows[1];
      if (!reported) throw new Error("reported excerpt row missing");
      expect(wrapLines([reported], 12).every((row) => row.bold && row.fg === "accent")).toBe(true);
    }
    const code = detailLines(
      finding({ file: "a.ts", line: 10, end_line: 12 }),
      { excerpt: { startLine: 9, text: "source" } },
      80,
    ).find((row) => row.code)?.code;
    expect(code?.reportedRange).toEqual({ start: 10, end: 12 });
  });
});

test("help overlay lists navigation, triage, actions and learnings keybindings", () => {
  const lines = helpLines().map((l) => l.text);
  expect(lines.some((l) => l.includes("j / k"))).toBe(true);
  expect(lines.some((l) => l.includes("Findings triage"))).toBe(true);
  expect(lines.some((l) => l.includes("a              accept"))).toBe(true);
  expect(lines.some((l) => l.includes("F              copy fix prompts"))).toBe(true);
  expect(lines.some((l) => l.includes("Learnings"))).toBe(true);
  expect(lines.some((l) => l.includes("promotion into .revu.yaml"))).toBe(true);
});

test("ask input is Unicode-bounded and keeps A, a and ? distinct", () => {
  const full = "😀".repeat(ASK_MAX_QUESTION_CODE_POINTS);
  expect(applyAskInputKeystroke(full, key("😀", { sequence: "😀" })).input).toBe(full);
  expect(applyAskInputKeystroke("😀", key("backspace")).input).toBe("");
  expect(applyAskInputKeystroke("question", key("return")).done).toBe(true);
  expect(applyAskInputKeystroke("question", key("escape")).cancelled).toBe(true);
  expect(handleTriageIdleKey(key("a")).type).toBe("accept");
  expect(isCharShift(key("a", { shift: true }), "a")).toBe(true);
  expect(isCharShift(key("a"), "a")).toBe(false);
  expect(isHelp(key("?"))).toBe(true);
  expect(linesForAskKeybindings()).toBe(true);
});

function linesForAskKeybindings(): boolean {
  const lines = helpLines().map((line) => line.text);
  return lines.some((line) => line.includes("A              ask about selected finding"));
}

describe("view: viewport math", () => {
  test("keepVisible scrolls just enough to keep the selection in the window", () => {
    expect(keepVisible(0, 5, 100, 10)).toBe(0);
    expect(keepVisible(0, 12, 100, 10)).toBe(3);
    expect(keepVisible(20, 5, 100, 10)).toBe(5);
    expect(keepVisible(0, 50, 60, 10)).toBe(41);
  });

  test("clampScroll bounds an offset to the valid range", () => {
    expect(clampScroll(-5, 30, 10)).toBe(0);
    expect(clampScroll(100, 30, 10)).toBe(20);
    expect(clampScroll(3, 30, 10)).toBe(3);
    expect(clampScroll(3, 0, 10)).toBe(0);
  });

  test("windowOf returns the visible slice", () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    expect(windowOf(items, 5, 3)).toEqual([5, 6, 7]);
    expect(windowOf(items, 0, 0)).toEqual([]);
  });

  test("shared wrapping preserves CJK, ZWJ and combining graphemes within display cells", () => {
    const text = "界👩‍💻é".repeat(20);
    for (const width of [1, 2, 3, 7, 60]) {
      const rows = wrapLines([{ text, fg: "warning", bold: true }], width);
      expect(rows.every((row) => Bun.stringWidth(row.text) <= width)).toBe(true);
      expect(rows.every((row) => row.fg === "warning" && row.bold)).toBe(true);
      const joined = rows.map((row) => row.text).join("");
      expect(joined).toBe(width === 1 ? "é".repeat(20) : text);
      expect(rows.every((row) => !row.text.startsWith("́"))).toBe(true);
      expect(joined.replaceAll("👩‍💻", "")).not.toMatch(/[👩💻\u200d]/u);
    }
    expect(wrapLines([{ text: "a  b   c" }], 5).map((row) => row.text)).toEqual(["a  b ", "c"]);
  });

  test("wrapLine keeps short rows intact and preserves style", () => {
    const line = { text: "hi", fg: "critical" as const, bold: true };
    expect(wrapLine(line, 10)).toEqual([line]);
  });

  test("wrapLine breaks a long paragraph on word boundaries", () => {
    const wrapped = wrapLine({ text: "the quick brown fox jumps" }, 10);
    expect(wrapped.map((l) => l.text)).toEqual(["the quick", "brown fox", "jumps"]);
    for (const row of wrapped) expect(row.text.length).toBeLessThanOrEqual(10);
  });

  test("wrapLine hard-breaks a single word longer than the width", () => {
    const wrapped = wrapLine({ text: "abcdefgh" }, 3);
    expect(wrapped.map((l) => l.text)).toEqual(["abc", "def", "gh"]);
  });

  test("wrapLines flattens wrapping across every row, blank lines survive", () => {
    const rows = wrapLines([{ text: "one two three" }, { text: "" }, { text: "x" }], 5);
    expect(rows.map((l) => l.text)).toEqual(["one", "two", "three", "", "x"]);
  });

  test("wrapLine splits embedded LF breaks into separate rows before width-wrapping", () => {
    const wrapped = wrapLine({ text: "a\nb\nc" }, 80);
    expect(wrapped.map((l) => l.text)).toEqual(["a", "b", "c"]);
  });

  test("wrapLine splits embedded CRLF breaks, not just LF", () => {
    const wrapped = wrapLine({ text: "a\r\nb\r\nc" }, 80);
    expect(wrapped.map((l) => l.text)).toEqual(["a", "b", "c"]);
  });

  test("wrapLine splits a lone CR as a line break too", () => {
    const wrapped = wrapLine({ text: "a\rb\rc" }, 80);
    expect(wrapped.map((l) => l.text)).toEqual(["a", "b", "c"]);
  });

  test("wrapLine preserves adjacent and trailing blank lines from breaks", () => {
    const wrapped = wrapLine({ text: "a\n\nb\n" }, 80);
    expect(wrapped.map((l) => l.text)).toEqual(["a", "", "b", ""]);
  });

  test("wrapLine repeated 'x\\n' produces one row per repetition plus a trailing blank", () => {
    const wrapped = wrapLine({ text: "x\n".repeat(30) }, 80);
    expect(wrapped.length).toBe(31);
    expect(wrapped.slice(0, 30).every((l) => l.text === "x")).toBe(true);
    expect(wrapped[30]?.text).toBe("");
  });

  test("wrapLine carries style to every row produced by a hard break, and width-wraps each segment", () => {
    const long = "word ".repeat(3).trim();
    const wrapped = wrapLine({ text: `${long}\n${long}`, fg: "heading", bold: true }, 9);
    expect(wrapped.length).toBeGreaterThan(2);
    for (const row of wrapped) {
      expect(row.fg).toBe("heading");
      expect(row.bold).toBe(true);
      expect(row.text.length).toBeLessThanOrEqual(9);
    }
  });
});

describe("triage: key mapping and pure renderers", () => {
  test("handleTriageIdleKey maps a/d/r/u and ignores everything else", () => {
    expect(handleTriageIdleKey(key("a"))).toEqual({ type: "accept" });
    expect(handleTriageIdleKey(key("d"))).toEqual({ type: "dispute" });
    expect(handleTriageIdleKey(key("r"))).toEqual({ type: "reject" });
    expect(handleTriageIdleKey(key("u"))).toEqual({ type: "undo" });
    expect(handleTriageIdleKey(key("z"))).toEqual({ type: "none" });
  });

  test("handleProposalReviewKey maps enter/k/s/p/e/esc/q", () => {
    expect(handleProposalReviewKey(key("return"))).toEqual({ type: "confirm" });
    expect(handleProposalReviewKey(key("k"))).toEqual({ type: "cycle-kind" });
    expect(handleProposalReviewKey(key("s"))).toEqual({ type: "cycle-scope" });
    expect(handleProposalReviewKey(key("p"))).toEqual({ type: "edit-pattern" });
    expect(handleProposalReviewKey(key("e"))).toEqual({ type: "edit-statement" });
    expect(handleProposalReviewKey(key("escape"))).toEqual({ type: "cancel" });
    expect(handleProposalReviewKey(key("q"))).toEqual({ type: "cancel" });
    expect(handleProposalReviewKey(key("z"))).toEqual({ type: "none" });
  });

  test("outcomeColor and triageOutcomeLine: open renders nothing, others are colored and authoritative", () => {
    expect(outcomeColor("accepted")).toBe("success");
    expect(outcomeColor("rejected")).toBe("error");
    expect(outcomeColor("question")).toBe("warning");
    expect(triageOutcomeLine("open")).toBeUndefined();
    expect(triageOutcomeLine("accepted")?.text).toBe("Triage: accepted");
  });

  test("triageReceiptLine shows status and message for pending/conflict/failed/committed", () => {
    expect(triageReceiptLine({ status: "pending" }).text).toBe("Triage pending");
    expect(triageReceiptLine({ status: "conflict", message: "stale revision" }).text).toBe(
      "Triage conflict — stale revision",
    );
    expect(triageReceiptLine({ status: "failed", message: "network down" }).fg).toBe("error");
    expect(triageReceiptLine({ status: "committed" }).fg).toBe("success");
  });

  test("undoStatusMessage names the actually-affected finding and restored outcome, never the selected one", () => {
    expect(undoStatusMessage({ runId: "run-1", findingId: "A", restoredOutcome: "accepted" })).toBe(
      "Undo restored finding A to accepted.",
    );
    expect(undoStatusMessage({ runId: "run-1", findingId: "B", restoredOutcome: "open" })).toBe(
      "Undo restored finding B to open.",
    );
    expect(undoStatusMessage({ runId: "run-1", findingId: "C" })).toBe("Undo restored finding C to open.");
  });

  test("proposalLines shows kind/scope/pattern/statement, and the live editor for pattern/statement", () => {
    const stage = {
      kind: "proposal-review" as const,
      proposal: {
        reason: "false positive",
        candidate: {
          kind: "exception" as const,
          scope: "file" as const,
          pattern: "src/a.ts",
          statement: "Ignore unused import warnings here.",
        },
      },
      editInput: "",
    };
    const lines = proposalLines(stage).map((l) => l.text);
    expect(lines.some((l) => l.includes("exception"))).toBe(true);
    expect(lines.some((l) => l.includes("src/a.ts"))).toBe(true);
    expect(lines.some((l) => l.includes("Ignore unused import warnings here."))).toBe(true);
    const editingStatement = proposalLines({
      ...stage,
      editingField: "statement" as const,
      editInput: "New wording",
    }).map((l) => l.text);
    expect(editingStatement.some((l) => l.includes("New wording"))).toBe(true);
    const editingPattern = proposalLines({
      ...stage,
      editingField: "pattern" as const,
      editInput: "src/b.ts",
    }).map((l) => l.text);
    expect(editingPattern.some((l) => l.includes("src/b.ts"))).toBe(true);
  });

  test("triageModalHint reflects the current stage", () => {
    expect(triageModalHint({ kind: "reason-input", input: "" })).toContain("writes nothing");
    expect(triageModalHint({ kind: "applying" })).toContain("cannot be cancelled");
    expect(triageModalHint({ kind: "idle" })).toBe("");
  });
});

const learningFixture: Learning = {
  id: "l1",
  kind: "exception",
  scope: "file",
  pattern: "src/a.ts",
  statement: "Skip this rule for generated files.",
  source: { pr: 1, thread: "t1", author: "me", origin: "tui" },
  hits: 3,
  last_hit: "2026-09-01",
  created: "2026-08-01",
};

describe("learnings: key mapping and pure renderers", () => {
  test("handleLearningsListKey maps navigation and e/x/p/c, q/esc back to dashboard", () => {
    expect(handleLearningsListKey(5, 0, key("j"))).toEqual({ type: "move", index: 1 });
    expect(handleLearningsListKey(5, 0, key("e"))).toEqual({ type: "edit" });
    expect(handleLearningsListKey(5, 0, key("x"))).toEqual({ type: "remove" });
    expect(handleLearningsListKey(5, 0, key("p"))).toEqual({ type: "preview-promotion" });
    expect(handleLearningsListKey(5, 0, key("c"))).toEqual({ type: "conflicts" });
    expect(handleLearningsListKey(5, 0, key("q"))).toEqual({ type: "back" });
    expect(handleLearningsListKey(5, 0, key("escape"))).toEqual({ type: "back" });
  });

  test("handleRemoveConfirmKey and handlePromotionPreviewKey map confirm/cancel", () => {
    expect(handleRemoveConfirmKey(key("y"))).toEqual({ type: "confirm" });
    expect(handleRemoveConfirmKey(key("n"))).toEqual({ type: "cancel" });
    expect(handlePromotionPreviewKey(key("return"))).toEqual({ type: "confirm" });
    expect(handlePromotionPreviewKey(key("escape"))).toEqual({ type: "cancel" });
  });

  test("learningRowLine never exceeds the terminal width and highlights the selection", () => {
    const row = learningRowLine(learningFixture, true, 30);
    expect(row.text.length).toBeLessThanOrEqual(30);
    expect(row.bg).toBe("selection_bg");
  });

  test("learningsHeaderLines and learningsRowLines cover the empty and populated cases", () => {
    expect(learningsRowLines([], 0, 80).some((l) => l.text.includes("No learnings"))).toBe(true);
    const rows = learningsRowLines([learningFixture], 0, 80).map((l) => l.text);
    expect(rows.some((l) => l.includes("Skip this rule"))).toBe(true);
    expect(learningsHeaderLines().some((l) => l.text.includes("learnings"))).toBe(true);
  });

  test("editLearningLines shows the focused field (statement/scope/pattern) and any validation error", () => {
    const stage = {
      kind: "edit-input" as const,
      field: "statement" as const,
      statement: "new text",
      scope: "file" as const,
      pattern: "src/a.ts",
    };
    expect(editLearningLines(learningFixture, stage).some((l) => l.text.includes("new text"))).toBe(true);
    const scopeStage = { ...stage, field: "scope" as const, scope: "repo" as const, pattern: "**" };
    expect(
      editLearningLines(learningFixture, scopeStage).some(
        (l) => l.text.includes("scope") && l.text.includes("repo"),
      ),
    ).toBe(true);
    expect(
      editLearningLines(learningFixture, scopeStage).some((l) => l.text.includes("fixed for repo scope")),
    ).toBe(true);
    const patternStage = { ...stage, field: "pattern" as const };
    expect(editLearningLines(learningFixture, patternStage).some((l) => l.text.includes("src/a.ts"))).toBe(
      true,
    );
    const withError = { ...stage, error: "Statement cannot be empty." };
    expect(
      editLearningLines(learningFixture, withError).some((l) => l.text.includes("cannot be empty")),
    ).toBe(true);
    expect(removeConfirmLines(learningFixture).some((l) => l.text.includes("Skip this rule"))).toBe(true);
  });

  test("nextLearningScope cycles through file/path/rule/repo and wraps", () => {
    expect(nextLearningScope("file")).toBe("path");
    expect(nextLearningScope("path")).toBe("rule");
    expect(nextLearningScope("rule")).toBe("repo");
    expect(nextLearningScope("repo")).toBe("file");
  });

  test("handleEditInputKey: tab toggles field, esc cancels, statement types, scope cycles", () => {
    expect(handleEditInputKey("statement", "abc", key("tab"))).toEqual({ type: "toggle-field" });
    expect(handleEditInputKey("statement", "abc", key("escape"))).toEqual({ type: "cancel" });
    expect(handleEditInputKey("statement", "abc", key("x"))).toEqual({ type: "type", input: "abcx" });
    expect(handleEditInputKey("statement", "abc", key("return"))).toEqual({ type: "submit" });
    expect(handleEditInputKey("scope", "", key("s"))).toEqual({ type: "cycle-scope" });
    expect(handleEditInputKey("scope", "", key("x"))).toEqual({ type: "none" });
  });

  test("nextEditField cycles statement -> scope -> pattern -> statement", () => {
    expect(nextEditField("statement")).toBe("scope");
    expect(nextEditField("scope")).toBe("pattern");
    expect(nextEditField("pattern")).toBe("statement");
  });

  test('defaultPatternForScope: repo always "**"; leaving repo clears a stale "**"; otherwise unchanged', () => {
    expect(defaultPatternForScope("repo", "src/a.ts")).toBe("**");
    expect(defaultPatternForScope("repo", "")).toBe("**");
    expect(defaultPatternForScope("file", "**")).toBe("");
    expect(defaultPatternForScope("path", "src/a.ts")).toBe("src/a.ts");
  });

  test("validateLearningPattern: repo is always valid; file/path/rule require a concrete non-wildcard pattern", () => {
    expect(validateLearningPattern("repo", "anything")).toBeUndefined();
    expect(validateLearningPattern("repo", "")).toBeUndefined();
    expect(validateLearningPattern("file", "src/a.ts")).toBeUndefined();
    expect(validateLearningPattern("file", "")).toContain("required");
    expect(validateLearningPattern("path", "**")).toContain("required");
    expect(validateLearningPattern("rule", "  ")).toContain("required");
  });

  test("promotionPreviewLines colors + and - diff lines", () => {
    const lines = promotionPreviewLines({ diff: "+added\n-removed\n context" });
    expect(lines.find((l) => l.text === "+added")?.fg).toBe("diff_add");
    expect(lines.find((l) => l.text === "-removed")?.fg).toBe("diff_del");
    expect(lines[0]?.text).toBe("Promote into .revu.yaml — review the diff");
  });

  test("conflictsLines distinguishes unavailable, none, and found", () => {
    expect(
      conflictsLines({ unavailable: true, hasConflicts: false }).some((l) => l.text.includes("unavailable")),
    ).toBe(true);
    expect(
      conflictsLines({ unavailable: false, hasConflicts: false }).some((l) =>
        l.text.includes("No conflicts"),
      ),
    ).toBe(true);
    const found = conflictsLines({ unavailable: false, hasConflicts: true, details: ["dup rule"] }).map(
      (l) => l.text,
    );
    expect(found.some((l) => l.includes("dup rule"))).toBe(true);
  });
});

describe("theme-render: resolveThemePalette (Gate2)", () => {
  const ALL_TOKENS: ThemeToken[] = [
    "bg",
    "fg",
    "muted",
    "border",
    "border_active",
    "accent",
    "selection_bg",
    "selection_fg",
    "critical",
    "high",
    "medium",
    "low",
    "success",
    "warning",
    "error",
    "info",
    "diff_add",
    "diff_del",
    "diff_ctx",
    "heading",
  ];
  function themeWith(colors: Partial<Record<ThemeToken, ThemeColor>>): Theme {
    const base = {} as Record<ThemeToken, ThemeColor>;
    for (const t of ALL_TOKENS) base[t] = colors[t] ?? { kind: "default" };
    return {
      name: "t",
      source: "bundled",
      variant: "dark",
      capability: "truecolor",
      colors: base,
      diagnostics: [],
    };
  }

  test("rgb colors resolve to real RGBA instances with rgb intent and the exact sampled color", () => {
    const theme = themeWith({
      critical: { kind: "rgb", r: 255, g: 0, b: 0 },
      heading: { kind: "rgb", r: 1, g: 2, b: 3 },
    });
    const palette = resolveThemePalette(theme);
    expect(palette.critical).toBeInstanceOf(RGBA);
    expect(palette.critical.intent).toBe("rgb");
    expect(palette.critical.toInts().slice(0, 3)).toEqual([255, 0, 0]);
    expect(palette.heading.intent).toBe("rgb");
    expect(palette.heading.toInts().slice(0, 3)).toEqual([1, 2, 3]);
  });

  test("default-kind colors resolve to a real default-intent RGBA using the correct fg/bg slot — never a plain string", () => {
    const palette = resolveThemePalette(themeWith({}));
    expect(palette.bg).toBeInstanceOf(RGBA);
    expect(palette.bg.intent).toBe("default");
    expect(palette.fg.intent).toBe("default");
    expect(palette.selection_bg.intent).toBe("default");
    expect(palette.selection_fg.intent).toBe("default");
    // Background-slot and foreground-slot defaults are genuinely distinct
    // native defaults (RGBA.defaultBackground() vs .defaultForeground()),
    // never the same fallback value reused for both roles.
    expect(palette.bg.toInts()).not.toEqual(palette.fg.toInts());
    expect(palette.selection_bg.toInts()).toEqual(palette.bg.toInts());
    expect(palette.selection_fg.toInts()).toEqual(palette.fg.toInts());
  });

  test("ansi indices resolve to RGBA instances with indexed intent, the exact slot, and the native xterm-256 sample", () => {
    const theme = themeWith({
      critical: { kind: "ansi", index: 0 },
      high: { kind: "ansi", index: 15 },
      medium: { kind: "ansi", index: 196 },
    });
    const palette = resolveThemePalette(theme);
    expect(palette.critical.intent).toBe("indexed");
    expect(palette.critical.slot).toBe(0);
    expect(palette.critical.toInts().slice(0, 3)).toEqual([0, 0, 0]); // index 0: black
    expect(palette.high.intent).toBe("indexed");
    expect(palette.high.slot).toBe(15);
    expect(palette.high.toInts().slice(0, 3)).toEqual([255, 255, 255]); // index 15: white
    expect(palette.medium.intent).toBe("indexed");
    expect(palette.medium.slot).toBe(196);
    expect(palette.medium.toInts().slice(0, 3)).toEqual([255, 0, 0]); // index 196: 6x6x6 cube corner
  });
});

describe("theme-picker: pure state (Gate2)", () => {
  function stage(overrides: Partial<ThemePickerOpen> = {}): ThemePickerOpen {
    return { names: ["a", "b", "c"], selectedIndex: 0, previewing: false, saving: false, ...overrides };
  }

  test("handleThemePickerKey maps escape/enter/up/down and clamps at both ends", () => {
    expect(handleThemePickerKey(stage(), key("escape"))).toEqual({ type: "cancel" });
    expect(handleThemePickerKey(stage(), key("return"))).toEqual({ type: "apply" });
    expect(handleThemePickerKey(stage(), key("down"))).toEqual({ type: "move", index: 1 });
    expect(handleThemePickerKey(stage({ selectedIndex: 2 }), key("down"))).toEqual({
      type: "move",
      index: 2,
    });
    expect(handleThemePickerKey(stage({ selectedIndex: 2 }), key("up"))).toEqual({ type: "move", index: 1 });
    expect(handleThemePickerKey(stage({ selectedIndex: 0 }), key("up"))).toEqual({ type: "move", index: 0 });
    expect(handleThemePickerKey(stage(), key("z"))).toEqual({ type: "none" });
  });

  test("every key is swallowed while saving — no move, no apply, no cancel", () => {
    const saving = stage({ saving: true });
    expect(handleThemePickerKey(saving, key("escape"))).toEqual({ type: "none" });
    expect(handleThemePickerKey(saving, key("return"))).toEqual({ type: "none" });
    expect(handleThemePickerKey(saving, key("down"))).toEqual({ type: "none" });
  });

  function activeThemeFixture(overrides: Partial<Theme> = {}): Theme {
    return {
      name: "b",
      source: "bundled",
      variant: "dark",
      capability: "truecolor",
      colors: {} as Record<ThemeToken, ThemeColor>,
      diagnostics: [],
      ...overrides,
    };
  }

  test("themePickerTitleLine and themePickerRowLines mark the active theme", () => {
    expect(themePickerTitleLine().text).toBe("Theme");
    const rows = themePickerRowLines(stage({ selectedIndex: 1 }), activeThemeFixture());
    const text = rows.map((l) => l.text).join("\n");
    expect(text).toContain("▸ b (active)");
  });

  test("themePickerStatusLines shows the error and reflects saving/previewing", () => {
    const lines = themePickerStatusLines(stage({ error: "boom" }), activeThemeFixture());
    const text = lines.map((l) => l.text).join("\n");
    expect(text).toContain("boom");
    expect(
      themePickerStatusLines(stage({ saving: true }), activeThemeFixture()).map((l) => l.text),
    ).toContain("Saving…");
  });

  test("themePickerDiagnosticsLines is bounded and deduped for many entries", () => {
    const many = activeThemeFixture({
      diagnostics: Array.from({ length: 7 }, (_, i) => ({
        kind: i % 2 === 0 ? ("adjusted" as const) : ("unverifiable" as const),
        message: `entry ${i}`,
      })),
    });
    const lines = themePickerDiagnosticsLines(many);
    expect(lines.length).toBe(4); // 3 shown + 1 summary, never one line per entry
    expect(lines[3]?.text).toContain("and 4 more");
    expect(themePickerDiagnosticsLines(activeThemeFixture({ diagnostics: [] }))).toEqual([]);
  });

  test("themePickerHint reflects the saving state", () => {
    expect(themePickerHint(stage())).toContain("enter apply");
    expect(themePickerHint(stage({ saving: true }))).toContain("saving");
  });
});

describe("source scan: no hardcoded colors outside theme.ts (Gate2)", () => {
  // theme-render.ts is scanned like every other file here, not excluded —
  // it passes on its own merits. It calls the installed RGBA.fromHex/
  // fromIndex/defaultForeground/defaultBackground factories directly; the
  // only literal string it builds is the hex argument handed to fromHex,
  // assembled at runtime from computed numbers (`#${c(r)}${c(g)}${c(b)}`) —
  // never a literal color name, hex code, escape sequence, or bare index.
  const SRC_DIR = join(import.meta.dir, "..", "src", "tui");
  const COLOR_NAME_RE =
    /["'`](red|green|blue|yellow|cyan|magenta|white|black|gray|grey|bright(?:Red|Green|Blue|Yellow|Cyan|Magenta|White|Black))["'`]/;
  const HEX_RE = /#[0-9a-fA-F]{6}\b/;
  const ESCAPE_RE = /\\x1b\[|\\u001b\[/;
  const INDEX_RE = /\b(?:fg|bg)\s*:\s*\d+\b/;

  test("no ANSI color names, hex literals, escape sequences, or numeric color indices outside theme.ts", async () => {
    const files = (await readdir(SRC_DIR)).filter((f) => f.endsWith(".ts") && f !== "theme.ts");
    expect(files.length).toBeGreaterThan(0); // sanity: the scan actually looked at something
    const offenders: string[] = [];
    for (const file of files) {
      const text = await readFile(join(SRC_DIR, file), "utf8");
      text.split("\n").forEach((line: string, i: number) => {
        if (COLOR_NAME_RE.test(line) || HEX_RE.test(line) || ESCAPE_RE.test(line) || INDEX_RE.test(line)) {
          offenders.push(`${file}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
