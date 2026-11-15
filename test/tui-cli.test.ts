import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dashboardRepoPaths, tuiAttachOptions } from "../src/cli/index.ts";
import { runLocalReview, safeRepoKey } from "../src/cli/local.ts";
import {
  dashboardFor,
  detailFor,
  excerptFor,
  gitShow,
  readAllEvents,
  replayRun,
  runReviewWithTui,
  runTuiCommand,
  subscribeDashboard,
  subscribeRun,
} from "../src/cli/tui.ts";
import { emitTuiDiagnostics, writeTuiTheme } from "../src/cli/tui-theme.ts";
import { ConfigSchema } from "../src/config.ts";
import { chunkReviewInput } from "../src/input/chunk.ts";
import { captureRecordedSnapshot, prepareAllChangesInput, prepareStagedInput } from "../src/input/git.ts";
import type { OutputEvent } from "../src/output/protocol.ts";
import type { RunOptions } from "../src/runner/runner.ts";
import { type RunSummary, StateDb } from "../src/state/db.ts";
import type { Theme, ThemePicker } from "../src/tui/theme.ts";
import type { ReviewInput } from "../src/types.ts";

const started = {
  type: "run.started",
  ts: "2026-01-01T00:00:00Z",
  run_id: "r",
  mode: "branch",
  repo: "o/r",
  profile: "standard",
  reason: "test",
  plan: { chunks: 1, reviewers: [], samples: { correctness: 0, guidelines: 0, security: 0 }, review_runs: 0 },
} as Extract<OutputEvent, { type: "run.started" }>;

const tuiLaunch = { theme: {} as Theme, themePicker: {} as ThemePicker };

for (const origin of [undefined, "git@gitlab.com:owner/repo.git", "git@github.com:Owner/Current.git"]) {
  test(`dashboard registers unconfigured checkout details with origin ${origin ?? "absent"}`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "revu-tui-paths-"));
    const repo = join(dir, "current");
    try {
      await mkdir(join(repo, "src"), { recursive: true });
      await writeFile(join(repo, "src/a.ts"), "reviewed current checkout");
      const git = (...args: string[]) =>
        expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
      git("init");
      git("config", "user.email", "test@example.com");
      git("config", "user.name", "Test");
      if (origin) git("remote", "add", "origin", origin);
      git("add", ".");
      git("commit", "-m", "reviewed");
      const root = await realpath(repo);
      const key = origin?.includes("github.com")
        ? "owner/current"
        : `local/${createHash("sha1").update(root).digest("hex").slice(0, 12)}`;
      const config = ConfigSchema.parse({ repos: [] });
      const cwd = await realpath(join(repo, "src"));
      const cwdKey = origin?.includes("github.com")
        ? key
        : `local/${createHash("sha1").update(cwd).digest("hex").slice(0, 12)}`;
      // Legacy review identities used the canonical invocation directory.
      expect(await safeRepoKey(cwd)).toBe(cwdKey);
      const paths = await dashboardRepoPaths(config, root);
      const alias = join(dir, "alias");
      await symlink(repo, alias);
      const state = await StateDb.open(":memory:");
      try {
        for (const [index, invocation] of [root, cwd].entries()) {
          await runLocalReview({
            mode: "branch",
            repo: invocation,
            config: ConfigSchema.parse({
              hindsight: { enabled: false },
              checks: { secrets: false, config_syntax: false },
            }),
            state,
            runId: `identity-${index}`,
            noCache: true,
            runner: {
              name: "fake",
              check: async () => ({ ok: true, detail: "ok" }),
              run: async () => ({
                text: "[]",
                tokens_est: 0,
                steps: 0,
                usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
              }),
            },
            preparedInput: {
              repo: root,
              cwd: root,
              mode: "branch",
              base_sha: "HEAD",
              head_sha: "HEAD",
              changed_files: [],
              hunks: [],
              cleanup: async () => undefined,
            },
            context: {
              name: "test",
              toolHints: () => "",
              riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
              excerpt: async () => "",
              check: async () => ({ ok: true, detail: "ok" }),
            },
          });
        }
        expect(state.getRun("identity-0")?.repo).toBe(key);
        expect(state.getRun("identity-1")?.repo).toBe(key);
      } finally {
        state.close();
      }
      expect(paths).toEqual({ [key]: root, [cwdKey]: root });
      expect(await dashboardRepoPaths(config, join(alias, "src"))).toEqual(paths);

      const finding = {
        id: "f",
        source: "static",
        kind: "lint",
        severity: "high",
        file: "src/a.ts",
        line: 1,
        title: "Static finding survives",
        body: "Finding body",
        confidence: 1,
        verdict: "n/a",
      } as const;
      const events = [
        { sequence: 1, event: { ...started, repo: cwdKey, head_sha: "HEAD" } as OutputEvent },
        { sequence: 2, event: { type: "finding.added", ts: "now", run_id: "r", finding } as OutputEvent },
      ];
      await runTuiCommand({
        ...tuiLaunch,
        repoPaths: paths,
        state: { listRuns: () => [], listOutputEvents: () => events, close() {} },
        runApp: async ({ callbacks }) => {
          const run = await callbacks.onOpenRun?.("r");
          expect(run?.state.findings).toEqual([finding]);
          expect(await callbacks.onFetchFindingDetail?.(finding)).toEqual({
            excerpt: { startLine: 1, text: "reviewed current checkout" },
          });
        },
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("dashboard preserves configured selection and never aliases a foreign run to cwd", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-tui-paths-"));
  try {
    const current = join(dir, "current");
    const configured = join(dir, "configured");
    for (const repo of [current, configured]) {
      await mkdir(repo);
      expect(Bun.spawnSync(["git", "init"], { cwd: repo }).exitCode).toBe(0);
      expect(
        Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/owner/shared.git"], {
          cwd: repo,
        }).exitCode,
      ).toBe(0);
    }
    const config = ConfigSchema.parse({ repos: [{ path: configured }] });
    const paths = await dashboardRepoPaths(config, current);
    expect(paths["owner/shared"]).toBe(await realpath(configured));
    expect(paths[configured]).toBe(await realpath(configured));
    expect(await dashboardRepoPaths(ConfigSchema.parse({ repos: [] }), dir)).toEqual({});
    expect(await dashboardRepoPaths(ConfigSchema.parse({ repos: [] }), join(dir, "missing"))).toEqual({});

    let selected = "owner/shared";
    let reads = 0;
    const finding = {
      id: "f",
      source: "static",
      kind: "lint",
      severity: "high",
      file: "a.ts",
      line: 1,
      title: "Static finding",
      body: "Preserved",
      confidence: 1,
      verdict: "n/a",
    } as const;
    await runTuiCommand({
      ...tuiLaunch,
      repoPaths: paths,
      state: {
        listRuns: () => [],
        listOutputEvents: () => [{ sequence: 1, event: { ...started, repo: selected, head_sha: "HEAD" } }],
        close() {},
      },
      gitShow: async (_spec, cwd) => {
        reads++;
        expect(cwd).toBe(await realpath(configured));
        return "configured checkout";
      },
      runApp: async ({ callbacks }) => {
        await callbacks.onOpenRun?.("r");
        expect((await callbacks.onFetchFindingDetail?.(finding))?.excerpt?.text).toBe("configured checkout");
        selected = "owner/foreign";
        await callbacks.onOpenRun?.("r");
        expect(() => callbacks.onFetchFindingDetail?.(finding)).toThrow(
          "no configured repo path for owner/foreign",
        );
        expect(reads).toBe(1);
      },
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TUI launchers forward exact resolved theme and picker", async () => {
  const state = await StateDb.open(":memory:");
  try {
    let reviewLaunch: typeof tuiLaunch | undefined;
    await runReviewWithTui({
      ...tuiLaunch,
      state,
      review: async () => undefined,
      runApp: async ({ theme, themePicker }) => {
        reviewLaunch = { theme, themePicker: themePicker as ThemePicker };
      },
    });
    expect(reviewLaunch).toEqual(tuiLaunch);

    let commandLaunch: typeof tuiLaunch | undefined;
    await runTuiCommand({
      ...tuiLaunch,
      state,
      runApp: async ({ theme, themePicker }) => {
        commandLaunch = { theme, themePicker: themePicker as ThemePicker };
      },
    });
    expect(commandLaunch).toEqual(tuiLaunch);
  } finally {
    state.close();
  }
});

test("CLI resolves and transports themes only for TUI launch routes", async () => {
  const source = await Bun.file(new URL("../src/cli/index.ts", import.meta.url)).text();
  expect(source.match(/await prepareTui\(/g)).toHaveLength(4);
  expect(source.match(/emitTuiDiagnostics\(launch.theme\)/g)).toHaveLength(2);
  const dashboardStart = source.indexOf('.command("tui")');
  const dashboardEnd = source.indexOf("export function tuiAttachOptions", dashboardStart);
  const dashboardRoute = source.slice(dashboardStart, dashboardEnd);
  expect(dashboardRoute).toContain(
    "const repoPaths = await dashboardRepoPaths(config, process.cwd(), learningOwners)",
  );
  expect(dashboardRoute).toContain("      learningOwners,");
  expect(dashboardRoute).toContain("repoPaths,");
  for (const route of ["pr <number>", "branch [ref]", "staged", "commit <ref>"]) {
    const start = source.indexOf(`.command("${route}")`);
    const end = source.indexOf("\nprogram", start + 1);
    const block = source.slice(start, end);
    expect(block).toContain("const tui = opts.tui === true && process.stdout.isTTY");
    expect(block).toContain("const launch = await prepareTui(tui, opts, cfg, cmd, opts.repo)");
    expect(block).toContain("const result = tui");
    expect(block).toContain("theme: requireTuiLaunch(launch).theme");
    expect(block).toContain("themePicker: requireTuiLaunch(launch).picker");
  }
  for (const route of ["changes", "feedback [pr]", "rules <files...>"]) {
    const start = source.indexOf(`.command("${route}")`);
    const end = source.indexOf("\nprogram", start + 1);
    expect(source.slice(start, end)).not.toContain("prepareTui");
  }
});

test("TUI diagnostics emit adjusted themes once to stderr", () => {
  const stderr: string[] = [];
  emitTuiDiagnostics(
    {
      diagnostics: [{ kind: "adjusted", message: "theme test: muted adjusted for contrast" }],
    } as unknown as Theme,
    (line) => stderr.push(line),
  );
  expect(stderr).toEqual(["warning: theme test: muted adjusted for contrast"]);
});
test("TUI helpers map dashboard and preserve incomplete replay", () => {
  const dashboard = dashboardFor([
    {
      id: "r",
      started_at: "now",
      repo: "o/r",
      pr: null,
      mode: "branch",
      profile: "standard",
      planned: 2,
      completed: 2,
      successful: 1,
      failed: 1,
      findings_n: 1,
      chunks_reused: 0,
      tokens_input: 3,
      tokens_cache_read: 4,
      tokens_output: 5,
      cost_usd: null,
      cost_complete: false,
      status: "partial",
    },
  ]);
  expect(dashboard.runs[0]).toMatchObject({
    tokens: 12,
    status: "partial",
    task_counts: { planned: 2, completed: 2, successful: 1, failed: 1 },
  });
  expect(dashboard.runs[0]?.progress).toBeUndefined();
  const state = { listOutputEvents: () => [{ sequence: 1, event: started }] };
  expect(replayRun(state, "r").state.terminal).toBeUndefined();
  expect(() => replayRun({ listOutputEvents: () => [] }, "r")).toThrow("no stored event history");
});

test("dashboard subscription refreshes event progress and rows", () => {
  const run: RunSummary = {
    id: "r",
    started_at: "now",
    repo: "o/r",
    pr: null,
    mode: "branch",
    profile: "standard",
    planned: 2,
    findings_n: 0,
    chunks_reused: 0,
    tokens_input: 0,
    tokens_cache_read: 0,
    tokens_output: 0,
    cost_usd: null,
    cost_complete: false,
    status: "running" as const,
  };
  let rows: RunSummary[] = [run];
  const events: Record<string, { sequence: number; event: OutputEvent }[]> = { r: [] };
  let tick: () => void = () => undefined;
  let cleared = 0;
  const updates: ReturnType<typeof dashboardFor>[] = [];
  const errors: unknown[] = [];
  const afterReads: [string, number][] = [];
  const state = {
    listRuns: ({ repo }: { repo?: string } = {}) => (repo ? rows.filter((row) => row.repo === repo) : rows),
    listOutputEvents: (id: string, input?: { after?: number; limit?: number }) => {
      afterReads.push([id, input?.after ?? 0]);
      return (events[id] ?? []).filter((item) => item.sequence > (input?.after ?? 0)).slice(0, input?.limit);
    },
  };
  const stop = subscribeDashboard(
    state,
    (dashboard) => updates.push(dashboard),
    (error) => errors.push(error),
    {
      repo: "o/r",
      learningCounts: { "o/r": 3 },
      doctorSummary: "doctor: ok",
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
    },
  );
  expect(updates[0]).toMatchObject({ learningCounts: { "o/r": 3 }, doctorSummary: "doctor: ok" });
  expect(updates[0]?.runs[0]?.progress).toBeUndefined();

  events.r = [
    { sequence: 1, event: { ...started, plan: { ...started.plan, review_runs: 2 } } },
    {
      sequence: 2,
      event: {
        type: "task.completed",
        ts: "now",
        run_id: "r",
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        duration_ms: 1,
        findings_n: 0,
        completed: 1,
        total: 2,
        remaining_est_ms: 0,
      },
    },
  ];
  tick();
  expect(updates.at(-1)?.runs[0]?.progress).toEqual({ completed: 1, planned: 2 });
  expect(afterReads.at(-1)).toEqual(["r", 0]);
  events.r.push({
    sequence: 3,
    event: {
      type: "task.completed",
      ts: "now",
      run_id: "r",
      reviewer: "verifier",
      chunk: 1,
      sample: 1,
      duration_ms: 1,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
    },
  });
  tick();
  expect(updates.at(-1)?.runs[0]?.progress).toEqual({ completed: 2, planned: 3 });
  expect(afterReads.at(-1)).toEqual(["r", 2]);

  rows = [{ ...run, status: "completed" }];
  tick();
  expect(updates.at(-1)?.runs[0]).toMatchObject({ status: "completed" });
  expect(updates.at(-1)?.runs[0]?.progress).toBeUndefined();
  rows = [];
  tick();
  expect(updates.at(-1)?.runs).toEqual([]);
  events.r = [{ sequence: 1, event: { ...started, run_id: "r" } }];
  rows = [run];
  tick();
  expect(afterReads.at(-1)).toEqual(["r", 0]);
  rows = [...rows, { ...run, id: "new", status: "running" }];
  events.new = [{ sequence: 1, event: { ...started, run_id: "new" } }];
  tick();
  expect(afterReads.at(-1)).toEqual(["new", 0]);
  expect(updates.at(-1)?.runs.map((row) => row.id)).toEqual(["r", "new"]);
  rows = [...rows, { ...run, id: "bad", status: "running" }];
  events.bad = [{ sequence: 2, event: { ...started, run_id: "bad" } }];
  tick();
  expect(errors).toHaveLength(1);
  expect(updates.at(-1)?.runs.map((row) => row.id)).toEqual(["r", "new", "bad"]);
  expect(updates.at(-1)?.runs[2]?.progress).toBeUndefined();
  stop();
  stop();
  expect(cleared).toBe(1);
});

test("dashboard subscription omits accounting-only ask runs", () => {
  const review = { id: "review", repo: "o/r", mode: "branch", status: "completed" } as RunSummary;
  const ask = { ...review, id: "ask", mode: "ask" } as RunSummary;
  const updates: ReturnType<typeof dashboardFor>[] = [];
  const stop = subscribeDashboard(
    { listRuns: () => [ask, review], listOutputEvents: () => [] },
    (dashboard) => updates.push(dashboard),
    () => undefined,
  );
  stop();
  expect(updates[0]?.runs.map((run) => run.id)).toEqual(["review"]);
});

test("TUI excerpts enforce canonical containment and select reviewed sources", async () => {
  const finding = {
    id: "f",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 2,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  let ioCalls = 0;
  expect(
    await excerptFor(
      { ...finding, file: "../secret" },
      {
        repo: "/repo",
        mode: "changes",
        realpath: (async () => {
          ioCalls++;
          return "/repo";
        }) as never,
        stat: (async () => {
          ioCalls++;
          return { isFile: () => true };
        }) as never,
        readFile: (async () => {
          ioCalls++;
          return "unsafe";
        }) as never,
      },
    ),
  ).toEqual({});
  expect(ioCalls).toBe(0);

  const repo = await mkdtemp(join(tmpdir(), "revu-tui-"));
  const outside = await mkdtemp(join(tmpdir(), "revu-tui-outside-"));
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "contained.ts"), "one\ntwo\nthree");
    await writeFile(join(outside, "secret.ts"), "secret");
    await symlink(join(outside, "secret.ts"), join(repo, "src", "file-link.ts"));
    await symlink(outside, join(repo, "linked"));
    const reads: string[] = [];
    const contained = await excerptFor(
      { ...finding, file: "src/contained.ts" },
      {
        repo,
        mode: "changes",
        realpath: (await import("node:fs/promises")).realpath,
        stat: (await import("node:fs/promises")).stat,
        readFile: (async (path: string) => {
          reads.push(path);
          return "one\ntwo\nthree";
        }) as never,
      },
    );
    expect(contained.excerpt).toEqual({ startLine: 1, text: "one\ntwo\nthree" });
    expect(reads).toEqual([
      await (await import("node:fs/promises")).realpath(join(repo, "src", "contained.ts")),
    ]);
    await expect(
      excerptFor({ ...finding, file: "src/file-link.ts" }, { repo, mode: "changes" }),
    ).rejects.toThrow("escapes repository");
    await expect(
      excerptFor({ ...finding, file: "linked/secret.ts" }, { repo, mode: "changes" }),
    ).rejects.toThrow("escapes repository");

    const calls: string[][] = [];
    const gitShow = async (spec: string, cwd: string) => {
      calls.push([spec, cwd]);
      return "one\ntwo\nthree";
    };
    for (const mode of ["branch", "pr", "commit"] as const)
      await excerptFor(finding, { repo, mode, headSha: "abc", gitShow });
    await excerptFor(finding, { repo, mode: "staged", gitShow });
    expect(calls).toEqual([
      ["abc:src/a.ts", repo],
      ["abc:src/a.ts", repo],
      ["abc:src/a.ts", repo],
      [":src/a.ts", repo],
    ]);
    await expect(excerptFor(finding, { repo, mode: "changes", terminal: true })).rejects.toThrow(
      "historical changes run",
    );
    await expect(excerptFor(finding, { repo, mode: "branch" })).rejects.toThrow("branch run has no head SHA");
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("default gitShow reads committed evidence and rejects historical staged excerpts", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-git-"));
  const finding = {
    id: "f",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd: repo });
    expect(result.exitCode).toBe(0);
  };
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "a.ts"), "reviewed");
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", "src/a.ts");
    git("commit", "-m", "reviewed");
    expect(await gitShow("HEAD:src/a.ts", repo)).toBe("reviewed");

    await writeFile(join(repo, "src", "a.ts"), "changed after review");
    git("add", "src/a.ts");
    expect((await excerptFor(finding, { repo, mode: "staged" })).excerpt?.text).toBe("changed after review");
    await expect(excerptFor(finding, { repo, mode: "staged", terminal: true })).rejects.toThrow(
      "historical staged run",
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("gitShow rejects when output exceeds the limit", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-git-limit-"));
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "a.ts"), "x".repeat(1_048_577));
    for (const args of [
      ["init"],
      ["config", "user.email", "test@example.com"],
      ["config", "user.name", "Test"],
      ["add", "src/a.ts"],
      ["commit", "-m", "large"],
    ])
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    await expect(gitShow("HEAD:src/a.ts", repo)).rejects.toThrow("git show output exceeds limit");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("TUI detail preserves metadata when excerpt loading fails", async () => {
  const finding = {
    id: "f",
    source: "guidelines",
    kind: "rule-violation",
    severity: "low",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
    verifier_reason: "verified",
  } as const;
  expect(
    await detailFor(finding, { repo: "/repo", mode: "staged", terminal: true, ruleText: "Follow rule" }),
  ).toEqual({
    error: "excerpt unavailable for historical staged run",
    ruleText: "Follow rule",
    verifierReason: "verified",
  });
});

test("attach subscription clears after terminal", () => {
  let calls = 0;
  let cleared = 0;
  let update = 0;
  const state = {
    listOutputEvents: (_: string, input?: { after?: number }) =>
      input?.after
        ? [
            {
              sequence: 2,
              event: {
                type: "run.completed",
                ts: "now",
                run_id: "r",
                stats: { findings_n: 0 },
                exit_code: 0,
              } as OutputEvent,
            },
          ]
        : [{ sequence: 1, event: started }],
  };
  const stop = subscribeRun(state, "r", () => update++, undefined, {
    setInterval: ((fn: () => void) => {
      calls++;
      fn();
      return 1 as unknown as ReturnType<typeof setInterval>;
    }) as typeof setInterval,
    clearInterval: (() => cleared++) as typeof clearInterval,
  });
  stop();
  expect([calls, update, cleared]).toEqual([1, 2, 1]);
});

test("attach opens sparse running rows and pins terminal replay", async () => {
  const running = { id: "sparse", repo: "o/r", status: "running" } as unknown as RunSummary;
  const terminal = { ...running, id: "done", status: "completed" } as unknown as RunSummary;
  let initial: unknown;
  const terminalStatuses: string[] = [];
  await runTuiCommand({
    ...tuiLaunch,
    attach: true,
    state: { listRuns: () => [running], listOutputEvents: () => [], close() {} },
    runApp: async ({ initialRun }) => {
      initial = initialRun;
    },
  });
  expect(initial).toMatchObject({ runId: "sparse", state: { review: { total: 0 }, verifier: { total: 0 } } });
  await runTuiCommand({
    ...tuiLaunch,
    attach: true,
    runId: "done",
    onAttachStatus: (status) => terminalStatuses.push(status),
    state: {
      listRuns: () => [terminal],
      listOutputEvents: () => [
        { sequence: 1, event: { ...started, run_id: "done" } },
        {
          sequence: 2,
          event: {
            type: "run.completed",
            ts: "now",
            run_id: "done",
            stats: { findings_n: 0 },
            exit_code: 0,
          } as OutputEvent,
        },
      ],
      close() {},
    },
    runApp: async ({ initialRun }) => {
      initial = initialRun;
    },
  });
  expect(initial).toMatchObject({ runId: "done", state: { terminal: { type: "run.completed" } } });
  expect(terminalStatuses).toEqual(["completed"]);
});

test("explicit attach uses unrestricted prefix lookup", async () => {
  const old = {
    id: "old-run",
    repo: "o/r",
    started_at: "2020-01-01T00:00:00.000Z",
    status: "completed",
  } as unknown as RunSummary;
  let opened = "";
  await runTuiCommand({
    ...tuiLaunch,
    attach: true,
    runId: "old",
    state: {
      listRuns: () => [],
      findRunsByPrefix: (prefix, repo) => {
        expect([prefix, repo]).toEqual(["old", undefined]);
        return [old];
      },
      listOutputEvents: () => [],
      close() {},
    },
    runApp: async ({ initialRun }) => {
      opened = initialRun?.runId ?? "";
    },
  });
  expect(opened).toBe("old-run");
  await expect(
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: "run",
      state: {
        listRuns: () => [],
        findRunsByPrefix: () => [old, { ...old, id: "recent-run", started_at: "2026-01-01T00:00:00.000Z" }],
        listOutputEvents: () => [],
        close() {},
      },
      runApp: async () => undefined,
    }),
  ).rejects.toThrow("ambiguous");
});

test("run subscription waits for persisted terminal after run.started", () => {
  const events = [{ sequence: 1, event: started }] as { sequence: number; event: OutputEvent }[];
  const updates: ReturnType<typeof replayRun>["state"][] = [];
  let tick: () => void = () => undefined;
  let cleared = 0;
  let statusReads = 0;
  subscribeRun(
    {
      listOutputEvents: (_id, input) => events.filter((event) => event.sequence > (input?.after ?? 0)),
      getRun: () => {
        statusReads++;
        return { status: "completed" } as never;
      },
    },
    "r",
    (state) => updates.push(state),
    undefined,
    {
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
    },
  );
  tick();
  expect([statusReads, cleared, updates.length]).toEqual([0, 0, 1]);
  events.push(
    {
      sequence: 2,
      event: {
        type: "finding.added",
        ts: "now",
        run_id: "r",
        finding: {
          id: "f",
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: 1,
          title: "t",
          body: "b",
          confidence: 1,
          verdict: "real",
        },
      } as OutputEvent,
    },
    {
      sequence: 3,
      event: {
        type: "run.completed",
        ts: "now",
        run_id: "r",
        stats: { findings_n: 1 },
        exit_code: 0,
      } as OutputEvent,
    },
  );
  tick();
  expect(updates.at(-1)).toMatchObject({ findings: [{ id: "f" }], terminal: { type: "run.completed" } });
  expect(cleared).toBe(1);
});

test("tui attach options preserve boolean, prefix, timeout, and validation", () => {
  expect(tuiAttachOptions({ attach: true })).toEqual({ attach: true, attachTimeoutMs: 120_000 });
  expect(tuiAttachOptions({ attach: "abc", attachTimeout: "3" })).toEqual({
    attach: true,
    attachTimeoutMs: 3_000,
    runId: "abc",
  });
  expect(() => tuiAttachOptions({ attachTimeout: "0" })).toThrow("--attach-timeout");
});

test("attached sparse runs report preparation and pinned terminal status", async () => {
  const statuses: string[] = [];
  const calls: string[] = [];
  let tick: () => void = () => undefined;
  let cleared = 0;
  let run = { id: "pin", repo: "o/r", status: "running" } as unknown as RunSummary;
  const launch = (status: "failed" | "aborted" | "partial") =>
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: "pin",
      onAttachStatus: (value) => statuses.push(value),
      state: {
        listRuns: () => [run],
        getRun: (id) => {
          calls.push(id);
          return run as never;
        },
        listOutputEvents: () => [],
        close() {},
      },
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
      runApp: async ({ callbacks }) => {
        const stop = callbacks.onSubscribeRun?.(
          "pin",
          () => undefined,
          () => undefined,
        );
        tick();
        run = { ...run, status };
        tick();
        stop?.();
      },
    });
  await launch("failed");
  run = { ...run, status: "running" };
  await launch("aborted");
  run = { ...run, status: "running" };
  await launch("partial");
  expect(statuses).toEqual(["preparing", "failed", "preparing", "aborted", "preparing", "partial"]);
  expect(calls).toEqual(["pin", "pin", "pin", "pin", "pin", "pin"]);
  expect(cleared).toBe(3);
});

test("attach selects unique prefixes and rejects ambiguous or database failures", async () => {
  const rows = [{ id: "abc123", repo: "o/r", status: "running" }] as unknown as RunSummary[];
  const duplicate = { id: "abc456", repo: "o/r", status: "completed" } as unknown as RunSummary;
  let opened = "";
  await runTuiCommand({
    ...tuiLaunch,
    attach: true,
    runId: "abc",
    state: { listRuns: () => rows, listOutputEvents: () => [], close() {} },
    runApp: async ({ initialRun }) => {
      opened = initialRun?.runId ?? "";
    },
  });
  expect(opened).toBe("abc123");
  let filter: { repo?: string } | undefined;
  await runTuiCommand({
    ...tuiLaunch,
    attach: true,
    repo: "o/r",
    state: {
      listRuns: (input) => {
        filter = input;
        return rows;
      },
      listOutputEvents: () => [],
      close() {},
    },
    runApp: async ({ initialRun }) => {
      opened = initialRun?.runId ?? "";
    },
  });
  expect([opened, filter]).toEqual(["abc123", { repo: "o/r" }]);
  await expect(
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: "abc",
      state: {
        listRuns: () => [...rows, duplicate],
        listOutputEvents: () => [],
        close() {},
      },
      runApp: async () => undefined,
    }),
  ).rejects.toThrow("ambiguous");
  await expect(
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      state: {
        listRuns: () => {
          throw new Error("database unavailable");
        },
        listOutputEvents: () => [],
        close() {},
      },
      runApp: async () => undefined,
    }),
  ).rejects.toThrow("database unavailable");
});

test("attach ignores running ask rows, then waits, times out, and aborts without further polling", async () => {
  const ask = { id: "ask", repo: "o/r", mode: "ask", status: "running" } as unknown as RunSummary;
  let rows: RunSummary[] = [ask];
  let tick: () => void = () => undefined;
  let cleared = 0;
  let now = 0;
  const timers = {
    setInterval: ((fn: () => void) => {
      tick = fn;
      return 1 as never;
    }) as unknown as typeof setInterval,
    clearInterval: (() => cleared++) as typeof clearInterval,
    now: () => now,
  };
  const state = { listRuns: () => rows, listOutputEvents: () => [], close() {} };
  const delayed = runTuiCommand({
    ...tuiLaunch,
    attach: true,
    state,
    ...timers,
    runApp: async () => undefined,
  });
  rows = [...rows, { id: "later", repo: "o/r", mode: "branch", status: "running" } as unknown as RunSummary];
  tick();
  await delayed;
  expect(cleared).toBe(1);
  now = 120_000;
  const timeout = runTuiCommand({
    ...tuiLaunch,
    attach: true,
    state: { ...state, listRuns: () => [ask] },
    attachTimeoutMs: 1,
    ...timers,
    runApp: async () => undefined,
  });
  now += 2;
  tick();
  await expect(timeout).rejects.toThrow("timed out");
  const abort = new AbortController();
  const pending = runTuiCommand({
    ...tuiLaunch,
    attach: true,
    state: { ...state, listRuns: () => [] },
    signal: abort.signal,
    ...timers,
    runApp: async () => undefined,
  });
  abort.abort(new Error("attach cancelled"));
  await expect(pending).rejects.toThrow("attach cancelled");
  const polls = cleared;
  tick();
  expect(cleared).toBe(polls);
});

test("attach returns partial and terminal exit precedence", async () => {
  const events = (
    status: "completed" | "partial",
    exit_code: number,
  ): { sequence: number; event: OutputEvent }[] => [
    { sequence: 1, event: { ...started, run_id: "partial" } },
    {
      sequence: 2,
      event: {
        type: "run.completed",
        ts: "now",
        run_id: "partial",
        status,
        stats: { findings_n: 0, chunks_reused: 0 },
        exit_code,
      },
    },
  ];
  const launch = (status: RunSummary["status"], eventStatus: "completed" | "partial", exitCode: number) =>
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: "partial",
      state: {
        listRuns: () => [{ id: "partial", repo: "o/r", status } as RunSummary],
        getRun: () => ({ status }) as never,
        listOutputEvents: () => events(eventStatus, exitCode),
        close() {},
      },
      runApp: async () => undefined,
    });
  expect(await launch("partial", "partial", 0)).toBe(2);
  expect(await launch("partial", "partial", 5)).toBe(5);
  expect(await launch("completed", "completed", 0)).toBe(0);
  expect(
    await runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: "aborted",
      state: {
        listRuns: () => [{ id: "aborted", repo: "o/r", status: "aborted" } as RunSummary],
        getRun: () => ({ status: "aborted" }) as never,
        listOutputEvents: () => [
          { sequence: 1, event: { ...started, run_id: "aborted" } },
          {
            sequence: 2,
            event: {
              type: "run.aborted",
              ts: "now",
              run_id: "aborted",
              reason: "SIGINT",
              stats: { findings_n: 0, chunks_reused: 0 },
            } as never,
          },
        ],
        close() {},
      },
      runApp: async () => undefined,
    }),
  ).toBe(130);
});

test("attach returns established failed and refused exits without waiting", async () => {
  const launch = async (status: "failed" | "refused") => {
    const statuses: string[] = [];
    const terminal =
      status === "failed"
        ? {
            type: "run.failed",
            ts: "now",
            run_id: status,
            error: "failed",
            stats: { findings_n: 0, chunks_reused: 0 },
          }
        : {
            type: "run.completed",
            ts: "now",
            run_id: status,
            stats: { findings_n: 0, chunks_reused: 0 },
            exit_code: 0,
          };
    const exitCode = await runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: status,
      onAttachStatus: (value) => statuses.push(value),
      state: {
        listRuns: () => [{ id: status, repo: "o/r", status } as RunSummary],
        getRun: () => ({ status }) as never,
        listOutputEvents: () => [
          { sequence: 1, event: { ...started, run_id: status } },
          { sequence: 2, event: terminal as OutputEvent },
        ],
        close() {},
      },
      runApp: async () => undefined,
    });
    return { exitCode, statuses };
  };
  expect(await launch("failed")).toEqual({ exitCode: 1, statuses: ["failed"] });
  expect(await launch("refused")).toEqual({ exitCode: 0, statuses: ["refused"] });
});

test("attach rejects terminal database rows without valid terminal events", async () => {
  const launch = (status: "completed" | "partial", terminal?: OutputEvent) =>
    runTuiCommand({
      ...tuiLaunch,
      attach: true,
      runId: status,
      state: {
        listRuns: () => [{ id: status, repo: "o/r", status } as RunSummary],
        listOutputEvents: () => [
          { sequence: 1, event: { ...started, run_id: status } },
          ...(terminal ? [{ sequence: 2, event: terminal }] : []),
        ],
        close() {},
      },
      runApp: async () => undefined,
    });
  expect(await launch("completed")).toBe(1);
  expect(await launch("partial")).toBe(1);
  await expect(
    launch("partial", {
      type: "run.completed",
      ts: "now",
      run_id: "partial",
      stats: {
        findings_n: 0,
        chunks_reused: 0,
        task_counts: { planned: 1, completed: 1, successful: 2, failed: 0 },
      },
      exit_code: 0,
    }),
  ).rejects.toThrow("malformed event history");
});

test("dashboard opens preparing runs and follows their first event", async () => {
  const run: RunSummary = {
    id: "r",
    repo: "o/r",
    status: "running",
    started_at: "now",
    pr: null,
    mode: "branch",
    profile: "standard",
    planned: 0,
    chunks_reused: 0,
    findings_n: 0,
    tokens_input: 0,
    tokens_cache_read: 0,
    tokens_output: 0,
    cost_usd: null,
    cost_complete: false,
  };
  let events: { sequence: number; event: OutputEvent }[] = [];
  let tick: () => void = () => undefined;
  const updates: ReturnType<typeof replayRun>["state"][] = [];
  const errors: unknown[] = [];
  let cleared = 0;
  expect(
    await runTuiCommand({
      ...tuiLaunch,
      state: {
        listRuns: () => [run],
        getRun: () => ({
          ...run,
          finished_at: null,
          tokens_est: 0,
          cached_input_tokens: 0,
          tokens_cache_write: 0,
          tokens_reasoning: 0,
          cost_complete: 0,
          prefix_cache_hits: null,
          prefix_cache_measured: null,
          chunks: 0,
          cache: null,
          tasks_reused: 0,
          tasks_total: 0,
          samples: 1,
          completed: 0,
          successful: 0,
          failed: 0,
          timed_out: null,
          finalized_after_cap: null,
          updated_at: "now",
          pid: null,
          instances: [],
          skipped: {},
          models: {},
          verifier_reused: 0,
          fix_checks: 0,
          dropped_low: 0,
          inline_overflow: 0,
          bench_recall: null,
          bench_precision: null,
          bench_coverage: null,
          bench_golden_digest: null,
          bench_status: null,
        }),
        listOutputEvents: (_id, input) => events.filter((item) => item.sequence > (input?.after ?? 0)),
        close() {},
      },
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
      runApp: async ({ initialRun, callbacks }) => {
        expect(initialRun).toBeUndefined();
        const opened = await callbacks.onOpenRun?.("r");
        expect(opened?.runId).toBe("r");
        expect(opened?.state.run).toBeUndefined();
        expect(opened?.state.terminal).toBeUndefined();
        const unsubscribe = callbacks.onSubscribeRun?.(
          "r",
          (value) => updates.push(value),
          (error) => errors.push(error),
        );
        expect(updates).toHaveLength(1);
        expect(updates[0]?.run).toBeUndefined();
        events = [{ sequence: 1, event: started }];
        tick();
        expect(updates).toHaveLength(2);
        expect(updates[1]?.run).toEqual(started);
        expect(updates[1]?.terminal).toBeUndefined();
        expect(errors).toEqual([]);
        unsubscribe?.();
      },
    }),
  ).toBe(0);
  expect(cleared).toBe(1);
});

test("dashboard open still rejects malformed and non-contiguous history", async () => {
  for (const events of [
    [{ sequence: 1, event: { type: "unknown", ts: "now", run_id: "r" } as never }],
    [{ sequence: 2, event: started }],
  ]) {
    await expect(
      runTuiCommand({
        ...tuiLaunch,
        state: {
          listRuns: () => [],
          listOutputEvents: () => events,
          close() {},
        },
        runApp: async ({ callbacks }) => {
          await callbacks.onOpenRun?.("r");
        },
      }),
    ).rejects.toThrow("malformed event history");
  }
});

test("attach with empty history stays incomplete regardless of database status", async () => {
  for (const status of ["running", "completed"] as const) {
    expect(
      await runTuiCommand({
        ...tuiLaunch,
        attach: true,
        runId: "r",
        state: {
          listRuns: () => [{ id: "r", repo: "o/r", status } as RunSummary],
          listOutputEvents: () => [],
          close() {},
        },
        runApp: async ({ initialRun }) => {
          expect(initialRun?.state.run).toBeUndefined();
          expect(initialRun?.state.terminal).toBeUndefined();
        },
      }),
    ).toBe(1);
  }
});

test("stored terminal counts use producer validation", () => {
  expect(() =>
    replayRun(
      {
        listOutputEvents: () => [
          { sequence: 1, event: started },
          {
            sequence: 2,
            event: {
              type: "run.completed",
              ts: "now",
              run_id: "r",
              stats: {
                findings_n: 0,
                task_counts: { planned: 1, completed: 1, successful: 2, failed: 0 },
              },
              exit_code: 0,
            } as OutputEvent,
          },
        ],
      },
      "r",
    ),
  ).toThrow("invalid task counts");
});

test("run subscription stops after a polling read error", () => {
  let reads = 0;
  let tick: () => void = () => undefined;
  let cleared = 0;
  const updates: unknown[] = [];
  const errors: unknown[] = [];
  const state = {
    listOutputEvents: () => {
      reads++;
      if (reads === 1) return [{ sequence: 1, event: started }];
      throw new Error("read failed");
    },
  };
  subscribeRun(
    state,
    "r",
    (value) => updates.push(value),
    (error) => errors.push(error),
    {
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
    },
  );
  const published = updates.at(-1);
  expect(() => tick()).not.toThrow();
  expect([reads, errors.length, cleared, updates.length]).toEqual([2, 1, 1, 1]);
  expect(updates.at(-1)).toBe(published);
  expect(() => tick()).not.toThrow();
  expect([reads, errors.length, cleared, updates.length]).toEqual([2, 1, 1, 1]);
});

test("run subscription stops after a malformed polling event", () => {
  let reads = 0;
  let tick: () => void = () => undefined;
  let cleared = 0;
  const updates: unknown[] = [];
  const errors: unknown[] = [];
  const state = {
    listOutputEvents: () => {
      reads++;
      if (reads === 1) return [{ sequence: 1, event: started }];
      return [{ sequence: 2, event: { type: "unknown", ts: "now", run_id: "r" } as never }];
    },
  };
  subscribeRun(
    state,
    "r",
    (value) => updates.push(value),
    (error) => errors.push(error),
    {
      setInterval: ((fn: () => void) => {
        tick = fn;
        return 1 as never;
      }) as unknown as typeof setInterval,
      clearInterval: (() => cleared++) as typeof clearInterval,
    },
  );
  const published = updates.at(-1);
  expect(() => tick()).not.toThrow();
  expect([reads, errors.length, cleared, updates.length]).toEqual([2, 1, 1, 1]);
  expect((errors[0] as Error).message).toContain("unknown event type");
  expect(updates.at(-1)).toBe(published);
  expect(() => tick()).not.toThrow();
  expect([reads, errors.length, cleared, updates.length]).toEqual([2, 1, 1, 1]);
});

test("live wrapper returns aborted only for aborted pending reviews", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const result = await runReviewWithTui({
      ...tuiLaunch,
      state,
      runId: "live",
      review: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () =>
            reject(Object.assign(new Error("revu run aborted"), { name: "AbortError" })),
          ),
        ),
      runApp: async ({ callbacks }) => callbacks.onQuit?.(),
    });
    expect(result).toEqual({ status: "aborted" });
  } finally {
    state.close();
  }
});

test("live wrapper propagates unrelated errors after q", async () => {
  const state = await StateDb.open(":memory:");
  try {
    await expect(
      runReviewWithTui({
        ...tuiLaunch,
        state,
        review: ({ signal }) =>
          new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(new Error("review failed"))),
          ),
        runApp: async ({ callbacks }) => callbacks.onQuit?.(),
      }),
    ).rejects.toThrow("review failed");
  } finally {
    state.close();
  }
});

test("live wrapper observes rejection while TUI remains pending", async () => {
  const state = {
    listRuns: () => [],
    listOutputEvents: () => [
      { sequence: 1, event: { ...started, run_id: "live" } },
      {
        sequence: 2,
        event: {
          type: "run.completed",
          ts: "now",
          run_id: "live",
          stats: { findings_n: 0 },
          exit_code: 0,
        } as OutputEvent,
      },
    ],
    close() {},
  } as unknown as StateDb;
  let rejectReview: (error: Error) => void = () => undefined;
  let unhandled = 0;
  const onUnhandled = () => unhandled++;
  process.on("unhandledRejection", onUnhandled);
  try {
    await expect(
      runReviewWithTui({
        ...tuiLaunch,
        state,
        runId: "live",
        review: () =>
          new Promise((_, reject) => {
            rejectReview = reject;
          }),
        runApp: async ({ callbacks }) => {
          await Promise.resolve();
          rejectReview(new Error("review failed"));
          await Promise.resolve();
          await new Promise((resolve) => setTimeout(resolve, 0));
          const errors: unknown[] = [];
          callbacks.onSubscribeRun?.(
            "live",
            () => undefined,
            (error) => errors.push(error),
          );
          expect((errors[0] as Error).message).toBe("review failed");
          expect(unhandled).toBe(0);
        },
      }),
    ).rejects.toThrow("review failed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("live wrapper delivers startup failures after an empty subscription snapshot", async () => {
  const state = { listRuns: () => [], listOutputEvents: () => [], close() {} } as unknown as StateDb;
  let rejectReview: (error: Error) => void = () => undefined;
  const errors: unknown[] = [];
  await expect(
    runReviewWithTui({
      ...tuiLaunch,
      state,
      runId: "live",
      review: () =>
        new Promise((_, reject) => {
          rejectReview = reject;
        }),
      runApp: async ({ callbacks }) => {
        callbacks.onSubscribeRun?.(
          "live",
          () => undefined,
          (error) => errors.push(error),
        );
        await Promise.resolve();
        rejectReview(new Error("review failed"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect((errors[0] as Error).message).toBe("review failed");
      },
    }),
  ).rejects.toThrow("review failed");
});

test("live wrapper suppresses startup failure after a run event", async () => {
  const state = {
    listRuns: () => [],
    listOutputEvents: () => [{ sequence: 1, event: { ...started, run_id: "live" } }],
    close() {},
  } as unknown as StateDb;
  let rejectReview: (error: Error) => void = () => undefined;
  const errors: unknown[] = [];
  await expect(
    runReviewWithTui({
      ...tuiLaunch,
      state,
      runId: "live",
      review: () =>
        new Promise((_, reject) => {
          rejectReview = reject;
        }),
      runApp: async ({ callbacks }) => {
        callbacks.onSubscribeRun?.(
          "live",
          () => undefined,
          (error) => errors.push(error),
        );
        await Promise.resolve();
        rejectReview(new Error("review failed"));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(errors).toEqual([]);
      },
    }),
  ).rejects.toThrow("review failed");
});

test("live wrapper preserves completed values and propagates failures", async () => {
  const state = await StateDb.open(":memory:");
  try {
    const completed = await runReviewWithTui({
      ...tuiLaunch,
      state,
      review: async () => ({ exitCode: 7 }),
      runApp: async ({ callbacks }) => {
        await Promise.resolve();
        callbacks.onQuit?.();
      },
    });
    expect(completed).toEqual({ status: "completed", value: { exitCode: 7 } });
    await expect(
      runReviewWithTui({
        ...tuiLaunch,
        state,
        review: async () => {
          throw new Error("review failed");
        },
        runApp: async ({ callbacks }) => callbacks.onQuit?.(),
      }),
    ).rejects.toThrow("review failed");
    await expect(
      runReviewWithTui({
        ...tuiLaunch,
        state,
        review: ({ signal }) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("drained")))),
        runApp: async () => {
          throw new Error("app failed");
        },
      }),
    ).rejects.toThrow("app failed");
  } finally {
    state.close();
  }
});

test("TUI detail and editor scope duplicate finding IDs to selected run", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-"));
  const finding = {
    id: "f",
    fingerprint: "duplicate",
    source: "guidelines",
    kind: "rule-violation",
    severity: "low",
    file: "src/a.ts",
    line: 12,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
    rule_id: "coderabbit:**/*.ts#follow-rule",
    verifier_reason: "verified",
  } as const;
  const run = {
    id: "target",
    started_at: "now",
    repo: "o/r",
    pr: null,
    mode: "branch",
    profile: "standard",
    planned: 0,
    findings_n: 1,
    chunks_reused: 0,
    tokens_input: 0,
    tokens_cache_read: 0,
    tokens_output: 0,
    cost_usd: null,
    cost_complete: false,
    status: "completed",
  } as const;
  const otherRun = { ...run, id: "other", repo: "o/other" } as const;
  const otherFinding = { ...finding, file: "src/other.ts" } as const;
  const originalEditor = process.env.EDITOR;
  process.env.EDITOR = "true";
  try {
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, "src", "a.ts"), "line");
    const git = (...args: string[]) =>
      expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", ".");
    git("commit", "-m", "target");
    const head = new TextDecoder()
      .decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout)
      .trim();
    await writeFile(
      join(repo, ".coderabbit.yaml"),
      "reviews:\n  path_instructions:\n    - path: '**/*.ts'\n      instructions: Follow rule\n",
    );
    const events = [
      {
        sequence: 1,
        event: {
          ...started,
          run_id: "target",
          repo: "o/r",
          base_sha: "base",
          head_sha: head,
        } as OutputEvent,
      },
      {
        sequence: 2,
        event: {
          type: "finding.added",
          ts: "now",
          run_id: "target",
          finding,
          rule_text: "Follow rule",
        } as OutputEvent,
      },
    ];
    const otherEvents = [
      {
        sequence: 1,
        event: { ...started, run_id: "other", repo: "o/other", head_sha: "other-head" } as OutputEvent,
      },
      {
        sequence: 2,
        event: { type: "finding.added", ts: "now", run_id: "other", finding: otherFinding } as OutputEvent,
      },
    ];
    let detail: unknown;
    let editor: unknown;
    await runTuiCommand({
      ...tuiLaunch,
      runId: "target",
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      state: {
        listRuns: () => [otherRun, run],
        getRun: (id: string) => (id === "target" ? run : id === "other" ? otherRun : undefined),
        listOutputEvents: (id: string) => (id === "target" ? events : otherEvents),
        close() {},
      } as unknown as StateDb,
      repoPaths: { "o/r": repo },
      gitShow: async (spec, cwd) => {
        expect([spec, cwd]).toEqual([`${head}:src/a.ts`, repo]);
        return Array.from({ length: 25 }, (_, i) => `${i + 1}`).join("\n");
      },
      runApp: async ({ callbacks }) => {
        const unsubscribe = callbacks.onSubscribeRun?.(
          "target",
          () => undefined,
          () => undefined,
        );
        await callbacks.onOpenRun?.("target");
        detail = await callbacks.onFetchFindingDetail?.(finding);
        editor = await callbacks.onOpenInEditor?.(finding);
        unsubscribe?.();
      },
    });
    expect(detail).toEqual({
      excerpt: { startLine: 2, text: Array.from({ length: 21 }, (_, i) => `${i + 2}`).join("\n") },
      ruleText: "Follow rule",
      verifierReason: "verified",
    });
    expect(editor).toMatchObject({ opened: true });
    expect((editor as { path: string }).path).toEndWith("/src/a.ts");
    await expect(
      runTuiCommand({
        ...tuiLaunch,
        state: { listRuns: () => [run], listOutputEvents: () => events, close() {} },
        repoPaths: {},
        runApp: async ({ callbacks }) => {
          await callbacks.onOpenRun?.("target");
          await callbacks.onFetchFindingDetail?.(finding);
        },
      }),
    ).rejects.toThrow("no configured repo path");
  } finally {
    await rm(repo, { recursive: true, force: true });
    if (originalEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = originalEditor;
  }
});

test("live detail tracks subscribed run source before rendering", async () => {
  const finding = {
    id: "f",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  const events = [
    {
      sequence: 1,
      event: { ...started, run_id: "live", repo: "o/new", mode: "commit", head_sha: "new" } as OutputEvent,
    },
  ];
  const state = { listRuns: () => [], listOutputEvents: () => events, close() {} } as unknown as StateDb;
  const calls: string[][] = [];
  await runReviewWithTui({
    ...tuiLaunch,
    state,
    runId: "live",
    repo: "/old",
    repoPaths: { "o/new": "/new" },
    gitShow: async (spec, cwd) => {
      calls.push([spec, cwd]);
      return "line";
    },
    review: async () => undefined,
    runApp: async ({ callbacks }) => {
      const unsubscribe = callbacks.onSubscribeRun?.(
        "live",
        () => undefined,
        () => undefined,
      );
      await callbacks.onFetchFindingDetail?.(finding);
      unsubscribe?.();
    },
  });
  expect(calls).toEqual([["new:src/a.ts", "/new"]]);
});

test("event paging reads every persisted event", () => {
  const events = Array.from({ length: 1_001 }, (_, index) => ({ sequence: index + 1, event: started }));
  const read = (_id: string, input?: { after?: number; limit?: number }) =>
    events.filter((item) => item.sequence > (input?.after ?? 0)).slice(0, input?.limit);
  expect(readAllEvents({ listOutputEvents: read }, "r")).toHaveLength(1_001);
});

test("event replay accepts persisted documentation updates", () => {
  const documentation = {
    type: "documentation.updated",
    ts: "2026-01-01T00:00:01Z",
    run_id: "r",
    documentation: {
      schema_version: 1,
      enabled: true,
      citations: [],
      evidence: [],
      omitted: { citations: 0, evidence: 0 },
    },
  } as Extract<OutputEvent, { type: "documentation.updated" }>;
  const state = {
    listOutputEvents: () => [
      { sequence: 1, event: started },
      { sequence: 2, event: documentation },
    ],
  };
  expect(readAllEvents(state, "r")).toHaveLength(2);
  expect(() => replayRun(state, "r")).not.toThrow();
});

test("event replay normalizes legacy documentation suppression reasons", () => {
  const documentation = {
    type: "documentation.updated",
    ts: "2026-01-01T00:00:01Z",
    run_id: "r",
    documentation: {
      schema_version: 1,
      enabled: true,
      diagnostics: {
        inventory_complete: false,
        task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
        candidates: { repository_only: 0, external: 0, unknown: 1 },
        claims: 0,
        assessments: { affirmative: 0, negative: 0, unknown: 0, missing: 0 },
        http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
        qualified_findings: 0,
        suppressed_candidates: 1,
        suppression_reasons: {
          incomplete: 0,
          unknown: 1,
          missing_assessment: 0,
          missing_evidence: 0,
          duplicate: 0,
          overflow: 0,
          disabled: 0,
          unresolved: 0,
          capped: 0,
          failed: 0,
          aborted: 0,
          other: 0,
        },
      },
      citations: [],
      evidence: [],
      omitted: { citations: 0, evidence: 0 },
    },
  } as unknown as Extract<OutputEvent, { type: "documentation.updated" }>;
  const state = {
    listOutputEvents: () => [
      { sequence: 1, event: started },
      { sequence: 2, event: documentation },
    ],
  };
  expect(() => replayRun(state, "r")).not.toThrow();
});
test("exact local TUI reruns force fresh reviewers without changing guards", async () => {
  const source = await Bun.file(new URL("../src/cli/tui.ts", import.meta.url)).text();
  const rerun = source.slice(source.indexOf("async rerunChunk({ signal, ...ref })"));
  expect(rerun).toContain("profile: request.profile");
  expect(rerun).toContain("force: false");
  expect(rerun).toContain("fresh: true");
  expect(rerun).toContain("exactChunks: [request.input]");
  expect(rerun.match(/configDir: opts.configDir/g)).toHaveLength(2);
  expect(rerun).toContain("full_added_lines: request.input.hunks.reduce");
  expect(rerun).toContain("...hunk.added_lines");
  expect(rerun).not.toContain("noCache:");
});

test("active branch TUI editor materializes a fresh worktree at the recorded head", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-branch-editor-"));
  const originalEditor = process.env.EDITOR;
  process.env.EDITOR = "true";
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  const finding = {
    id: "active",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  try {
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, finding.file), "line\n");
    git("add", ".");
    git("commit", "-m", "head");
    const head = new TextDecoder()
      .decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout)
      .trim();
    const run = {
      id: "active-branch",
      started_at: "now",
      repo: "o/r",
      pr: null,
      mode: "branch",
      profile: "standard",
      planned: 0,
      findings_n: 1,
      chunks_reused: 0,
      tokens_input: 0,
      tokens_cache_read: 0,
      tokens_output: 0,
      cost_usd: null,
      cost_complete: false,
      status: "running",
    } as const;
    const events = [
      {
        sequence: 1,
        event: { ...started, run_id: run.id, repo: run.repo, mode: "branch", head_sha: head } as OutputEvent,
      },
      { sequence: 2, event: { type: "finding.added", ts: "now", run_id: run.id, finding } as OutputEvent },
    ];
    let editor: unknown;
    await runTuiCommand({
      ...tuiLaunch,
      runId: run.id,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      state: {
        listRuns: () => [run],
        getRun: () => run,
        listOutputEvents: () => events,
        close() {},
      } as unknown as StateDb,
      repoPaths: { [run.repo]: repo },
      runApp: async ({ callbacks }) => {
        editor = await callbacks.onOpenInEditor?.(finding);
      },
    });
    expect(editor).toMatchObject({ opened: true });
    // A running branch run has no immutable snapshot to replay from (that's
    // the staged path above), so the editor must materialize a fresh
    // detached worktree at the recorded head_sha rather than opening the
    // live dev checkout: the path lands outside `repo` but still ends at
    // the same relative file.
    expect((editor as { path: string }).path).not.toStartWith(repo);
    expect((editor as { path: string }).path).toEndWith(`/${finding.file}`);
  } finally {
    await rm(repo, { recursive: true, force: true });
    if (originalEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = originalEditor;
  }
});

test("active staged TUI editor replays its immutable snapshot", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-staged-editor-"));
  const originalEditor = process.env.EDITOR;
  process.env.EDITOR = "true";
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  const finding = {
    id: "staged",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "staged.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  const run = {
    id: "active-staged",
    started_at: "now",
    repo: "o/r",
    pr: null,
    mode: "staged",
    profile: "standard",
    planned: 0,
    findings_n: 1,
    chunks_reused: 0,
    tokens_input: 0,
    tokens_cache_read: 0,
    tokens_output: 0,
    cost_usd: null,
    cost_complete: false,
    status: "running",
  } as const;
  try {
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(repo, "base.ts"), "base\n");
    git("add", ".");
    git("commit", "-m", "base");
    const head = new TextDecoder()
      .decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout)
      .trim();
    await writeFile(join(repo, finding.file), "staged\n");
    git("add", finding.file);
    const prepared = await prepareStagedInput(repo);
    const captured = await captureRecordedSnapshot(prepared);
    await prepared.cleanup();
    if (captured.status !== "ok") throw new Error("snapshot unavailable");
    await rm(join(repo, finding.file));
    let editor: unknown;
    const events = [
      {
        sequence: 1,
        event: {
          ...started,
          run_id: run.id,
          repo: run.repo,
          mode: "staged",
          head_sha: head,
          rerun: {
            chunks: [{ version: 3, input_ref: "a".repeat(64), chunk_id: "chunk", digest: "b".repeat(64) }],
          },
        } as OutputEvent,
      },
      { sequence: 2, event: { type: "finding.added", ts: "now", run_id: run.id, finding } as OutputEvent },
    ];
    await runTuiCommand({
      ...tuiLaunch,
      runId: run.id,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      state: {
        listRuns: () => [run],
        getRun: () => run,
        listOutputEvents: () => events,
        getRunInput: () => ({ source_snapshot: captured.snapshot }),
        close() {},
      } as unknown as StateDb,
      repoPaths: { [run.repo]: repo },
      runApp: async ({ callbacks }) => {
        editor = await callbacks.onOpenInEditor?.(finding);
      },
    });
    expect(editor).toMatchObject({ opened: true });
  } finally {
    await rm(repo, { recursive: true, force: true });
    if (originalEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = originalEditor;
  }
});

// Real Git worktree creation, snapshot capture/replay and editor subprocesses
// share this budget; allow headroom for filesystem contention in the full suite.
test("historical commit and changes TUI editors materialize recorded inputs", async () => {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-recorded-editor-"));
  const originalEditor = process.env.EDITOR;
  const finding = {
    id: "recorded",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
  } as const;
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
  const revParse = () =>
    new TextDecoder().decode(Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: repo }).stdout).trim();
  const open = async (
    run: Record<string, unknown>,
    source: Record<string, unknown>,
    snapshot?: unknown,
    expectOpen = true,
  ) => {
    const captured = join(repo, `${run.id}.txt`);
    const editor = join(repo, `${run.id}.sh`);
    await writeFile(editor, `#!/bin/sh\ncp "\$2" ${JSON.stringify(captured)}\n`);
    await chmod(editor, 0o755);
    process.env.EDITOR = editor;
    const events = [
      {
        sequence: 1,
        event: {
          ...started,
          run_id: run.id,
          repo: run.repo,
          mode: run.mode,
          head_sha: run.head_sha,
          rerun: {
            chunks: [{ version: 3, input_ref: "a".repeat(64), chunk_id: "chunk", digest: "b".repeat(64) }],
          },
        } as OutputEvent,
      },
      { sequence: 2, event: { type: "finding.added", ts: "now", run_id: run.id, finding } as OutputEvent },
    ];
    let receipt: unknown;
    await runTuiCommand({
      ...tuiLaunch,
      runId: run.id as string,
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      state: {
        listRuns: () => [run],
        getRun: () => run,
        listOutputEvents: () => events,
        getRunInput: () => ({ chunks: [{ source }], ...(snapshot ? { source_snapshot: snapshot } : {}) }),
        close() {},
      } as unknown as StateDb,
      repoPaths: { [run.repo as string]: repo },
      runApp: async ({ callbacks }) => {
        receipt = await callbacks.onOpenInEditor?.(finding);
      },
    });
    if (!expectOpen) return receipt;
    expect(receipt).toMatchObject({ opened: true });
    return Bun.file(captured).text();
  };
  try {
    git("init");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await mkdir(join(repo, "src"));
    await writeFile(join(repo, finding.file), "base\n");
    git("add", ".");
    git("commit", "-m", "base");
    await writeFile(join(repo, finding.file), "recorded commit\n");
    git("commit", "-am", "recorded");
    const recordedCommit = revParse();
    await writeFile(join(repo, finding.file), "live commit\n");
    git("commit", "-am", "live");
    const liveCommit = revParse();
    expect(
      await open(
        { id: "commit", repo: "o/r", mode: "commit", head_sha: liveCommit, status: "completed" },
        { mode: "branch", base_sha: recordedCommit, head_sha: recordedCommit, changed_files: [], hunks: [] },
      ),
    ).toBe("recorded commit\n");

    await writeFile(join(repo, finding.file), "recorded changes\n");
    const changes = await prepareAllChangesInput(repo);
    const captured = await captureRecordedSnapshot(changes);
    await changes.cleanup();
    if (captured.status !== "ok") throw new Error("snapshot unavailable");
    await writeFile(join(repo, finding.file), "live changes\n");
    expect(
      await open(
        { id: "changes", repo: "o/r", mode: "changes", head_sha: liveCommit, status: "completed" },
        {
          mode: changes.mode,
          base_sha: changes.base_sha,
          head_sha: changes.head_sha,
          changed_files: changes.changed_files,
          hunks: changes.hunks,
        },
        captured.snapshot,
      ),
    ).toBe("recorded changes\n");

    for (const mode of ["staged", "changes"] as const)
      await expect(
        open(
          { id: `unavailable-${mode}`, repo: "o/r", mode, head_sha: liveCommit, status: "completed" },
          {
            mode: changes.mode,
            base_sha: changes.base_sha,
            head_sha: changes.head_sha,
            changed_files: changes.changed_files,
            hunks: changes.hunks,
          },
          undefined,
          false,
        ),
      ).resolves.toEqual({
        opened: false,
        message: "editor unavailable: immutable recorded input unavailable",
      });
  } finally {
    await rm(repo, { recursive: true, force: true });
    if (originalEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = originalEditor;
  }
}, 30_000);

test("exact TUI deep rerun routes test and docs chunks through full configured roster", async () => {
  const result = await exactRerunEvidence("deep", "cheap");
  expect(result.models).toEqual([
    "normal-c",
    "normal-c",
    "normal-c",
    "normal-c",
    "normal-g",
    "normal-g",
    "normal-s",
    "normal-s",
  ]);
  expect(result.plan).toBe(8);
});

test("exact TUI standard rerun retains cheap test routing", async () => {
  const result = await exactRerunEvidence("standard", "cheap");
  expect(result.models).toEqual(["cheap-c", "normal-g", "normal-g"]);
  expect(result.plan).toBe(3);
});

test("writeTuiTheme persists narrow atomic TOML edits", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-theme-write-"));
  const target = join(root, "config.toml");
  try {
    await writeTuiTheme(target, "tokyonight");
    expect(await Bun.file(target).text()).toBe('[tui]\ntheme = "tokyonight"\n');

    const example = await Bun.file(new URL("../config.example.toml", import.meta.url)).text();
    await writeFile(target, example);
    await writeTuiTheme(target, "nord");
    const edited = await Bun.file(target).text();
    expect(edited).toContain('theme = "nord"       # --theme, REVU_THEME, then this setting');
    expect(edited.replace('theme = "nord"', 'theme = "default"')).toBe(example);

    await writeFile(target, 'tui.theme = "default" # exact\nother = 1\n');
    await writeTuiTheme(target, "dracula");
    expect(await Bun.file(target).text()).toBe('tui.theme = "dracula" # exact\nother = 1\n');

    await writeFile(target, '[tui]\r\nvariant = "auto"\r\n[other]\nvalue = 1\r');
    await writeTuiTheme(target, "github");
    expect(await Bun.file(target).text()).toBe(
      '[tui]\r\nvariant = "auto"\r\ntheme = "github"\r\n[other]\nvalue = 1\r',
    );
    await chmod(target, 0o640);
    await writeTuiTheme(target, "solarized");
    expect((await lstat(target)).mode & 0o777).toBe(0o640);
    const before = await lstat(target);
    await writeTuiTheme(target, "solarized");
    expect((await lstat(target)).ino).toBe(before.ino);

    for (const text of [
      '["tui"]\ntheme = "x"\n',
      'tui = { theme = "x" }\n',
      '[tui]\ntheme = "x"\ntheme = "y"\n',
      '[tui]\ntheme = """x"""\n',
    ]) {
      await writeFile(target, text);
      await expect(writeTuiTheme(target, "nord")).rejects.toThrow("unsupported TOML theme layout");
      expect(await Bun.file(target).text()).toBe(text);
    }

    await writeFile(target, 'theme = "x"\n');
    await expect(
      writeTuiTheme(target, "nord", async () => writeFile(target, "external = true\n")),
    ).rejects.toThrow("config changed");
    expect(await Bun.file(target).text()).toBe("external = true\n");
    expect((await readdir(root)).filter((name) => name.startsWith(".revu-theme-"))).toEqual([]);

    await writeFile(target, '[tui]\ntheme = "default"\n');
    await Promise.all([writeTuiTheme(target, "nord"), writeTuiTheme(target, "dracula")]);
    expect(['[tui]\ntheme = "nord"\n', '[tui]\ntheme = "dracula"\n']).toContain(
      await Bun.file(target).text(),
    );
    expect((await readdir(root)).some((name) => name.endsWith(".revu-theme.lock.sqlite"))).toBe(true);

    const lockPath = `${target}.revu-theme.lock.sqlite`;
    await rm(lockPath, { force: true });
    await mkdir(lockPath);
    await expect(writeTuiTheme(target, "nord")).rejects.toThrow("unable to open database file");
    await rm(lockPath, { recursive: true, force: true });
    await writeTuiTheme(target, "nord");
    expect(await Bun.file(target).text()).toContain('theme = "nord"');

    const link = join(root, "link.toml");
    await symlink(target, link);
    await expect(writeTuiTheme(link, "nord")).rejects.toMatchObject({ code: "ELOOP" });
    await expect(writeTuiTheme(root, "nord")).rejects.toThrow("regular file");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writeTuiTheme preserves LF, CRLF, and bare-CR separators and escaped strings", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-theme-newlines-"));
  const target = join(root, "config.toml");
  try {
    for (const newline of ["\n", "\r\n", "\r"]) {
      const text = [
        `# Quotes in comments do not start strings: " ' """ '''`,
        String.raw`escaped = "carriage\rreturn and quote\" and slash\\"`,
        String.raw`literal = 'carriage\rreturn and "quote"'`,
        'basic = """first',
        'second # not a comment """"',
        "multiliteral = '''first",
        "second # not a comment '''''",
        "[tui]",
        'theme = "default" # keep this comment',
        'variant = "auto"',
        "",
      ].join(newline);
      // Multiline string contents use legal line endings even in a bare-CR document.
      const original = text.replaceAll(`first${newline}second`, "first\r\nsecond");
      await writeFile(target, original);
      await writeTuiTheme(target, "nord");
      expect(await Bun.file(target).text()).toBe(original.replace('theme = "default"', 'theme = "nord"'));
      const before = await lstat(target);
      await writeTuiTheme(target, "nord");
      expect((await lstat(target)).ino).toBe(before.ino);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("writeTuiTheme rejects carriage returns inside quoted strings without mutation", async () => {
  const root = await mkdtemp(join(tmpdir(), "revu-theme-invalid-cr-"));
  const target = join(root, "config.toml");
  try {
    for (const value of [
      '"first\rsecond"',
      "'first\rsecond'",
      '"""first\rsecond"""',
      "'''first\rsecond'''",
      '"""first\\\rsecond"""',
      '"""first\\\n  \rsecond"""',
      '"first\\"\rsecond"',
    ]) {
      const original = `[tui]\rtheme = "default"\r[other]\rvalue = ${value}\r`;
      await writeFile(target, original);
      const before = await lstat(target);
      let committing = false;
      await expect(
        writeTuiTheme(target, "nord", () => {
          committing = true;
        }),
      ).rejects.toThrow("unsupported TOML theme layout");
      expect(committing).toBe(false);
      expect(await Bun.file(target).text()).toBe(original);
      expect((await lstat(target)).ino).toBe(before.ino);
    }
    expect((await readdir(root)).filter((name) => name.startsWith(".revu-theme-"))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

async function exactRerunEvidence(profile: "standard" | "deep", reviewTests: "cheap" | "full") {
  const repo = await mkdtemp(join(tmpdir(), "revu-tui-rerun-evidence-"));
  const state = await StateDb.open(":memory:");
  const calls: RunOptions[] = [];
  const input: ReviewInput = {
    repo: "owner/repo",
    cwd: repo,
    mode: "branch",
    base_sha: "base",
    head_sha: "head",
    changed_files: ["test/a.test.ts", "docs/a.md"],
    hunks: [
      { file: "test/a.test.ts", new_start: 1, new_lines: 1, added_lines: [1], text: "@@ -0,0 +1 @@\n+test" },
      { file: "docs/a.md", new_start: 1, new_lines: 1, added_lines: [1], text: "@@ -0,0 +1 @@\n+docs" },
    ],
  };
  const chunks = chunkReviewInput(input, new Map(), { maxFiles: 1, maxDiffLines: 100 });
  try {
    await mkdir(join(repo, "test"), { recursive: true });
    await mkdir(join(repo, "docs"), { recursive: true });
    await writeFile(join(repo, "AGENTS.md"), "Review all changes.\n");
    await writeFile(
      join(repo, ".coderabbit.yaml"),
      "reviews:\n  path_instructions:\n    - path: '**'\n      instructions: Follow configured rules.\n",
    );
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: {
        correctness: "normal-c",
        correctness_tests: "cheap-c",
        guidelines: "normal-g",
        security: "normal-s",
      },
      review: { profile, review_tests: reviewTests, max_planned_runs: 20 },
    });
    await runLocalReview({
      mode: "branch",
      repo,
      config,
      state,
      runId: `tui-${profile}`,
      preparedInput: { ...input, cleanup: async () => undefined },
      exactChunks: chunks,
      staticRunner: () => ({
        kind: "host",
        run: async () => ({ tool: "none", status: "skipped", findings: [] }),
      }),
      context: {
        name: "test",
        toolHints: () => "",
        riskReport: async () => ({ status: "ok", summary: "", entries: [] }),
        excerpt: async () => "",
        check: async () => ({ ok: true, detail: "ok" }),
      },
      runner: {
        name: "fake",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async (options) => {
          calls.push(options);
          return {
            text: correctnessOutput(options.prompt, "[]"),
            tokens_est: 0,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
          };
        },
      },
    });
    const started = state
      .listOutputEvents(`tui-${profile}`)
      .find((item) => item.event.type === "run.started")?.event;
    if (started?.type !== "run.started") throw new Error("missing run plan");
    return { models: calls.map((call) => call.model).sort(), plan: started.plan.review_runs };
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}

function correctnessOutput(prompt: string, text: string): string {
  return prompt.includes("## Role instructions: correctness")
    ? `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
${text}`
    : text;
}
