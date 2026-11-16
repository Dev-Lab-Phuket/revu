import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLocalReview } from "../src/cli/local.ts";
import { runPrReview } from "../src/cli/pr.ts";
import { ConfigSchema } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { git } from "../src/input/git.ts";
import type { PreparedPrInput } from "../src/input/pr.ts";
import { type OutputEvent, validateOutputEvent } from "../src/output/protocol.ts";
import { CODEX_PROTOCOL_ORIGINS, CodexTransportError } from "../src/runner/codex-raw-response.ts";
import {
  type FatalRunCode,
  RunFailure,
  type RunOptions,
  type RunResult,
  type Runner,
  fatalRunCode,
} from "../src/runner/runner.ts";
import type { StaticResult, StaticRunner, StaticToolConfig } from "../src/stages/static.ts";
import { StateDb } from "../src/state/db.ts";
import { initialTuiState, reduceEvent } from "../src/tui/events.ts";
import { computeTotals, progressLines } from "../src/tui/progress.ts";
import type { RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, VcsProvider } from "../src/vcs/provider.ts";

const usage = { input: 10, cache_read: 20, cache_write: 30, output: 40, reasoning: 50, turns: 1 };
const correctnessLenses = `<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, none
<!-- /lenses -->
`;

class GateRunner implements Runner {
  readonly name = "gate-accounting";
  async signature(_model?: string, agent?: string): Promise<string | null> {
    return (agent === "gate" ? "a" : "b").repeat(64);
  }
  readonly calls: string[] = [];
  constructor(
    private readonly gateComplete = true,
    private readonly findings = 0,
    private readonly gateText?: string,
    private readonly runUsage = usage,
    private readonly reviewerError?: Error,
  ) {}
  async check() {
    return { ok: true, detail: "ok" };
  }
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts.agent);
    if (opts.agent === "gate")
      return {
        text:
          this.gateText ??
          JSON.stringify([{ path: "a.ts", treatment: this.findings ? "full" : "skip", reason: "test" }]),
        tokens_est: 7,
        steps: 1,
        usage: this.runUsage,
        usageComplete: this.gateComplete,
      };
    if (opts.agent === "verifier" && opts.prompt.includes("# Documentation inventory")) {
      const candidateIds = [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)/g)].map(
        (match) => match[1],
      );
      return {
        text: JSON.stringify(
          candidateIds.map((candidate_id) => ({
            candidate_id,
            classification: "repository_only",
            claims: [],
          })),
        ),
        tokens_est: 1,
        steps: 1,
        usage: this.runUsage,
        usageComplete: true,
      };
    }
    if (opts.agent === "verifier") {
      const uuidIds = [...opts.prompt.matchAll(/"id"\s*:\s*"([^"\n]+)/g)]
        .map((match) => match[1] ?? "")
        .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
      const ids = [...new Set(uuidIds)];
      const canonicalFindingIds = [...opts.prompt.matchAll(/"canonical_finding_id"\s*:\s*"([^"\n]+)/g)].map(
        (match) => match[1],
      );
      const candidateIds = [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"(documentation-\d+)/g)].map(
        (match) => match[1],
      );
      const groupIds = [...opts.prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)/g)].map((match) => match[1]);
      return {
        text: JSON.stringify(
          ids.map((id) => {
            const index = canonicalFindingIds.indexOf(id);
            const candidate_id = index < 0 ? undefined : candidateIds[index];
            const group_id = index < 0 ? undefined : groupIds[index];
            return {
              id,
              verdict: "real",
              line: 2,
              reason: "real",
              ...(candidate_id && group_id
                ? {
                    reason_source: "repository",
                    evidence_claims: [],
                    documentation: { candidate_id, group_id, claims: [] },
                  }
                : {}),
            };
          }),
        ),
        tokens_est: 1,
        steps: 1,
        usage: this.runUsage,
        usageComplete: true,
      };
    }
    if (this.reviewerError) throw this.reviewerError;
    const reviewerCall = this.calls.filter((call) => call === "reviewer").length;
    return {
      text: `${correctnessLenses}${JSON.stringify(
        Array.from({ length: this.findings }, (_, index) => ({
          id: `00000000-0000-4000-8000-${String(reviewerCall).padStart(6, "0")}${String(index).padStart(6, "0")}`,
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: index + 2,
          title: "finding",
          body: String(index),
          confidence: 1,
          verdict: "n/a",
        })),
      )}`,
      tokens_est: 1,
      steps: 1,
      usage: this.runUsage,
      usageComplete: true,
    };
  }
}

test("GateRunner synthetic finding IDs are unique within and across reviewer calls", async () => {
  const runner = new GateRunner(true, 2);
  const options = { agent: "reviewer", prompt: "", cwd: "" };
  const findings = await Promise.all([runner.run(options), runner.run(options)]).then((results) =>
    results.flatMap((result) => JSON.parse(result.text.slice(correctnessLenses.length))),
  );

  expect(new Set(findings.map((finding: { id: string }) => finding.id)).size).toBe(4);
});

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "revu-gate-accounting-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "a.ts"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\neleven\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function preparedPr(repo: string): Promise<PreparedPrInput> {
  const head_sha = (await git(repo, ["rev-parse", "HEAD"])).trim();
  const base_sha = (await git(repo, ["rev-parse", "HEAD~1"])).trim();
  const blob = (await git(repo, ["rev-parse", `${head_sha}:a.ts`])).trim();
  return {
    repo,
    cwd: repo,
    mode: "pr",
    pr: 1,
    base_sha,
    head_sha,
    changed_files: ["a.ts"],
    hunks: [
      {
        file: "a.ts",
        text: "@@ -1 +1,11 @@\n one\n+two\n+three\n+four\n+five\n+six\n+seven\n+eight\n+nine\n+ten\n+eleven",
        new_start: 1,
        new_lines: 11,
        added_lines: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
      },
    ],
    cleanup: async () => undefined,
    scope: "full",
    full_added_lines: new Map([["a.ts", [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]]),
    target_base_sha: base_sha,
    head_blobs: new Map([["a.ts", blob]]),
  };
}

function config(model: string, max_planned_runs = 10) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { correctness: model, gate: model },
    prices: { metered: { input: 1, cached_input: 1, cache_write: 1, output: 1 } },
    review: {
      gate: "on",
      reviewers: ["correctness"],
      samples: { correctness: 1 },
      max_planned_runs,
    },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

class FakeVcs implements VcsProvider {
  readonly name = "fake";
  constructor(private readonly repo: string) {}
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: "owner/name",
      base_sha: (await git(this.repo, ["rev-parse", "HEAD~1"])).trim(),
      head_sha: (await git(this.repo, ["rev-parse", "HEAD"])).trim(),
      base_ref: "main",
      head_ref: "pr",
      author: "test",
    };
  }
  async prDiff() {
    return "";
  }
  async listOpenPrs() {
    return [];
  }
  async checkoutWorktree() {}
  async postReview(_ref: PrRef, _opts: ReviewPostOptions) {
    return { commentIds: {}, summaryId: "summary" };
  }
  async currentUser() {
    return "test";
  }
  async listThreads() {
    return { status: "ok" as const, threads: [], notes: [] };
  }
  async reply() {}
  async resolveThread() {}
  async checkRunAnnotations() {
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function staticResolver(): () => StaticRunner {
  return () => ({
    kind: "ci",
    run: async (tool: StaticToolConfig): Promise<StaticResult> => ({
      tool: tool.name,
      status: "ok",
      findings: [],
    }),
  });
}

function ctx(): ContextProvider {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => ({ status: "ok", summary: "risk summary", entries: [] }),
    excerpt: async () => "",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}

const localCases: ReadonlyArray<[string, number | null, boolean, string[]]> = [
  ["metered", 0.0003, true, []],
  ["unpriced", null, false, ["unpriced"]],
];

test.each(localCases)(
  "local refusal aggregates %s gate usage",
  async (model, cost, cost_complete, unpriced_models) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const output: string[] = [];
    const runner = new GateRunner(true, 50);
    try {
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: config(model, 4),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: `local-gate-${model}`,
        outputFormat: "json",
        stdout: (line) => output.push(line),
      });
      const stats = JSON.parse(output[0] ?? "{}").stats;
      expect(result.exitCode).toBe(2);
      expect(runner.calls.slice(0, 2)).toEqual(["gate", "reviewer"]);
      expect(stats).toMatchObject({
        tokens_input: 20,
        tokens_cache_read: 40,
        tokens_cache_write: 60,
        tokens_output: 80,
        tokens_reasoning: 100,
        cost_usd: cost,
        cost_complete,
        unpriced_models,
        tokens_est: 8,
        cached_input_tokens: 40,
      });
      expect(state.getRun(`local-gate-${model}`)).toMatchObject({
        tokens_input: 20,
        tokens_cache_read: 40,
        tokens_cache_write: 60,
        tokens_output: 80,
        tokens_reasoning: 100,
        cost_usd: cost,
        cost_complete: cost_complete ? 1 : 0,
        tokens_est: 8,
        cached_input_tokens: 40,
      });
      expect(state.listOutputEvents(`local-gate-${model}`).at(-1)?.event).toMatchObject({
        type: "run.completed",
        stats: {
          tokens_input: 20,
          tokens_cache_read: 40,
          tokens_cache_write: 60,
          tokens_output: 80,
          tokens_reasoning: 100,
          cost_usd: cost,
          cost_complete,
          unpriced_models,
          tokens_est: 8,
          cached_input_tokens: 40,
        },
      });
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

const prGateCases: ReadonlyArray<[boolean, "completed" | "partial", number, number]> = [
  [true, "completed", 1, 0],
  [false, "partial", 1, 1],
];

test.each(prGateCases)(
  "PR gate accounting completes gate-only runs or fails closed on incomplete usage",
  async (gateComplete, status, successful, failed) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const output: string[] = [];
    const runner = new GateRunner(gateComplete);
    let admissions = 0;
    try {
      await runPrReview({
        number: 1,
        repo: worktree,
        dryRun: true,
        config: config("metered"),
        runner,
        provider: new FakeVcs(worktree),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: `pr-gate-${gateComplete}`,
        preparedInput: await preparedPr(worktree),
        outputFormat: "json",
        stdout: (line) => output.push(line),
        onModelExecution: () => {
          expect(runner.calls).toEqual([]);
          admissions++;
        },
      });
      expect(admissions).toBe(1);
      const run = state.getRun(`pr-gate-${gateComplete}`);
      const stats = JSON.parse(output[0] ?? "{}").stats;
      const terminal = state.listOutputEvents(`pr-gate-${gateComplete}`).at(-1)?.event;
      const gateEvent = state
        .listOutputEvents(`pr-gate-${gateComplete}`)
        .map(({ event }) => event)
        .find((event) => event.type === "task.completed" && event.classification === "gate");
      expect(run?.status).toBe(status);
      const accounting = gateComplete
        ? {
            tokens_est: 7,
            cached_input_tokens: 20,
            tokens_input: 10,
            tokens_cache_read: 20,
            tokens_cache_write: 30,
            tokens_output: 40,
            tokens_reasoning: 50,
          }
        : {
            tokens_est: 8,
            cached_input_tokens: 40, // Measured gate 20 + reviewer 20; completeness remains false.
            tokens_input: 20,
            tokens_cache_read: 40,
            tokens_cache_write: 60,
            tokens_output: 80,
            tokens_reasoning: 100,
          };
      const cost = gateComplete ? 0.00015 : 0.0003;
      expect(runner.calls).toEqual(gateComplete ? ["gate"] : ["gate", "reviewer"]);
      expect(run?.stage_attempts?.[0]?.usage.cache_read).toBe(20);
      expect(run?.instances.reduce((sum, instance) => sum + (instance.usage?.cache_read ?? 0), 0)).toBe(
        gateComplete ? 0 : 20,
      );
      expect(run).toMatchObject({
        planned: 2,
        completed: 2,
        successful,
        failed,
        ...accounting,
        cost_usd: cost,
        cost_complete: gateComplete ? 1 : 0,
      });
      expect(stats).toMatchObject({ ...accounting, cost_usd: cost, cost_complete: gateComplete });
      expect(terminal).toMatchObject({
        type: "run.completed",
        stats: { ...accounting, cost_usd: cost, cost_complete: gateComplete },
      });
      expect(gateEvent).toMatchObject({
        type: "task.completed",
        reviewer: "verifier",
        classification: "gate",
        chunk_id: "gate",
        model: "metered",
        completed: 1,
        total: 1,
        usage,
        tokens_est: 7,
        cost_usd: expect.any(Number),
      });
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

test.each([
  [true, "completed"],
  [false, "partial"],
] as const)(
  "local gate accounting completes gate-only runs or fails closed on incomplete usage (%s)",
  async (gateComplete, status) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const output: string[] = [];
    const runId = `local-gate-only-${gateComplete}`;
    try {
      const runner = new GateRunner(gateComplete);
      await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: config("metered"),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId,
        outputFormat: "json",
        stdout: (line) => output.push(line),
      });
      const stats = JSON.parse(output[0] ?? "{}").stats;
      const terminal = state.listOutputEvents(runId).at(-1)?.event;
      const accounting = gateComplete
        ? {
            tokens_est: 7,
            cached_input_tokens: 20,
            tokens_input: 10,
            tokens_cache_read: 20,
            tokens_cache_write: 30,
            tokens_output: 40,
            tokens_reasoning: 50,
          }
        : {
            tokens_est: 8,
            cached_input_tokens: 40, // Measured gate 20 + reviewer 20; completeness remains false.
            tokens_input: 20,
            tokens_cache_read: 40,
            tokens_cache_write: 60,
            tokens_output: 80,
            tokens_reasoning: 100,
          };
      const cost = gateComplete ? 0.00015 : 0.0003;
      expect(runner.calls).toEqual(gateComplete ? ["gate"] : ["gate", "reviewer"]);
      const run = state.getRun(runId);
      expect(run?.stage_attempts?.[0]?.usage.cache_read).toBe(20);
      expect(run?.instances.reduce((sum, instance) => sum + (instance.usage?.cache_read ?? 0), 0)).toBe(
        gateComplete ? 0 : 20,
      );
      expect(state.getRun(runId)).toMatchObject({
        status,
        ...accounting,
        cost_usd: cost,
        cost_complete: gateComplete ? 1 : 0,
      });
      expect(stats).toMatchObject({ ...accounting, cost_usd: cost, cost_complete: gateComplete });
      expect(terminal).toMatchObject({
        type: "run.completed",
        stats: { ...accounting, cost_usd: cost, cost_complete: gateComplete },
      });
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

for (const mode of ["local", "pr"] as const) {
  for (const refusal of ["incomplete gate", "final guard"] as const) {
    test(`${mode} ${refusal} retains gate attempts and steps`, async () => {
      const worktree = await repo();
      const state = await StateDb.open(":memory:");
      const conf = config("metered", 20);
      conf.review.max_cost_usd = 1;
      const runner = new GateRunner(refusal !== "incomplete gate", 1);
      const delegate = runner.run.bind(runner);
      runner.run = async (options) => {
        const result = await delegate(options);
        if (options.agent === "gate" && refusal === "final guard") conf.review.max_planned_runs = 1;
        return result;
      };
      const runId = "post-gate-refusal";
      try {
        const options = {
          repo: worktree,
          config: conf,
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          runId,
        };
        const result =
          mode === "local"
            ? await runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" })
            : await runPrReview({
                ...options,
                number: 1,
                dryRun: true,
                provider: new FakeVcs(worktree),
                preparedInput: await preparedPr(worktree),
              });
        expect(result.exitCode).toBe(2);
        expect(runner.calls).toEqual(["gate"]);
        expect(state.getRun(runId)?.status).toBe("refused");
        expect(state.listOutputEvents(runId).at(-1)?.event).toMatchObject({
          type: "run.completed",
          stats: { attempts: 1, steps: 1 },
        });
      } finally {
        state.close();
        await rm(worktree, { recursive: true, force: true });
      }
    });
  }
  for (const failure of ["abort", "fatal"] as const) {
    test(`${mode} walkthrough ${failure} retains verifier and walkthrough accounting`, async () => {
      const worktree = await repo();
      const state = await StateDb.open(":memory:");
      const conf = config("metered", 20);
      conf.review.walkthrough = true;
      conf.documentation.enabled = false;
      conf.models.verifier = "metered";
      const abort = new AbortController();
      const runner = new GateRunner(true, 1);
      const delegate = runner.run.bind(runner);
      let expectedSteps = 0;
      runner.run = async (options) => {
        if (!options.prompt.startsWith("Summarize this comparison.")) {
          expectedSteps += 1;
          return delegate(options);
        }
        runner.calls.push(options.agent);
        expectedSteps += 1;
        if (failure === "abort") abort.abort(new Error("walkthrough stopped"));
        throw new RunFailure(
          "walkthrough stopped",
          { usage, steps: 1, usageComplete: false },
          undefined,
          failure === "fatal" ? "auth" : undefined,
        );
      };
      const runId = "late-walkthrough-failure";
      try {
        const options = {
          repo: worktree,
          config: conf,
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          runId,
          signal: abort.signal,
        };
        await expect(
          mode === "local"
            ? runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" })
            : runPrReview({
                ...options,
                number: 1,
                dryRun: true,
                provider: new FakeVcs(worktree),
                preparedInput: await preparedPr(worktree),
              }),
        ).rejects.toThrow();
        expect(runner.calls.length).toBeGreaterThanOrEqual(4);
        expect(state.listOutputEvents(runId).at(-1)?.event).toMatchObject({
          type: "run.failed",
          stats: { attempts: runner.calls.length, steps: expectedSteps },
        });
      } finally {
        state.close();
        await rm(worktree, { recursive: true, force: true });
      }
    });
  }
}

const refusalCases: ReadonlyArray<["local" | "pr", number]> = [
  ["local", 6],
  ["pr", 6],
];

test.each(refusalCases)(
  "%s refusal after gate and review accounts gate exactly once",
  async (mode, planned) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const runner = new GateRunner(true, 6, '[{"path":"a.ts","treatment":"light","reason":"test"}]');
    const runId = `gate-refusal-${mode}`;
    try {
      const result =
        mode === "local"
          ? await runLocalReview({
              mode: "branch",
              ref: "HEAD~1",
              repo: worktree,
              config: config("metered", 4),
              runner,
              context: ctx(),
              staticRunner: staticResolver(),
              state,
              runId,
            })
          : await runPrReview({
              number: 1,
              repo: worktree,
              dryRun: true,
              config: config("metered", 4),
              runner,
              provider: new FakeVcs(worktree),
              context: ctx(),
              staticRunner: staticResolver(),
              state,
              runId,
              preparedInput: await preparedPr(worktree),
            });
      const run = state.getRun(runId);
      const terminal = state.listOutputEvents(runId).at(-1)?.event;
      const events = state.listOutputEvents(runId).map(({ event }) => event);
      const started = events.filter((event) => event.type === "run.started");
      expect(result.exitCode).toBe(2);
      expect(runner.calls).toEqual(["gate", "reviewer"]);
      expect(run?.stage_attempts?.[0]?.usage.cache_read).toBe(20);
      expect(run?.instances.reduce((sum, instance) => sum + (instance.usage?.cache_read ?? 0), 0)).toBe(20);
      expect(run).toMatchObject({
        status: "refused",
        planned,
        completed: 2,
        successful: 2,
        failed: 0,
        tokens_est: 8,
        cached_input_tokens: 40, // Gate 20 + measured reviewer subtotal 20.
      });
      expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
      expect(terminal).toMatchObject({
        type: "run.completed",
        stats: { tokens_est: 8, cached_input_tokens: 40, attempts: 2, steps: 2 },
      });
      if (terminal?.type !== "run.completed") throw new Error("missing terminal");
      if (terminal.stats.usage) expect(terminal.stats.usage.turns).toBe(2);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ type: "run.started", plan: { review_runs: 2 } });
      expect(events.findIndex((event) => event.type === "run.started")).toBeLessThan(
        events.findIndex((event) => event.type === "run.completed"),
      );
      if (mode === "pr") {
        const startIndex = events.findIndex((event) => event.type === "run.started");
        const taskEvents = events.filter((event) => event.type === "task.completed");
        expect(taskEvents.every((event) => events.indexOf(event) > startIndex)).toBe(true);
      }
      expect(state.listTuiFindings(runId)).toHaveLength(0);
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

test("trivial PR starts with zeroed post-gate plan before skip terminal events", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const runId = "trivial-pr-started";
  try {
    const source = await Bun.file(join(worktree, "a.ts")).text();
    await Bun.write(join(worktree, "a.ts"), source.replace("two\n", "two  \n"));
    await git(worktree, ["commit", "-am", "whitespace"]);
    await runPrReview({
      number: 1,
      repo: worktree,
      dryRun: true,
      config: config("metered"),
      runner: new GateRunner(),
      provider: new FakeVcs(worktree),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId,
      preparedInput: await preparedPr(worktree),
    });
    const events = state.listOutputEvents(runId).map(({ event }) => event);
    expect(events.find((event) => event.type === "run.started")).toMatchObject({
      plan: { chunks: 0, review_runs: 0 },
    });
    expect(events.filter((event) => event.type.startsWith("run.")).map((event) => event.type)).toEqual([
      "run.started",
      "run.skipped",
      "run.completed",
    ]);
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("started sink failure preserves the original gate error and failed run row", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const runner = new GateRunner();
  const original = new Error("original plan failure");
  const updateRunPlan = state.updateRunPlan.bind(state);
  let updateRunPlanCalls = 0;
  state.updateRunPlan = (...args) => {
    updateRunPlanCalls++;
    if (updateRunPlanCalls === 4) throw original;
    return updateRunPlan(...args);
  };
  const attemptedTypes: string[] = [];
  try {
    await expect(
      runPrReview({
        number: 1,
        repo: worktree,
        dryRun: true,
        config: config("metered"),
        runner,
        provider: new FakeVcs(worktree),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "started-sink-failure",
        preparedInput: await preparedPr(worktree),
        outputFormat: "stream-json",
        stdout: (line) => {
          const { type } = JSON.parse(line) as { type: string };
          attemptedTypes.push(type);
          if (type === "run.failed") throw new Error("started sink failure");
        },
      }),
    ).rejects.toThrow("original plan failure");
    expect(updateRunPlanCalls).toBe(4);
    expect(state.getRun("started-sink-failure")).toMatchObject({ status: "failed" });
    expect(state.listOutputEvents("started-sink-failure").map(({ event }) => event.type)).toEqual([
      "run.started",
      "documentation.updated",
      "stage.completed",
      "stage.completed",
      "stage.completed",
      "task.completed",
    ]);
    expect(attemptedTypes).toEqual([
      "run.started",
      "documentation.updated",
      "stage.completed",
      "stage.completed",
      "stage.completed",
      "task.completed",
      "run.failed",
    ]);
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("post-gate light routing publishes the rerouted task plan", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const reviewConfig = config("metered");
  reviewConfig.review.samples = { correctness: 2 };
  const runId = "post-gate-rerouted-plan";
  try {
    await runPrReview({
      number: 1,
      repo: worktree,
      dryRun: true,
      config: reviewConfig,
      runner: new GateRunner(true, 0, '[{"path":"a.ts","treatment":"light","reason":"test"}]'),
      provider: new FakeVcs(worktree),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId,
      preparedInput: await preparedPr(worktree),
    });
    const events = state.listOutputEvents(runId).map(({ event }) => event);
    expect(events.find((event) => event.type === "run.started")).toMatchObject({
      plan: { chunks: 1, review_runs: 3 },
    });
    const startedAt = events.findIndex((event) => event.type === "run.started");
    expect(
      events
        .filter((event) => event.type === "task.completed")
        .every((event) => events.indexOf(event) > startedAt),
    ).toBe(true);
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("post-review guard charges gate, reviewer, and verifier exactly once", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const runner = new GateRunner(true, 1);
  const runId = "post-review-gate-charge";
  const reviewConfig = config("metered", 4);
  reviewConfig.review.gate = "shadow";
  expect(reviewConfig.review.max_cost_usd).toBeUndefined();
  const run = runner.run.bind(runner);
  runner.run = async (opts) => {
    const result = await run(opts);
    if (opts.agent === "gate") reviewConfig.review.max_planned_runs = 2;
    if (opts.agent !== "reviewer") return result;
    return {
      ...result,
      text: `${correctnessLenses}${JSON.stringify([
        {
          id: crypto.randomUUID(),
          source: "correctness",
          kind: "bug",
          severity: "high",
          file: "a.ts",
          line: 2,
          title: "finding",
          body: "x".repeat(12_001),
          confidence: 1,
          verdict: "n/a",
        },
      ])}`,
    };
  };
  try {
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: worktree,
      config: reviewConfig,
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId,
    });
    const run = state.getRun(runId);
    const terminal = state.listOutputEvents(runId).at(-1)?.event;
    expect(result.exitCode).toBe(2);
    expect(result.plannedRuns).toBe(3);
    expect(runner.calls).toEqual(["gate", "reviewer"]);
    expect(run).toMatchObject({
      status: "refused",
      planned: 3,
      completed: 2,
      successful: 2,
      failed: 0,
      tokens_input: 20,
      tokens_cache_read: 40,
      tokens_cache_write: 60,
      tokens_output: 80,
      tokens_reasoning: 100,
    });
    expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
    expect(terminal).toMatchObject({
      type: "run.completed",
      exit_code: 2,
      stats: {
        task_counts: { planned: 3, completed: 2, successful: 2, failed: 0 },
        refusal: { planned: 3, max: 2 },
      },
    });
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("gate-on defers stale guard until cache-aware final guard", async () => {
  const worktree = await repo();
  const configFor = (max_planned_runs: number) => {
    const value = config("metered", max_planned_runs);
    value.review.samples = { correctness: 2 };
    return value;
  };
  const shared = await StateDb.open(":memory:");
  try {
    const seed = new GateRunner(true, 1);
    const seedErrors: string[] = [];
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: worktree,
      config: configFor(10),
      runner: seed,
      context: ctx(),
      staticRunner: staticResolver(),
      state: shared,
      stderr: (line) => seedErrors.push(line),
      runId: "gate-cache-seed",
    });
    expect(seed.calls.filter((call) => call === "reviewer")).toHaveLength(2);
    expect(shared.getRun("gate-cache-seed")).toMatchObject({ status: "completed", failed: 0 });
    expect(seed.calls.filter((call) => call === "gate")).toHaveLength(1);
    expect(seed.calls.filter((call) => call === "verifier")).toHaveLength(2);
    expect(seedErrors.join("\n")).not.toContain("cache group:");

    const reused = new GateRunner(true, 1);
    const reusedResult = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: worktree,
      config: configFor(2),
      runner: reused,
      context: ctx(),
      staticRunner: staticResolver(),
      state: shared,
      runId: "gate-cache-reused",
    });
    expect(reusedResult.exitCode).toBe(0);
    expect(reused.calls).toEqual([]);
    expect(shared.getRun("gate-cache-reused")).toMatchObject({
      status: "completed",
      tasks_reused: 2,
      chunks_reused: 1,
    });

    const fresh = await StateDb.open(":memory:");
    try {
      const output: string[] = [];
      const refused = new GateRunner(true, 1);
      const refusal = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: configFor(2),
        runner: refused,
        context: ctx(),
        staticRunner: staticResolver(),
        state: fresh,
        runId: "gate-cache-fresh-refusal",
        noCache: true,
        outputFormat: "json",
        stdout: (line) => output.push(line),
      });
      const run = fresh.getRun("gate-cache-fresh-refusal");
      const terminal = fresh.listOutputEvents("gate-cache-fresh-refusal").at(-1)?.event;
      const stats = JSON.parse(output[0] ?? "{}").stats;
      expect(refusal).toMatchObject({ exitCode: 2, findings: 0, plannedRuns: 3 });
      expect(refused.calls).toEqual([]);
      expect(run).toMatchObject({
        status: "refused",
        planned: 3,
        completed: 0,
        successful: 0,
        failed: 0,
        findings_n: 0,
        tokens_est: 0,
        cached_input_tokens: 0,
      });
      expect(stats).toMatchObject({ refusal: { planned: 3, max: 2 } });
      expect(terminal).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: {
          refusal: { planned: 3, max: 2 },
          tokens_est: 0,
        },
      });
      const eligible = new GateRunner(true, 1);
      const eligibleResult = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: configFor(2),
        runner: eligible,
        context: ctx(),
        staticRunner: staticResolver(),
        state: fresh,
        runId: "gate-cache-eligible-refusal",
      });
      expect(eligibleResult).toMatchObject({ exitCode: 2, plannedRuns: 5 });
      expect(eligible.calls).toEqual(["gate"]);
      expect(fresh.getRun("gate-cache-eligible-refusal")).toMatchObject({
        status: "refused",
        planned: 5,
        completed: 1,
        successful: 1,
      });
      expect(fresh.listOutputEvents("gate-cache-eligible-refusal").at(-1)?.event).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: { refusal: { planned: 5, max: 2 } },
      });
    } finally {
      fresh.close();
    }
  } finally {
    shared.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("review failure retains successful gate accounting once", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const runner = new GateRunner(true, 1, undefined, usage, new Error("review failed"));
  try {
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: worktree,
      config: config("metered"),
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId: "gate-review-failure",
    }).catch(() => undefined);
    const run = state.getRun("gate-review-failure");
    const terminal = state.listOutputEvents("gate-review-failure").at(-1)?.event;
    expect(runner.calls).toEqual(["gate", "reviewer"]);
    expect(run).toMatchObject({
      status: "partial",
      completed: 2,
      successful: 1,
      failed: 1,
      tokens_input: 10,
      tokens_cache_read: 20,
      tokens_cache_write: 30,
      tokens_output: 40,
      tokens_reasoning: 50,
      tokens_est: 7,
      cached_input_tokens: 20,
    });
    expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
    expect(terminal).toMatchObject({
      type: "run.completed",
      stats: { tokens_est: 7, cached_input_tokens: 20 },
    });
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test.each(["local", "pr"] as const)(
  "malformed gate reply with complete usage makes %s terminal status partial",
  async (mode) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const gateUsage = { input: 11, cache_read: 12, cache_write: 13, output: 14, reasoning: 15, turns: 16 };
    const runner = new GateRunner(true, 0, "not json", gateUsage);
    const runId = `malformed-gate-usage-${mode}`;
    try {
      const result =
        mode === "local"
          ? await runLocalReview({
              mode: "branch",
              ref: "HEAD~1",
              repo: worktree,
              config: config("metered"),
              runner,
              context: ctx(),
              staticRunner: staticResolver(),
              state,
              runId,
            })
          : await runPrReview({
              number: 1,
              repo: worktree,
              dryRun: true,
              config: config("metered"),
              runner,
              provider: new FakeVcs(worktree),
              context: ctx(),
              staticRunner: staticResolver(),
              state,
              runId,
              preparedInput: await preparedPr(worktree),
            });
      const run = state.getRun(runId);
      const terminal = state.listOutputEvents(runId).at(-1)?.event;
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(runner.calls).toEqual(["gate", "reviewer"]);
      expect(run).toMatchObject({
        status: "partial",
        completed: 2,
        successful: 1,
        failed: 1,
        tokens_input: 22,
        tokens_cache_read: 24,
        tokens_cache_write: 26,
        tokens_output: 28,
        tokens_reasoning: 30,
      });
      expect(terminal).toMatchObject({
        type: "run.completed",
        status: "partial",
        exit_code: 2,
        stats: {
          task_counts: { completed: 2, successful: 1, failed: 1 },
          tokens_input: 22,
          tokens_cache_read: 24,
          tokens_cache_write: 26,
          tokens_output: 28,
          tokens_reasoning: 30,
        },
      });
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

const abortAfterGateCases: ReadonlyArray<[string, number, number]> = [
  ["full", 1, 2],
  ["skip", 0, 1],
];

test.each(abortAfterGateCases)(
  "abort after %s gate retains gate accounting without running review",
  async (treatment, findings, planned) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const runner = new GateRunner(true, findings);
    const runId = `abort-after-gate-${treatment}`;
    try {
      await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: config("metered"),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => {
          if (JSON.parse(line).type === "run.started") abort.abort();
        },
        signal: abort.signal,
        runId,
      }).catch(() => undefined);
      const run = state.getRun(runId);
      const terminal = state.listOutputEvents(runId).at(-1)?.event;
      expect(runner.calls).toEqual(["gate"]);
      expect(run).toMatchObject({
        status: "aborted",
        planned,
        completed: 1,
        successful: 1,
        failed: 0,
        tokens_input: 10,
        tokens_cache_read: 20,
        tokens_cache_write: 30,
        tokens_output: 40,
        tokens_reasoning: 50,
        tokens_est: 7,
        cached_input_tokens: 20,
      });
      expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
      expect(terminal).toMatchObject({
        type: "run.failed",
        status: "aborted",
        stats: {
          task_counts: { planned, completed: 1, successful: 1, failed: 0 },
          tokens_input: 10,
          tokens_cache_read: 20,
          tokens_cache_write: 30,
          tokens_output: 40,
          tokens_reasoning: 50,
          tokens_est: 7,
          cached_input_tokens: 20,
        },
      });
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

test("shadow gate abort at run start counts planned work once without gate usage", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const abort = new AbortController();
  const reviewConfig = config("metered");
  reviewConfig.review.gate = "shadow";
  const runner = new GateRunner(true, 1);
  const runId = "auto-gate-abort-at-start";
  try {
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: worktree,
      config: reviewConfig,
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      outputFormat: "stream-json",
      stdout: (line) => {
        if (JSON.parse(line).type === "run.started") abort.abort();
      },
      signal: abort.signal,
      runId,
    }).catch(() => undefined);
    const run = state.getRun(runId);
    const terminal = state.listOutputEvents(runId).at(-1)?.event;
    expect(runner.calls).toEqual([]);
    expect(run).toMatchObject({
      status: "aborted",
      planned: 2,
      completed: 0,
      successful: 0,
      failed: 0,
      tokens_input: 0,
      tokens_cache_read: 0,
      tokens_cache_write: 0,
      tokens_output: 0,
      tokens_reasoning: 0,
    });
    expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
    expect(terminal).toMatchObject({
      type: "run.failed",
      status: "aborted",
      stats: {
        task_counts: { planned: 2, completed: 0, successful: 0, failed: 0 },
      },
    });
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

const gateFallbackCases = [["shadow"], ["on"]] as const;

test.each(gateFallbackCases)(
  "%s gate persistence failure retains snapshotted counts and cost",
  async (gateMode) => {
    const worktree = await repo();
    const state = await StateDb.open(":memory:");
    const reviewConfig = config("metered");
    reviewConfig.review.gate = gateMode as typeof reviewConfig.review.gate;
    const runner = new GateRunner(true, 1);
    const replaceGateRunDecisions = state.replaceGateRunDecisions.bind(state);
    let postGatePersist = 0;
    state.replaceGateRunDecisions = (...args) => {
      if (runner.calls.includes("gate")) {
        postGatePersist++;
        throw new Error("persist gate failed");
      }
      return replaceGateRunDecisions(...args);
    };
    const runId = `gate-fallback-counts-${gateMode}`;
    try {
      const error = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo: worktree,
        config: reviewConfig,
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId,
      }).catch((error: unknown) => error);
      expect(error).toMatchObject({ message: "persist gate failed" });
      const run = state.getRun(runId);
      const events = state.listOutputEvents(runId).map(({ event }) => event);
      const terminal = events.at(-1);
      expect(postGatePersist).toBe(1);
      expect(runner.calls).toEqual(["gate"]);
      expect(run?.profile).toBe("standard");
      expect(run).toMatchObject({
        status: "failed",
        planned: 2,
        completed: 1,
        successful: 1,
        failed: 0,
        tokens_input: 10,
        tokens_cache_read: 20,
        tokens_cache_write: 30,
        tokens_output: 40,
        tokens_reasoning: 50,
        cost_usd: 0.00015,
        cost_complete: 1,
      });
      expect(events.map(({ type }) => type)).toContain("run.started");
      expect(events.map(({ type }) => type)).toContain("run.failed");
      expect(events.findIndex(({ type }) => type === "run.started")).toBeLessThan(
        events.findIndex(({ type }) => type === "run.failed"),
      );
      expect(terminal).toMatchObject({
        type: "run.failed",
        stats: {
          task_counts: { planned: 2, completed: 1, successful: 1, failed: 0 },
          tokens_input: 10,
          tokens_cache_read: 20,
          tokens_cache_write: 30,
          tokens_output: 40,
          tokens_reasoning: 50,
          cost_usd: 0.00015,
          cost_complete: true,
          unpriced_models: [],
        },
      });
      expect(run?.completed).toBe((run?.successful ?? 0) + (run?.failed ?? 0));
    } finally {
      state.close();
      await rm(worktree, { recursive: true, force: true });
    }
  },
);

test("local gate memo identity includes head blobs and bypasses unknown blobs", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const currentBlob = "a".repeat(40);
  const newBlob = "b".repeat(40);
  const prepared = { ...(await preparedPr(worktree)), mode: "branch" as const };
  const reviewConfig = config("metered");
  const run = async (runId: string, runner: GateRunner, preparedInput = prepared) =>
    runLocalReview({
      mode: "branch",
      repo: worktree,
      config: reviewConfig,
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId,
      preparedInput,
    });
  try {
    const first = new GateRunner(true, 0);
    await run("gate-memo-current", first, {
      ...prepared,
      head_blobs: new Map([["a.ts", currentBlob]]),
    });
    expect(first.calls).toEqual(["gate"]);
    expect(state.listGateRunDecisions("gate-memo-current")).toMatchObject([{ blob: currentBlob }]);

    const lookupGateVerdict = state.lookupGateVerdict.bind(state);
    let memoHits = 0;
    state.lookupGateVerdict = (...args) => {
      memoHits++;
      return lookupGateVerdict(...args);
    };
    const reused = new GateRunner(true, 0);
    await run("gate-memo-reused", reused, {
      ...prepared,
      head_blobs: new Map([["a.ts", currentBlob]]),
    });
    expect(memoHits).toBe(1);
    expect(reused.calls).toEqual([]);
    expect(state.listGateRunDecisions("gate-memo-reused")).toMatchObject([
      { blob: currentBlob, source: "memo" },
    ]);

    const changed = new GateRunner(true, 0);
    await run("gate-memo-new", changed, {
      ...prepared,
      head_blobs: new Map([["a.ts", newBlob]]),
    });
    expect(changed.calls).toEqual(["gate"]);
    expect(state.listGateRunDecisions("gate-memo-new")).toMatchObject([{ blob: newBlob, source: "model" }]);

    const countedLookupGateVerdict = state.lookupGateVerdict.bind(state);
    const upsertGateVerdict = state.upsertGateVerdict.bind(state);
    let memoReads = 0;
    let memoWrites = 0;
    state.lookupGateVerdict = (...args) => {
      memoReads++;
      return countedLookupGateVerdict(...args);
    };
    state.upsertGateVerdict = (...args) => {
      memoWrites++;
      return upsertGateVerdict(...args);
    };
    const nullInput = { ...prepared, head_blobs: null };
    const { head_blobs: _ignoredHeadBlobs, ...withoutHeadBlobs } = prepared;
    const nullFirst = new GateRunner(true, 0);
    const nullSecond = new GateRunner(true, 0);
    const absent = new GateRunner(true, 0);
    await run("gate-memo-null-first", nullFirst, nullInput);
    await run("gate-memo-null-second", nullSecond, nullInput);
    await run("gate-memo-absent", absent, withoutHeadBlobs);
    expect(nullFirst.calls).toEqual(["gate"]);
    expect(nullSecond.calls).toEqual(["gate"]);
    expect(absent.calls).toEqual(["gate"]);
    expect(memoReads).toBe(0);
    expect(memoWrites).toBe(0);
    expect(state.listGateRunDecisions("gate-memo-null-second")).toMatchObject([{ blob: null }]);
    expect(state.listGateRunDecisions("gate-memo-absent")).toMatchObject([{ blob: null }]);
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

test("PR no-cache pre-gate refusal returns cumulative planned runs", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const reviewConfig = config("metered", 4);
  reviewConfig.review.samples = { correctness: 2 };
  const runner = new GateRunner(true, 0);
  try {
    const result = await runPrReview({
      number: 1,
      repo: worktree,
      dryRun: true,
      noCache: true,
      config: reviewConfig,
      runner,
      provider: new FakeVcs(worktree),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      runId: "pr-no-cache-pre-gate-refusal",
      preparedInput: await preparedPr(worktree),
    });
    expect(runner.calls).toEqual([]);
    expect(result).toMatchObject({ exitCode: 2, plannedRuns: 5 });
    expect(state.getRun("pr-no-cache-pre-gate-refusal")).toMatchObject({ status: "refused", planned: 5 });
    expect(state.listOutputEvents("pr-no-cache-pre-gate-refusal").at(-1)?.event).toMatchObject({
      type: "run.completed",
      exit_code: 2,
      stats: { refusal: { planned: 5, max: 4 } },
    });
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});
for (const mode of ["local", "pr"] as const) {
  for (const stage of ["gate", "documentation", "walkthrough", "verifier", "verifier-repair"] as const) {
    for (const code of ["auth", "exhausted", "quota_uncertain", "policy"] as const) {
      test([mode, "persists aggregate accounting after fatal", stage, code].join(" "), async () => {
        const worktree = await repo();
        const statePath = join(worktree, ".revu", "fatal-state.sqlite");
        const state = await StateDb.open(statePath);
        const runId = ["fatal", mode, stage, code].join("-");
        const baseRunner = new GateRunner(true, 1);
        const calls: string[] = [];
        let repairSeen = false;
        const stopped = new RunFailure(
          "subscription stopped",
          {
            usage,
            steps: 1,
            usageComplete: false,
          },
          undefined,
          code satisfies FatalRunCode,
        );
        const runner: Runner = {
          name: "fatal-accounting",
          check: () => baseRunner.check(),
          signature: (model, agent) => baseRunner.signature(model, agent),
          run: async (options) => {
            const current =
              options.agent === "gate"
                ? "gate"
                : options.prompt.includes("# Documentation inventory")
                  ? "documentation"
                  : options.maxTurns === 6
                    ? "walkthrough"
                    : options.agent === "verifier" && stage === "verifier-repair"
                      ? "verifier-repair"
                      : options.agent;
            calls.push(current);
            if (current === "verifier-repair" && !repairSeen) {
              repairSeen = true;
              return { ...(await baseRunner.run(options)), text: "invalid" };
            }
            if (current === stage) throw stopped;
            return baseRunner.run(options);
          },
        };
        const conf = config("metered", 20);
        conf.models.verifier = "metered";
        conf.review.walkthrough = stage === "walkthrough";
        const provider = new FakeVcs(worktree);
        let posted = false;
        provider.postReview = async () => {
          posted = true;
          throw new Error("must not post");
        };
        try {
          let caught: unknown;
          const options = {
            repo: worktree,
            config: conf,
            runner,
            context: ctx(),
            staticRunner: staticResolver(),
            state,
            runId,
          };
          try {
            if (mode === "local") await runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" });
            else
              await runPrReview({
                ...options,
                number: 1,
                provider,
                preparedInput: await preparedPr(worktree),
              });
          } catch (error) {
            caught = error;
          }
          expect(fatalRunCode(caught)).toBe(code);
          expect(calls.at(-1)).toBe(stage);
          expect(posted).toBe(false);
          if (mode === "pr") expect(state.getPrState("owner/name", 1)?.last_reviewed_sha ?? null).toBeNull();
          const count = calls.length;
          const completedTasks = count - (stage === "verifier-repair" ? 1 : 0);
          const accounting = {
            tokens_input: usage.input * count,
            tokens_cache_read: usage.cache_read * count,
            tokens_cache_write: usage.cache_write * count,
            tokens_output: usage.output * count,
            tokens_reasoning: usage.reasoning * count,
            cost_complete: 0,
          };
          expect(state.getRun(runId)).toMatchObject({
            status: "failed",
            completed: completedTasks,
            failed: 1,
            ...accounting,
          });
          expect(state.listOutputEvents(runId).at(-1)?.event).toMatchObject({
            type: "run.failed",
            stats: { ...accounting, cost_complete: false },
          });
          expect(state.listOutputEvents(runId).some(({ event }) => event.type === "run.completed")).toBe(
            false,
          );
          const reopened = await StateDb.open(statePath);
          try {
            expect(reopened.getRun(runId)).toMatchObject({
              status: "failed",
              completed: completedTasks,
              failed: 1,
              ...accounting,
            });
            expect(reopened.listOutputEvents(runId).at(-1)?.event).toMatchObject({
              type: "run.failed",
              stats: { ...accounting, cost_complete: false },
            });
          } finally {
            reopened.close();
          }
        } finally {
          state.close();
          await rm(worktree, { recursive: true, force: true });
        }
      });
    }
  }
}

for (const mode of ["local", "pr"] as const) {
  for (const outcome of ["success", "review failure", "gate off"] as const) {
    test(`${mode} gate telemetry: ${outcome}`, async () => {
      const worktree = await repo();
      const state = await StateDb.open(":memory:");
      const conf = config("metered", 20);
      if (outcome === "gate off") conf.review.gate = "off";
      const reviewerError =
        outcome === "review failure"
          ? new RunFailure("review failed", { usage, steps: 1, usageComplete: false }, undefined, "auth")
          : undefined;
      const runner = new GateRunner(
        true,
        reviewerError ? 1 : 0,
        '[{"path":"a.ts","treatment":"light","reason":"test"}]',
        usage,
        reviewerError,
      );
      const runId = `gate-terminal-${mode}-${outcome}`;
      try {
        const options = {
          repo: worktree,
          config: conf,
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          runId,
        };
        let caught: unknown;
        try {
          if (mode === "local") await runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" });
          else
            await runPrReview({
              ...options,
              number: 1,
              dryRun: true,
              provider: new FakeVcs(worktree),
              preparedInput: await preparedPr(worktree),
            });
        } catch (error) {
          caught = error;
        }
        if (reviewerError) expect(fatalRunCode(caught)).toBe("auth");
        else expect(caught).toBeUndefined();
        const terminal = state.listOutputEvents(runId).at(-1)?.event;
        expect(terminal?.type).toBe(reviewerError ? "run.failed" : "run.completed");
        if (terminal?.type !== "run.failed" && terminal?.type !== "run.completed")
          throw new Error("missing terminal");
        expect(runner.calls.filter((agent) => agent === "gate")).toHaveLength(outcome === "gate off" ? 0 : 1);
        expect(terminal.stats.attempts).toBe(runner.calls.length);
        expect(terminal.stats.steps).toBe(runner.calls.length);
      } finally {
        state.close();
        await rm(worktree, { recursive: true, force: true });
      }
    });
  }
}
test("PR fatal second gate batch retains both attempts and turns", async () => {
  const worktree = await repo();
  const state = await StateDb.open(":memory:");
  const baseRunner = new GateRunner();
  let batches = 0;
  const runner: Runner = {
    name: "partial-gate",
    check: () => baseRunner.check(),
    signature: (model, agent) => baseRunner.signature(model, agent),
    run: async (options) => {
      expect(options.agent).toBe("gate");
      batches++;
      if (batches === 2)
        throw new RunFailure("gate failed", { usage, steps: 1, usageComplete: false }, undefined, "auth");
      const files = JSON.parse(options.prompt.split("\n\n").at(-1) ?? "[]") as { path: string }[];
      return {
        text: JSON.stringify(files.map(({ path }) => ({ path, treatment: "light", reason: "test" }))),
        steps: 1,
        tokens_est: 1,
        usage,
        usageComplete: true,
      };
    },
  };
  const runId = "partial-gate-batches";
  try {
    const input = await preparedPr(worktree);
    const original = input.hunks[0];
    if (!original) throw new Error("missing hunk");
    input.changed_files = Array.from({ length: 41 }, (_, index) => `file${index}.ts`);
    input.hunks = input.changed_files.map((file) => ({ ...original, file }));
    input.head_blobs = new Map(
      input.changed_files.map((file) => [file, input.head_blobs?.get("a.ts") ?? ""]),
    );
    let caught: unknown;
    try {
      await runPrReview({
        number: 1,
        repo: worktree,
        dryRun: true,
        config: config("metered", 100),
        runner,
        provider: new FakeVcs(worktree),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId,
        preparedInput: input,
      });
    } catch (error) {
      caught = error;
    }
    expect(fatalRunCode(caught)).toBe("auth");
    expect(batches).toBe(2);
    expect(state.listOutputEvents(runId).at(-1)?.event).toMatchObject({
      type: "run.failed",
      stats: { attempts: 2, steps: 2, cost_complete: false, task_counts: { completed: 2, failed: 1 } },
    });
  } finally {
    state.close();
    await rm(worktree, { recursive: true, force: true });
  }
});

for (const mode of ["pr", "local"] as const) {
  for (const scenario of [
    "auth",
    "policy",
    "quota_uncertain",
    "exhausted",
    "network",
    "auth then policy",
  ] as const) {
    test(`${mode} review diagnostics ${scenario}`, async () => {
      const code = scenario === "auth then policy" ? "auth" : scenario;
      const worktree = await repo();
      const state = await StateDb.open(join(worktree, "diagnostics.sqlite"));
      const runId = `review-${mode}-${code}`;
      const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
      const conf = config("metered", 20);
      conf.review.gate = "off";
      conf.review.chunk_max_files = 1;
      conf.review_explicit_overrides.push("chunk_max_files");
      for (const file of ["b.ts", "c.ts"])
        await Bun.write(join(worktree, file), "export const changed = 1;\n");
      await git(worktree, ["add", "b.ts", "c.ts"]);
      await git(worktree, ["commit", "-m", "siblings"]);
      let calls = 0;
      let started!: () => void;
      const allStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const secret = "sk-secret-token-12345678901234567890";
      const base = new GateRunner();
      const runner: Runner = {
        name: "review-diagnostics",
        check: () => base.check(),
        signature: (model, agent) => base.signature(model, agent),
        run: async (options) => {
          const index = calls++;
          if (calls === 3) started();
          await allStarted;
          if (index === 0)
            throw new RunFailure(
              secret,
              { usage, steps: 1 },
              new CodexTransportError(
                code === "policy" ? "protocol" : code,
                undefined,
                undefined,
                undefined,
                undefined,
                code === "policy" ? "sse-framing" : undefined,
              ),
              code === "network" ? undefined : code,
            );
          if (code !== "network") {
            await new Promise<void>((resolve) => {
              if (options.signal?.aborted) resolve();
              else options.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            // Both tasks started before auth failed; release the second fatal only after cancellation.
            if (scenario === "auth then policy" && index === 1)
              throw new RunFailure(
                "direct runner aborted",
                { usage, steps: 1 },
                new CodexTransportError(
                  "protocol",
                  undefined,
                  undefined,
                  undefined,
                  undefined,
                  "sse-framing",
                ),
                "policy",
              );
            throw new RunFailure("review cancelled after sibling terminal failure", { usage, steps: 1 });
          }
          expect(options.signal?.aborted).not.toBe(true);
          return base.run(options);
        },
      };
      const lines: string[] = [];
      try {
        const prepared = await preparedPr(worktree);
        const original = prepared.hunks[0];
        if (!original) throw new Error("missing hunk");
        prepared.changed_files = ["a.ts", "b.ts", "c.ts"];
        prepared.hunks = prepared.changed_files.map((file) => ({ ...original, file }));
        let caught: unknown;
        try {
          const options = {
            repo: worktree,
            config: conf,
            runner,
            context: ctx(),
            staticRunner: staticResolver(),
            state,
            runId,
            outputFormat: "stream-json" as const,
            stdout: (line: string) => lines.push(line),
          };
          if (mode === "pr")
            await runPrReview({
              ...options,
              number: 1,
              dryRun: true,
              provider: new FakeVcs(worktree),
              preparedInput: prepared,
            });
          else await runLocalReview({ ...options, mode: "branch", ref: "HEAD~2" });
        } catch (error) {
          caught = error;
        }
        expect(fatalRunCode(caught)).toBe(code === "network" ? undefined : code);
        const expectedMessage =
          code === "auth"
            ? "ChatGPT login expired; run `revu auth login openai-codex`"
            : `review stopped (${code === "policy" ? "policy, protocol, sse-framing" : code})`;
        if (code !== "network") expect((caught as Error).message).toBe(expectedMessage);
        const events = state.listOutputEvents(runId).map(({ event }) => event);
        for (const event of events) validateOutputEvent(event);
        const tasks = events.filter((event) => event.type === "task.completed");
        expect(tasks).toHaveLength(3);
        const task = tasks.find((event) => event.type === "task.completed" && event.failure);
        expect(task).toBeDefined();
        if (task?.type !== "task.completed") throw new Error("missing failed review task");
        const diagnosis = {
          stage: "review" as const,
          task_id: task.task_id as string,
          model: "metered",
          reason_code: "runner_error" as const,
          transport_code: code === "policy" ? ("protocol" as const) : code,
          ...(code === "network" ? {} : { fatal_code: code }),
          ...(code === "policy" ? { protocol_origin: "sse-framing" as const } : {}),
        };
        expect(task.failure).toEqual(diagnosis);
        expect(task.usage).toEqual(usage);
        if (code !== "network") {
          const siblings = tasks.filter((event) => event.task_id !== task.task_id);
          for (const sibling of siblings) {
            if (scenario === "auth then policy" && sibling.failure) {
              expect(sibling.failed).toBe(true);
              expect(sibling.provenance?.attempts?.at(-1)?.outcome).toBe("error");
              expect(sibling.failure).toMatchObject({
                fatal_code: "policy",
                transport_code: "protocol",
                protocol_origin: "sse-framing",
              });
              continue;
            }
            expect(sibling.failure).toBeUndefined();
            expect(sibling.provenance?.attempts?.at(-1)?.outcome).toBe("cancelled");
          }
        }
        expect(task.failed).toBe(true);
        expect(() =>
          validateOutputEvent({
            ...task,
            failure: { ...task.failure, ...diagnosis, stage: "documentation" },
          }),
        ).not.toThrow();
        expect(tasks.filter((event) => event.type === "task.completed" && event.failure)).toHaveLength(
          scenario === "auth then policy" ? 2 : 1,
        );
        if (code !== "network")
          expect(events.at(-1)).toMatchObject({
            type: "run.failed",
            error: expectedMessage,
            failure: diagnosis,
          });
        else expect(events.at(-1)?.type).not.toBe("run.failed");
        expect(JSON.stringify(events)).not.toContain(secret);
        expect(lines.join("\n")).not.toContain(secret);
        for (const invalid of [
          { body: secret },
          { fatal_code: secret },
          { transport_code: secret },
          { transport_code: undefined, http_status: 401 },
          { task_id: "bad" },
          { task_id: `gate:${"a".repeat(64)}` },
        ]) {
          expect(() =>
            validateOutputEvent({ ...task, failure: { ...task.failure, ...invalid } } as OutputEvent),
          ).toThrow();
        }
      } finally {
        state.close();
        await rm(worktree, { recursive: true, force: true });
      }
    });
  }
}

const diagnosticSentinel = "SECRET account-id /private/auth.json STACK Authorization BODY";
for (const mode of ["pr", "pr-shadow", "on", "shadow"] as const) {
  for (const code of ["auth", "exhausted", "quota_uncertain", "policy"] as const) {
    for (const measured of [false, true]) {
      test(`gate diagnostics survive ${mode} ${code} measured=${measured}`, async () => {
        const worktree = await repo();
        const statePath = join(worktree, ".revu", "diagnostics.sqlite");
        let state = await StateDb.open(statePath);
        const runId = `diagnostic-${mode}-${code}-${measured}`;
        const conf = config("metered", 20);
        conf.review.gate = mode === "pr" ? "on" : mode === "pr-shadow" ? "shadow" : mode;
        const runUsage = measured
          ? usage
          : { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
        const transport = new CodexTransportError(
          code === "policy" ? "protocol" : code,
          undefined,
          code === "auth" ? 401 : 429,
          undefined,
          undefined,
          code === "policy" ? "sse-framing" : undefined,
        );
        transport.message = diagnosticSentinel;
        transport.stack = diagnosticSentinel;
        Object.assign(transport, {
          headers: diagnosticSentinel,
          body: diagnosticSentinel,
          account: diagnosticSentinel,
        });
        const failure = new RunFailure(
          diagnosticSentinel,
          { usage: runUsage, steps: runUsage.turns, usageComplete: false },
          transport,
          code,
        );
        const baseRunner = new GateRunner();
        const calls: string[] = [];
        const runner: Runner = {
          name: "diagnostics",
          check: () => baseRunner.check(),
          signature: (model, agent) => baseRunner.signature(model, agent),
          run: async (options) => {
            calls.push(options.agent);
            throw failure;
          },
        };
        let posted = false;
        const provider = new FakeVcs(worktree);
        provider.postReview = async () => {
          posted = true;
          throw new Error("must not post");
        };
        const lines: string[] = [];
        try {
          let caught: unknown;
          const options = {
            repo: worktree,
            config: conf,
            runner,
            context: ctx(),
            staticRunner: staticResolver(),
            state,
            runId,
            outputFormat: "stream-json" as const,
            stdout: (line: string) => lines.push(line),
          };
          try {
            if (mode === "pr" || mode === "pr-shadow")
              await runPrReview({
                ...options,
                number: 1,
                provider,
                preparedInput: await preparedPr(worktree),
              });
            else await runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" });
          } catch (error) {
            caught = error;
          }
          expect(fatalRunCode(caught)).toBe(code);
          expect(calls).toEqual(["gate"]);
          expect(posted).toBe(false);
          expect(state.getPrState("owner/name", 1)?.last_reviewed_sha ?? null).toBeNull();
          state.close();
          state = await StateDb.open(statePath);
          const events = state.listOutputEvents(runId).map(({ event }) => event);
          for (const event of events) validateOutputEvent(event);
          const tasks = events.filter((event) => event.type === "task.completed");
          expect(tasks).toHaveLength(1);
          const task = tasks[0];
          expect(task).toMatchObject({
            failed: true,
            classification: "gate",
            model: "metered",
            usage: runUsage,
            completed: 1,
            total: 1,
            cost_complete: false,
          });
          if (task?.type !== "task.completed") throw new Error("missing gate task");
          expect(task.task_id).toMatch(/^gate:[0-9a-f]{64}$/);
          const diagnosis = {
            stage: "gate" as const,
            model: "metered",
            reason_code: "runner_error" as const,
            task_id: task.task_id as string,
            fatal_code: code,
            transport_code: transport.code,
            ...(code === "policy" ? { protocol_origin: "sse-framing" as const } : {}),
            http_status: code === "auth" ? 401 : 429,
          };
          expect(task.failure).toEqual(diagnosis);
          for (const protocol_origin of CODEX_PROTOCOL_ORIGINS) {
            expect(() =>
              validateOutputEvent({
                ...task,
                failure: { ...diagnosis, transport_code: "protocol", protocol_origin },
              }),
            ).not.toThrow();
            expect(() =>
              validateOutputEvent({
                ...task,
                failure: { ...diagnosis, transport_code: "auth", protocol_origin },
              }),
            ).toThrow("invalid gate failure");
          }
          expect(() =>
            validateOutputEvent({
              ...task,
              failure: {
                ...diagnosis,
                transport_code: "protocol",
                protocol_origin: "sse-event-type",
                protocol_event: "other",
              },
            }),
          ).not.toThrow();
          for (const invalid of [
            { protocol_event: "SECRET" },
            { protocol_event: "other", protocol_origin: "sse-framing" },
            { protocol_event: "other", protocol_origin: undefined },
            { fatal_code: "SECRET" },
            { transport_code: "SECRET" },
            { protocol_origin: "SECRET provider-origin /private/account" },
            { protocol_origin: "sse-framing", transport_code: "auth" },
            { http_status: Number.POSITIVE_INFINITY },
            { http_status: 401.5 },
            { http_status: 600 },
            { body: "SECRET" },
          ])
            expect(() =>
              validateOutputEvent({ ...task, failure: { ...diagnosis, ...invalid } } as OutputEvent),
            ).toThrow("invalid gate failure");
          expect(() => validateOutputEvent({ ...task, failed: false })).toThrow("inconsistent gate failure");
          const terminal = events.at(-1);
          expect(terminal).toMatchObject({
            type: "run.failed",
            failure: diagnosis,
            stats: {
              attempts: 1,
              steps: runUsage.turns,
              cost_complete: false,
              task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
            },
          });
          expect(events.filter((event) => event.type === "task.failed")).toHaveLength(0);
          expect(events.filter((event) => event.type === "run.failed")).toHaveLength(1);
          expect(events.some((event) => event.type === "run.completed")).toBe(false);
          expect(task.stage_attempts).toEqual([
            { stage: "gate", model: "metered", usage: runUsage, usage_complete: false },
          ]);
          expect(task.cost_usd).toBe(measured ? 0.00015 : 0);
          expect(state.getRun(runId)).toMatchObject({
            completed: 1,
            successful: 0,
            failed: 1,
            cost_usd: task.cost_usd,
            tokens_input: runUsage.input,
            tokens_cache_read: runUsage.cache_read,
            tokens_output: runUsage.output,
          });
          if (terminal?.type !== "run.failed") throw new Error("missing failure");
          expect(terminal.stats.stage_attempts).toEqual(task.stage_attempts);
          const { failure: _terminalFailure, ...legacyTerminal } = terminal;
          validateOutputEvent(legacyTerminal);
          const tui = events.reduce(reduceEvent, initialTuiState());
          expect(tui.tasks).toHaveLength(1);
          expect(tui.verifier.completed).toBe(0);
          expect(computeTotals(tui).tokens).toBe(measured ? 150 : 0);
          const rendered = progressLines(tui, 100)
            .map((line) => line.text)
            .join("\n");
          expect(rendered).toContain("status: failed: gate stopped");
          expect(rendered).toContain(code);
          const serialized = JSON.stringify({ events, lines, rendered });
          for (const sentinel of [
            "SECRET",
            "account-id",
            "/private/auth.json",
            "STACK",
            "Authorization",
            "BODY",
          ])
            expect(serialized).not.toContain(sentinel);
          const { failed: _failed, failure: _failure, task_id: _id, ...legacy } = task;
          validateOutputEvent(legacy);
          expect(reduceEvent(initialTuiState(), legacy).tasks).toHaveLength(1);
        } finally {
          state.close();
          await rm(worktree, { recursive: true, force: true });
        }
      });
    }
  }
}
