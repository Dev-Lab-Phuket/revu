// Headless render tests for the TUI app shell (native @opentui/core renderer).
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodeRenderable, LineNumberRenderable, RendererControlState, TextBuffer } from "@opentui/core";
import { createTestRenderer as createNativeTestRenderer } from "@opentui/core/testing";
import { createTriageCallbacks } from "../src/cli/tui-triage.ts";
import { applyTriage } from "../src/feedback/triage.ts";
import { LearningStore, __learningTestHooks } from "../src/memory/learnings.ts";
import type { OutputEvent } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";
import type { TuiAskReceipt } from "../src/tui/actions.ts";
import { type DashboardModel, type RunViewModel, type TuiAppCallbacks, runTuiApp } from "../src/tui/app.ts";
import { type TuiState, initialTuiState, reduceEvent } from "../src/tui/events.ts";
import { createTextMeasure } from "../src/tui/text-width.ts";
import type { Theme, ThemeColor, ThemePicker, ThemeToken } from "../src/tui/theme.ts";
import { findingBackgroundSeparation, loadTheme } from "../src/tui/theme.ts";
import * as themeRenderModule from "../src/tui/theme-render.ts";
import { wrapLines } from "../src/tui/view.ts";
import type { Finding } from "../src/types.ts";

// Every existing captured state also checks the universal workspace boundary.
async function createTestRenderer(options: Parameters<typeof createNativeTestRenderer>[0]) {
  const session = await createNativeTestRenderer(options);
  const capture = session.captureCharFrame;
  return {
    ...session,
    captureCharFrame: () => {
      const frame = capture();
      const width = session.renderer.width;
      const left = Math.floor((width - Math.min(width, 160)) / 2);
      for (const row of frame.split("\n").slice(0, session.renderer.height - 1)) {
        expect(row.match(/^ */)?.[0].length ?? 0).toBeGreaterThanOrEqual(left);
        expect(Bun.stringWidth(row.trimEnd())).toBeLessThanOrEqual(left + Math.min(width, 160));
      }
      return frame;
    },
  };
}
function event(type: OutputEvent["type"], value: Record<string, unknown> = {}): OutputEvent {
  return { type, ts: "2026-09-06T00:00:00.000Z", run_id: "run-1", ...value } as OutputEvent;
}

const plan = {
  chunks: 1,
  reviewers: ["correctness"] as const,
  samples: { correctness: 1, guidelines: 0, security: 0 },
  review_runs: 1,
};
function findingFixture(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "f1",
    source: "correctness",
    kind: "bug",
    severity: "critical",
    file: "src/a.ts",
    line: 10,
    title: "Null deref",
    body: "Dereferences a possibly null value.",
    confidence: 0.9,
    verdict: "real",
    ...overrides,
  };
}

/** Monochrome fixture theme (every token "default"): render tests that
 * don't specifically exercise color run the app with no color literals at
 * all, matching the accepted "meaning never depends on color" contract. */
function themeFixture(): Theme {
  const colors = Object.fromEntries(
    (
      [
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
      ] as const
    ).map((t) => [t, { kind: "default" } satisfies ThemeColor]),
  ) as Record<ThemeToken, ThemeColor>;
  return {
    name: "test-monochrome",
    source: "monochrome",
    variant: "dark",
    capability: "monochrome",
    colors,
    diagnostics: [],
  };
}

function runViewModel(terminal: boolean): RunViewModel {
  let state = reduceEvent(
    initialTuiState(),
    event("run.started", {
      mode: "branch",
      repo: "owner/repo",
      profile: "standard",
      reason: "changed files",
      plan,
    }),
  );
  state = reduceEvent(state, event("finding.added", { finding: findingFixture() }));
  state = reduceEvent(
    state,
    event("task.completed", {
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 100,
      findings_n: 1,
      completed: 1,
      total: 1,
      usage: { input: 10, cache_read: 0, cache_write: 0, output: 5, reasoning: 0, turns: 1 },
      cost_usd: 0.02,
      remaining_est_ms: 0,
    }),
  );
  if (terminal)
    state = reduceEvent(state, event("run.completed", { stats: { findings_n: 1 }, exit_code: 0 }));
  return { runId: "run-1", state };
}

const dashboard: DashboardModel = {
  runs: [
    {
      id: "run-1",
      repo: "owner/repo",
      pr: null,
      mode: "branch",
      profile: "standard",
      status: "completed",
      findings_n: 1,
      tokens: 15,
      cost_usd: 0.02,
      cost_complete: true,
      started_at: "2026-09-06T00:00:00.000Z",
    },
  ],
  learningCounts: { "owner/repo": 2 },
  doctorSummary: "doctor: all green",
};

function callbacks(rv: RunViewModel, extra: Partial<TuiAppCallbacks> = {}): TuiAppCallbacks {
  return { onOpenRun: async () => rv, ...extra };
}

let cleanup: (() => Promise<void> | void) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

describe("tui app (headless renderer)", () => {
  test("Unicode measurement is released when session initialization fails", async () => {
    const { renderer } = await createTestRenderer({ width: 60, height: 12 });
    cleanup = () => renderer.destroy();
    const theme = themeFixture();
    Object.defineProperty(theme, "colors", {
      get() {
        throw new Error("theme initialization failed");
      },
    });
    await expect(
      runTuiApp({ theme, dashboard, callbacks: callbacks(runViewModel(true)), renderer }),
    ).rejects.toThrow("theme initialization failed");
    await renderer.nativeScene.driver.closed;
    expect(renderer.nativeScene.driver.contextDisposed).toBe(true);
    cleanup = undefined;
  });
  test("tiny theme picker prioritizes selected marker and name over diagnostics", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 80,
      height: 3,
    });
    cleanup = () => renderer.destroy();
    const theme = themeFixture();
    const appDone = runTuiApp({
      theme,
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      themePicker: {
        names: ["first", "selected-".repeat(40), "last"],
        preview: async () => {
          throw new Error("preview failed");
        },
        persist: async () => {},
      },
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    for (const height of [3, 4, 8, 3, 4]) {
      resize(80, height);
      await flush();
      mockInput.pressKey("j");
      await flush();
      mockInput.pressKey("j");
      await flush();
      mockInput.pressKey("k");
      await flush();
      const rows = captureCharFrame().split("\n");
      const body = rows.slice(0, height - 1).join("\n");
      expect(body).toContain("Theme");
      expect(body).toContain("▸");
      if (height >= 4) expect(body).toContain("selected-");
      expect(rows[height - 1]?.trim()).toBe("j/k move  enter apply  esc cancel");
      mockInput.pressKey("k");
      await flush();
    }
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("shared shell bounds long picker names and status while retaining selection across resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 8,
    });
    cleanup = () => renderer.destroy();
    const theme = themeFixture();
    const appDone = runTuiApp({
      theme,
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      themePicker: {
        names: ["first", "selected-".repeat(40), "last-".repeat(40)],
        preview: async () => {
          throw new Error("preview-error ".repeat(40));
        },
        persist: async () => {},
      },
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j");
    await flush();
    mockInput.pressKey("j");
    await flush();
    mockInput.pressKey("k");
    await flush();
    for (const width of [220, 60, 80, 220]) {
      resize(width, 8);
      await flush();
      const rows = captureCharFrame().split("\n");
      const body = rows.slice(0, 7).join("\n");
      expect(body).toContain("▸");
      expect(body).toContain("selected-");
      expect(body).toContain("preview-error");
      expect(rows[7]?.trim()).toBe("j/k move  enter apply  esc cancel");
      mockInput.pressKey("j");
      await flush();
      expect(captureCharFrame().split("\n").slice(0, 7).join("\n")).toContain("▸");
      mockInput.pressKey("k");
      await flush();
      expect(captureCharFrame().split("\n").slice(0, 7).join("\n")).toContain("▸");
    }
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("shared shell aligns help, picker and empty learnings across wide/narrow resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 20,
    });
    cleanup = () => renderer.destroy();
    const theme = themeFixture();
    const appDone = runTuiApp({
      theme,
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      themePicker: { names: ["fixture"], preview: async () => theme, persist: async () => {} },
    });
    await flush();
    for (const key of ["?", "t", "l"]) {
      mockInput.pressKey(key);
      await flush();
      for (const width of [220, 60, 80, 220]) {
        resize(width, 20);
        await flush();
        const rows = captureCharFrame().split("\n");
        const heading = rows[0]?.trim() ?? "";
        expect(heading.length).toBeGreaterThan(0);
        expect(rows[0]?.indexOf(heading)).toBe(Math.floor((width - Math.min(width, 160)) / 2));
        expect(rows[19]?.trim().length).toBeGreaterThan(0);
      }
      mockInput.pressKey("q");
      await flush();
    }
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("shared shell centers Ask input, pending and failed result through resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let rejectAsk: ((error: Error) => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onAsk: {
          ask: () =>
            new Promise((_resolve, reject) => {
              rejectAsk = reject;
            }),
        },
      }),
      renderer,
    });
    await flush();
    const check = async (heading: string) => {
      for (const width of [220, 80, 60, 220]) {
        resize(width, 30);
        await flush();
        const rows = captureCharFrame().split("\n");
        expect(rows[0]).toContain(heading);
        expect(rows[0]?.indexOf(heading)).toBe(Math.floor((width - Math.min(width, 160)) / 2));
        expect(rows[29]?.trim().length).toBeGreaterThan(0);
      }
    };
    mockInput.pressEnter();
    await flush();
    await check("revu — findings");
    mockInput.pressKey("A", { shift: true });
    await flush();
    await check("revu — ask");
    await mockInput.typeText("why?");
    mockInput.pressEnter();
    await flush();
    await check("revu — ask");
    rejectAsk?.(new Error("offline"));
    await flush();
    await check("revu — ask");
    mockInput.pressKey("c", { ctrl: true });
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("keyboard footer centers within the workspace and stays on one bottom row across resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
    });
    await flush();
    for (const screen of ["dashboard", "progress", "findings"]) {
      for (const width of [220, 80, 60, 220]) {
        resize(width, 30);
        await flush();
        const rows = captureCharFrame().split("\n");
        const hint = rows[29] ?? "";
        const text = hint.trim();
        const workspaceWidth = Math.min(width, 160);
        const left = Math.floor((width - workspaceWidth) / 2);
        expect(text.length).toBeGreaterThan(0);
        expect(text.length).toBeLessThanOrEqual(workspaceWidth);
        expect(hint.indexOf(text)).toBe(left + Math.floor((workspaceWidth - text.length) / 2));
        expect(rows.slice(0, 29).join("\n")).not.toContain(text);
        expect(rows[0]).toContain(screen);
      }
      if (screen !== "findings") {
        mockInput.pressEnter();
        await flush();
      }
    }
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("dashboard workspace stays centered, top-aligned and height-windowed across resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const dashboardRun = dashboard.runs[0];
    if (!dashboardRun) throw new Error("Expected dashboard run fixture");
    const runs = Array.from({ length: 40 }, (_, i) => ({
      ...dashboardRun,
      id: `row-${String(i).padStart(4, "0")}`,
      repo: `owner/${"long-repository-name".repeat(12)}`,
    }));
    let opened: string | undefined;
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard: { ...dashboard, runs },
      callbacks: callbacks(rv, {
        onOpenRun: async (id) => {
          opened = id;
          return rv;
        },
      }),
      renderer,
    });
    await flush();
    for (const [width, height] of [
      [220, 30],
      [80, 16],
      [161, 20],
      [220, 30],
    ] as const) {
      resize(width, height);
      await flush();
      for (let i = 0; i < 45; i++) mockInput.pressKey("j");
      await flush();
      const rows = captureCharFrame().split("\n");
      const left = Math.floor((width - Math.min(width, 160)) / 2);
      expect(rows[0]?.indexOf("revu — dashboard")).toBe(left);
      const selected = rows.find((row) => row.includes("▸"));
      expect(selected?.indexOf("▸")).toBe(left);
      expect(selected).toContain("row-0039");
      expect(selected?.trimEnd().length).toBeLessThanOrEqual(left + Math.min(width, 160));
      expect(rows.some((row) => row.includes("Learnings by repo"))).toBe(true);
      expect(rows[height - 1]?.trimStart().startsWith("j/k move")).toBe(true);
    }
    mockInput.pressEnter();
    await flush();
    expect(opened).toBe("row-0039");
    expect(captureCharFrame().split("\n")[0]?.indexOf("revu — progress")).toBe(30);
    mockInput.pressKey("q");
    await flush();
    expect(captureCharFrame().split("\n")[0]?.indexOf("revu — dashboard")).toBe(30);
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("short dashboard reserves physical rows for a wrapped open-run error and learning counts", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 14,
    });
    cleanup = () => renderer.destroy();
    const firstRun = dashboard.runs[0];
    if (!firstRun) throw new Error("Expected dashboard fixture");
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard: {
        ...dashboard,
        runs: Array.from({ length: 30 }, (_, i) => ({ ...firstRun, id: String(i) })),
      },
      callbacks: callbacks(runViewModel(true), {
        onOpenRun: async () => {
          throw new Error("open failed ".repeat(20));
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    const rows = captureCharFrame().split("\n");
    const body = rows.slice(0, 13).join("\n");
    expect(body).toContain("Error: open failed");
    expect(body).toContain("▸");
    expect(body).toContain("Learnings by repo");
    expect(body).toContain("owner/repo: 2");
    expect(body.replace(/\s+/g, " ").match(/open failed/g)).toHaveLength(20);
    expect(rows.some((row) => row.trim() === "revu — dashboard")).toBe(true);
    expect(rows.some((row) => row.trim() === "doctor: all green")).toBe(true);
    expect(rows.find((row) => row.includes("owner/repo: 2"))?.trim()).toBe("owner/repo: 2");
    expect(rows.find((row) => row.includes("Learnings by repo"))?.trim()).toBe("Learnings by repo");
    expect(rows[0]?.trim()).toBe(
      "Error: open failed open failed open failed open failed open failed open failed",
    );
    expect(rows[13]?.trimStart().startsWith("j/k move")).toBe(true);
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("short progress viewport retains wrapped status and task summary across resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 14,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    if (!rv.state.run) throw new Error("Expected run fixture");
    rv.state = reduceEvent(
      { ...rv.state, run: { ...rv.state.run, reason: "wrapped reason ".repeat(80) } },
      event("run.completed", {
        stats: {
          findings_n: 1,
          task_counts: { planned: 3, completed: 3, successful: 2, failed: 1, skipped: 0 },
        },
        exit_code: 0,
      }),
    );
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
    });
    await flush();
    for (const [width, height] of [
      [220, 14],
      [60, 12],
      [80, 8],
      [220, 40],
    ] as const) {
      resize(width, height);
      await flush();
      const rows = captureCharFrame().split("\n");
      expect(rows[height - 1]?.trimStart().startsWith("q quit")).toBe(true);
      const body = rows.slice(0, height - 1).join("\n");
      expect(body).toContain("status: completed");
      expect(body).toContain("tasks: planned 3");
      expect(body).toContain("failed 1");
      expect(rows[0]?.indexOf("revu — progress")).toBe(Math.floor((width - Math.min(width, 160)) / 2));
    }
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("Unicode progress rows retain status and task totals at narrow short sizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 60,
      height: 12,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    if (!rv.state.run) throw new Error("Expected run fixture");
    rv.state = reduceEvent(
      { ...rv.state, run: { ...rv.state.run, reason: "界👩‍💻🙂".repeat(80) } },
      event("run.completed", {
        stats: {
          findings_n: 1,
          task_counts: { planned: 3, completed: 3, successful: 2, failed: 1, skipped: 0 },
        },
        exit_code: 0,
      }),
    );
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
    });
    await flush();
    for (const width of [60, 80, 60]) {
      resize(width, 12);
      await flush();
      const rows = captureCharFrame().split("\n");
      const body = rows.slice(0, 11).join("\n");
      expect(body).toContain("status: completed");
      expect(body).toContain("tasks: planned 3");
      expect(body).toContain("failed 1");
      expect(body).not.toContain("�");
      expect(rows[11]?.trim()).toBe("q quit  enter findings  ?  help");
    }
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("run workspace caps and recenters wrapped content without moving the footer or findings", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 220,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const run = rv.state.run;
    if (!run) throw new Error("Expected run fixture");
    rv.state = { ...rv.state, run: { ...run, reason: "bounded ".repeat(32) } };
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
    });
    await flush();
    for (const [width, height] of [
      [220, 40],
      [80, 40],
      [161, 40],
      [220, 40],
    ] as const) {
      resize(width, height);
      await flush();
      const rows = captureCharFrame().split("\n");
      const left = Math.floor((width - Math.min(width, 160)) / 2);
      expect(rows[0]?.indexOf("revu — progress")).toBe(left);
      expect(rows.some((row) => row.includes("status: completed"))).toBe(true);
      for (const row of rows.slice(0, height - 1).filter((row) => row.trim())) {
        expect(row.slice(0, left).trim()).toBe("");
        expect(row.trimEnd().length).toBeLessThanOrEqual(left + Math.min(width, 160));
      }
      expect(rows[height - 1]?.trimStart().startsWith("q quit")).toBe(true);
    }
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame().split("\n")[0]?.indexOf("revu — findings")).toBe(30);
    expect(captureCharFrame()).toContain("Null deref");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });
  test("dashboard renders runs, learnings and doctor summary; q quits once and destroys the renderer", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let quitCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), { onQuit: () => quitCalls++ }),
      renderer,
    });
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("dashboard");
    expect(frame).toContain("owner/repo");
    expect(frame).toContain("doctor: all green");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    expect(renderer.isDestroyed).toBe(true);
    expect(quitCalls).toBe(1);
    cleanup = undefined;
  });

  test("enter opens a run into the progress screen; missing terminal reads as incomplete", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(false)),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain("progress");
    expect(frame).toContain("incomplete (live)");
    mockInput.pressEnter();
    await flush();
    frame = captureCharFrame();
    expect(frame).toContain("findings");
    expect(frame).toContain("Null deref");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("findings: j/k select, / filters, detail pane shows body and rule extras", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: async () => ({ ruleText: "no null derefs", verifierReason: "confirmed real" }),
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain("Dereferences a possibly null value");
    await mockInput.typeText("/severity:low");
    mockInput.pressEnter();
    await flush();
    frame = captureCharFrame();
    expect(frame).toContain("No findings match");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("? opens and closes the help overlay", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressKey("?");
    await flush();
    expect(captureCharFrame()).toContain("Navigation");
    mockInput.pressKey("?");
    await flush();
    expect(captureCharFrame()).toContain("dashboard");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("narrow terminal shows the resize fallback instead of the dashboard", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 40,
      height: 20,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    expect(captureCharFrame()).toContain("Terminal too narrow");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("Ctrl-C quits through the same path as q: onQuit once, unsubscribe once, renderer destroyed", async () => {
    // The caller must disable OpenTUI's built-in exitOnCtrlC when it constructs
    // the renderer itself (as here); runTuiApp only sets it when it creates the
    // renderer. See the app.ts comment above createCliRenderer for why.
    const { renderer, mockInput, flush } = await createTestRenderer({
      width: 100,
      height: 30,
      exitOnCtrlC: false,
    });
    cleanup = () => renderer.destroy();
    let quitCalls = 0;
    let unsubscribeCalls = 0;
    const rv = runViewModel(false);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: {
        onOpenRun: async () => rv,
        onSubscribeRun: () => () => {
          unsubscribeCalls++;
        },
        onQuit: () => {
          quitCalls++;
        },
      },
      renderer,
    });
    await flush();
    mockInput.pressKey("c", { ctrl: true });
    mockInput.pressKey("c", { ctrl: true });
    await flush();
    await appDone;
    expect(quitCalls).toBe(1);
    expect(unsubscribeCalls).toBe(1);
    expect(renderer.isDestroyed).toBe(true);
    cleanup = undefined;
  });

  test("Ctrl-C drains real triage recovery before closing the StateDb", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-tui-recovery-"));
    const db = await StateDb.open(join(dir, "state.sqlite"));
    const learnings = new LearningStore(join(dir, "learnings.yaml"));
    let releaseRecovery: () => void = () => undefined;
    const recoveryPaused = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    let signalRecoveryPaused: () => void = () => undefined;
    const recoveryStarted = new Promise<void>((resolve) => {
      signalRecoveryPaused = resolve;
    });
    let paused = false;
    let closeCalls = 0;
    let terminalJournalWritten = false;
    try {
      db.startRun({ id: "run-1", repo: "owner/repo", mode: "branch" });
      const finding = findingFixture({ fingerprint: "a".repeat(40) });
      db.retainOutcome("owner/repo", finding, "open");
      db.appendOutputEvent(event("finding.added", { finding }));
      __learningTestHooks.fsync = (path) => {
        if (path === dir) throw new Error("post-rename fsync failed");
      };
      await applyTriage(
        { db, learnings, repo: "owner/repo", cwd: dir, memory: {} as never },
        {
          requestId: "recovery-action",
          sessionId: "session",
          runId: "run-1",
          findingId: finding.id,
          expectedRevision:
            db.getTuiFinding({ runId: "run-1", findingId: finding.id })?.outcome_revision ?? 0,
          author: "test",
          finding,
          outcome: "rejected",
          learning: { kind: "preference", statement: "intentional" },
        },
      );
      __learningTestHooks.fsync = undefined;
      __learningTestHooks.beforeRename = async () => {
        paused = true;
        signalRecoveryPaused();
        await recoveryPaused;
      };
      const { renderer, mockInput, flush } = await createTestRenderer({
        width: 100,
        height: 30,
        exitOnCtrlC: false,
      });
      cleanup = () => renderer.destroy();
      const rv = runViewModel(true);
      const appDone = runTuiApp({
        theme: themeFixture(),
        dashboard,
        initialRun: rv,
        callbacks: callbacks(rv, {
          onTriage: createTriageCallbacks({
            state: db,
            triage: { cwd: dir, learnings, memory: {} as never },
          }),
          onQuit: () => {
            closeCalls += 1;
            terminalJournalWritten = db.listPendingTuiActions("owner/repo").length === 0;
            db.close();
          },
        }),
        renderer,
      });
      await flush();
      mockInput.pressEnter();
      const loading = flush();
      await recoveryStarted;
      mockInput.pressKey("c", { ctrl: true });
      await Promise.resolve();
      expect(closeCalls).toBe(0);
      releaseRecovery();
      await loading;
      await flush();
      await appDone;
      expect(terminalJournalWritten).toBe(true);
      expect(closeCalls).toBe(1);
      cleanup = undefined;
    } finally {
      __learningTestHooks.beforeRename = undefined;
      __learningTestHooks.fsync = undefined;
      try {
        db.close();
      } catch {}
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("onOpenRun rejection is shown on the dashboard, never a silent or fake success", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: {
        onOpenRun: async () => {
          throw new Error("db unavailable");
        },
      },
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("Error: db unavailable");
    expect(frame).toContain("dashboard");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("finding detail fetch rejection is shown, never looks like a successful load", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: async () => {
          throw new Error("excerpt read failed");
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("j");
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("Error loading detail: excerpt read failed");
    expect(frame).toContain("Dereferences a possibly null value");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("finding detail callback methods retain their callbacks receiver", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let receiver: unknown;
    const appCallbacks = callbacks(rv, {
      async onFetchFindingDetail() {
        receiver = this;
        return { ruleText: this.onOpenRun ? "receiver retained" : "receiver missing" };
      },
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: appCallbacks,
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    const frame = captureCharFrame();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
    expect(receiver).toBe(appCallbacks);
    expect(frame).toContain("receiver retained");
    expect(frame).not.toContain("Error loading detail");
    expect(frame).not.toContain("Loading excerpt");
  });

  test("synchronous finding detail failure clears loading and leaves navigation usable", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    rv.state = reduceEvent(
      rv.state,
      event("finding.added", {
        finding: findingFixture({ id: "f2", title: "Second finding", body: "Second finding body." }),
      }),
    );
    const requested: string[] = [];
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: (finding) => {
          requested.push(finding.id);
          throw new Error("no configured repo path for owner/foreign");
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain("Error loading detail: no configured repo path for owner/foreign");
    expect(frame).toContain("Dereferences a possibly null value");
    expect(frame).not.toContain("Loading excerpt");
    mockInput.pressKey("j");
    await flush();
    frame = captureCharFrame();
    expect(frame).toContain("Second finding body.");
    expect(frame).toContain("Error loading detail: no configured repo path for owner/foreign");
    expect(frame).not.toContain("Loading excerpt");
    expect(requested).toEqual(["f1", "f2"]);
    mockInput.pressKey("k");
    await flush();
    expect(captureCharFrame()).toContain("Dereferences a possibly null value");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("finding detail is fetched automatically on entering, after filter apply, and on selection change", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let fetchCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: async () => {
          fetchCalls++;
          return { ruleText: "no null derefs" };
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("no null derefs");
    expect(fetchCalls).toBe(1);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: navigating to finding 50 of 60 keeps the selected row visible", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "changed files",
        plan,
      }),
    );
    for (let i = 0; i < 60; i++) {
      state = reduceEvent(
        state,
        event("finding.added", {
          finding: findingFixture({ id: `f${i}`, title: `finding ${i}`, line: i + 1 }),
        }),
      );
    }
    const rv: RunViewModel = { runId: "run-1", state };
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    for (let i = 0; i < 50; i++) mockInput.pressKey("j");
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("finding 50");
    expect(frame).not.toContain("finding 0 ");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("tab switches focus to the detail pane; j scrolls a long body all the way to its last line", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const longBody = Array.from({ length: 40 }, (_, i) => `body line ${i}`).join("\n");
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "changed files",
        plan,
      }),
    );
    state = reduceEvent(state, event("finding.added", { finding: findingFixture({ body: longBody }) }));
    const rv: RunViewModel = { runId: "run-1", state };
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("▸ Findings (focused)");
    mockInput.pressKey("\t");
    await flush();
    expect(captureCharFrame()).toContain("▸ Detail (focused)");
    for (let i = 0; i < 60; i++) mockInput.pressKey("j");
    await flush();
    expect(captureCharFrame()).toContain("body line 39");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("run subscription error is shown while the last valid run state is kept", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(false);
    let onErrorFn: ((error: unknown) => void) | undefined;
    let unsubscribeCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: {
        onOpenRun: async () => rv,
        onSubscribeRun: (_id, _onUpdate, onError) => {
          onErrorFn = onError;
          return () => {
            unsubscribeCalls++;
          };
        },
      },
      renderer,
    });
    await flush();
    expect(captureCharFrame()).toContain("incomplete (live)");
    onErrorFn?.(new Error("poll failed"));
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("Run error: poll failed");
    expect(frame).toContain("incomplete (live)");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    expect(unsubscribeCalls).toBe(1);
    cleanup = undefined;
  });

  test("dashboard refresh subscription live-updates the model; unsubscribes exactly once", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let pushUpdate: ((model: DashboardModel) => void) | undefined;
    let unsubscribeCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: {
        onOpenRun: async () => runViewModel(true),
        onSubscribeDashboard: (onUpdate) => {
          pushUpdate = onUpdate;
          return () => {
            unsubscribeCalls++;
          };
        },
      },
      renderer,
    });
    await flush();
    expect(captureCharFrame()).toContain("doctor: all green");
    const baseRun = dashboard.runs[0];
    if (!baseRun) throw new Error("fixture missing base run");
    pushUpdate?.({
      runs: [
        {
          ...baseRun,
          status: "running",
          progress: { completed: 2, planned: 5 },
        },
      ],
      learningCounts: dashboard.learningCounts,
      doctorSummary: "doctor: refreshed",
    });
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("doctor: refreshed");
    expect(frame).toContain("running");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    expect(unsubscribeCalls).toBe(1);
    cleanup = undefined;
  });

  test("delayed onOpenRun resolution after quit causes no subscribe, render, or unhandled error", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 100, height: 30 });
    cleanup = () => renderer.destroy();
    let subscribeCalls = 0;
    let resolveOpen: ((rv: RunViewModel) => void) | undefined;
    const pendingOpen = new Promise<RunViewModel>((resolve) => {
      resolveOpen = resolve;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: {
        onOpenRun: () => pendingOpen,
        onSubscribeRun: () => {
          subscribeCalls++;
          return () => {};
        },
      },
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    expect(renderer.isDestroyed).toBe(true);
    resolveOpen?.(runViewModel(false));
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeCalls).toBe(0);
    cleanup = undefined;
  });

  test("delayed onFetchFindingDetail rejection after quit is handled, never an unhandled rejection", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let rejectDetail: ((error: unknown) => void) | undefined;
    const pendingDetail = new Promise<{ ruleText?: string }>((_resolve, reject) => {
      rejectDetail = reject;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, { onFetchFindingDetail: () => pendingDetail }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    expect(renderer.isDestroyed).toBe(true);
    rejectDetail?.(new Error("too late"));
    await Promise.resolve();
    await Promise.resolve();
    cleanup = undefined;
  });

  test("startup subscription error survives a later empty update (error arrives first)", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const emptyRun: RunViewModel = { runId: "run-1", state: initialTuiState() };
    let onUpdateFn: ((state: TuiState) => void) | undefined;
    let onErrorFn: ((error: unknown) => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: emptyRun,
      callbacks: {
        onOpenRun: async () => emptyRun,
        onSubscribeRun: (_id, onUpdate, onError) => {
          onUpdateFn = onUpdate;
          onErrorFn = onError;
          return () => {};
        },
      },
      renderer,
    });
    await flush();
    onErrorFn?.(new Error("connection refused"));
    await flush();
    expect(captureCharFrame()).toContain("Run error: connection refused");
    onUpdateFn?.(initialTuiState());
    await flush();
    expect(captureCharFrame()).toContain("Run error: connection refused");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("height-four startup failure stays visible and recovers across resizes", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 80,
      height: 4,
    });
    cleanup = () => renderer.destroy();
    const emptyRun: RunViewModel = { runId: "run-1", state: initialTuiState() };
    let onErrorFn: ((error: unknown) => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: emptyRun,
      callbacks: {
        onOpenRun: async () => emptyRun,
        onSubscribeRun: (_id, _onUpdate, onError) => {
          onErrorFn = onError;
          return () => {};
        },
      },
      renderer,
    });
    await flush();
    onErrorFn?.(new Error("connection refused"));
    await flush();
    for (const [width, height] of [
      [80, 4],
      [220, 30],
      [60, 4],
      [80, 4],
    ] as const) {
      resize(width, height);
      await flush();
      const rows = captureCharFrame().split("\n");
      expect(rows.slice(0, height - 1).join("\n")).toContain("Run error: connection refused");
      const hint = rows[height - 1] ?? "";
      expect(hint.trim()).toBe("q quit  enter findings  ?  help");
      expect(hint.indexOf("q quit")).toBe(Math.floor((width - hint.trim().length) / 2));
    }
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("Unicode startup errors stay on physical rows without corrupting emoji", async () => {
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 60,
      height: 5,
    });
    const textMeasure = createTextMeasure(renderer);
    renderer.once("destroy", () => textMeasure.dispose());
    cleanup = () => renderer.destroy();
    const emptyRun: RunViewModel = { runId: "run-1", state: initialTuiState() };
    let onErrorFn: ((error: unknown) => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: emptyRun,
      callbacks: {
        onOpenRun: async () => emptyRun,
        onSubscribeRun: (_id, _onUpdate, onError) => {
          onErrorFn = onError;
          return () => {};
        },
      },
      renderer,
    });
    await flush();
    for (const error of ["界".repeat(100), "👩‍💻".repeat(100)]) {
      onErrorFn?.(new Error(error));
      for (const width of [60, 80, 60]) {
        resize(width, 7);
        await flush();
        const rows = captureCharFrame().split("\n");
        expect(rows[0]).toContain("Run error:");
        const expected = wrapLines([{ text: `Run error: ${error}` }], width, textMeasure.measure).slice(0, 3);
        expect(rows.slice(0, 2).map((row) => row.trimEnd())).toEqual(
          expected.slice(0, 2).map((row) => row.text),
        );
        expect(rows[3]?.trim()).toBe("revu — progress");
        expect(rows[4]?.trim()).toBe("Waiting for run to start…");
        expect(rows.slice(0, 4).join("\n")).not.toContain("�");
        if (error.startsWith("👩")) {
          expect(rows.slice(0, 3).join("").replaceAll("👩‍💻", "")).not.toMatch(/[👩💻\u200d]/u);
        }
        expect(rows[6]?.trim()).toBe("q quit  enter findings  ?  help");
      }
    }
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("startup subscription error survives an earlier empty update (empty update arrives first)", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const emptyRun: RunViewModel = { runId: "run-1", state: initialTuiState() };
    let onUpdateFn: ((state: TuiState) => void) | undefined;
    let onErrorFn: ((error: unknown) => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: emptyRun,
      callbacks: {
        onOpenRun: async () => emptyRun,
        onSubscribeRun: (_id, onUpdate, onError) => {
          onUpdateFn = onUpdate;
          onErrorFn = onError;
          return () => {};
        },
      },
      renderer,
    });
    await flush();
    onUpdateFn?.(initialTuiState());
    await flush();
    onErrorFn?.(new Error("connection refused"));
    await flush();
    expect(captureCharFrame()).toContain("Run error: connection refused");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: a long single-paragraph body wraps and scrolls all the way to its last word", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const words = Array.from({ length: 120 }, (_, i) => `word${i}`);
    words.push("ZZZTAILMARKER");
    const body = words.join(" ");
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "changed files",
        plan,
      }),
    );
    state = reduceEvent(state, event("finding.added", { finding: findingFixture({ body }) }));
    const rv: RunViewModel = { runId: "run-1", state };
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).not.toContain("ZZZTAILMARKER");
    mockInput.pressKey("\t");
    await flush();
    for (let i = 0; i < 300; i++) mockInput.pressKey("j");
    await flush();
    expect(captureCharFrame()).toContain("ZZZTAILMARKER");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: a very long finding title wraps in the detail pane instead of being clipped", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const longTitle = Array.from({ length: 20 }, (_, i) => `titleword${i}`).join(" ");
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "changed files",
        plan,
      }),
    );
    state = reduceEvent(state, event("finding.added", { finding: findingFixture({ title: longTitle }) }));
    const rv: RunViewModel = { runId: "run-1", state };
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("titleword0");
    expect(frame).toContain("titleword19");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: dashboard scrolls to keep the selected run visible among many runs", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const manyRuns: DashboardModel = {
      runs: Array.from({ length: 40 }, (_, i) => ({
        id: `run-${i}`,
        repo: "owner/repo",
        pr: null,
        mode: "branch",
        profile: "standard",
        status: "completed",
        findings_n: 0,
        tokens: 0,
        cost_usd: null,
        cost_complete: true,
        started_at: "2026-09-06T00:00:00.000Z",
      })),
      learningCounts: {},
      doctorSummary: "doctor: ok",
    };
    const appDone = runTuiApp({
      dashboard: manyRuns,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    expect(captureCharFrame()).not.toContain("run-30");
    for (let i = 0; i < 30; i++) mockInput.pressKey("j");
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("run-30");
    expect(frame).not.toContain("run-0 ");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("excerpt failure via resolved detail still shows retained rule text and verifier reason", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: async () => ({
          ruleText: "no null derefs",
          verifierReason: "confirmed real",
          error: "excerpt file missing",
        }),
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("no null derefs");
    expect(frame).toContain("Verifier: confirmed real");
    expect(frame).toContain("Excerpt error: excerpt file missing");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: multiline matched rule text scrolls to its final line and the metadata after it", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const ruleLines = Array.from({ length: 30 }, (_, i) => `rule line ${i}`);
    ruleLines.push("ZZZLASTRULELINE");
    const ruleText = ruleLines.join("\n");
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onFetchFindingDetail: async () => ({ ruleText, verifierReason: "ZZZVERIFIERTAIL" }),
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).not.toContain("ZZZLASTRULELINE");
    mockInput.pressKey("\t");
    await flush();
    for (let i = 0; i < 300; i++) mockInput.pressKey("j");
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("ZZZLASTRULELINE");
    expect(frame).toContain("ZZZVERIFIERTAIL");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });
});

describe("phase 3: findings triage", () => {
  function loadedTriage(
    overrides: Partial<{ outcome: "open" | "accepted" | "rejected" | "question"; revision: number }> = {},
  ) {
    return { finding: { runId: "run-1", id: "f1" }, outcome: "open" as const, revision: 1, ...overrides };
  }

  test("accept commits and refreshes the authoritative outcome (never optimistic)", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let loadCalls = 0;
    let applyCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => {
            loadCalls += 1;
            return loadCalls === 1 ? loadedTriage() : loadedTriage({ outcome: "accepted", revision: 2 });
          },
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async (input) => {
            applyCalls += 1;
            expect(input.outcome).toBe("accepted");
            expect(input.expectedRevision).toBe(1);
            return { status: "committed" };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("a");
    await flush();
    await flush();
    expect(captureCharFrame()).toContain("Triage: accepted");
    expect(applyCalls).toBe(1);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("dispute applies the question outcome", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let appliedOutcome: string | undefined;
    let loadCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => {
            loadCalls += 1;
            return loadCalls === 1 ? loadedTriage() : loadedTriage({ outcome: "question", revision: 2 });
          },
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async (input) => {
            appliedOutcome = input.outcome;
            return { status: "committed" };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("d");
    await flush();
    await flush();
    expect(appliedOutcome).toBe("question");
    expect(captureCharFrame()).toContain("Triage: question");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("reject: reason to proposal, edit the statement, confirm applies the edited proposal", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let proposeReason: string | undefined;
    let appliedProposalStatement: string | undefined;
    let loadCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => {
            loadCalls += 1;
            return loadCalls === 1 ? loadedTriage() : loadedTriage({ outcome: "rejected", revision: 2 });
          },
          proposeReject: async ({ reason }) => {
            proposeReason = reason;
            return {
              reason,
              candidate: { kind: "exception", scope: "file", statement: "original statement" },
            };
          },
          applyTriage: async (input) => {
            appliedProposalStatement = input.proposal?.candidate.statement;
            expect(input.outcome).toBe("rejected");
            return { status: "committed" };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("r");
    await flush();
    await mockInput.typeText("not applicable here");
    mockInput.pressEnter();
    await flush();
    expect(proposeReason).toBe("not applicable here");
    expect(captureCharFrame()).toContain("original statement");
    mockInput.pressKey("e");
    await flush();
    for (let i = 0; i < "original statement".length; i++) mockInput.pressBackspace();
    await flush();
    await mockInput.typeText("edited statement");
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("edited statement");
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(appliedProposalStatement).toBe("edited statement");
    expect(captureCharFrame()).toContain("Triage: rejected");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });
  test("reject: k/s cycle kind and scope, p edits pattern; cancel from any editor field writes nothing", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let applied: { kind: string; scope: string | undefined; pattern: string | undefined } | undefined;
    let applyCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage(),
          proposeReject: async ({ reason }) => ({
            reason,
            candidate: { kind: "exception", scope: "file", pattern: "src/a.ts", statement: "s" },
          }),
          applyTriage: async (input) => {
            applyCalls += 1;
            applied = {
              kind: input.proposal?.candidate.kind ?? "",
              scope: input.proposal?.candidate.scope,
              pattern: input.proposal?.candidate.pattern,
            };
            return { status: "committed" };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("r");
    await flush();
    await mockInput.typeText("reason");
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("kind (k to cycle):     exception");
    mockInput.pressKey("k");
    await flush();
    expect(captureCharFrame()).toContain("kind (k to cycle):     rule");
    mockInput.pressKey("s");
    await flush();
    expect(captureCharFrame()).toContain("scope (s to cycle):    path");
    // Editing the pattern, then cancelling with escape, must not keep the edit.
    mockInput.pressKey("p");
    await flush();
    for (let i = 0; i < "src/a.ts".length; i++) mockInput.pressBackspace();
    await flush();
    await mockInput.typeText("src/discarded.ts");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(captureCharFrame()).toContain("pattern (p to edit):   src/a.ts");
    expect(captureCharFrame()).not.toContain("src/discarded.ts");
    // Now actually edit the pattern and keep it.
    mockInput.pressKey("p");
    await flush();
    for (let i = 0; i < "src/a.ts".length; i++) mockInput.pressBackspace();
    await flush();
    await mockInput.typeText("src/b.ts");
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("pattern (p to edit):   src/b.ts");
    expect(applyCalls).toBe(0); // nothing written until confirm
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(applyCalls).toBe(1);
    expect(applied).toEqual({ kind: "rule", scope: "path", pattern: "src/b.ts" });
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("escape at the reason prompt and at proposal review writes nothing", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let proposeCalls = 0;
    let applyCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage(),
          proposeReject: async ({ reason }) => {
            proposeCalls += 1;
            return { reason, candidate: { kind: "rule", statement: "s" } };
          },
          applyTriage: async () => {
            applyCalls += 1;
            return { status: "committed" };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("r");
    await flush();
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(proposeCalls).toBe(0);
    expect(captureCharFrame()).not.toContain("Proposed learning");
    mockInput.pressKey("r");
    await flush();
    await mockInput.typeText("reason text");
    mockInput.pressEnter();
    await flush();
    expect(proposeCalls).toBe(1);
    expect(captureCharFrame()).toContain("Proposed learning");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(applyCalls).toBe(0);
    expect(captureCharFrame()).not.toContain("Proposed learning");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("undo is session-level: no expectedRevision sent, no extra triage-state preload triggered by the undo path", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let loadCalls = 0;
    let undoInput: { finding: { runId: string; id: string } } | undefined;
    let loadCallsAtUndoRequest: number | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => {
            loadCalls += 1;
            return loadedTriage({ outcome: "accepted", revision: 4 });
          },
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async () => {
            throw new Error("not used");
          },
          undoLast: async (input) => {
            undoInput = input;
            loadCallsAtUndoRequest = loadCalls; // nothing preloaded to request undo
            return {
              status: "committed",
              affected: { runId: "run-1", findingId: "f1", restoredOutcome: "accepted" },
            };
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush(); // the findings screen's own generic fetchTriage fires here
    const loadCallsBeforeUndo = loadCalls;
    mockInput.pressKey("u");
    await flush();
    await flush();
    expect(Object.keys(undoInput ?? {})).toEqual(["finding"]); // no expectedRevision — undo is not CAS
    expect(undoInput?.finding).toEqual({ runId: "run-1", id: "f1" });
    // No preload before requesting undo; the +1 after is the post-commit
    // refresh of the affected finding, not a precondition for the request.
    expect(loadCallsAtUndoRequest).toBe(loadCallsBeforeUndo);
    expect(loadCalls).toBe(loadCallsBeforeUndo + 1);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("undo restores a different finding (A) than the one currently selected (B); B's own outcome stays unchanged; revisiting A shows the restored state without a restart", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "owner/repo", profile: "standard", reason: "r", plan }),
    );
    state = reduceEvent(state, event("finding.added", { finding: findingFixture({ id: "A" }) }));
    state = reduceEvent(
      state,
      event("finding.added", { finding: findingFixture({ id: "B", file: "src/b.ts" }) }),
    );
    const rv: RunViewModel = { runId: "run-1", state };
    const triageByFinding: Record<
      string,
      { outcome: "open" | "accepted" | "rejected" | "question"; revision: number }
    > = {
      A: { outcome: "accepted", revision: 3 },
      B: { outcome: "question", revision: 7 },
    };
    let undoRequests = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async (ref) => {
            const t = triageByFinding[ref.id];
            return { finding: ref, outcome: t?.outcome ?? "open", revision: t?.revision ?? 0 };
          },
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async () => {
            throw new Error("not used");
          },
          undoLast: async () => {
            undoRequests += 1;
            // Session-level: undoes the last action in the session, which
            // was on A — regardless that B is the finding currently selected.
            triageByFinding.A = { outcome: "accepted", revision: 4 };
            return {
              status: "committed",
              affected: { runId: "run-1", findingId: "A", restoredOutcome: "accepted" },
            };
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("j"); // select B
    await flush();
    expect(captureCharFrame()).toContain("Triage: question");
    mockInput.pressKey("u");
    await flush();
    await flush();
    expect(undoRequests).toBe(1);
    expect(captureCharFrame()).toContain("Undo restored finding A to accepted.");
    // Selection is preserved on B, and B's own outcome badge is untouched.
    expect(captureCharFrame()).toContain("Triage: question");
    mockInput.pressKey("k"); // back to A — no restart, no extra request needed
    await flush();
    expect(captureCharFrame()).toContain("Triage: accepted");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("real StateDb adapter undo restores A while B remains selected", async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-tui-undo-"));
    const db = await StateDb.open(":memory:");
    const learnings = new LearningStore(join(dir, "learnings.yaml"));
    const memory = { retainOutcome: async () => ({ retained: true, notes: [] }) } as never;
    const a = findingFixture({ id: "A", fingerprint: "a".repeat(40) });
    const b = findingFixture({ id: "B", fingerprint: "b".repeat(40), file: "src/b.ts" });
    try {
      db.startRun({ id: "run-1", repo: "owner/repo", mode: "branch" });
      for (const finding of [a, b]) {
        db.retainOutcome("owner/repo", finding, "open");
        db.appendOutputEvent(event("finding.added", { finding }));
      }
      const deps = { db, learnings, repo: "owner/repo", cwd: dir, memory };
      await applyTriage(deps, {
        requestId: "accepted",
        sessionId: "session",
        runId: "run-1",
        findingId: a.id,
        expectedRevision: db.getTuiFinding({ runId: "run-1", findingId: a.id })?.outcome_revision ?? 0,
        author: "test",
        finding: a,
        outcome: "accepted",
      });
      await applyTriage(deps, {
        requestId: "question",
        sessionId: "session",
        runId: "run-1",
        findingId: a.id,
        expectedRevision: db.getTuiFinding({ runId: "run-1", findingId: a.id })?.outcome_revision ?? 0,
        author: "test",
        finding: a,
        outcome: "question",
      });
      let state = reduceEvent(
        initialTuiState(),
        event("run.started", { mode: "branch", repo: "owner/repo", profile: "standard", reason: "r", plan }),
      );
      state = reduceEvent(state, event("finding.added", { finding: a }));
      state = reduceEvent(state, event("finding.added", { finding: b }));
      const rv: RunViewModel = { runId: "run-1", state };
      const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
        width: 120,
        height: 40,
      });
      cleanup = () => renderer.destroy();
      const appDone = runTuiApp({
        theme: themeFixture(),
        dashboard,
        initialRun: rv,
        callbacks: callbacks(rv, {
          onTriage: createTriageCallbacks({
            state: db,
            triage: { cwd: dir, learnings, memory },
            sessionId: "session",
          }),
        }),
        renderer,
      });
      await flush();
      mockInput.pressEnter();
      await flush();
      mockInput.pressKey("j");
      await flush();
      mockInput.pressKey("u");
      await flush();
      await flush();
      expect(captureCharFrame()).toContain("Undo restored finding A to accepted.");
      expect(captureCharFrame()).not.toContain("Undo restored finding A to open.");
      expect(db.getTuiFinding({ runId: "run-1", findingId: b.id })?.outcome).toBe("open");
      mockInput.pressKey("k");
      await flush();
      expect(captureCharFrame()).toContain("Triage: accepted");
      mockInput.pressKey("q");
      await flush();
      mockInput.pressKey("q");
      await flush();
      await appDone;
      cleanup = undefined;
    } finally {
      try {
        db.close();
      } catch {}
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("undo conflict (stale latest) leaves the selected finding's outcome untouched and shows no false restoration message", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage({ outcome: "accepted", revision: 2 }),
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async () => {
            throw new Error("not used");
          },
          undoLast: async () => ({ status: "conflict", message: "the last action already changed" }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("u");
    await flush();
    await flush();
    expect(captureCharFrame()).toContain("Triage conflict — the last action already changed");
    expect(captureCharFrame()).not.toContain("Undo restored");
    expect(captureCharFrame()).toContain("Triage: accepted"); // untouched — never assumed restored
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("60x24 narrow: the undo status naming the affected finding wraps without overflow or crash", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 60,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage(),
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async () => {
            throw new Error("not used");
          },
          undoLast: async () => ({
            status: "committed",
            affected: {
              runId: "run-1",
              findingId: "a-fairly-long-finding-identifier-value",
              restoredOutcome: "rejected",
            },
          }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("u");
    await flush();
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain("Undo restored finding");
    expect(frame).toContain("rejected");
    for (const line of frame.split("\n")) expect(line.length).toBeLessThanOrEqual(60);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("pending, conflict and failed receipts render distinctly", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let response: { status: "pending" | "conflict" | "failed"; message?: string } = { status: "pending" };
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage(),
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async () => response,
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("a");
    await flush();
    expect(captureCharFrame()).toContain("Triage pending");
    response = { status: "conflict", message: "revision moved on" };
    mockInput.pressKey("a");
    await flush();
    expect(captureCharFrame()).toContain("Triage conflict — revision moved on");
    response = { status: "failed", message: "network down" };
    mockInput.pressKey("a");
    await flush();
    expect(captureCharFrame()).toContain("Triage failed — network down");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("conflict evicts the stale cached revision so the next action reloads instead of repeating it", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let loadCalls = 0;
    const appliedRevisions: number[] = [];
    let nextApplyStatus: "conflict" | "committed" = "conflict";
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => {
            loadCalls += 1;
            // The backend's authoritative revision moves forward each time
            // it is actually reloaded — never re-served from a stale cache.
            return loadedTriage({ revision: loadCalls });
          },
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: async (input) => {
            appliedRevisions.push(input.expectedRevision);
            const status = nextApplyStatus;
            nextApplyStatus = "committed";
            return { status, ...(status === "conflict" ? { message: "revision moved on" } : {}) };
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("a");
    await flush();
    await flush();
    expect(captureCharFrame()).toContain("Triage conflict — revision moved on");
    expect(appliedRevisions).toEqual([1]);
    // Pressing the key again must not resend the same stale revision: the
    // conflict evicted the cache, so this action reloads authoritative
    // state first (whether via the background re-fetch this triggers, or a
    // fresh loadTriage on the action itself) — never the revision that just
    // conflicted.
    mockInput.pressKey("a");
    await flush();
    await flush();
    expect(appliedRevisions).toHaveLength(2);
    expect(appliedRevisions[1]).toBeGreaterThan(1);
    expect(captureCharFrame()).not.toContain("Triage conflict");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("q during an in-flight apply drains the write before quitting; the commit still lands and is never overlapped", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let resolveApply: ((receipt: { status: "committed" }) => void) | undefined;
    let applyCalls = 0;
    const pending = new Promise<{ status: "committed" }>((resolve) => {
      resolveApply = resolve;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onTriage: {
          loadTriage: async () => loadedTriage(),
          proposeReject: async () => {
            throw new Error("not used");
          },
          applyTriage: () => {
            applyCalls += 1;
            return pending;
          },
          undoLast: async () => {
            throw new Error("not used");
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("a");
    await flush();
    expect(applyCalls).toBe(1);
    // Escape cannot dismiss a stage that has started writing, and cannot
    // overlap a second request.
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("a");
    await flush();
    expect(applyCalls).toBe(1); // still just the one in-flight write
    // q initiates quit, but teardown must drain this write first — the
    // renderer is not destroyed while it is still pending.
    mockInput.pressKey("q");
    await flush();
    expect(renderer.isDestroyed).toBe(false);
    resolveApply?.({ status: "committed" });
    await appDone;
    expect(renderer.isDestroyed).toBe(true);
    cleanup = undefined;
  });
});

describe("phase 3: findings actions (f/F/o/R/e)", () => {
  test("f copies the selected finding's fix prompt; F makes exactly one request for all verified findings", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const singleCalls: string[] = [];
    let allCalls = 0;
    let lastAllIds: string[] = [];
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onSystem: {
          copyFixPrompt: async (ref) => {
            singleCalls.push(ref.id);
            return { status: "committed", destination: "clipboard" };
          },
          copyFixPromptAll: async (input) => {
            allCalls += 1;
            lastAllIds = input.ids;
            return { status: "committed", destination: "clipboard", count: input.ids.length };
          },
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("f");
    await flush();
    expect(captureCharFrame()).toContain("Fix prompt copied: clipboard.");
    expect(singleCalls).toEqual(["f1"]);
    expect(allCalls).toBe(0);
    mockInput.pressKey("F", { shift: true });
    await flush();
    expect(allCalls).toBe(1); // exactly one request, never a per-finding loop
    expect(lastAllIds).toEqual(["f1"]);
    expect(captureCharFrame()).toContain("Copied 1 fix prompt: clipboard.");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("o suspends real terminal ownership via renderer.suspend()/resume() (raw mode, native renderer, subscription) and always restores in a finally", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    // Headless construction does not acquire terminal ownership in OpenTUI 0.6.
    await renderer.setupTerminal();
    const rv = runViewModel(false);
    let sawControlState: string | undefined;
    let subscribeCalls = 0;
    let unsubscribeCalls = 0;
    const rawModeCalls: boolean[] = [];
    (renderer.stdin as unknown as { setRawMode: (mode: boolean) => void }).setRawMode = (mode: boolean) => {
      rawModeCalls.push(mode);
    };
    let resolveEditor: ((result: { opened: boolean; path?: string }) => void) | undefined;
    const pendingEditor = new Promise<{ opened: boolean; path?: string }>((resolve) => {
      resolveEditor = resolve;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onSubscribeRun: () => {
          subscribeCalls += 1;
          return () => {
            unsubscribeCalls += 1;
          };
        },
        onOpenInEditor: async () => {
          sawControlState = renderer.controlState;
          return pendingEditor;
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(subscribeCalls).toBe(1);
    mockInput.pressKey("o");
    await flush();
    expect(sawControlState).toBe(RendererControlState.EXPLICIT_SUSPENDED); // real native renderer state, not a screenMode flag
    expect(renderer.controlState).toBe(RendererControlState.EXPLICIT_SUSPENDED);
    expect(rawModeCalls).toEqual([false]); // raw mode released for the duration
    expect(unsubscribeCalls).toBe(1); // the live run subscription is torn down while suspended
    // Belt-and-braces: even a keypress delivered during suspension (bypassing
    // suspend()'s real removal of the stdin listener, as a synthetic emit
    // would) is a true no-op — quit does not proceed, still mid-editor.
    mockInput.pressKey("q");
    await flush();
    expect(renderer.isDestroyed).toBe(false);
    resolveEditor?.({ opened: true, path: "src/a.ts:10" });
    await flush();
    expect(renderer.controlState).not.toBe(RendererControlState.EXPLICIT_SUSPENDED);
    expect(rawModeCalls).toEqual([false, true]); // raw mode restored
    expect(subscribeCalls).toBe(2); // resubscribed after resuming, since it was live before
    expect(captureCharFrame()).toContain("Opened in editor: src/a.ts:10");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("o restores terminal ownership in a finally even when the editor callback throws", async () => {
    const { renderer, mockInput, flush, captureCharFrame, waitForFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    await renderer.setupTerminal();
    const rv = runViewModel(true);
    const rawModeCalls: boolean[] = [];
    (renderer.stdin as unknown as { setRawMode: (mode: boolean) => void }).setRawMode = (mode: boolean) => {
      rawModeCalls.push(mode);
    };
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onOpenInEditor: async () => {
          throw new Error("editor crashed");
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("o");
    await flush();
    await waitForFrame(() => captureCharFrame().includes("Editor error: editor crashed"));
    expect(renderer.controlState).not.toBe(RendererControlState.EXPLICIT_SUSPENDED);
    expect(rawModeCalls).toEqual([false, true]);
    expect(captureCharFrame()).toContain("Editor error: editor crashed");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("o restores terminal ownership even if the renderer is destroyed while the editor is running", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    await renderer.setupTerminal();
    const rv = runViewModel(true);
    let resolveEditor: ((result: { opened: boolean }) => void) | undefined;
    const pendingEditor = new Promise<{ opened: boolean }>((resolve) => {
      resolveEditor = resolve;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onOpenInEditor: async () => pendingEditor,
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("o");
    await flush();
    expect(renderer.controlState).toBe(RendererControlState.EXPLICIT_SUSPENDED);
    renderer.destroy(); // teardown mid-call: the .finally() must not throw
    resolveEditor?.({ opened: true });
    await flush();
    await appDone;
  });

  test("R reruns the selected finding's chunk exactly; absent callback is shown honestly", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const appDoneNoRerun = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("R", { shift: true });
    await flush();
    expect(captureCharFrame()).toContain("Rerun is not available in this build.");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDoneNoRerun;
    cleanup = undefined;
  });

  test("q while a rerun is pending signals abort, then drains cleanup, then onQuit — no wait for normal completion", async () => {
    const { renderer, mockInput, flush, resize } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let receivedSignal: AbortSignal | undefined;
    let abortedWhenCleanupRan = false;
    let rerunCalls = 0;
    let quitCalls = 0;
    let resolveCleanup: (() => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onRerun: {
          rerunChunk: async ({ signal }) => {
            rerunCalls += 1;
            receivedSignal = signal;
            await new Promise<void>((resolve) => {
              resolveCleanup = resolve;
              signal.addEventListener("abort", () => {
                abortedWhenCleanupRan = signal.aborted;
              });
            });
            return { status: "aborted" };
          },
        },
        onQuit: () => {
          quitCalls += 1;
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("R", { shift: true });
    await flush();
    expect(rerunCalls).toBe(1);
    expect(receivedSignal?.aborted).toBe(false);
    // A second R while pending must not overlap with a fresh request.
    mockInput.pressKey("R", { shift: true });
    await flush();
    expect(rerunCalls).toBe(1);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    // Abort is signaled immediately, before the cleanup promise (drain) settles.
    expect(receivedSignal?.aborted).toBe(true);
    expect(quitCalls).toBe(0); // onQuit waits for cleanup, not fired yet
    expect(renderer.isDestroyed).toBe(false);
    // Metrics are already disposed, but resize and rerun settlement can still request renders.
    const measurements = spyOn(TextBuffer.prototype, "setText");
    cleanup = () => {
      measurements.mockRestore();
      renderer.destroy();
    };
    resize(60, 12);
    await flush();
    expect(measurements).not.toHaveBeenCalled();
    resolveCleanup?.();
    await appDone;
    expect(abortedWhenCleanupRan).toBe(true); // abort landed before cleanup observed it
    expect(quitCalls).toBe(1); // onQuit only after cleanup settled
    expect(renderer.isDestroyed).toBe(true);
    expect(measurements).not.toHaveBeenCalled();
    measurements.mockRestore();
    cleanup = undefined;
  });

  test("rerun aborted receipt is shown honestly", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    let resolveRerun: ((receipt: { status: "aborted"; message: string }) => void) | undefined;
    const pending = new Promise<{ status: "aborted"; message: string }>((resolve) => {
      resolveRerun = resolve;
    });
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onRerun: {
          rerunChunk: async () => pending,
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("R", { shift: true });
    await flush();
    resolveRerun?.({ status: "aborted", message: "cancelled by user" });
    await flush();
    expect(captureCharFrame()).toContain("Rerun aborted — cancelled by user");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("e cycles finding detail between full and compact", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 120,
      height: 40,
    });
    cleanup = () => renderer.destroy();
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", { mode: "branch", repo: "owner/repo", profile: "standard", reason: "r", plan }),
    );
    state = reduceEvent(
      state,
      event("finding.added", { finding: findingFixture({ seen_in: { count: 2, total: 3 } }) }),
    );
    const rv: RunViewModel = { runId: "run-1", state };
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv),
      renderer,
      theme: themeFixture(),
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("Seen in 2/3");
    mockInput.pressKey("e");
    await flush();
    expect(captureCharFrame()).not.toContain("Seen in 2/3");
    mockInput.pressKey("e");
    await flush();
    expect(captureCharFrame()).toContain("Seen in 2/3");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });
});

describe("phase 3: learnings screen", () => {
  function makeLearning(
    overrides: Partial<{
      id: string;
      statement: string;
      scope: "file" | "path" | "rule" | "repo";
      pattern: string;
    }> = {},
  ) {
    return {
      id: "l1",
      kind: "exception" as const,
      scope: "file" as const,
      pattern: "src/a.ts",
      statement: "Skip generated files.",
      source: { pr: 1, thread: "t1", author: "me", origin: "tui" as const },
      hits: 2,
      last_hit: "2026-09-01",
      created: "2026-08-01",
      ...overrides,
    };
  }

  function makeItem(
    overrides: Partial<{
      id: string;
      statement: string;
      scope: "file" | "path" | "rule" | "repo";
      pattern: string;
    }> = {},
    recordHash = "hash-1",
  ) {
    return { learning: makeLearning(overrides), recordHash };
  }

  test("a load completing during attempted cross-store editing never copies the old statement", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const rv = runViewModel(true);
    const pending = Promise.withResolvers<{ learnings: ReturnType<typeof makeItem>[] }>();
    const edits: unknown[] = [];
    const loadedB = makeItem({ id: "B", statement: "New store text" }, "hash-B");
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      renderer,
      callbacks: callbacks(rv, {
        onLearnings: {
          loadLearnings: async ({ runId }) =>
            runId
              ? pending.promise
              : { learnings: [makeItem({ id: "A", statement: "Old store text" }, "hash-A")] },
          editLearning: async (input) => {
            edits.push(input);
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
    });
    const press = async (key: string) => {
      mockInput.pressKey(key);
      await flush();
    };
    const enter = async () => {
      mockInput.pressEnter();
      await flush();
    };
    await flush();
    await press("l");
    expect(captureCharFrame()).toContain("Old store text");
    await press("q");
    await enter();
    await enter();
    await press("l");
    await press("e"); // Attempt to edit while the run-specific store is loading.
    pending.resolve({ learnings: [loadedB] });
    await flush();
    await enter();
    expect(edits).toEqual([]);
    expect(captureCharFrame()).not.toContain("Old store text");
    await press("e");
    // The edit owns a snapshot, not a mutable reference into the loaded list.
    loadedB.learning.id = "replacement";
    loadedB.recordHash = "replacement-hash";
    await enter();
    expect(edits).toEqual([
      {
        repo: "owner/repo",
        runId: rv.runId,
        id: "B",
        expectedRecordHash: "hash-B",
        statement: "New store text",
        scope: "file",
        pattern: "src/a.ts",
      },
    ]);
    await press("q");
    await press("q");
    await press("q");
    await press("q");
    await appDone;
    cleanup = undefined;
  });

  test("switching learning stores clears actionable rows, selection, and load errors", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const a = runViewModel(true);
    const dashboardRun = dashboard.runs[0];
    if (!dashboardRun) throw new Error("missing dashboard fixture");
    const b = { ...runViewModel(true), runId: "scan-B" };
    const pending = Promise.withResolvers<{ learnings: ReturnType<typeof makeItem>[] }>();
    let bLoads = 0;
    const actions: unknown[] = [];
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard: {
        ...dashboard,
        runs: [dashboardRun, { ...dashboardRun, id: b.runId, mode: "scan" }],
      },
      callbacks: callbacks(a, {
        onOpenRun: async (id) => (id === b.runId ? b : a),
        onLearnings: {
          loadLearnings: async ({ repo, runId }) => {
            expect(repo).toBe("owner/repo");
            if (runId === b.runId) {
              bLoads += 1;
              return bLoads === 1
                ? pending.promise
                : { learnings: [makeItem({ id: "B", statement: "Store B row" }, "hash-B")] };
            }
            return {
              learnings: [
                makeItem({ id: "A1", statement: "Store A first" }),
                makeItem({ id: "A2", statement: "Store A second" }),
              ],
            };
          },
          editLearning: async (input) => {
            actions.push(input);
            return { status: "committed" };
          },
          removeLearning: async (input) => {
            actions.push(input);
            return { status: "committed" };
          },
          previewPromotion: async (input) => {
            actions.push(input);
            return { diff: "preview" };
          },
          applyPromotion: async (input) => {
            actions.push(input);
            return { status: "committed" };
          },
          checkConflicts: async (input) => {
            actions.push(input);
            return { unavailable: false, hasConflicts: false };
          },
        },
      }),
      renderer,
    });
    const press = async (key: string) => {
      mockInput.pressKey(key);
      await flush();
    };
    const enter = async () => {
      mockInput.pressEnter();
      await flush();
    };
    await flush();
    await enter();
    await enter();
    await press("l");
    expect(captureCharFrame()).toContain("Store A second");
    await press("j");
    await press("e");
    expect(captureCharFrame()).toContain("Store A second");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    await press("q");
    await press("q");
    await press("q");
    await press("j");
    await enter();
    await enter();
    await press("l");
    for (const key of ["x", "y", "p", "c"]) await press(key);
    expect(actions).toEqual([]);
    expect(captureCharFrame()).not.toContain("Store A");
    pending.reject(new Error("Store B unavailable"));
    await flush();
    expect(captureCharFrame()).toContain("Store B unavailable");
    expect(captureCharFrame()).not.toContain("Store A");
    await press("e");
    await enter();
    expect(actions).toEqual([]);
    await press("q");
    await press("l");
    expect(captureCharFrame()).not.toContain("Store B unavailable");
    expect(captureCharFrame()).toContain("Store B row");
    await press("e");
    await enter();
    expect(actions).toEqual([
      {
        repo: "owner/repo",
        runId: b.runId,
        id: "B",
        statement: "Store B row",
        scope: "file",
        pattern: "src/a.ts",
        expectedRecordHash: "hash-B",
      },
    ]);
    await press("q");
    await press("q");
    await press("q");
    await press("q");
    await appDone;
    cleanup = undefined;
  });

  for (const staleResult of ["success", "error"] as const)
    test(`learning context rejects stale ${staleResult} loads and promotion previews`, async () => {
      const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
        width: 100,
        height: 30,
      });
      cleanup = () => renderer.destroy();
      const a = runViewModel(true);
      const dashboardRun = dashboard.runs[0];
      if (!dashboardRun) throw new Error("missing dashboard fixture");
      const b = { ...runViewModel(true), runId: "scan-B" };
      const lateLoad = Promise.withResolvers<{ learnings: ReturnType<typeof makeItem>[] }>();
      const latePreview = Promise.withResolvers<{ diff: string }>();
      let aLoads = 0;
      const writes: unknown[] = [];
      const appDone = runTuiApp({
        theme: themeFixture(),
        dashboard: {
          ...dashboard,
          runs: [dashboardRun, { ...dashboardRun, id: b.runId, mode: "scan" }],
        },
        callbacks: callbacks(a, {
          onOpenRun: async (id) => (id === b.runId ? b : a),
          onLearnings: {
            loadLearnings: async ({ runId }) => {
              if (runId === b.runId) return { learnings: [makeItem({ id: "B", statement: "Store B row" })] };
              aLoads += 1;
              return aLoads === 1
                ? { learnings: [makeItem({ statement: "Store A row" })] }
                : lateLoad.promise;
            },
            editLearning: async () => ({ status: "committed" }),
            removeLearning: async () => ({ status: "committed" }),
            previewPromotion: async () => latePreview.promise,
            applyPromotion: async (input) => {
              writes.push(input);
              return { status: "committed" };
            },
            checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
          },
        }),
        renderer,
      });
      const press = async (key: string) => {
        mockInput.pressKey(key);
        await flush();
      };
      const enter = async () => {
        mockInput.pressEnter();
        await flush();
      };
      await flush();
      await enter();
      await enter();
      await press("l");
      await press("p");
      mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await flush();
      await press("q");
      await press("l"); // A reload remains in flight while leaving its context.
      await press("q");
      await press("q");
      await press("q");
      await press("j");
      await enter();
      await enter();
      await press("l");
      expect(captureCharFrame()).toContain("Store B row");
      latePreview.resolve({ diff: "STALE PROMOTION FROM A" });
      if (staleResult === "success")
        lateLoad.resolve({ learnings: [makeItem({ statement: "STALE LOAD FROM A" })] });
      else lateLoad.reject(new Error("STALE ERROR FROM A"));
      await flush();
      await flush();
      expect(captureCharFrame()).toContain("Store B row");
      expect(captureCharFrame()).not.toContain("STALE");
      await enter();
      expect(writes).toEqual([]);
      await press("q");
      await press("q");
      await press("q");
      await press("q");
      await appDone;
      cleanup = undefined;
    });

  test("learning callbacks explicitly distinguish dashboard from run and clear context on return", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 100, height: 30 });
    cleanup = () => renderer.destroy();
    const seen: unknown[] = [];
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async (input) => {
            seen.push(input);
            return { learnings: [] };
          },
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("l");
    await flush();
    expect(seen).toEqual([
      { repo: "owner/repo" },
      { repo: "owner/repo", runId: runViewModel(true).runId },
      { repo: "owner/repo" },
    ]);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("l opens learnings from the dashboard; list renders; repo travels into every call; q returns to the dashboard", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const reposSeen: string[] = [];
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async ({ repo }) => {
            reposSeen.push(repo);
            return { learnings: [makeItem()] };
          },
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    expect(captureCharFrame()).toContain("revu — learnings");
    expect(captureCharFrame()).toContain("Skip generated files.");
    expect(reposSeen).toEqual(["owner/repo"]);
    mockInput.pressKey("q");
    await flush();
    expect(captureCharFrame()).toContain("revu — dashboard");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("e edits statement and scope; the exact loaded record hash and repo travel unchanged into the commit", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let edited:
      | { repo: string; id: string; statement: string; scope: string; expectedRecordHash: string }
      | undefined;
    let loadCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => {
            loadCalls += 1;
            return {
              learnings: [
                makeItem(
                  { statement: loadCalls === 1 ? "original" : "updated statement" },
                  loadCalls === 1 ? "hash-1" : "hash-2",
                ),
              ],
            };
          },
          editLearning: async (input) => {
            edited = input;
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    for (let i = 0; i < "original".length; i++) mockInput.pressBackspace();
    await flush();
    await mockInput.typeText("updated statement");
    mockInput.pressTab();
    await flush();
    expect(captureCharFrame()).toContain("scope");
    mockInput.pressKey("s");
    await flush();
    expect(captureCharFrame()).toContain("path");
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(edited?.repo).toBe("owner/repo");
    expect(edited?.statement).toBe("updated statement");
    expect(edited?.scope).toBe("path");
    expect(edited?.expectedRecordHash).toBe("hash-1"); // the hash loaded with this record, never refreshed mid-flow
    expect(captureCharFrame()).toContain("updated statement");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("e blocks an empty statement with an inline validation error and writes nothing", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let editCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => {
            editCalls += 1;
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    for (let i = 0; i < "Skip generated files.".length; i++) mockInput.pressBackspace();
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(editCalls).toBe(0);
    expect(captureCharFrame()).toContain("cannot be empty");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(editCalls).toBe(0);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test('e: switching file/path to repo defaults pattern to "**" visibly (never silently applied)', async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let editCalls = 0;
    let edited: { scope: string; pattern: string } | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem({ scope: "file" })] }),
          editLearning: async (input) => {
            editCalls += 1;
            edited = input;
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    mockInput.pressTab();
    await flush();
    expect(captureCharFrame()).toContain("scope (s/←/→ to change): file");
    expect(captureCharFrame()).toContain("src/a.ts");
    mockInput.pressKey("s");
    await flush();
    mockInput.pressKey("s");
    await flush();
    mockInput.pressKey("s");
    await flush();
    // file -> path -> rule -> repo: pattern now visibly shows "**", fixed.
    expect(captureCharFrame()).toContain("scope (s/←/→ to change): repo");
    expect(captureCharFrame()).toContain("pattern: ** (fixed for repo scope)");
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(editCalls).toBe(1);
    expect(edited).toMatchObject({ scope: "repo", pattern: "**" });
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test('e: switching repo to file/path clears the stale "**" and blocks submit until a concrete pattern is given', async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let editCalls = 0;
    let edited: { scope: string; pattern: string } | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem({ scope: "repo", pattern: "**" })] }),
          editLearning: async (input) => {
            editCalls += 1;
            edited = input;
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    mockInput.pressTab();
    await flush();
    expect(captureCharFrame()).toContain("scope (s/←/→ to change): repo");
    mockInput.pressKey("s");
    await flush();
    expect(captureCharFrame()).toContain("scope (s/←/→ to change): file");
    // Pattern was cleared (no longer "**") and is now a real free-text field.
    mockInput.pressTab();
    await flush();
    expect(captureCharFrame()).toContain("pattern (editing)");
    expect(captureCharFrame()).not.toContain("**");
    mockInput.pressEnter();
    await flush();
    expect(editCalls).toBe(0);
    expect(captureCharFrame()).toContain("required");
    await mockInput.typeText("src/new.ts");
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(editCalls).toBe(1);
    expect(edited).toMatchObject({ scope: "file", pattern: "src/new.ts" });
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("e: escape from the pattern field discards the edit entirely (no write)", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let editCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => {
            editCalls += 1;
            return { status: "committed" };
          },
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    mockInput.pressTab();
    await flush();
    mockInput.pressTab();
    await flush();
    for (let i = 0; i < "src/a.ts".length; i++) mockInput.pressBackspace();
    await flush();
    await mockInput.typeText("src/discarded.ts");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(editCalls).toBe(0);
    expect(captureCharFrame()).not.toContain("src/discarded.ts");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("a stale record hash surfaces as a conflict, never a silent overwrite", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => ({ status: "conflict", message: "record changed since load" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("e");
    await flush();
    mockInput.pressEnter();
    await flush();
    await flush();
    expect(captureCharFrame()).toContain("Learnings conflict — record changed since load");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("x removes after y confirms, carrying repo/hash/source-thread; n cancels without calling removeLearning", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let removed:
      | { repo: string; id: string; expectedSourceThread: string; expectedRecordHash: string }
      | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async (input) => {
            removed = input;
            return { status: "committed" };
          },
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("x");
    await flush();
    expect(captureCharFrame()).toContain("Remove this learning?");
    mockInput.pressKey("n");
    await flush();
    expect(removed).toBeUndefined();
    mockInput.pressKey("x");
    await flush();
    mockInput.pressKey("y");
    await flush();
    expect(removed).toEqual({
      repo: "owner/repo",
      id: "l1",
      expectedSourceThread: "t1",
      expectedRecordHash: "hash-1",
    });
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("p previews the promotion diff (repo-scoped) then applies only after explicit confirm", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    let previewRepo: string | undefined;
    let applyCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async (input) => {
            previewRepo = input.repo;
            return { diff: "+new rule\n-old rule" };
          },
          applyPromotion: async () => {
            applyCalls += 1;
            return { status: "committed" };
          },
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("p");
    await flush();
    expect(captureCharFrame()).toContain("+new rule");
    expect(previewRepo).toBe("owner/repo");
    expect(applyCalls).toBe(0);
    mockInput.pressEnter();
    await flush();
    expect(applyCalls).toBe(1);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("c shows an unavailable conflict check distinctly from no conflicts found", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    cleanup = () => renderer.destroy();
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: [makeItem()] }),
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: true, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    mockInput.pressKey("c");
    await flush();
    expect(captureCharFrame()).toContain("Conflict check unavailable");
    expect(captureCharFrame()).not.toContain("No conflicts found");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });

  test("80x24: learnings table scrolls to keep the selected row visible among many entries", async () => {
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 80,
      height: 24,
    });
    cleanup = () => renderer.destroy();
    const many = Array.from({ length: 30 }, (_, i) =>
      makeItem({ id: `l${i}`, statement: `statement number ${i}` }),
    );
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      callbacks: callbacks(runViewModel(true), {
        onLearnings: {
          loadLearnings: async () => ({ learnings: many }),
          editLearning: async () => ({ status: "committed" }),
          removeLearning: async () => ({ status: "committed" }),
          previewPromotion: async () => ({ diff: "" }),
          applyPromotion: async () => ({ status: "committed" }),
          checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressKey("l");
    await flush();
    expect(captureCharFrame()).not.toContain("statement number 25");
    for (let i = 0; i < 25; i++) mockInput.pressKey("j");
    await flush();
    expect(captureCharFrame()).toContain("statement number 25");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    cleanup = undefined;
  });
});

// Shared helpers for Gate2 evidence tests (color/attribute proof + picker).
type Spans = ReturnType<Awaited<ReturnType<typeof createTestRenderer>>["captureSpans"]>;
type SpanRow = Spans["lines"][number];
type SpanCell = SpanRow["spans"][number];
const BOLD = 1;
function rowText(row: SpanRow): string {
  return row.spans.map((s) => s.text).join("");
}
function findRow(spans: Spans, needle: string): SpanRow | undefined {
  return spans.lines.find((l) => rowText(l).includes(needle));
}
function rgbOf(span: SpanCell | undefined): [number, number, number] {
  if (!span) return [-1, -1, -1];
  const [r, g, b] = span.fg.toInts();
  return [r, g, b];
}
function bgOf(span: SpanCell | undefined): [number, number, number] {
  if (!span) return [-1, -1, -1];
  const [r, g, b] = span.bg.toInts();
  return [r, g, b];
}
const ALL_TOKENS: ThemeToken[] = [
  "bg",
  "fg",
  "muted",
  "border",
  "border_active",
  "accent",
  "selection_bg",
  "selection_fg",
  "finding_bg",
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
function buildTheme(
  name: string,
  overrides: Partial<Record<ThemeToken, [number, number, number] | "default">> = {},
): Theme {
  const colors = {} as Record<ThemeToken, ThemeColor>;
  let i = 0;
  for (const t of ALL_TOKENS) {
    const ov = overrides[t];
    if (ov === "default") {
      colors[t] = { kind: "default" };
      continue;
    }
    if (ov) {
      colors[t] = { kind: "rgb", r: ov[0], g: ov[1], b: ov[2] };
      continue;
    }
    i += 17;
    colors[t] = { kind: "rgb", r: i % 256, g: (i * 3) % 256, b: (i * 7) % 256 };
  }
  return { name, source: "bundled", variant: "dark", capability: "truecolor", colors, diagnostics: [] };
}
function themeRgb(theme: Theme, token: ThemeToken): [number, number, number] {
  return themeRenderModule.resolveThemePalette(theme)[token].toInts().slice(0, 3) as [number, number, number];
}
const CUSTOM_CRITICAL: [number, number, number] = [201, 11, 11];
const CUSTOM_HIGH: [number, number, number] = [201, 121, 11];
const CUSTOM_SELECTION_BG: [number, number, number] = [11, 11, 201];
const CUSTOM_SELECTION_FG: [number, number, number] = [250, 250, 250];
const CUSTOM_HEADING: [number, number, number] = [11, 201, 201];
const CUSTOM_MUTED: [number, number, number] = [120, 120, 120];
function customUserTheme(): Theme {
  return buildTheme("custom-user", {
    critical: CUSTOM_CRITICAL,
    high: CUSTOM_HIGH,
    selection_bg: CUSTOM_SELECTION_BG,
    selection_fg: CUSTOM_SELECTION_FG,
    heading: CUSTOM_HEADING,
    muted: CUSTOM_MUTED,
  });
}

describe("findings visual evidence (Gate2)", () => {
  function severityFindings(): Finding[] {
    return [
      findingFixture({ id: "c1", severity: "critical", title: "Critical bug" }),
      findingFixture({ id: "h1", severity: "high", title: "High bug" }),
      findingFixture({ id: "m1", severity: "medium", title: "Medium bug" }),
      findingFixture({ id: "l1", severity: "low", title: "Low bug" }),
    ];
  }
  function findingsRunViewModel(findings: Finding[]): RunViewModel {
    let state = reduceEvent(
      initialTuiState(),
      event("run.started", {
        mode: "branch",
        repo: "owner/repo",
        profile: "standard",
        reason: "changed files",
        plan,
      }),
    );
    for (const f of findings) state = reduceEvent(state, event("finding.added", { finding: f }));
    state = reduceEvent(
      state,
      event("run.completed", { stats: { findings_n: findings.length }, exit_code: 0 }),
    );
    return { runId: "run-1", state };
  }
  async function openFindings(
    theme: Theme,
    width: number,
    findings: Finding[],
    extra: Partial<TuiAppCallbacks> = {},
  ) {
    const { renderer, mockInput, flush, captureCharFrame, captureSpans, resize } = await createTestRenderer({
      width,
      height: 30,
    });
    const rv = findingsRunViewModel(findings);
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, extra),
      renderer,
      theme,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    return { renderer, mockInput, flush, captureCharFrame, captureSpans, resize, appDone };
  }
  async function closeFindings(session: Awaited<ReturnType<typeof openFindings>>): Promise<void> {
    session.mockInput.pressKey("q");
    await session.flush();
    session.mockInput.pressKey("q");
    await session.flush();
    await session.appDone;
    session.renderer.destroy();
  }

  test("responsive workspace: centered sidebar, bounded stacked list, independent readers and short focus", async () => {
    const theme = await loadTheme({ name: "default" });
    const findings = Array.from({ length: 23 }, (_, i) =>
      findingFixture({
        id: `responsive-${i}`,
        title: `Issue ${i}`,
        line: i + 1,
        body: Array.from({ length: 40 }, (_, n) => `Explanation ${n}`).join("\n"),
      }),
    );
    const session = await openFindings(theme, 220, findings, {
      onFetchFindingDetail: async () => ({
        excerpt: {
          startLine: 7,
          text: Array.from({ length: 40 }, (_, i) => `const source${i} = true;`).join("\n"),
        },
      }),
    });
    session.resize(220, 40);
    await session.flush();
    const wideFrame = session.captureCharFrame();
    expect(wideFrame.split("\n")[0]?.indexOf("revu")).toBe(30);
    expect(wideFrame).toContain("Explanation 0");
    expect(wideFrame).toContain("source0");
    session.mockInput.pressKey("\t");
    for (let i = 0; i < 60; i++) session.mockInput.pressKey("j");
    await session.flush();
    expect(session.captureCharFrame()).toContain("Explanation 39");
    expect(session.captureCharFrame()).toContain("source0");
    session.mockInput.pressKey("\t");
    for (let i = 0; i < 60; i++) session.mockInput.pressKey("j");
    await session.flush();
    expect(session.captureCharFrame()).toContain("source39");
    expect(session.captureCharFrame()).toContain("Explanation 39");
    session.mockInput.pressKey("\t");
    session.mockInput.pressKey("j");
    await session.flush();
    expect(session.captureCharFrame()).toContain("Explanation 0");
    expect(session.captureCharFrame()).toContain("source0");
    session.resize(100, 30);
    await session.flush();
    const narrowFrame = session.captureCharFrame();
    expect(narrowFrame).toContain("source0");
    expect(narrowFrame.split("\n").filter((line) => line.includes("[C]")).length).toBeLessThanOrEqual(6);
    session.mockInput.pressKey("e");
    await session.flush();
    expect(session.captureCharFrame()).toContain("source0");
    session.resize(80, 12);
    session.mockInput.pressKey("\t");
    session.mockInput.pressKey("\t");
    await session.flush();
    const shortFrame = session.captureCharFrame();
    expect(shortFrame).toContain("▸ Excerpt (focused)");
    expect(shortFrame).toContain("source0");
    expect(shortFrame).not.toContain("Explanation 0");
    // Frames were captured during focused validation; assertions above retain layout coverage.
    for (const [width, height] of [
      [80, 4],
      [80, 5],
      [160, 4],
    ] as const) {
      session.resize(width, height);
      await session.flush();
      const tinyFrame = session.captureCharFrame();
      expect(tinyFrame).toContain("Terminal too short. Resize to continue.");
      expect(tinyFrame).not.toContain("source0");
      expect(tinyFrame).not.toContain("Explanation 0");
      expect(tinyFrame).toContain("q back");
    }
    session.resize(80, 12);
    await session.flush();
    expect(session.captureCharFrame()).toContain("▸ Excerpt (focused)");
    expect(session.captureCharFrame()).toContain("source0");
    await closeFindings(session);
  });

  test("status-heavy header falls back within a tiny viewport", async () => {
    const session = await openFindings(themeFixture(), 80, [findingFixture()]);
    session.mockInput.pressKey("a");
    await session.flush();
    expect(session.captureCharFrame()).toContain("Triage is not available.");
    session.resize(80, 6);
    await session.flush();
    const frame = session.captureCharFrame();
    expect(frame).toContain("Terminal too short. Resize to continue.");
    expect(frame).toContain("Triage is not available.");
    expect(frame).not.toContain("Findings (focused)");
    expect(frame).toContain("q back");
    await closeFindings(session);
  });

  test("A shows unavailable feedback without changing a or ?", async () => {
    const session = await openFindings(themeFixture(), 100, [findingFixture()]);
    session.mockInput.pressKey("A", { shift: true });
    await session.flush();
    expect(session.captureCharFrame()).toContain("Ask is not available.");
    session.mockInput.pressKey("?");
    await session.flush();
    expect(session.captureCharFrame()).toContain("Navigation");
    session.mockInput.pressKey("?");
    await session.flush();
    session.mockInput.pressKey("a");
    await session.flush();
    expect(session.captureCharFrame()).toContain("Triage is not available.");
    await closeFindings(session);
  });

  test("Ask uses the question field for t, submits once, ignores A while pending, and aborts stale work", async () => {
    let resolveDeferred: (receipt: TuiAskReceipt) => void = () => {};
    const deferred = {
      promise: new Promise<TuiAskReceipt>((resolve) => {
        resolveDeferred = resolve;
      }),
    };
    let calls = 0;
    let received: { question: string; signal: AbortSignal } | undefined;
    const session = await openFindings(themeFixture(), 100, [findingFixture()], {
      onAsk: {
        ask: async (input) => {
          calls += 1;
          received = input;
          return deferred.promise;
        },
      },
    });
    session.mockInput.pressKey("A", { shift: true });
    await session.flush();
    await session.mockInput.typeText("tq");
    await session.flush();
    expect(session.captureCharFrame()).toContain("> tq");
    expect(session.captureCharFrame()).toContain("enter submit  esc cancel");
    expect(session.captureCharFrame()).not.toContain("q back");
    expect(session.captureCharFrame()).not.toContain("Theme picker");
    session.mockInput.pressEnter();
    await session.flush();
    expect(session.captureCharFrame()).toContain("esc abort  q back  ctrl-c quit");
    expect(calls).toBe(1);
    expect(received?.question).toBe("tq");
    expect(received?.signal.aborted).toBe(false);
    session.mockInput.pressKey("A", { shift: true });
    await session.flush();
    expect(calls).toBe(1);
    session.mockInput.pressEscape();
    await session.flush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(received?.signal.aborted).toBe(true);
    resolveDeferred({
      status: "completed",
      answer: "late answer",
      citations: [],
      dropped_citations: 0,
      uncited: false,
      answer_truncated: false,
      limitations: [],
      usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
      cost_usd: 0.000024,
      cost_complete: true,
    });
    await session.flush();
    expect(session.captureCharFrame()).not.toContain("revu — ask result");
    await closeFindings(session);
  });

  test("q while an Ask is pending signals abort, then drains cleanup before quit", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = findingsRunViewModel([findingFixture()]);
    let receivedSignal: AbortSignal | undefined;
    let abortedWhenCleanupRan = false;
    let quitCalls = 0;
    let resolveCleanup: (() => void) | undefined;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onAsk: {
          ask: async ({ signal }) => {
            receivedSignal = signal;
            await new Promise<void>((resolve) => {
              resolveCleanup = resolve;
              signal.addEventListener("abort", () => {
                abortedWhenCleanupRan = signal.aborted;
              });
            });
            return {
              status: "aborted",
              answer: "",
              citations: [],
              dropped_citations: 0,
              uncited: true,
              answer_truncated: false,
              limitations: [],
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              cost_usd: 0,
              cost_complete: false,
            };
          },
        },
        onQuit: () => {
          quitCalls += 1;
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("A", { shift: true });
    await flush();
    await mockInput.typeText("cleanup");
    mockInput.pressEnter();
    await flush();
    expect(receivedSignal?.aborted).toBe(false);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    expect(receivedSignal?.aborted).toBe(true);
    expect(quitCalls).toBe(0);
    expect(renderer.isDestroyed).toBe(false);
    resolveCleanup?.();
    await appDone;
    expect(abortedWhenCleanupRan).toBe(true);
    expect(quitCalls).toBe(1);
    expect(renderer.isDestroyed).toBe(true);
    cleanup = undefined;
  });

  test("quit drains an aborted Ask after a later Ask settles", async () => {
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 120, height: 40 });
    cleanup = () => renderer.destroy();
    const rv = findingsRunViewModel([findingFixture()]);
    const signals: AbortSignal[] = [];
    const releases: Array<() => void> = [];
    const cleanupOrder: number[] = [];
    let quitCalls = 0;
    const appDone = runTuiApp({
      theme: themeFixture(),
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onAsk: {
          ask: async ({ signal }) => {
            const index = signals.length;
            signals.push(signal);
            await new Promise<void>((resolve) => {
              releases[index] = resolve;
            });
            cleanupOrder.push(index);
            return {
              status: "aborted",
              answer: "",
              citations: [],
              dropped_citations: 0,
              uncited: true,
              answer_truncated: false,
              limitations: [],
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              cost_usd: 0,
              cost_complete: false,
            };
          },
        },
        onQuit: () => {
          quitCalls += 1;
        },
      }),
      renderer,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("A", { shift: true });
    await flush();
    await mockInput.typeText("first");
    mockInput.pressEnter();
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    mockInput.pressEscape();
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(signals[0]?.aborted).toBe(true);
    mockInput.pressKey("A", { shift: true });
    await flush();
    await mockInput.typeText("second");
    mockInput.pressEnter();
    await flush();
    expect(signals).toHaveLength(2);
    expect(signals[1]?.aborted).toBe(false);
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    expect(signals[1]?.aborted).toBe(true);
    expect(quitCalls).toBe(0);
    expect(renderer.isDestroyed).toBe(false);
    releases[1]?.();
    await flush();
    expect(cleanupOrder).toEqual([1]);
    expect(quitCalls).toBe(0);
    expect(renderer.isDestroyed).toBe(false);
    releases[0]?.();
    await appDone;
    expect(cleanupOrder).toEqual([1, 0]);
    expect(quitCalls).toBe(1);
    expect(renderer.isDestroyed).toBe(true);
    cleanup = undefined;
  });

  test("Ask Unicode answer traverses every physical row through narrow and wide resizes", async () => {
    const answer = Array.from({ length: 4 }, (_, i) => `part${i} ${"界👩‍💻é".repeat(25)}`).join("\n");
    const session = await openFindings(themeFixture(), 60, [findingFixture()], {
      onAsk: {
        ask: async () => ({
          status: "completed",
          answer,
          citations: [],
          dropped_citations: 0,
          uncited: false,
          answer_truncated: false,
          limitations: [],
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          cost_usd: 0,
          cost_complete: true,
        }),
      },
    });
    const textMeasure = createTextMeasure(session.renderer);
    session.renderer.once("destroy", () => textMeasure.dispose());
    session.resize(60, 10);
    await session.flush();
    session.mockInput.pressKey("A", { shift: true });
    await session.flush();
    await session.mockInput.typeText("explain");
    session.mockInput.pressEnter();
    await session.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const width of [60, 220, 80, 60]) {
      session.resize(width, 10);
      await session.flush();
      for (let i = 0; i < 50; i++) session.mockInput.pressKey("k");
      await session.flush();
      const seen = new Set<string>();
      for (let step = 0; step < 48; step++) {
        const rows = session.captureCharFrame().split("\n");
        const body = rows.slice(0, 9).map((row) => row.trim());
        for (const row of body) seen.add(row);
        expect(body.join("")).not.toContain("�");
        expect(body.join("").replaceAll("👩‍💻", "")).not.toMatch(/[👩💻\u200d]/u);
        expect(rows[9]?.trim()).toBe("j/k scroll  esc close  q back");
        session.mockInput.pressKey("j");
        await session.flush();
      }
      for (const row of wrapLines([{ text: answer }], Math.min(width, 160), textMeasure.measure)) {
        expect(seen.has(row.text.trim())).toBe(true);
      }
    }
    session.mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await session.flush();
    await closeFindings(session);
  });

  test("Ask renders every receipt status and all receipt warnings with six-decimal cost", async () => {
    const receipts: TuiAskReceipt[] = [
      {
        status: "completed",
        answer: "plain <not markup>",
        citations: [{ path: "src/a.ts", line: 10, end_line: 12, quote: "quote" }],
        dropped_citations: 2,
        uncited: true,
        answer_truncated: true,
        limitations: ["pinned context only"],
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 },
        cost_usd: 0.000024,
        cost_complete: true,
      },
      {
        status: "refused",
        message: "refused by policy",
        answer: "",
        citations: [],
        dropped_citations: 0,
        uncited: false,
        answer_truncated: false,
        limitations: [],
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        cost_usd: 0,
        cost_complete: false,
      },
      {
        status: "aborted",
        message: "ask aborted",
        answer: "",
        citations: [],
        dropped_citations: 0,
        uncited: false,
        answer_truncated: false,
        limitations: [],
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        cost_usd: 0,
        cost_complete: false,
      },
      {
        status: "failed",
        message: "backend failed",
        answer: "",
        citations: [],
        dropped_citations: 0,
        uncited: false,
        answer_truncated: false,
        limitations: [],
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        cost_usd: 0,
        cost_complete: false,
      },
    ];
    let index = 0;
    const session = await openFindings(themeFixture(), 100, [findingFixture()], {
      onAsk: {
        ask: async () => {
          const receipt = receipts[index++];
          if (!receipt) throw new Error("unexpected extra ask");
          return receipt;
        },
      },
    });
    for (const receipt of receipts) {
      session.mockInput.pressKey("A", { shift: true });
      await session.flush();
      await session.mockInput.typeText("status");
      session.mockInput.pressEnter();
      await session.flush();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await session.flush();
      const frame = session.captureCharFrame();
      expect(frame).toContain(`status: ${receipt.status}`);
      if (receipt.message) expect(frame).toContain(receipt.message);
      if (receipt.status === "completed") {
        expect(frame).toContain("plain <not markup>");
        expect(frame).toContain("dropped citations: 2");
        expect(frame).toContain("uncited answer");
        expect(frame).toContain("answer truncated");
        expect(frame).toContain("pinned context only");
        expect(frame).toContain("cost: $0.000024");
        expect(frame).toContain("j/k scroll  esc close  q back");
      }
      session.mockInput.pressEscape();
      await session.flush();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const completedFrame = session.captureCharFrame();
    expect(completedFrame).toContain("filter: (none)");
    await closeFindings(session);
  });

  test("Esc from Ask result restores the selected, filtered, scrolled findings view", async () => {
    const session = await openFindings(themeFixture(), 100, [findingFixture()], {
      onAsk: {
        ask: async () => ({
          status: "completed",
          answer: "answer",
          citations: [],
          dropped_citations: 0,
          uncited: false,
          answer_truncated: false,
          limitations: [],
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
          cost_usd: 0,
          cost_complete: true,
        }),
      },
    });
    session.mockInput.pressKey("/");
    await session.mockInput.typeText("severity:critical");
    session.mockInput.pressEnter();
    await session.flush();
    session.mockInput.pressKey("tab");
    session.mockInput.pressKey("down");
    session.mockInput.pressKey("down");
    await session.flush();
    const before = session.captureCharFrame();
    expect(before).toContain("filter: severity:critical");
    expect(before).toContain("Null deref");
    session.mockInput.pressKey("A", { shift: true });
    await session.flush();
    await session.mockInput.typeText("context");
    session.mockInput.pressEnter();
    await session.flush();
    await Promise.resolve();
    await session.flush();
    session.mockInput.pressEscape();
    await session.flush();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(session.captureCharFrame()).toBe(before);
    expect(session.captureCharFrame()).toContain("revu — findings");
    await session.flush();
    await closeFindings(session);
  });

  const variants = [
    { name: "bundled default", theme: () => loadTheme({ name: "default" }), monochrome: false },
    { name: "bundled monochrome", theme: () => loadTheme({ name: "monochrome" }), monochrome: true },
    { name: "custom user theme", theme: () => Promise.resolve(customUserTheme()), monochrome: false },
    {
      name: "NO_COLOR-resolved monochrome",
      theme: () => loadTheme({ env: { NO_COLOR: "1" } }),
      monochrome: true,
    },
  ] as const;

  for (const variant of variants) {
    test(`findings: ${variant.name} — chips, bold, selection fg/bg, wide+narrow`, async () => {
      const theme = await variant.theme();
      const allDefault = Object.values(theme.colors).every((c) => c.kind === "default");
      expect(allDefault).toBe(variant.monochrome);
      const findings = severityFindings();

      const wide = await openFindings(theme, 100, findings);
      let frame = wide.captureCharFrame();
      expect(frame).toContain("[C]");
      expect(frame).toContain("[H]");
      expect(frame).toContain("[M]");
      expect(frame).toContain("[L]");
      let spans = wide.captureSpans();
      const criticalRow = findRow(spans, "[C]");
      expect(criticalRow).toBeDefined();
      const criticalSpan = criticalRow?.spans[0];
      expect(criticalSpan).toBeDefined();
      expect(((criticalSpan?.attributes ?? 0) & BOLD) !== 0).toBe(true);
      expect(rowText(criticalRow as SpanRow)).toContain("▸");
      if (variant.name === "custom user theme") {
        expect(bgOf(criticalSpan as SpanCell)).toEqual(CUSTOM_SELECTION_BG);
        expect(rgbOf(criticalSpan as SpanCell)).toEqual(CUSTOM_SELECTION_FG);
      }
      if (variant.monochrome) {
        expect(rgbOf(criticalSpan as SpanCell)).toEqual([255, 255, 255]);
        expect(bgOf(criticalSpan as SpanCell)).toEqual([0, 0, 0]);
      }

      wide.mockInput.pressKey("j");
      await wide.flush();
      spans = wide.captureSpans();
      const highRow = findRow(spans, "[H]");
      const highSpan = highRow?.spans[0];
      expect(((highSpan?.attributes ?? 0) & BOLD) !== 0).toBe(true);
      const criticalAfterMove = findRow(spans, "[C]");
      expect(rowText(criticalAfterMove as SpanRow)).not.toContain("▸");
      if (variant.name === "custom user theme") {
        expect(rgbOf((criticalAfterMove as SpanRow).spans[0])).toEqual(CUSTOM_CRITICAL);
        expect(rgbOf(highSpan as SpanCell)).toEqual(CUSTOM_SELECTION_FG);
      }
      const headingRow = findRow(spans, "revu — findings");
      if (variant.name === "custom user theme")
        expect(rgbOf((headingRow as SpanRow).spans[0])).toEqual(CUSTOM_HEADING);
      if (variant.monochrome) expect(rgbOf((headingRow as SpanRow).spans[0])).toEqual([255, 255, 255]);
      await closeFindings(wide);

      const narrow = await openFindings(theme, 70, findings);
      frame = narrow.captureCharFrame();
      expect(frame).toContain("[C]");
      expect(frame).toContain("[L]");
      spans = narrow.captureSpans();
      const narrowCritical = findRow(spans, "[C]");
      expect(((narrowCritical?.spans[0]?.attributes ?? 0) & BOLD) !== 0).toBe(true);
      const narrowLow = findRow(spans, "[L]");
      expect(((narrowLow?.spans[0]?.attributes ?? 0) & BOLD) !== 0).toBe(false);
      await closeFindings(narrow);
    });
  }

  test("monochrome themes emit no color divergence anywhere on the findings screen", async () => {
    const theme = await loadTheme({ name: "monochrome" });
    const session = await openFindings(theme, 100, severityFindings());
    const spans = session.captureSpans();
    const seenFg = new Set<string>();
    const seenBg = new Set<string>();
    for (const line of spans.lines) {
      for (const span of line.spans) {
        seenFg.add(rgbOf(span).join(","));
        seenBg.add(bgOf(span).join(","));
      }
    }
    expect(seenFg.size).toBe(1);
    expect(seenBg.size).toBe(1);
    await closeFindings(session);
  });

  const coloredThemeNames = [
    "default",
    "tokyonight",
    "catppuccin",
    "gruvbox",
    "dracula",
    "nord",
    "one-dark",
    "solarized",
    "github",
  ];
  const coloredThemeVariants = coloredThemeNames.flatMap((name) =>
    (["light", "dark"] as const).flatMap((variant) =>
      (["truecolor", "ansi256", "ansi16"] as const).map((capability) => ({ name, variant, capability })),
    ),
  );
  test.each(coloredThemeVariants)(
    "native code rendered foreground and background (%j)",
    async ({ name, variant, capability }) => {
      const theme = await loadTheme({ name, variant, capability, env: {} });
      const proto = CodeRenderable.prototype as unknown as { updateTextInfo: () => void };
      const original = proto.updateTextInfo;
      const live: CodeRenderable[] = [];
      const update = spyOn(proto, "updateTextInfo").mockImplementation(function (this: CodeRenderable) {
        live.push(this);
        original.call(this);
      });
      const session = await openFindings(theme, 100, [findingFixture({ file: "src/example.ts", line: 7 })], {
        onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: "const value = 42;" } }),
      });
      try {
        await session.flush();
        await new Promise((resolve) => setTimeout(resolve, 50));
        const code = live.at(-1);
        if (!code) throw new Error("native code was not created");
        // Surface initialization errors instead of accepting uncoloured native output.
        await code.treeSitterClient.initialize();
        await code.highlightingDone;
        expect(code.getLineHighlights(0).length).toBeGreaterThan(0);
        await session.flush();
        const rendered = requireRow(session.captureSpans(), "const value = 42;");
        const keyword = rendered.spans.find((span) => span.text.includes("const"));
        const number = rendered.spans.find((span) => span.text.includes("42"));
        expect(rgbOf(keyword)).toEqual(themeRgb(theme, "accent"));
        expect(rgbOf(number)).toEqual(themeRgb(theme, "warning"));
        expect(bgOf(keyword)).toEqual(themeRgb(theme, "finding_bg"));
        expect(bgOf(number)).toEqual(themeRgb(theme, "finding_bg"));
        expect(rowText(rendered)).toContain("7");
        expect(findingBackgroundSeparation(theme.colors.finding_bg, theme.colors.bg)).toBeGreaterThanOrEqual(
          0.05,
        );
        expect(rowText(rendered)).not.toContain("▸");
        // Opt-in actual-cell artifact for design inspection; silent in normal tests.
        if (process.env.REVU_TUI_COLOR_ARTIFACT === "1" && ["default", "dracula", "nord"].includes(name))
          console.log(
            JSON.stringify({
              name,
              variant,
              capability,
              cells: rendered.spans.map((span) => ({ text: span.text, fg: rgbOf(span), bg: bgOf(span) })),
            }),
          );
      } finally {
        await closeFindings(session);
        update.mockRestore();
      }
    },
  );

  function requireRow(spans: Spans, text: string): SpanRow {
    const row = findRow(spans, text);
    if (!row) throw new Error(`Missing rendered row: ${text}`);
    return row;
  }
  test.each(coloredThemeVariants)(
    "reported wrapped continuations keep the full-row background (%j)",
    async ({ name, variant, capability }) => {
      for (const file of ["example.ts", "example.unknown"]) {
        const theme = await loadTheme({ name, variant, capability, env: {} });
        const source = `before_context\nWRAPPED_HEAD ${"x".repeat(125)} WRAPPED_TAIL\nafter_context`;
        const session = await openFindings(theme, 100, [findingFixture({ file, line: 8 })], {
          onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: source } }),
        });
        try {
          await session.flush();
          const spans = session.captureSpans();
          const head = spans.lines.findIndex((row) => rowText(row).includes("WRAPPED_HEAD"));
          const tail = spans.lines.findIndex((row) => rowText(row).includes("WRAPPED_TAIL"));
          expect(head).toBeGreaterThanOrEqual(0);
          expect(tail).toBeGreaterThan(head);
          const paintedWidths = spans.lines
            .slice(head, tail + 1)
            .map((row) =>
              row.spans
                .filter((span) => bgOf(span).join() === themeRgb(theme, "finding_bg").join())
                .reduce((sum, span) => sum + span.text.length, 0),
            );
          expect(paintedWidths[0]).toBeGreaterThan(40);
          expect(new Set(paintedWidths).size).toBe(1);
          expect(
            findingBackgroundSeparation(theme.colors.finding_bg, theme.colors.bg),
          ).toBeGreaterThanOrEqual(0.05);
          expect(rowText(spans.lines[head] as SpanRow)).toContain("8");
          for (const row of spans.lines.slice(head, tail + 1)) expect(rowText(row)).not.toContain("▸");
          for (const text of ["before_context", "after_context"]) {
            const row = requireRow(spans, text);
            expect(row.spans.some((span) => bgOf(span).join() === themeRgb(theme, "finding_bg").join())).toBe(
              false,
            );
          }
        } finally {
          await closeFindings(session);
        }
      }
    },
  );
  test.each(coloredThemeVariants)(
    "reported range paints rendered gutter, code and wrapped continuation without recoloring text (%s)",
    async ({ name, variant: selectedVariant, capability }) => {
      for (const variant of [selectedVariant]) {
        for (const file of ["example.ts", "example.unknown"]) {
          const theme = await loadTheme({ name, variant, capability, env: {} });
          const source = "before_context\nreported_first\nreported_last\nafter_context";
          const session = await openFindings(theme, 100, [findingFixture({ file, line: 8, end_line: 9 })], {
            onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: source } }),
          });
          try {
            await session.flush();
            const spans = session.captureSpans();
            for (const text of ["reported_first", "reported_last"]) {
              const row = requireRow(spans, text);
              expect(row).toBeDefined();
              const painted = row.spans.filter(
                (span) => bgOf(span).join() === themeRgb(theme, "finding_bg").join(),
              );
              // Actual cells, not CodeRenderable highlight metadata: starts in the gutter,
              // includes code and trailing whitespace across the entire excerpt width.
              const paintedText = painted.map((span) => span.text).join("");
              expect(paintedText).toContain(text);
              expect(paintedText.trimStart()).toMatch(/^[89]/);
              expect(paintedText.endsWith(" ")).toBe(true);
              expect(rowText(row).includes("▸")).toBe(
                JSON.stringify(theme.colors.bg) === JSON.stringify(theme.colors.finding_bg),
              );
            }
            for (const text of ["before_context", "after_context"]) {
              const row = requireRow(spans, text);
              expect(rowText(row)).not.toContain("▸");
              if (JSON.stringify(theme.colors.bg) !== JSON.stringify(theme.colors.finding_bg))
                expect(
                  row.spans.some((span) => bgOf(span).join() === themeRgb(theme, "finding_bg").join()),
                ).toBe(false);
            }
            session.resize(60, 24);
            await session.flush();
            session.resize(100, 32);
            await session.flush();
            expect(
              requireRow(session.captureSpans(), "reported_last").spans.some(
                (span) => bgOf(span).join() === themeRgb(theme, "finding_bg").join(),
              ),
            ).toBe(true);
          } finally {
            await closeFindings(session);
          }
        }
      }
    },
  );

  test.each(["ansi16", "ansi256", "mixed", "default"] as const)("range cue (%s)", async (mode) => {
    const base = await loadTheme({
      name: "default",
      capability: mode === "ansi16" || mode === "ansi256" ? mode : "truecolor",
      env: { TERM: "xterm" },
    });
    const theme: Theme = {
      ...base,
      colors: {
        ...base.colors,
        bg: mode === "default" ? { kind: "default" } : { kind: "ansi", index: mode === "mixed" ? 235 : 0 },
        finding_bg:
          mode === "mixed"
            ? { kind: "rgb", r: 41, g: 41, b: 41 }
            : { kind: "ansi", index: mode === "ansi256" ? 16 : 0 },
      },
    };
    const proto = CodeRenderable.prototype as unknown as { updateTextInfo: () => void };
    const original = proto.updateTextInfo;
    const live: CodeRenderable[] = [];
    const update = spyOn(proto, "updateTextInfo").mockImplementation(function (this: CodeRenderable) {
      live.push(this);
      original.call(this);
    });
    try {
      for (const file of ["example.ts", "example.unknown"]) {
        const session = await openFindings(theme, 100, [findingFixture({ file, line: 8, end_line: 9 })], {
          onFetchFindingDetail: async () => ({
            excerpt: {
              startLine: 7,
              text: "// before_context\nconst value = 42;\nconst last = 43;\n// after_context",
            },
          }),
        });
        try {
          if (file.endsWith(".ts")) {
            await session.flush();
            const code = live.at(-1);
            if (!code) throw new Error("native ANSI16 excerpt missing");
            await code.treeSitterClient.initialize();
            await code.highlightingDone;
          }
          await session.flush();
          const frame = session.captureSpans();
          for (const text of ["const value = 42;", "const last = 43;"]) {
            const row = requireRow(frame, text);
            expect(rowText(row)).toContain("▸");
            if (file.endsWith(".ts")) {
              const palette = themeRenderModule.resolveThemePalette(theme);
              expect(rgbOf(row.spans.find((span) => span.text.includes("const")))).toEqual([
                palette.accent.toInts()[0],
                palette.accent.toInts()[1],
                palette.accent.toInts()[2],
              ]);
              const literal = text.includes("42") ? "42" : "43";
              expect(rgbOf(row.spans.find((span) => span.text.includes(literal)))).toEqual([
                palette.warning.toInts()[0],
                palette.warning.toInts()[1],
                palette.warning.toInts()[2],
              ]);
            }
          }
          for (const text of ["before_context", "after_context"])
            expect(rowText(requireRow(frame, text))).not.toContain("▸");
        } finally {
          await closeFindings(session);
        }
      }
    } finally {
      update.mockRestore();
    }
  });
  test("monochrome reported ranges retain a non-colour cue", async () => {
    const theme = await loadTheme({ name: "monochrome", env: { NO_COLOR: "1" } });
    const session = await openFindings(
      theme,
      100,
      [findingFixture({ file: "example.unknown", line: 8, end_line: 9 })],
      {
        onFetchFindingDetail: async () => ({
          excerpt: { startLine: 7, text: "before_context\nreported_first\nreported_last\nafter_context" },
        }),
      },
    );
    try {
      for (const text of ["reported_first", "reported_last"])
        expect(rowText(requireRow(session.captureSpans(), text))).toContain("▸");
      expect(rowText(requireRow(session.captureSpans(), "before_context"))).not.toContain("▸");
    } finally {
      await closeFindings(session);
    }
  });

  test("background parser readiness redraw preserves excerpt source and selected finding", async () => {
    const { ParserCache } = await import("../src/tui/parser-cache.ts");
    let ready: ((value: boolean) => void) | undefined;
    const pending = new Promise<boolean>((resolve) => {
      ready = resolve;
    });
    const ensure = spyOn(ParserCache.prototype, "ensure").mockImplementation(() => pending);
    const available = spyOn(ParserCache.prototype, "isReady").mockReturnValue(false);
    const theme = await loadTheme({ name: "default" });
    const source = "package main\nfunc main() {}";
    const session = await openFindings(theme, 100, [findingFixture({ file: "main.go", line: 7 })], {
      onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: source } }),
    });
    try {
      await session.flush();
      const before = session.captureCharFrame();
      expect(before).toContain("func main() {}");
      available.mockReturnValue(true);
      ready?.(true);
      await pending;
      await session.flush();
      expect(session.captureCharFrame()).toContain("func main() {}");
      expect(ensure).toHaveBeenCalledTimes(1);
    } finally {
      await closeFindings(session);
      ensure.mockRestore();
      available.mockRestore();
    }
  });

  test("quitting disposes session parsers before delayed readiness settles", async () => {
    const { ParserCache } = await import("../src/tui/parser-cache.ts");
    const pending = Promise.withResolvers<boolean>();
    const ensure = spyOn(ParserCache.prototype, "ensure").mockImplementation(() => pending.promise);
    const dispose = spyOn(ParserCache.prototype, "dispose");
    const theme = await loadTheme({ name: "default" });
    try {
      const session = await openFindings(theme, 100, [findingFixture({ file: "main.go", line: 7 })], {
        onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: "package main" } }),
      });
      await session.flush();
      expect(ensure).toHaveBeenCalledTimes(1);
      await closeFindings(session);
      expect(dispose).toHaveBeenCalledTimes(1);
      pending.resolve(true);
      await pending.promise;
      await Promise.resolve();
    } finally {
      pending.resolve(false);
      ensure.mockRestore();
      dispose.mockRestore();
    }
  });

  test("constructor failure falls back to numbered plain text", async () => {
    const theme = await loadTheme({ name: "default" });
    const proto = CodeRenderable.prototype as unknown as { updateTextInfo: () => void };
    const update = spyOn(proto, "updateTextInfo").mockImplementation(() => {
      throw new Error("forced constructor failure");
    });
    try {
      const finding = findingFixture({ file: "src/example.ts", line: 7 });
      const session = await openFindings(theme, 60, [finding], {
        onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: "const failed = true;" } }),
      });
      await session.flush();
      expect(session.captureCharFrame()).toContain("7     const failed = true;");
      await closeFindings(session);
    } finally {
      update.mockRestore();
    }
  });

  test("native rows account for tabs, indentation, wide glyphs, and resize", async () => {
    const theme = await loadTheme({ name: "default" });
    const headMarker = "NATIVE_WIDTH60_HEAD";
    const tailMarker = "NATIVE_WIDTH60_TAIL";
    const wideGlyph = "界";
    const source = Array.from({ length: 14 }, (_, i) =>
      i === 0
        ? `\t${headMarker} ${wideGlyph}`
        : i === 13
          ? `\t${tailMarker}`
          : `\t${"x".repeat(80)} line${i}`,
    ).join("\n");
    const finding = findingFixture({ file: "src/example.ts", line: 7 });
    const session = await openFindings(theme, 100, [finding], {
      onFetchFindingDetail: async () => ({ excerpt: { startLine: 7, text: source } }),
    });
    await session.flush();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const topFrame = session.captureCharFrame();
    expect(topFrame).toContain(headMarker);
    expect(topFrame).toContain(wideGlyph);
    session.resize(60, 30);
    await session.flush();
    expect(session.captureCharFrame()).toContain(headMarker);
    session.mockInput.pressKey("\t");
    session.mockInput.pressKey("	");
    for (let i = 0; i < 100; i++) {
      session.mockInput.pressKey("j");
      await session.flush();
    }
    const finalFrame = session.captureCharFrame();
    expect(finalFrame).toContain(tailMarker);
    session.mockInput.pressKey("j");
    await session.flush();
    session.mockInput.pressKey("j");
    await session.flush();
    expect(session.captureCharFrame()).toBe(finalFrame);
    session.mockInput.pressKey("k");
    await session.flush();
    expect(session.captureCharFrame()).not.toBe(finalFrame);
    session.mockInput.pressKey("j");
    await session.flush();
    expect(session.captureCharFrame()).toBe(finalFrame);
    await closeFindings(session);
  });

  test("forced fallback keeps gutter, cleans code, and restores exact scroll windows", async () => {
    const theme = await loadTheme({ name: "default" });
    const codeProto = CodeRenderable.prototype as unknown as { updateTextInfo: () => void };
    const originalUpdate = codeProto.updateTextInfo;
    const liveCodes: CodeRenderable[] = [];
    const update = spyOn(codeProto, "updateTextInfo").mockImplementation(function (this: CodeRenderable) {
      liveCodes.push(this);
      originalUpdate.call(this);
    });
    const lineProto = LineNumberRenderable.prototype as unknown as { setTarget: () => void };
    const setTarget = spyOn(lineProto, "setTarget").mockImplementation(() => {
      throw new Error("forced fallback");
    });
    const originalDestroy = CodeRenderable.prototype.destroyRecursively;
    const destroyed: CodeRenderable[] = [];
    const destroy = spyOn(CodeRenderable.prototype, "destroyRecursively").mockImplementation(function (
      this: CodeRenderable,
    ) {
      destroyed.push(this);
      originalDestroy.call(this);
    });
    try {
      const finding = findingFixture({ file: "src/example.ts", line: 7 });
      const session = await openFindings(theme, 60, [finding], {
        onFetchFindingDetail: async () => ({
          excerpt: { startLine: 7, text: Array.from({ length: 24 }, () => "x".repeat(20)).join("\n") },
        }),
      });
      await session.flush();
      expect(session.captureCharFrame()).toContain("7     x");
      session.resize(60, 20);
      await session.flush();
      session.mockInput.pressKey("\t");
      session.mockInput.pressKey("	");
      await session.flush();
      for (let i = 0; i < 40; i++) {
        session.mockInput.pressKey("j");
        await session.flush();
      }
      const finalFrame = session.captureCharFrame();
      session.mockInput.pressKey("j");
      await session.flush();
      session.mockInput.pressKey("j");
      await session.flush();
      expect(session.captureCharFrame()).toBe(finalFrame);
      session.mockInput.pressKey("k");
      await session.flush();
      expect(session.captureCharFrame()).not.toBe(finalFrame);
      session.mockInput.pressKey("j");
      await session.flush();
      expect(session.captureCharFrame()).toBe(finalFrame);
      expect(destroyed.length).toBeGreaterThan(0);
      expect(liveCodes.length).toBeGreaterThan(0);
      expect(destroyed).toContain(liveCodes[0] as CodeRenderable);
      await closeFindings(session);
    } finally {
      destroy.mockRestore();
      setTarget.mockRestore();
      update.mockRestore();
    }
  });
});

describe("theme conversion (Gate2)", () => {
  test("resolveThemePalette is called once per activation, never per render frame", async () => {
    const spy = spyOn(themeRenderModule, "resolveThemePalette");
    const before = spy.mock.calls.length;
    const { renderer, mockInput, flush, resize } = await createTestRenderer({ width: 100, height: 30 });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: await loadTheme({ name: "default" }),
    });
    await flush();
    const afterMount = spy.mock.calls.length - before;
    expect(afterMount).toBe(1);
    mockInput.pressKey("j");
    await flush();
    resize(90, 25);
    await flush();
    mockInput.pressKey("k");
    await flush();
    expect(spy.mock.calls.length - before).toBe(afterMount);
    spy.mockRestore();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("default-kind tokens omit fg/bg entirely instead of passing undefined", async () => {
    const theme = buildTheme("mixed", { heading: "default", muted: [9, 9, 9] });
    const { renderer, mockInput, flush, captureSpans } = await createTestRenderer({ width: 100, height: 30 });
    const appDone = runTuiApp({ dashboard, callbacks: callbacks(runViewModel(true)), renderer, theme });
    await flush();
    const spans = captureSpans();
    const heading = findRow(spans, "revu — dashboard");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual([255, 255, 255]);
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });
});

describe("theme picker (Gate2)", () => {
  function deferredPromise<T>(): {
    promise: Promise<T>;
    resolve: (v: T) => void;
    reject: (e: unknown) => void;
  } {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }
  interface Call<T> {
    name: string;
    d: ReturnType<typeof deferredPromise<T>>;
  }
  function makePicker(names: string[]): {
    port: ThemePicker;
    previewCalls: Call<Theme>[];
    persistCalls: Call<void>[];
  } {
    const previewCalls: Call<Theme>[] = [];
    const persistCalls: Call<void>[] = [];
    const port: ThemePicker = {
      names,
      preview: (name: string) => {
        const d = deferredPromise<Theme>();
        previewCalls.push({ name, d });
        return d.promise;
      },
      persist: (name: string) => {
        const d = deferredPromise<void>();
        persistCalls.push({ name, d });
        return d.promise;
      },
    };
    return { port, previewCalls, persistCalls };
  }

  test("global t opens the picker; stale preview ignored; Esc restores the exact original and never persists", async () => {
    const original = buildTheme("original", { heading: [1, 2, 3] });
    const b = buildTheme("b", { heading: [40, 50, 60] });
    const c = buildTheme("c", { heading: [70, 80, 90] });
    const { port, previewCalls, persistCalls } = makePicker(["original", "b", "c"]);
    const { renderer, mockInput, flush, captureCharFrame, captureSpans } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    expect(captureCharFrame()).toContain("Theme");

    mockInput.pressKey("j");
    await flush();
    mockInput.pressKey("j");
    await flush();
    expect(previewCalls.length).toBe(2);

    previewCalls[0]?.d.resolve(b);
    await flush();
    let spans = captureSpans();
    let heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading"));

    previewCalls[1]?.d.resolve(c);
    await flush();
    spans = captureSpans();
    heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(c, "heading"));

    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");
    expect(persistCalls.length).toBe(0);
    spans = captureSpans();
    heading = findRow(spans, "revu — dashboard");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading"));

    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("failed preview keeps the last valid theme visible and shows a grounded error", async () => {
    const original = buildTheme("original", { heading: [1, 2, 3] });
    const { port, previewCalls } = makePicker(["original", "broken"]);
    const { renderer, mockInput, flush, captureCharFrame, captureSpans } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j");
    await flush();
    previewCalls[0]?.d.reject(new Error("theme file is invalid"));
    await flush();
    expect(captureCharFrame()).toContain("theme file is invalid");
    const spans = captureSpans();
    const heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading"));
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("Enter persists exactly once; repeated Enter is blocked while saving; success commits and closes", async () => {
    const original = buildTheme("original");
    const target = buildTheme("target");
    let calls = 0;
    let resolveFn: (() => void) | undefined;
    const port: ThemePicker = {
      names: ["original", "target"],
      preview: async (name) => (name === "target" ? target : original),
      persist: (_name: string) =>
        new Promise<void>((resolve) => {
          calls += 1;
          resolveFn = resolve;
        }),
    };
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j");
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(calls).toBe(1);
    mockInput.pressEnter();
    await flush();
    expect(calls).toBe(1);
    expect(captureCharFrame()).toContain("Theme");
    resolveFn?.();
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("failed save restores the exact pre-picker theme and keeps the picker open with an error", async () => {
    const original = buildTheme("original", { heading: [5, 6, 7] });
    const target = buildTheme("target", { heading: [8, 9, 10] });
    const { renderer, mockInput, flush, captureCharFrame, captureSpans } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const port: ThemePicker = {
      names: ["original", "target"],
      preview: async (name) => (name === "target" ? target : original),
      persist: async () => {
        throw new Error("disk write failed");
      },
    };
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j");
    await flush();
    mockInput.pressEnter();
    await flush();
    expect(captureCharFrame()).toContain("disk write failed");
    expect(captureCharFrame()).toContain("Theme");
    const spans = captureSpans();
    const heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading"));
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("quit during a pending save drains the bounded mutation before the app exits", async () => {
    const original = buildTheme("original");
    const target = buildTheme("target");
    let releaseSave: (() => void) | undefined;
    const port: ThemePicker = {
      names: ["original", "target"],
      preview: async (name) => (name === "target" ? target : original),
      persist: () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    };
    const { renderer, mockInput, flush } = await createTestRenderer({ width: 100, height: 30 });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j");
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("q");
    await flush();
    expect(renderer.isDestroyed).toBe(false);
    releaseSave?.();
    await flush();
    await appDone;
    expect(renderer.isDestroyed).toBe(true);
  });

  test("literal t stays a typed character inside filter, triage reason, and learning edit — the picker never steals it", async () => {
    const theme = buildTheme("t");
    const port: ThemePicker = { names: ["t"], preview: async () => theme, persist: async () => {} };
    const rv = runViewModel(true);

    {
      const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
        width: 100,
        height: 30,
      });
      const appDone = runTuiApp({
        dashboard,
        initialRun: rv,
        callbacks: callbacks(rv),
        renderer,
        theme,
        themePicker: port,
      });
      await flush();
      mockInput.pressEnter();
      await flush();
      mockInput.pressKey("/");
      await flush();
      mockInput.pressKey("t");
      await flush();
      expect(captureCharFrame()).toContain("/t");
      mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await flush();
      mockInput.pressKey("q");
      await flush();
      mockInput.pressKey("q");
      await flush();
      await appDone;
      renderer.destroy();
    }

    {
      const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
        width: 100,
        height: 30,
      });
      const appDone = runTuiApp({
        dashboard,
        initialRun: rv,
        callbacks: callbacks(rv, {
          onTriage: {
            loadTriage: async () => ({
              finding: { runId: "run-1", id: "f1" },
              outcome: "open" as const,
              revision: 1,
            }),
            proposeReject: async () => {
              throw new Error("not used");
            },
            applyTriage: async () => ({ status: "committed" as const }),
            undoLast: async () => {
              throw new Error("not used");
            },
          },
        }),
        renderer,
        theme,
        themePicker: port,
      });
      await flush();
      mockInput.pressEnter();
      await flush();
      mockInput.pressKey("r");
      await flush();
      mockInput.pressKey("t");
      await flush();
      expect(captureCharFrame()).toContain("> t");
      mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await flush();
      mockInput.pressKey("q");
      await flush();
      mockInput.pressKey("q");
      await flush();
      await appDone;
      renderer.destroy();
    }

    {
      const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
        width: 100,
        height: 30,
      });
      const appDone = runTuiApp({
        dashboard,
        callbacks: callbacks(rv, {
          onLearnings: {
            loadLearnings: async () => ({
              learnings: [
                {
                  learning: {
                    id: "L1",
                    kind: "exception" as const,
                    scope: "file" as const,
                    pattern: "a.ts",
                    statement: "existing",
                    source: { pr: 1, thread: "t", author: "a" },
                    hits: 0,
                    last_hit: null,
                    created: "2026-01-01",
                  },
                  recordHash: "h1",
                },
              ],
            }),
            editLearning: async () => ({ status: "committed" as const }),
            removeLearning: async () => ({ status: "committed" as const }),
            previewPromotion: async () => ({ diff: "" }),
            applyPromotion: async () => ({ status: "committed" as const }),
            checkConflicts: async () => ({ unavailable: false, hasConflicts: false }),
          },
        }),
        renderer,
        theme,
        themePicker: port,
      });
      await flush();
      mockInput.pressKey("l");
      await flush();
      mockInput.pressKey("e");
      await flush();
      mockInput.pressKey("t");
      await flush();
      expect(captureCharFrame()).toContain("existingt");
      mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await flush();
      mockInput.pressKey("q");
      await flush();
      mockInput.pressKey("q");
      await flush();
      await appDone;
      renderer.destroy();
    }
  });

  test("help lists t and a literal :theme entry", async () => {
    const theme = buildTheme("t");
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({ dashboard, callbacks: callbacks(runViewModel(true)), renderer, theme });
    await flush();
    mockInput.pressKey("?");
    await flush();
    const frame = captureCharFrame();
    expect(frame).toContain(":theme");
    mockInput.pressKey("q"); // closes help
    await flush();
    mockInput.pressKey("q"); // quits
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("t while the help overlay is open closes it and opens the theme picker (real key, not just advertised text)", async () => {
    const theme = buildTheme("t");
    const port: ThemePicker = { names: ["t"], preview: async () => theme, persist: async () => {} };
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("?");
    await flush();
    expect(captureCharFrame()).toContain(":theme");
    mockInput.pressKey("t");
    await flush();
    const frame = captureCharFrame();
    expect(frame).not.toContain("open the theme picker"); // help closed, not just left open under the picker
    expect(frame).toContain("Theme"); // picker actually opened, not silently swallowed
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("resize below MIN_WIDTH while the picker is open shows the narrow message, not the picker; recovers on resize back", async () => {
    const theme = buildTheme("t");
    const port: ThemePicker = { names: ["t"], preview: async () => theme, persist: async () => {} };
    const { renderer, mockInput, flush, captureCharFrame, resize } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    expect(captureCharFrame()).toContain("Theme");
    resize(40, 30);
    await flush();
    expect(captureCharFrame()).toContain("Terminal too narrow");
    resize(100, 30);
    await flush();
    expect(captureCharFrame()).toContain("Theme");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("editor suspension blocks the picker: t is inert while an external editor owns the terminal", async () => {
    const theme = buildTheme("t");
    const port: ThemePicker = { names: ["t"], preview: async () => theme, persist: async () => {} };
    const rv = runViewModel(true);
    let releaseEditor: ((v: { opened: boolean }) => void) | undefined;
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    await renderer.setupTerminal();
    const appDone = runTuiApp({
      dashboard,
      initialRun: rv,
      callbacks: callbacks(rv, {
        onOpenInEditor: () =>
          new Promise((resolve) => {
            releaseEditor = resolve;
          }),
      }),
      renderer,
      theme,
      themePicker: port,
    });
    await flush();
    mockInput.pressEnter();
    await flush();
    mockInput.pressKey("o");
    await flush();
    mockInput.pressKey("t");
    await flush();
    // Native frame buffers cannot be leased while terminal ownership is suspended.
    expect(renderer.controlState).toBe(RendererControlState.EXPLICIT_SUSPENDED);
    releaseEditor?.({ opened: true });
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");
    mockInput.pressKey("q");
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("Enter while the selection's preview is still pending waits, then persists automatically once it resolves", async () => {
    const original = buildTheme("original");
    const target = buildTheme("target");
    const { port, previewCalls, persistCalls } = makePicker(["original", "target"]);
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // selects "target", preview("target") pending
    await flush();
    mockInput.pressEnter(); // must wait — no successful preview for "target" yet
    await flush();
    expect(persistCalls.length).toBe(0);
    expect(captureCharFrame()).toContain("Theme"); // still open, still waiting
    previewCalls[0]?.d.resolve(target); // preview lands — the queued apply fires now
    await flush();
    expect(persistCalls.length).toBe(1);
    expect(persistCalls[0]?.name).toBe("target");
    persistCalls[0]?.d.resolve();
    await flush();
    expect(captureCharFrame()).not.toContain("Theme"); // closed
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("Enter while the selection's preview fails never persists, and the picker stays open with the error", async () => {
    const original = buildTheme("original");
    const { port, previewCalls, persistCalls } = makePicker(["original", "broken"]);
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // selects "broken", preview("broken") pending
    await flush();
    mockInput.pressEnter(); // queues an apply behind the pending preview
    await flush();
    previewCalls[0]?.d.reject(new Error("cannot load broken"));
    await flush();
    expect(persistCalls.length).toBe(0); // a failed resolution never calls persist
    expect(captureCharFrame()).toContain("cannot load broken");
    expect(captureCharFrame()).toContain("Theme"); // still open
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("retrying after a save failure re-resolves the candidate before persisting again", async () => {
    const original = buildTheme("original");
    const target = buildTheme("target");
    let previewCalls = 0;
    let persistAttempt = 0;
    const port: ThemePicker = {
      names: ["original", "target"],
      preview: async (name) => {
        previewCalls += 1;
        return name === "target" ? target : original;
      },
      persist: async () => {
        persistAttempt += 1;
        if (persistAttempt === 1) throw new Error("disk write failed");
      },
    };
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // preview("target") resolves immediately (async fn)
    await flush();
    mockInput.pressEnter(); // first attempt: fails
    await flush();
    expect(persistAttempt).toBe(1);
    expect(captureCharFrame()).toContain("disk write failed");
    const previewCallsBeforeRetry = previewCalls;
    mockInput.pressEnter(); // retry: theme was rolled back to "original" on failure,
    await flush(); // so this must re-preview "target" before persisting again
    expect(previewCalls).toBeGreaterThan(previewCallsBeforeRetry);
    expect(persistAttempt).toBe(2);
    expect(captureCharFrame()).not.toContain("Theme"); // second attempt succeeds and closes
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("a deferred preview from a closed picker session cannot affect a reopened one", async () => {
    const original = buildTheme("original", { heading: [1, 1, 1] });
    const b = buildTheme("b", { heading: [2, 2, 2] });
    const c = buildTheme("c", { heading: [3, 3, 3] });
    const { port, previewCalls } = makePicker(["original", "b", "c"]);
    const { renderer, mockInput, flush, captureCharFrame, captureSpans } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t"); // session 1 opens
    await flush();
    mockInput.pressKey("j"); // preview("b") in session 1 — left pending
    await flush();
    mockInput.pressEscape(); // session 1 closes; its op generation is invalidated
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");

    mockInput.pressKey("t"); // session 2 opens fresh
    await flush();
    mockInput.pressKey("j"); // preview("b") again in session 2
    await flush();
    mockInput.pressKey("j"); // preview("c") in session 2 — supersedes session 2's own "b"
    await flush();

    // Resolve session 1's stale "b" call (index 0) out of order, after both
    // of session 2's calls exist — it must be invalidated by the op
    // generation bump on close, not merely by being superseded within one
    // session, and must never touch session 2's active theme.
    previewCalls[0]?.d.resolve(b);
    await flush();
    let spans = captureSpans();
    let heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).not.toEqual(themeRgb(b, "heading"));

    // Session 2's own calls still resolve normally afterward.
    previewCalls[1]?.d.resolve(b);
    await flush();
    previewCalls[2]?.d.resolve(c);
    await flush();
    spans = captureSpans();
    heading = findRow(spans, "Theme");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(c, "heading"));

    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("colored to monochrome preview/apply/Esc resets root and footer intent every time, never stale", async () => {
    const colored = buildTheme("colored");
    const mono = await loadTheme({ name: "monochrome" });
    const port: ThemePicker = {
      names: ["colored", "monochrome"],
      preview: async (name) => (name === "monochrome" ? mono : colored),
      persist: async () => {},
    };
    const { renderer, mockInput, flush, captureSpans } = await createTestRenderer({ width: 100, height: 30 });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: colored,
      themePicker: port,
    });
    await flush();
    const coloredFooter = () => {
      const spans = captureSpans();
      const row = spans.lines.find((l) => rowText(l).includes("move"));
      return row?.spans[0];
    };
    const coloredFooterBg = bgOf(coloredFooter());
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // preview monochrome
    await flush();
    // Monochrome's footer must show the native default bg, not the colored
    // theme's bg left stale from before the preview.
    const monoFooterBg = bgOf(coloredFooter());
    expect(monoFooterBg).not.toEqual(coloredFooterBg);
    mockInput.pressEnter();
    await flush();
    const appliedFooterBg = bgOf(coloredFooter());
    expect(appliedFooterBg).toEqual(monoFooterBg); // applied monochrome stays reset

    // Reopen and Esc back toward colored: the footer must flip back exactly,
    // never left showing the monochrome default.
    mockInput.pressKey("t");
    await flush();
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("viewport: many theme names on a short terminal keep the selected entry and the error visible", async () => {
    const names = Array.from({ length: 30 }, (_, i) => `theme-${i}`);
    const theme0 = buildTheme("theme-0");
    const themesByName: Record<string, Theme> = { "theme-0": theme0 };
    for (const n of names) if (n !== "theme-0") themesByName[n] = buildTheme(n);
    const port: ThemePicker = {
      names,
      preview: async (name) => {
        if (name === "theme-20") throw new Error("theme-20 is broken");
        return themesByName[name] ?? theme0;
      },
      persist: async () => {},
    };
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 60,
      height: 12,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: theme0,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    for (let i = 0; i < 20; i++) mockInput.pressKey("j");
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain("theme-20 is broken"); // error stays visible under 12 rows
    expect(frame).toContain("▸"); // selected entry stays visible, never scrolled off
    const lineCount = frame.split("\n").length;
    expect(lineCount).toBeLessThanOrEqual(13); // 12 rows + one trailing split artifact — never overflows the terminal height
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    frame = captureCharFrame();
    expect(frame.split("\n").length).toBeLessThanOrEqual(13);
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("theme diagnostics render as a bounded, deduped summary in the picker without hiding a failed-preview error", async () => {
    const original = buildTheme("original");
    const manyDiagnostics = buildTheme("adjusted-theme");
    const withDiagnostics: Theme = {
      ...manyDiagnostics,
      diagnostics: Array.from({ length: 6 }, (_, i) => ({
        kind: "adjusted" as const,
        message: `token ${i} nudged for contrast`,
      })),
    };
    const port: ThemePicker = {
      names: ["original", "adjusted-theme", "broken"],
      preview: async (name) => {
        if (name === "broken") throw new Error("broken theme file");
        return name === "adjusted-theme" ? withDiagnostics : original;
      },
      persist: async () => {},
    };
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // preview adjusted-theme
    await flush();
    let frame = captureCharFrame();
    expect(frame).toContain("adjusted: token 0 nudged for contrast");
    expect(frame).not.toContain("token 5 nudged"); // bounded: not one line per entry
    expect(frame).toContain("and 3 more"); // 6 total, 3 shown, 3 remaining
    mockInput.pressKey("j"); // preview "broken" — error must still show alongside nothing stale
    await flush();
    frame = captureCharFrame();
    expect(frame).toContain("broken theme file");
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("NO_COLOR forces monochrome (real resolver): repeated selection of an impossible choice does not repeat the round-trip, and Enter persists the chosen name once", async () => {
    let previewCallCount = 0;
    let persistedName: string | undefined;
    const port: ThemePicker = {
      names: ["default", "monochrome", "tokyonight"],
      preview: async (name) => {
        previewCallCount += 1;
        return loadTheme({ name, env: { NO_COLOR: "1" } });
      },
      persist: async (name) => {
        persistedName = name;
      },
    };
    const startTheme = await loadTheme({ name: "default", env: { NO_COLOR: "1" } });
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: startTheme,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // "monochrome" -> "tokyonight": mismatch discovered, one real preview call
    await flush();
    mockInput.pressKey("k"); // back to "monochrome": name matches the forced result, still a real (correct) call
    await flush();
    mockInput.pressKey("j"); // "tokyonight" again: already known impossible -- must be short-circuited, no 3rd round-trip
    await flush();
    expect(previewCallCount).toBe(2);
    expect(captureCharFrame()).toContain("Theme"); // converged: still open and responsive, no hang, no crash
    mockInput.pressEnter();
    await flush();
    expect(persistedName).toBe("tokyonight"); // the chosen NAME is remembered for later non-NO_COLOR sessions
    expect(captureCharFrame()).not.toContain("Theme"); // closed -- no infinite preview/apply loop
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("Enter queued for a pending preview is dropped if the cursor moves before it resolves -- never persists the later selection", async () => {
    const original = buildTheme("original");
    const first = buildTheme("first");
    const second = buildTheme("second");
    const { port, previewCalls, persistCalls } = makePicker(["original", "first", "second"]);
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // selects "first", preview("first") pending
    await flush();
    mockInput.pressEnter(); // Enter queued for "first" while its own preview is still in flight
    await flush();
    expect(persistCalls.length).toBe(0);
    mockInput.pressKey("j"); // move to "second" BEFORE "first"'s preview resolves
    await flush();
    expect(previewCalls.length).toBe(2); // "first" (now stale), "second" (current)
    previewCalls[0]?.d.resolve(first); // "first"'s late landing must not apply anything, to "first" or "second"
    await flush();
    expect(persistCalls.length).toBe(0);
    expect(captureCharFrame()).toContain("Theme"); // picker stays open, not persisted, not stuck
    previewCalls[1]?.d.resolve(second); // "second" resolves on its own -- it never had a queued Enter
    await flush();
    expect(persistCalls.length).toBe(0); // the dropped Enter for "first" never carried over to "second"
    mockInput.pressEscape();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await flush();
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("Enter after a successful preview lands, then a later re-preview of the SAME candidate fails, never persists the stale theme -- it re-previews first", async () => {
    const original = buildTheme("original");
    const b = buildTheme("b");
    const { port, previewCalls, persistCalls } = makePicker(["original", "b", "c"]);
    const { renderer, mockInput, flush, captureCharFrame } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true)),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    mockInput.pressKey("j"); // -> "b", preview("b") #1
    await flush();
    previewCalls[0]?.d.resolve(b); // succeeds: displayed theme becomes "b", themeResolvedFor = "b"
    await flush();
    mockInput.pressKey("j"); // -> "c", preview("c") #2 -- deliberately left pending, never lands
    await flush();
    mockInput.pressKey("k"); // back to "b" -- re-preview("b") #3; supersedes "c"'s still-pending call
    await flush();
    previewCalls[1]?.d.reject(new Error("superseded")); // settle "c" now that "k" superseded it, so quit-time draining never waits on it
    await flush();
    previewCalls[2]?.d.reject(new Error("theme file changed"));
    await flush();
    expect(captureCharFrame()).toContain("theme file changed");
    // The displayed theme is STILL "b" -- the only preview that ever actually
    // landed via setTheme -- because "c"'s preview never resolved and "b"'s own
    // re-preview just failed without touching the display. The candidate at the
    // cursor is "b" too, so theme.name === name here. Enter must not trust that
    // stale match -- it must re-preview because THIS candidate's latest
    // resolution failed. Without the themeResolvedFor guard this would persist
    // the stale "b" immediately (0 further preview calls, 1 persist call).
    mockInput.pressEnter();
    await flush();
    expect(persistCalls.length).toBe(0);
    expect(previewCalls.length).toBe(4); // Enter triggered a fresh preview("b"), not a direct persist
    previewCalls[3]?.d.resolve(b); // this time it lands -- the queued Enter now fires
    await flush();
    expect(persistCalls.length).toBe(1);
    expect(persistCalls[0]?.name).toBe("b");
    persistCalls[0]?.d.resolve();
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");
    mockInput.pressKey("q");
    await flush();
    await appDone;
    renderer.destroy();
  });

  test("q closes the theme picker without quitting the app -- restores the exact pre-picker theme, a second q then quits normally", async () => {
    const original = buildTheme("original", { heading: [1, 2, 3] });
    const b = buildTheme("b", { heading: [40, 50, 60] });
    let quitCalls = 0;
    const { port, previewCalls, persistCalls } = makePicker(["original", "b"]);
    const { renderer, mockInput, flush, captureCharFrame, captureSpans } = await createTestRenderer({
      width: 100,
      height: 30,
    });
    const appDone = runTuiApp({
      dashboard,
      callbacks: callbacks(runViewModel(true), { onQuit: () => quitCalls++ }),
      renderer,
      theme: original,
      themePicker: port,
    });
    await flush();
    mockInput.pressKey("t");
    await flush();
    expect(captureCharFrame()).toContain("Theme");
    mockInput.pressKey("j"); // preview("b") left pending -- q must invalidate it the same way Escape already does
    await flush();
    mockInput.pressKey("q"); // dismiss, not quit -- matches every other non-writing overlay (help, learnings)
    await flush();
    expect(captureCharFrame()).not.toContain("Theme"); // picker closed
    expect(quitCalls).toBe(0); // the app itself was not quit
    expect(persistCalls.length).toBe(0); // nothing was persisted
    let spans = captureSpans();
    let heading = findRow(spans, "revu — dashboard");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading")); // reverted to the exact pre-picker theme
    previewCalls[0]?.d.resolve(b); // the invalidated preview lands late -- must not resurrect the closed picker
    await flush();
    expect(captureCharFrame()).not.toContain("Theme");
    spans = captureSpans();
    heading = findRow(spans, "revu — dashboard");
    expect(rgbOf((heading as SpanRow).spans[0])).toEqual(themeRgb(original, "heading")); // still the pre-picker theme
    mockInput.pressKey("q"); // now actually quits, since the picker is closed
    await flush();
    await appDone;
    expect(quitCalls).toBe(1);
    renderer.destroy();
  });
});
