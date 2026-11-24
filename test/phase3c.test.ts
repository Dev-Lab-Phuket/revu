import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseGolden, scoreGolden } from "../src/bench/index.ts";
import { runLocalReview } from "../src/cli/local.ts";
import { planText, plannedPollTip, runPrReview } from "../src/cli/pr.ts";
import { completeRun } from "../src/cli/run-completion.ts";
import { runRunsInspectCommand } from "../src/cli/runs-inspect.ts";
import { ConfigSchema, defaultConfigDir } from "../src/config.ts";
import type { ContextProvider } from "../src/context/provider.ts";
import { aggregateRunCosts, calculateCost } from "../src/cost.ts";
import { selectCostGuard } from "../src/cost-guard.ts";
import { chunkReviewInput, reconstructRecordedChunk } from "../src/input/chunk.ts";
import type { PreparedPrInput } from "../src/input/pr.ts";
import { classifyFile } from "../src/input/selection.ts";
import { type OutputEvent, validateOutputEvent } from "../src/output/protocol.ts";
import { CodexTransportError, codexUsage } from "../src/runner/codex-raw-response.ts";
import {
  RunFailure,
  type RunOptions,
  type RunResult,
  type RunTelemetry,
  type Runner,
} from "../src/runner/runner.ts";
import { runDocumentationInventory } from "../src/stages/documentation.ts";
import { prefixCacheMeasurement } from "../src/stages/review.ts";
import type { StaticResult, StaticRunner, StaticToolConfig } from "../src/stages/static.ts";
import { StateDb } from "../src/state/db.ts";
import type { Finding, ReviewInput, ReviewerInstanceStats, RiskReport } from "../src/types.ts";
import type { PrInfo, PrRef, ReviewPostOptions, ReviewThread, VcsProvider } from "../src/vcs/provider.ts";

async function runIsolatedLocalReview(opts: Parameters<typeof runLocalReview>[0]) {
  const state = opts.state ?? (await StateDb.open(":memory:"));
  try {
    return await runLocalReview({ ...opts, state });
  } finally {
    if (!opts.state) state.close();
  }
}

for (const outputFormat of ["text", "json", "stream-json", "no-callbacks", "stdout-only"] as const) {
  for (const [finalizationFailure, diagnosticThrows] of [
    ["abortRun", false],
    ["getRun", false],
    ["abortRun", true],
    ["getRun", true],
  ] as const) {
    const name = `PR cleanup: ${finalizationFailure}/${outputFormat}/${diagnosticThrows}`;
    test(name, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const getRun = state.getRun.bind(state);
      const close = state.close.bind(state);
      const listeners = {
        SIGINT: process.listeners("SIGINT"),
        SIGTERM: process.listeners("SIGTERM"),
      };
      const stderr: string[] = [];
      const stdout: string[] = [];
      const diagnostic = (line: string) => {
        stderr.push(line);
        if (diagnosticThrows && line.startsWith("Run finalization failed:"))
          throw new Error("diagnostic boom");
      };
      const consoleError = spyOn(console, "error").mockImplementation(diagnostic);
      let cleanupCalls = 0;
      let closeCalls = 0;
      const finishRun = state.finishRun.bind(state);
      let failurePersisted = false;
      state.finishRun = (id, input) => {
        finishRun(id, input);
        failurePersisted = true;
      };
      state.getRun = (id) => {
        // Reads during catch-path persistence succeed; only the finally guard fails.
        if (finalizationFailure === "getRun" && failurePersisted) throw new Error("get boom");
        const real = getRun(id);
        return real ? { ...real, status: "running" } : real;
      };
      state.abortRun = () => {
        throw new Error("abort boom");
      };
      state.close = () => {
        closeCalls++;
        close();
      };
      const openState = diagnosticThrows ? spyOn(StateDb, "open").mockResolvedValue(state) : undefined;
      const runner = new FakeRunner([]);
      runner.signature = async () => {
        throw new Error("primary failure");
      };
      try {
        await expect(
          runPrReview({
            repo,
            number: 1,
            dryRun: true,
            ...(diagnosticThrows ? {} : { state }),
            runner,
            provider: new FakeVcs(repo),
            context: ctx(),
            staticRunner: staticResolver(),
            preparedInput: await preparedPr(repo, {
              cleanup: async () => {
                cleanupCalls++;
              },
            }),
            config: ConfigSchema.parse({ hindsight: { enabled: false } }),
            ...(outputFormat === "no-callbacks"
              ? {}
              : {
                  outputFormat: outputFormat === "stdout-only" ? "text" : outputFormat,
                  stdout: outputFormat === "stdout-only" ? diagnostic : (line: string) => stdout.push(line),
                  ...(outputFormat === "stdout-only" ? {} : { stderr: diagnostic }),
                }),
          }),
        ).rejects.toThrow("primary failure");
        expect(cleanupCalls).toBe(1);
        expect(closeCalls).toBe(diagnosticThrows ? 1 : 0); // Injected state remains caller-owned.
        expect(stderr).toContain(
          `Run finalization failed: ${finalizationFailure === "abortRun" ? "abort boom" : "get boom"}`,
        );
        for (const signal of ["SIGINT", "SIGTERM"] as const)
          expect(process.listenerCount(signal)).toBe(listeners[signal].length);
        if (outputFormat === "stream-json") {
          expect(stdout.length).toBeGreaterThan(0);
          for (const line of stdout) expect(() => validateOutputEvent(JSON.parse(line))).not.toThrow();
        }
      } finally {
        openState?.mockRestore();
        consoleError.mockRestore();
        // Keep a failing regression from leaking listeners into other tests.
        for (const signal of ["SIGINT", "SIGTERM"] as const)
          for (const listener of process.listeners(signal))
            if (!listeners[signal].includes(listener)) process.removeListener(signal, listener);
        close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}

test("PR model admission callback runs once before execution and fails with zero accounting", async () => {
  for (const [reject, gate] of [
    [false, "off"],
    [true, "off"],
    [true, "on"],
  ] as const) {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner([]);
    let admitted = 0;
    try {
      const input = await preparedPr(repo);
      const run = () =>
        runPrReview({
          repo,
          number: 1,
          dryRun: true,
          state,
          runner,
          config: ConfigSchema.parse({ hindsight: { enabled: false }, review: { gate } }),
          context: ctx(),
          provider: new FakeVcs(repo),
          staticRunner: staticResolver(),
          preparedInput: input,
          noCache: true,
          runId: "admission",
          onModelExecution: (head) => {
            expect(head).toBe(input.head_sha);
            expect(runner.calls).toEqual([]);
            admitted++;
            if (reject) throw new Error("already attempted");
          },
        });
      if (reject) {
        await expect(run()).rejects.toThrow();
        expect(runner.calls).toEqual([]);
        expect(state.getRun("admission")).toMatchObject({
          status: "failed",
          cost_usd: 0,
          cost_complete: 1,
          tokens_input: 0,
        });
      } else {
        await run();
        expect(runner.calls.length).toBeGreaterThan(0);
      }
      expect(admitted).toBe(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }
});

for (const kind of ["dependency", "whitespace", "no-reviewer"] as const) {
  test(`model-free ${kind} PR failed summary remains unclaimed and retryable`, async () => {
    const repo = kind === "dependency" ? await repoWithDependencyChange() : await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner([]);
    try {
      if (kind === "whitespace") {
        await git(repo, ["reset", "--hard", "HEAD~1"]);
        const file = join(repo, "a.ts");
        await Bun.write(file, "one   \n");
        await git(repo, ["commit", "-am", "whitespace"]);
      }
      const provider = new FakeVcs(repo);
      let posts = 0;
      provider.postReview = async () => {
        posts++;
        throw new Error("deterministic summary delivery failed");
      };
      for (let tick = 0; tick < 2; tick++) {
        await expect(
          runPrReview({
            repo,
            number: 1,
            post: true,
            state,
            runner,
            provider,
            config: ConfigSchema.parse({
              hindsight: { enabled: false },
              repos: [{ path: repo, post: true }],
              ...(kind === "no-reviewer"
                ? {
                    profiles: { empty: { reviewers: ["guidelines"] } },
                    review: { profile: "empty", agents_md_rules: false, escalate_on_risk: false },
                  }
                : {}),
            }),
            context: ctx("none"),
            staticRunner: staticResolver(),
            noCache: true,
            ...(kind === "no-reviewer" ? { preparedInput: await preparedPr(repo) } : {}),
            onModelExecution: (head) => {
              state.claimReviewAttempt({ repo: "owner/name", number: 1, head_sha: head, exclusive: true });
            },
          }),
        ).rejects.toThrow("deterministic summary delivery failed");
        expect(state.getPrState("owner/name", 1)?.last_attempted_sha ?? null).toBeNull();
      }
      expect(posts).toBe(2);
      expect(runner.calls).toEqual([]);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  });
}

for (const mode of ["pr", "local"] as const) {
  for (const gate of ["off", "on", "shadow"] as const) {
    for (const reason of ["size", "cost", "error"] as const) {
      test(`${mode} proven no-model ${gate} ${reason} accounting`, async () => {
        const repo = await repoWithChange();
        const state = await StateDb.open(":memory:");
        const runner = new FakeRunner([]);
        const lines: string[] = [];
        let admissionCalls = 0;
        try {
          const config = ConfigSchema.parse({
            hindsight: { enabled: false },
            review: {
              gate,
              max_planned_runs: reason === "size" ? 1 : 40,
              ...(reason === "cost" ? { max_cost_usd: 0 } : {}),
            },
          });
          const context = ctx();
          // Deterministic planning estimate; run production admission and persistence.
          if (reason === "cost") state.estimatedReviewCost = () => 1;
          const provider = new FakeVcs(repo);
          if (reason === "error")
            provider.prInfo = async () => {
              throw new Error("pre-model input failure");
            };
          const common = {
            repo,
            state,
            runner,
            config,
            context,
            staticRunner: staticResolver(),
            noCache: true,
            runId: "proven-zero",
            outputFormat: "stream-json" as const,
            stdout: (line: string) => lines.push(line),
          };
          const run = () =>
            mode === "pr"
              ? runPrReview({
                  ...common,
                  number: 1,
                  dryRun: true,
                  provider,
                  onModelExecution: () => {
                    admissionCalls++;
                  },
                })
              : runLocalReview({
                  ...common,
                  mode: "branch",
                  ref: reason === "error" ? "missing-ref" : "HEAD~1",
                });
          if (reason === "error") await expect(run()).rejects.toThrow();
          else {
            const result = await run();
            expect(result.exitCode).toBe(2);
            if (mode === "pr") expect(result).toMatchObject({ refusalReason: reason });
          }
          expect(runner.calls).toEqual([]);
          expect(admissionCalls).toBe(0);
          const saved = state.getRun("proven-zero");
          expect(saved).toMatchObject({
            status: reason === "error" ? "failed" : "refused",
            cost_usd: 0,
            cost_complete: 1,
            tokens_input: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
            tokens_output: 0,
            tokens_reasoning: 0,
            completed: 0,
            successful: 0,
            failed: 0,
          });
          if (reason !== "error") expect(saved?.skipped).toMatchObject({ refusal: { reason } });
          const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
          for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
          const terminal = events.filter(
            (event) => event.type === "run.completed" || event.type === "run.failed",
          );
          expect(terminal).toHaveLength(1);
          expect(terminal[0]).toMatchObject({
            type: reason === "error" ? "run.failed" : "run.completed",
            ...(reason === "error" ? {} : { exit_code: 2 }),
            stats: { cost_usd: 0, cost_complete: true },
          });
          expect(state.dailyRunCostAccounting({ repo: "owner/name" })).toEqual({
            cost_usd: 0,
            cost_complete: true,
          });
        } finally {
          state.close();
          await rm(repo, { recursive: true, force: true });
        }
      }, 15_000);
    }
  }
}

for (const gate of ["on", "shadow"] as const) {
  for (const control of ["above", "failed-gate", "equality", "no-history", "no-cap"] as const) {
    test(`LOCAL integration gate continuation ${gate} ${control}`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const usage = (input: number) => ({
        input,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
        turns: 1,
      });
      const lines: string[] = [];
      const cost = control === "equality" ? 0.8 : 0.9;
      const fake = new FakeRunner([
        {
          text:
            control === "failed-gate"
              ? "invalid gate response"
              : '[{"path":"a.ts","treatment":"full","reason":"review"}]',
          usage: usage(cost * 1_000_000),
          usageComplete: true,
          tokens_est: 2,
          steps: 1,
        },
        { text: "[]", usage: usage(0), usageComplete: true, tokens_est: 2, steps: 1 },
      ]);
      try {
        if (control !== "no-history") {
          state.startRun({
            id: "measured-history",
            repo: "owner/name",
            mode: "branch",
            instances: [
              {
                reviewer: "correctness",
                model: "priced",
                chunk: 1,
                sample: 1,
                tokens_est: 0,
                usage: usage(200_000),
                usage_complete: true,
              },
            ],
          });
          state.finishRun("measured-history", { cost_usd: 0.2, cost_complete: true });
          expect(
            state.estimatedReviewCost({
              repo: "owner/name",
              prices: { priced: { input: 1, output: 1 } },
              reviewers: [{ reviewer: "correctness", model: "priced", instances: 1 }],
            }),
          ).toBe(0.2);
        }
        const result = await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          state,
          runner: fake,
          runId: "gate-continuation",
          outputFormat: "stream-json",
          stdout: (line) => lines.push(line),
          context: ctx(),
          staticRunner: staticResolver(),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "priced", guidelines: "priced", verifier: "priced", gate: "priced" },
            prices: { priced: { input: 1, output: 1 } },
            profiles: { standard: { verify: false } },
            review: {
              gate,
              walkthrough: false,
              reviewers: ["correctness", "guidelines"],
              samples: { correctness: 1 },
              ...(control === "no-cap" ? {} : { max_cost_usd: 1 }),
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
        });
        const refused = control === "above" || control === "failed-gate";
        expect(result.exitCode).toBe(refused ? 2 : 0);
        expect(fake.calls.map((call) => call.agent)).toEqual(refused ? ["gate"] : ["gate", "reviewer"]);
        const counts = {
          planned: 3,
          completed: refused ? 1 : 3,
          successful: control === "failed-gate" ? 0 : refused ? 1 : 2,
          failed: control === "failed-gate" ? 1 : 0,
        };
        expect(state.getRun("gate-continuation")).toMatchObject({
          status: refused ? "refused" : "completed",
          ...counts,
          cost_usd: cost,
          cost_complete: 1,
          tokens_input: cost * 1_000_000,
        });
        expect(state.getRun("gate-continuation")?.stage_attempts).toHaveLength(1);
        expect(state.getRun("gate-continuation")?.stage_attempts?.[0]).toMatchObject({
          stage: "gate",
          model: "priced",
        });
        const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        expect(
          events.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: "run.completed",
          exit_code: refused ? 2 : 0,
          stats: { task_counts: counts, cost_usd: cost, cost_complete: true },
        });
        expect(
          state
            .listOutputEvents("gate-continuation")
            .filter(({ event }) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        if (refused) {
          expect(result.plannedRuns).toBe(2);
          expect(state.getRun("gate-continuation")?.skipped).toMatchObject({ refusal: { reason: "cost" } });
          expect(Object.keys(state.getRun("gate-continuation")?.skipped ?? {})).toEqual(["refusal"]);
          expect(
            events.some(
              (event) =>
                event.type === "stage.started" && ["review", "verify", "filter"].includes(event.stage),
            ),
          ).toBeFalse();
        }
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}
for (const mode of ["local", "pr"] as const) {
  for (const boundary of ["gate-on", "gate-shadow", "fix-documentation", "fix-check"] as const) {
    if (mode === "local" && !boundary.startsWith("gate-")) continue;
    test(`${mode} integration early logical roster ${boundary}`, async () => {
      const fixing = !boundary.startsWith("gate-");
      const repo = await (fixing ? repoWithFixedLineChange() : repoWithChange());
      const state = await StateDb.open(":memory:");
      const fingerprint = "d".repeat(40);
      const usage = { input: 100_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
      const fake = new FakeRunner(
        ['[{"path":"a.ts","treatment":"full","reason":"review"}]'],
        usage,
        2,
        {},
        true,
      );
      const runner: Runner = {
        name: fake.name,
        check: () => fake.check(),
        signature: (...args) => fake.signature(...args),
        run: async (options) => {
          const stage =
            options.agent === "gate"
              ? boundary
              : options.agent === "fix-verifier"
                ? "fix-check"
                : "fix-documentation";
          if (options.agent === "fix-verifier") fake.calls.push(options);
          const result =
            options.agent === "fix-verifier" ? fixCheckResult(fingerprint, usage) : await fake.run(options);
          return { ...result, usageComplete: stage !== boundary, billing: "api" };
        },
      };
      const lines: string[] = [];
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "priced", guidelines: "priced", verifier: "priced", gate: "priced" },
        prices: { priced: { input: 1, output: 1 } },
        profiles: { standard: { verify: fixing } },
        review: {
          gate: boundary === "gate-on" ? "on" : boundary === "gate-shadow" ? "shadow" : "off",
          walkthrough: false,
          reviewers: ["correctness", "guidelines"],
          samples: { correctness: 1 },
          max_cost_usd: 20,
        },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const provider = fixing ? fixCheckProvider(repo, fingerprint) : new FakeVcs(repo);
      try {
        if (fixing) await seedFixCheck(state, repo, "roster-seed", fingerprint);
        const common = {
          repo,
          state,
          runner,
          config,
          context: ctx(),
          staticRunner: staticResolver(),
          runId: "early-roster",
          outputFormat: "stream-json" as const,
          stdout: (line: string) => lines.push(line),
        };
        const result =
          mode === "local"
            ? await runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" })
            : await runPrReview({
                ...common,
                number: 1,
                dryRun: true,
                provider,
                preparedInput: await cachePrInput(repo),
              });
        expect(result.exitCode).toBe(2);
        if (mode === "pr") expect(result).toMatchObject({ refusalReason: "cost" });
        expect(result.text).toContain("accounting is incomplete");
        const calls = boundary === "fix-check" ? 3 : 1;
        const counts = {
          planned: fixing ? 6 : 3,
          completed: boundary === "fix-check" ? 2 : 1,
          successful: fixing ? 1 : 0,
          failed: boundary === "fix-documentation" ? 0 : 1,
        };
        expect(fake.calls).toHaveLength(calls);
        expect(fake.calls.some((call) => call.agent === "reviewer")).toBeFalse();
        expect(provider.postCalls).toEqual([]);
        const saved = state.getRun("early-roster");
        expect(saved).toMatchObject({
          status: "refused",
          ...counts,
          cost_complete: 0,
          tokens_input: calls * usage.input,
          skipped: { refusal: { reason: "cost" } },
        });
        expect(saved?.cost_usd).toBeCloseTo(calls * 0.1, 8);
        expect(saved?.skipped?.guidelines).toBeUndefined();
        const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        expect(
          events.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: "run.completed",
          exit_code: 2,
          stats: {
            task_counts: counts,
            attempts: calls,
            cost_complete: false,
            tokens_input: calls * usage.input,
          },
        });
        expect(
          state
            .listOutputEvents("early-roster")
            .filter(({ event }) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        expect(
          events.some(
            (event) =>
              event.type === "stage.started" &&
              ["review", "verify", "filter", "walkthrough"].includes(event.stage),
          ),
        ).toBeFalse();
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}

for (const boundary of ["review", "inventory", "verification"] as const) {
  for (const noState of [false, true]) {
    test(`LOCAL skipped guidelines observed refusal after ${boundary} (noState ${noState})`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const zeroUsage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
      const fake = new FakeRunner([json([finding("correctness", 2)])], zeroUsage, 2, {}, true);
      const runner: Runner = {
        name: fake.name,
        check: () => fake.check(),
        signature: (...args) => fake.signature(...args),
        run: async (options) => {
          const stage =
            options.agent === "reviewer"
              ? "review"
              : options.prompt.startsWith("# Documentation inventory")
                ? "inventory"
                : "verification";
          return { ...(await fake.run(options)), usageComplete: stage !== boundary, billing: "api" };
        },
      };
      const lines: string[] = [];
      const warnings: string[] = [];
      try {
        const result = await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          state,
          noState,
          runner,
          runId: "local-skipped-refusal",
          outputFormat: "stream-json",
          stdout: (line) => lines.push(line),
          stderr: (line) => warnings.push(line),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "priced", guidelines: "priced", verifier: "priced" },
            prices: { priced: { input: 1, output: 1 } },
            profiles: { standard: { verify: boundary !== "review" } },
            review: {
              gate: "off",
              walkthrough: false,
              reviewers: ["correctness", "guidelines"],
              samples: { correctness: 1 },
              max_cost_usd: 20,
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          context: ctx(),
          staticRunner: staticResolver(),
        });
        const calls = { review: 1, inventory: 2, verification: 3 }[boundary];
        const taskCounts = {
          planned: boundary === "review" ? 2 : 4,
          completed: calls + 1,
          successful: calls,
          failed: 0,
        };
        expect(result.exitCode).toBe(2);
        expect(result.text).toContain("accounting is incomplete");
        expect(result.plannedRuns).toBe(boundary === "review" ? 1 : 3);
        expect(result.reportPath).toBe("");
        expect(fake.calls).toHaveLength(calls);
        expect(warnings).toEqual([]);
        const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        const terminals = events.filter(
          (event) => event.type === "run.completed" || event.type === "run.failed",
        );
        expect(terminals).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: "run.completed",
          exit_code: 2,
          stats: {
            task_counts: taskCounts,
            tasks_total: 1,
            tasks_reused: 0,
            cost_usd: 0,
            cost_complete: false,
            cost_components: { api: { cost_usd: 0, cost_complete: false } },
            tokens_input: 0,
            tokens_output: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
            tokens_reasoning: 0,
            attempts: calls,
            steps: boundary === "verification" ? 2 : 1,
            instances: [{ reviewer: "correctness", usage: zeroUsage, usage_complete: boundary !== "review" }],
          },
        });
        expect(events.some((event) => event.type === "finding.added")).toBeFalse();
        expect(
          events.some(
            (event) =>
              event.type === "stage.started" &&
              ["filter", "walkthrough", ...(boundary === "verification" ? [] : ["verify"])].includes(
                event.stage,
              ),
          ),
        ).toBeFalse();
        if (!noState) {
          expect(state.getRun("local-skipped-refusal")).toMatchObject({
            status: "refused",
            ...taskCounts,
            skipped: { guidelines: 1, refusal: { reason: "cost" } },
            cost_usd: 0,
            cost_complete: 0,
            cost_components: { api: { cost_usd: 0, cost_complete: false } },
            tokens_input: 0,
            tokens_output: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
            tokens_reasoning: 0,
          });
          expect(
            state
              .listOutputEvents("local-skipped-refusal")
              .map(({ event }) => event)
              .filter((event) => event.type === "run.completed" || event.type === "run.failed"),
          ).toHaveLength(1);
        }
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}

for (const mode of ["pr", "branch"] as const) {
  test(`${mode} unpriced subscription does not erase metered post-review estimate`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const fake = new FakeRunner(["[]"]);
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      billingForModel: (model) => (model === "unpriced" ? "subscription" : "api"),
      run: async (options) => ({
        ...(await fake.run(options)),
        billing: options.model === "unpriced" ? "subscription" : "api",
        usageComplete: true,
        usage: { input: 250_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      }),
    };
    state.estimatedReviewCost = () => (fake.calls.some(({ agent }) => agent === "reviewer") ? 1 : 0);
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "priced", security: "unpriced", verifier: "priced" },
      prices: { priced: { input: 1, output: 1 } },
      profiles: { standard: { verify: false } },
      review: { reviewers: ["correctness", "security"], samples: 1, walkthrough: true, max_cost_usd: 0.5 },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const common = { repo, state, runner, config, context: ctx(), staticRunner: staticResolver() };
      const result =
        mode === "pr"
          ? await runPrReview({ ...common, number: 1, dryRun: true, provider: new FakeVcs(repo) })
          : await runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" });
      expect(result.exitCode).toBe(2);
      expect(fake.calls.filter(({ agent }) => agent === "reviewer")).toHaveLength(2);
      expect(fake.calls.some(({ agent }) => agent === "verifier")).toBe(false);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}
for (const mode of ["pr", "branch"] as const) {
  for (const mixed of [false, true]) {
    test(`${mode} dollar guards admit subscription-only and reject incomplete mixed API`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const fake = new FakeRunner([json([finding("correctness", 2)])]);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "priced", verifier: "priced" },
        prices: { priced: { input: 1, output: 1 } },
        profiles: { standard: { verify: true } },
        review: { reviewers: ["correctness"], samples: { correctness: 1 }, max_cost_usd: 0 },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      state.estimatedReviewCost = () => 100;
      const runner: Runner = {
        name: fake.name,
        check: () => fake.check(),
        billingForModel: () => "subscription",
        signature: (...args) => fake.signature(...args),
        run: async (options) => ({
          ...(await fake.run(options)),
          usageComplete: false,
          billing: mixed && options.agent === "verifier" ? "api" : "subscription",
          endpoint: "gateway",
        }),
      };
      try {
        const common = { repo, config, runner, state, context: ctx(), staticRunner: staticResolver() };
        const result =
          mode === "pr"
            ? await runPrReview({ ...common, number: 1, dryRun: true, provider: new FakeVcs(repo) })
            : await runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" });
        expect(result.exitCode).toBe(mixed ? 2 : 0);
        expect(fake.calls.length).toBeGreaterThan(1);
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}
// Local mode has one post-review inventory, not PR fix-documentation/fix-check stages.
for (const history of [0, null, 1] as const) {
  for (const boundary of ["gate-on", "gate-shadow", "review", "inventory", "verification"] as const) {
    test(`LOCAL observed incomplete admission after ${boundary} (history ${history})`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      state.estimatedReviewCost = () => history;
      const fake = new FakeRunner(
        [
          boundary.startsWith("gate-")
            ? '[{"path":"a.ts","treatment":"full","reason":"review"}]'
            : json([finding("correctness", 2)]),
        ],
        undefined,
        2,
        {},
        true,
      );
      let reached = false;
      const runner: Runner = {
        name: fake.name,
        check: () => fake.check(),
        signature: (...args) => fake.signature(...args),
        run: async (options) => {
          const stage =
            options.agent === "gate"
              ? boundary
              : options.prompt.startsWith("# Documentation inventory")
                ? "inventory"
                : options.agent === "reviewer"
                  ? "review"
                  : "verification";
          const result = await fake.run(options);
          const incomplete = stage === boundary;
          reached ||= incomplete;
          return { ...result, usageComplete: !incomplete, billing: "api", endpoint: "codex" };
        },
      };
      const lines: string[] = [];
      try {
        const result = await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          state,
          runner,
          runId: "local-observed",
          outputFormat: "stream-json",
          stdout: (line) => lines.push(line),
          force: !boundary.startsWith("gate-"),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "priced", verifier: "priced", gate: "priced" },
            prices: { priced: { input: 1, output: 1 } },
            review: {
              gate: boundary === "gate-on" ? "on" : boundary === "gate-shadow" ? "shadow" : "off",
              walkthrough: true,
              reviewers: ["correctness"],
              samples: { correctness: 1 },
              max_cost_usd: 20,
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          context: ctx(),
          staticRunner: staticResolver(),
        });
        expect(reached).toBeTrue();
        expect(result.exitCode).toBe(2);
        expect(result.text).toContain("accounting is incomplete");
        expect(result.reportPath).toBe("");
        const calls = boundary.startsWith("gate-")
          ? 1
          : { review: 1, inventory: 2, verification: 3 }[boundary as "review" | "inventory" | "verification"];
        expect(fake.calls).toHaveLength(calls);
        const saved = state.getRun("local-observed");
        expect(saved).toMatchObject({
          status: "refused",
          cost_usd: 0,
          cost_complete: 0,
          cost_components: { api: { cost_usd: 0, cost_complete: false } },
          skipped: { refusal: { reason: "cost" } },
          completed: calls,
          failed: boundary.startsWith("gate-") ? 1 : 0,
        });
        expect(saved?.stage_attempts?.length ?? 0).toBe(boundary.startsWith("gate-") ? 1 : calls - 1);
        const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        expect(
          events.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: "run.completed",
          exit_code: 2,
          stats: { cost_usd: 0, cost_complete: false, task_counts: { completed: calls } },
        });
        const forbidden = boundary.startsWith("gate-")
          ? ["review", "verify", "walkthrough"]
          : boundary === "verification"
            ? ["filter", "walkthrough"]
            : ["verify", "walkthrough"];
        expect(
          events.some((event) => event.type === "stage.started" && forbidden.includes(event.stage)),
        ).toBeFalse();
        expect(events.some((event) => event.type === "finding.added")).toBeFalse();
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}

for (const control of [
  "complete-zero",
  "size",
  "api-incomplete",
  "equality",
  "planning",
  "no-limit",
  "unpriced",
  "retry",
  "abort",
  "fatal",
  "mixed-inventory",
  "mixed-verification",
] as const) {
  test(`LOCAL observed admission control ${control}`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    state.estimatedReviewCost = () => (control === "planning" ? null : 0);
    const controller = new AbortController();
    const mixed = control.startsWith("mixed-");
    const usage = {
      input: control === "equality" ? 1_000_000 : control === "retry" || mixed ? 250_000 : 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns: 1,
    };
    const response: RunResult = {
      text: mixed ? json([finding("correctness", 2)]) : "[]",
      tokens_est: 3,
      steps: 1,
      usage,
      usageComplete: !["api-incomplete", "no-limit", "unpriced", "retry", "abort", "fatal"].includes(control),
      first_step_usage: usage,
      billing: "api",
      endpoint: "test",
    };
    const fake = new FakeRunner(
      control === "retry"
        ? [
            { ...response, text: "invalid" },
            { ...response, usage: { ...usage, input: 0 }, usageComplete: true },
          ]
        : [response],
      usage,
      2,
      {},
      true,
    );
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      run: async (options) => {
        if (control === "fatal") {
          fake.calls.push(options);
          throw new RunFailure("local admission fatal", response, undefined, "exhausted");
        }
        const result = await fake.run(options);
        if (control === "abort") controller.abort(new Error("local admission abort"));
        if (mixed && options.agent === "verifier") {
          const inventory = options.prompt.startsWith("# Documentation inventory");
          return {
            ...result,
            billing: "api",
            endpoint: "codex",
            usageComplete: control === "mixed-inventory" ? !inventory : inventory,
          };
        }
        return result;
      },
    };
    const lines: string[] = [];
    try {
      const promise = runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        state,
        runner,
        signal: controller.signal,
        runId: "local-control",
        outputFormat: "json",
        stdout: (line) => lines.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          models: { correctness: "priced", verifier: "priced" },
          prices: control === "unpriced" ? {} : { priced: { input: 1, output: 1 } },
          profiles: { standard: { verify: mixed } },
          review: {
            reviewers: ["correctness"],
            samples: { correctness: control === "size" ? 2 : 1 },
            gate: "off",
            walkthrough: control === "retry" || mixed,
            ...(control === "size" ? { max_planned_runs: 1 } : {}),
            ...(control === "no-limit" ? {} : { max_cost_usd: control === "equality" ? 1 : mixed ? 20 : 0 }),
          },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        context: ctx(),
        staticRunner: staticResolver(),
      });
      if (control === "abort" || control === "fatal") {
        await expect(promise).rejects.toThrow(
          control === "abort" ? "local admission abort" : "review stopped (exhausted)",
        );
        expect(state.getRun("local-control")).toMatchObject({
          status: control === "abort" ? "aborted" : "failed",
          cost_complete: 0,
        });
      } else {
        const result = await promise;
        const refused = ["retry", "size", "api-incomplete"].includes(control) || mixed;
        expect(result.exitCode).toBe(refused ? 2 : 0);
        const saved = state.getRun("local-control");
        if (refused) {
          expect(saved?.status).toBe("refused");
          expect(saved?.skipped).toMatchObject({ refusal: { reason: control === "size" ? "size" : "cost" } });
          expect(fake.calls).toHaveLength(
            control === "size"
              ? 0
              : control === "retry" || control === "mixed-inventory"
                ? 2
                : control === "mixed-verification"
                  ? 3
                  : 1,
          );
        } else {
          expect(fake.calls).toHaveLength(1);
          expect(saved?.cost_complete).toBe(["no-limit", "unpriced"].includes(control) ? 0 : 1);
        }
        if (control === "retry") {
          expect(saved).toMatchObject({
            completed: 1,
            successful: 1,
            failed: 0,
            cost_usd: 0.25,
            cost_complete: 0,
          });
          expect(saved?.instances[0]).toMatchObject({
            usage_complete: false,
            usage: { input: 250_000 },
            provenance: {
              attempts: [
                {
                  ordinal: 1,
                  outcome: "invalid_response",
                  usage_complete: false,
                  usage: { input: 250_000 },
                  first_step_usage: usage,
                },
                {
                  ordinal: 2,
                  outcome: "success",
                  usage_complete: true,
                  usage: { input: 0 },
                  first_step_usage: usage,
                },
              ],
            },
          });
          expect(JSON.parse(lines[0] ?? "").stats).toMatchObject({
            attempts: 2,
            cost_usd: 0.25,
            cost_complete: false,
          });
        }
        if (mixed) {
          const stages = control === "mixed-inventory" ? 1 : 2;
          expect(saved).toMatchObject({
            completed: stages + 1,
            successful: stages + 1,
            failed: 0,
            tokens_input: (stages + 1) * 250_000,
            cost_usd: (stages + 1) * 0.25,
            cost_complete: 0,
            cost_components: {
              api: { cost_usd: (stages + 1) * 0.25, cost_complete: false },
            },
          });
          expect(saved?.stage_attempts).toHaveLength(stages);
          expect(saved?.instances[0]?.provenance?.attempts?.[0]?.first_step_usage).toEqual(usage);
        }
        expect(lines).toHaveLength(1);
      }
      const events = state.listOutputEvents("local-control").map(({ event }) => event);
      expect(
        events.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
      ).toHaveLength(1);
      expect(events.at(-1)?.type).toBe(
        control === "abort" || control === "fatal" ? "run.failed" : "run.completed",
      );
      expect(
        events.some((event) => event.type === "stage.started" && event.stage === "walkthrough"),
      ).toBeFalse();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

for (const boundary of ["review", "inventory", "verification"] as const) {
  test(`PR skipped guidelines observed refusal after ${boundary}`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const zeroUsage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
    const fake = new FakeRunner([json([finding("correctness", 2)])], zeroUsage, 2, {}, true);
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      run: async (options) => {
        const stage =
          options.agent === "reviewer"
            ? "review"
            : options.prompt.startsWith("# Documentation inventory")
              ? "inventory"
              : "verification";
        return { ...(await fake.run(options)), usageComplete: stage !== boundary, billing: "api" };
      },
    };
    const lines: string[] = [];
    const warnings: string[] = [];
    const provider = new FakeVcs(repo);
    try {
      const result = await runPrReview({
        number: 1,
        dryRun: true,
        provider,
        preparedInput: await cachePrInput(repo),
        repo,
        state,
        runner,
        runId: "pr-skipped-refusal",
        outputFormat: "stream-json",
        stdout: (line) => lines.push(line),
        stderr: (line) => warnings.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          models: { correctness: "priced", guidelines: "priced", verifier: "priced" },
          prices: { priced: { input: 1, output: 1 } },
          profiles: { standard: { verify: boundary !== "review" } },
          review: {
            gate: "off",
            walkthrough: false,
            reviewers: ["correctness", "guidelines"],
            samples: { correctness: 1 },
            max_cost_usd: 20,
          },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        context: ctx(),
        staticRunner: staticResolver(),
      });
      const calls = { review: 1, inventory: 2, verification: 3 }[boundary];
      const taskCounts = {
        planned: boundary === "review" ? 2 : 4,
        completed: calls + 1,
        successful: calls,
        failed: 0,
      };
      expect(result).toMatchObject({ exitCode: 2, posted: false, refusalReason: "cost" });
      expect(result.text).toContain("accounting is incomplete");
      expect(result.plannedRuns).toBe(boundary === "review" ? 1 : 3);
      expect(provider.postCalls).toEqual([]);
      expect(fake.calls).toHaveLength(calls);
      expect(warnings).toEqual([]);
      const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
      for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
      const terminals = events.filter(
        (event) => event.type === "run.completed" || event.type === "run.failed",
      );
      expect(terminals).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: {
          task_counts: taskCounts,
          tasks_total: 1,
          tasks_reused: 0,
          cost_usd: 0,
          cost_complete: false,
          cost_components: { api: { cost_usd: 0, cost_complete: false } },
          tokens_input: 0,
          tokens_output: 0,
          tokens_cache_read: 0,
          tokens_cache_write: 0,
          tokens_reasoning: 0,
          attempts: calls,
          steps: boundary === "verification" ? 2 : 1,
          instances: [{ reviewer: "correctness", usage: zeroUsage, usage_complete: boundary !== "review" }],
        },
      });
      expect(events.some((event) => event.type === "finding.added")).toBeFalse();
      expect(
        events.some(
          (event) =>
            event.type === "stage.started" &&
            ["filter", "walkthrough", ...(boundary === "verification" ? [] : ["verify"])].includes(
              event.stage,
            ),
        ),
      ).toBeFalse();
      expect(state.getRun("pr-skipped-refusal")).toMatchObject({
        status: "refused",
        ...taskCounts,
        skipped: { guidelines: 1, refusal: { reason: "cost" } },
        cost_usd: 0,
        cost_complete: 0,
        cost_components: { api: { cost_usd: 0, cost_complete: false } },
        tokens_input: 0,
        tokens_output: 0,
        tokens_cache_read: 0,
        tokens_cache_write: 0,
        tokens_reasoning: 0,
      });
      expect(
        state
          .listOutputEvents("pr-skipped-refusal")
          .map(({ event }) => event)
          .filter((event) => event.type === "run.completed" || event.type === "run.failed"),
      ).toHaveLength(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

// Normalized responses deliberately avoid coupling admission to transport usage parsing.
for (const history of [0, null, 1] as const) {
  for (const boundary of [
    "gate",
    "fix-documentation",
    "fix-check",
    "review",
    "documentation",
    "verifier",
  ] as const) {
    test(`PR observed incomplete admission after ${boundary} (history ${history})`, async () => {
      const fixing = boundary === "fix-documentation" || boundary === "fix-check";
      const repo = await (fixing ? repoWithFixedLineChange() : repoWithChange());
      const state = await StateDb.open(":memory:");
      state.estimatedReviewCost = () => history;
      const fingerprint = "b".repeat(40);
      const fake = new FakeRunner(
        [
          boundary === "gate"
            ? '[{"path":"a.ts","treatment":"full","reason":"review"}]'
            : json([finding("correctness", 2)]),
        ],
        undefined,
        2,
        {},
        true,
      );
      let reached = false;
      const runner: Runner = {
        name: fake.name,
        check: () => fake.check(),
        signature: (...args) => fake.signature(...args),
        run: async (options) => {
          const stage =
            options.agent === "gate"
              ? "gate"
              : options.agent === "fix-verifier"
                ? "fix-check"
                : options.prompt.startsWith("# Documentation inventory")
                  ? fixing
                    ? "fix-documentation"
                    : "documentation"
                  : options.agent === "reviewer"
                    ? "review"
                    : "verifier";
          if (options.agent === "fix-verifier") fake.calls.push(options);
          const result =
            options.agent === "fix-verifier"
              ? fixCheckResult(fingerprint, {
                  input: 0,
                  cache_read: 0,
                  cache_write: 0,
                  output: 0,
                  reasoning: 0,
                  turns: 0,
                })
              : await fake.run(options);
          const incomplete = stage === boundary;
          reached ||= incomplete;
          return { ...result, usageComplete: !incomplete, billing: "api", endpoint: "codex" };
        },
      };
      const provider = fixing ? fixCheckProvider(repo, fingerprint) : new FakeVcs(repo);
      const lines: string[] = [];
      try {
        if (fixing) await seedFixCheck(state, repo, "observed-seed", fingerprint);
        const result = await runPrReview({
          number: 1,
          repo,
          post: true,
          force: boundary !== "gate",
          runId: "observed-pr",
          outputFormat: "stream-json",
          stdout: (line) => lines.push(line),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "priced", verifier: "priced", gate: "priced" },
            prices: { priced: { input: 1, output: 1 } },
            review: {
              gate: boundary === "gate" ? "on" : "off",
              walkthrough: true,
              reviewers: ["correctness"],
              samples: { correctness: 1 },
              max_cost_usd: 20,
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner,
          provider,
          state,
          context: ctx(),
          staticRunner: staticResolver(),
          preparedInput: fixing
            ? await preparedPr(repo, { hunks: [], full_added_lines: new Map() })
            : await cachePrInput(repo),
        });
        expect(reached).toBeTrue();
        expect(result).toMatchObject({ exitCode: 2, posted: false, refusalReason: "cost" });
        expect(result.text).toContain("accounting is incomplete");
        expect(result.text).not.toContain("--force");
        expect(fake.calls).toHaveLength(
          { gate: 1, "fix-documentation": 1, "fix-check": 3, review: 1, documentation: 2, verifier: 3 }[
            boundary
          ],
        );
        const saved = state.getRun("observed-pr");
        expect(saved).toMatchObject({
          status: "refused",
          cost_usd: 0,
          cost_complete: 0,
          cost_components: { api: { cost_usd: 0, cost_complete: false } },
          skipped: { refusal: { reason: "cost" } },
          completed: boundary === "fix-check" ? 2 : fake.calls.length,
          failed: boundary === "gate" || boundary === "fix-check" ? 1 : 0,
        });
        expect(saved?.stage_attempts?.length ?? 0).toBe(
          boundary === "review" ? 0 : fake.calls.length - (fixing || boundary === "gate" ? 0 : 1),
        );
        expect(provider.postCalls).toEqual([]);
        const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
        for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
        expect(
          events.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          type: "run.completed",
          exit_code: 2,
          stats: {
            cost_usd: 0,
            cost_complete: false,
            task_counts: {
              completed: boundary === "fix-check" ? 2 : fake.calls.length,
              failed: boundary === "gate" || boundary === "fix-check" ? 1 : 0,
            },
          },
        });
        expect(
          events.some(
            (event) =>
              (event.type === "stage.started" || event.type === "stage.completed") &&
              event.stage === "walkthrough",
          ),
        ).toBeFalse();
        expect(events.some((event) => event.type === "finding.added")).toBeFalse();
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
}

for (const control of [
  "complete-zero",
  "size",
  "api-incomplete",
  "equality",
  "planning",
  "no-limit",
  "unpriced",
  "retry",
  "abort",
  "fatal",
] as const) {
  test(`PR observed admission control ${control}`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    state.estimatedReviewCost = () => (control === "planning" ? null : 0);
    const controller = new AbortController();
    const usage = {
      input: control === "equality" ? 1_000_000 : control === "retry" ? 250_000 : 0,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns: 1,
    };
    const response: RunResult = {
      text: "[]",
      tokens_est: 3,
      steps: 1,
      usage,
      usageComplete: !["api-incomplete", "no-limit", "unpriced", "retry", "abort", "fatal"].includes(control),
      billing: "api",
      endpoint: "codex",
    };
    const fake = new FakeRunner(
      control === "retry"
        ? [
            { ...response, text: "invalid" },
            { ...response, usage: { ...usage, input: 0 }, usageComplete: true },
          ]
        : [response],
    );
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      run: async (options) => {
        if (control === "fatal") {
          fake.calls.push(options);
          throw new RunFailure("admission fatal", response, undefined, "exhausted");
        }
        const result = await fake.run(options);
        if (control === "abort") controller.abort(new Error("admission abort"));
        return result;
      },
    };
    const lines: string[] = [];
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "priced", verifier: "priced" },
      prices: control === "unpriced" ? {} : { priced: { input: 1, output: 1 } },
      profiles: { standard: { verify: false } },
      review: {
        reviewers: ["correctness"],
        samples: { correctness: control === "size" ? 2 : 1 },
        gate: "off",
        walkthrough: control === "retry",
        ...(control === "size" ? { max_planned_runs: 1 } : {}),
        ...(control === "no-limit" ? {} : { max_cost_usd: control === "equality" ? 1 : 0 }),
      },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const promise = runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner,
        state,
        signal: controller.signal,
        runId: "observed-control",
        outputFormat: "json",
        stdout: (line) => lines.push(line),
        provider: new FakeVcs(repo),
        preparedInput: await preparedPr(repo),
        context: ctx(),
        staticRunner: staticResolver(),
      });
      if (control === "abort" || control === "fatal") {
        await expect(promise).rejects.toThrow(
          control === "abort" ? "admission abort" : "review stopped (exhausted)",
        );
        expect(state.getRun("observed-control")).toMatchObject({
          status: control === "abort" ? "aborted" : "failed",
          cost_complete: 0,
        });
        const terminal = state
          .listOutputEvents("observed-control")
          .map(({ event }) => event)
          .filter((event) => event.type === "run.failed" || event.type === "run.completed");
        expect(terminal).toHaveLength(1);
        expect(terminal[0]?.type).toBe("run.failed");
      } else {
        const result = await promise;
        expect(result.exitCode).toBe(["retry", "size", "api-incomplete"].includes(control) ? 2 : 0);
        if (control === "size" || control === "api-incomplete") {
          expect(result.refusalReason).toBe(control === "size" ? "size" : "cost");
          expect(fake.calls).toHaveLength(control === "size" ? 0 : 1);
          expect(state.getRun("observed-control")?.status).toBe("refused");
        } else if (control === "retry") {
          expect(result).toMatchObject({ refusalReason: "cost" });
          expect(fake.calls).toHaveLength(2);
          const saved = state.getRun("observed-control");
          expect(saved).toMatchObject({
            status: "refused",
            completed: 1,
            successful: 1,
            failed: 0,
            cost_usd: 0.25,
            cost_complete: 0,
          });
          expect(saved?.instances[0]).toMatchObject({
            usage_complete: false,
            usage: { input: 250_000 },
            provenance: {
              attempts: [
                { ordinal: 1, outcome: "invalid_response", usage: { input: 250_000 }, usage_complete: false },
                { ordinal: 2, outcome: "success", usage: { input: 0 }, usage_complete: true },
              ],
            },
          });
          expect(JSON.parse(lines[0] ?? "").stats).toMatchObject({
            attempts: 2,
            cost_usd: 0.25,
            cost_complete: false,
          });
          expect(lines).toHaveLength(1);
        } else {
          expect(fake.calls).toHaveLength(1);
          expect(state.getRun("observed-control")?.cost_complete).toBe(
            ["no-limit", "unpriced"].includes(control) ? 0 : 1,
          );
        }
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

for (const mode of ["local", "pr"] as const) {
  test(`optional subscription fatal is terminal in ${mode}`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const usage = { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 1, turns: 1 };
    const runner = new FakeRunner([
      new RunFailure(
        "subscription stopped",
        { usage, steps: 1, usageComplete: false },
        undefined,
        "exhausted",
      ),
    ]);
    const provider = new FakeVcs(repo);
    const runId = `fatal-optional-${mode}`;
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["security"], profile: "deep", escalate_on_risk: false },
      review_explicit_overrides: ["reviewers"],
    });
    try {
      const common = { repo, config, runner, context: ctx(), staticRunner: staticResolver(), state, runId };
      const promise =
        mode === "local"
          ? runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" })
          : runPrReview({
              ...common,
              number: 1,
              dryRun: true,
              provider,
              preparedInput: await preparedPr(repo),
            });
      await expect(promise).rejects.toThrow("review stopped (exhausted)");
      expect(state.getRun(runId)).toMatchObject({ status: "failed", tokens_input: 7 });
      expect(runner.calls).toHaveLength(1);
      expect(provider.postCalls).toEqual([]);
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha ?? null).toBeNull();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15000);
}

for (const mode of ["local", "pr"] as const) {
  for (const outputFormat of ["json", "stream-json"] as const) {
    for (const billing of ["subscription", "api"] as const) {
      test(`stage-only ${billing} accounting reaches ${mode} ${outputFormat} output`, async () => {
        const repo = await repoWithChange();
        const state = await StateDb.open(":memory:");
        const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
        const fake = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
        const route =
          billing === "subscription"
            ? { billing, endpoint: "codex" }
            : { billing, endpoint: "paid", fallback_from: "codex" };
        const runner: Runner = {
          name: fake.name,
          check: () => fake.check(),
          signature: (...args) => fake.signature(...args),
          run: async (options) => ({
            ...(await fake.run(options)),
            ...(options.agent === "verifier" ? route : { billing: "api" as const, endpoint: "review-api" }),
          }),
        };
        const lines: string[] = [];
        const config = ConfigSchema.parse({
          hindsight: { enabled: false },
          models: { correctness: "openai/review", verifier: "openai/stage" },
          prices: { "openai/review": { input: 1, output: 1 }, "openai/stage": { input: 2, output: 1 } },
          review: { reviewers: ["correctness"], samples: { correctness: 1 }, escalate_on_risk: false },
          review_explicit_overrides: ["reviewers", "samples"],
        });
        try {
          const common = {
            repo,
            state,
            runner,
            config,
            runId: "stage-output",
            outputFormat,
            context: ctx(),
            staticRunner: staticResolver(),
            stdout: (line: string) => lines.push(line),
          };
          if (mode === "local") await runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" });
          else
            await runPrReview({
              ...common,
              number: 1,
              dryRun: true,
              provider: new FakeVcs(repo),
              preparedInput: await preparedPr(repo),
            });
          const saved = state.getRun("stage-output");
          expect(saved?.stage_attempts).toHaveLength(2);
          const parsed = lines.map((line) => JSON.parse(line));
          const terminal =
            outputFormat === "json" ? parsed[0] : parsed.find((event) => event.type === "run.completed");
          expect(terminal.stats.stage_attempts).toEqual(saved?.stage_attempts);
          const events = state.listOutputEvents("stage-output").map(({ event }) => event);
          const progress = events.filter(
            (event) => event.type === "task.completed" && event.reviewer === "verifier",
          );
          expect(progress).toHaveLength(2);
          for (const event of progress) {
            expect(event).toMatchObject({
              cost_usd: 2,
              cost_complete: true,
              cost_components: { [billing]: { cost_usd: 2, cost_complete: true } },
              stage_attempts: [expect.objectContaining(route)],
            });
          }
          if (outputFormat === "stream-json")
            expect(
              parsed.filter((event) => event.type === "task.completed" && event.reviewer === "verifier"),
            ).toEqual(progress);
          if (billing === "api")
            expect(
              terminal.stats.stage_attempts.every(
                (attempt: { fallback_from?: string }) => attempt.fallback_from === "codex",
              ),
            ).toBe(true);
          else
            expect(terminal.stats.cost_components.subscription).toEqual({ cost_usd: 4, cost_complete: true });
        } finally {
          state.close();
          await rm(repo, { recursive: true, force: true });
        }
      }, 15000);
    }
  }
}

for (const [mode, count] of [
  ["local", 1],
  ["pr", 1],
  ["local", 6],
  ["pr", 6],
] as const) {
  test(`fatal verifier partial retains stage-only subscription routes in ${mode} stream output, findings=${count}`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const route = { billing: "subscription" as const, endpoint: "codex" };
    const fake = new FakeRunner(
      [
        json(
          Array.from({ length: count }, (_, index) => ({
            ...finding("correctness", 2),
            rule_id: `yaml:fatal-${index}`,
            title: `claim ${index}`,
            body: `claim ${index}`,
          })),
        ),
      ],
      usage,
      2,
      {},
      true,
    );
    let started = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      run: async (options) => {
        if (options.agent === "verifier" && !options.prompt.startsWith("# Documentation inventory")) {
          if (++started === Math.ceil(count / 5)) release();
          await barrier;
          throw new RunFailure(
            "subscription stopped SECRET credential account",
            { usage, steps: 1, usageComplete: false, ...route },
            new CodexTransportError("exhausted", undefined, 429),
            "exhausted",
          );
        }
        return {
          ...(await fake.run(options)),
          ...(options.agent === "verifier" ? route : { billing: "api" as const }),
        };
      },
    };
    const lines: string[] = [];
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "openai/review", verifier: "openai/stage" },
      prices: { "openai/review": { input: 1, output: 1 }, "openai/stage": { input: 2, output: 1 } },
      review: { reviewers: ["correctness"], samples: { correctness: 1 }, escalate_on_risk: false },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const common = {
        repo,
        state,
        runner,
        config,
        runId: "fatal-stage-output",
        outputFormat: "stream-json" as const,
        context: ctx(),
        staticRunner: staticResolver(),
        stdout: (line: string) => lines.push(line),
      };
      const result =
        mode === "local"
          ? runLocalReview({ ...common, mode: "branch", ref: "HEAD~1" })
          : runPrReview({
              ...common,
              number: 1,
              dryRun: true,
              provider: new FakeVcs(repo),
              preparedInput: await preparedPr(repo),
            });
      await expect(result).rejects.toThrow("verifier stopped");
      const saved = state.getRun("fatal-stage-output");
      const terminal = lines.map((line) => JSON.parse(line)).find((event) => event.type === "run.failed");
      const events = lines.map((line) => JSON.parse(line));
      const tasks = events.filter((event) => event.type === "task.completed");
      const failed = tasks.filter((event) => event.reviewer === "verifier" && event.failed === true);
      expect(failed).toHaveLength(Math.ceil(count / 5));
      expect(failed[0]?.failure).toMatchObject({
        stage: "verify",
        fatal_code: "exhausted",
        transport_code: "exhausted",
        http_status: 429,
      });
      expect(lines.join("\n")).not.toMatch(/SECRET|credential|account/);
      expect(terminal.failure).toEqual(failed[0]?.failure);
      expect(terminal.error).toBe("verifier stopped");
      expect(tasks).toHaveLength(terminal.stats.task_counts.completed);
      expect(terminal.stats.cost_complete).toBe(false);
      expect(lines.join("\n")).not.toContain("subscription stopped");
      expect(saved?.stage_attempts?.filter((attempt) => attempt.stage === "verifier")).toHaveLength(
        Math.ceil(count / 5),
      );
      expect(terminal.stats.stage_attempts).toEqual(saved?.stage_attempts);
      expect(terminal.stats.cost_components.subscription).toEqual({
        cost_usd: 4 * Math.ceil(count / 5),
        cost_complete: false,
      });
      expect(
        terminal.stats.stage_attempts.find((attempt: { stage: string }) => attempt.stage === "verifier"),
      ).toMatchObject({ ...route, usage_complete: false });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15000);
}

for (const stage of ["gate", "fix-documentation"] as const) {
  for (const billing of ["subscription", "api"] as const) {
    for (const outcome of ["success", "fatal-partial", "unpriced"] as const) {
      test(`PR ${stage} ${billing} ${outcome} progress projects actual-route costs`, async () => {
        const repo = await (stage === "gate" ? repoWithChange() : repoWithFixedLineChange());
        const state = await StateDb.open(":memory:");
        const lines: string[] = [];
        const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
        const route = {
          billing,
          backend: "direct",
          provider: billing === "subscription" ? "openai-codex" : "openai-compatible",
          endpoint: billing === "subscription" ? "codex" : "paid",
          ...(billing === "api" ? { fallback_from: "codex" } : { cost_reported: 99 }),
        };
        const privateMetadata = {
          accountId: "account-canary",
          auth_file: "/private/credential-canary.json",
          native_history: ["native-history-canary"],
        };
        const delegate = new FakeRunner(
          ['[{"path":"a.ts","treatment":"skip","reason":"small"}]'],
          usage,
          2,
          {},
          true,
        );
        const runner: Runner = {
          name: "stage-stream-accounting",
          check: () => delegate.check(),
          signature: (...args) => delegate.signature(...args),
          run: async (options) => {
            const target =
              stage === "gate"
                ? options.agent === "gate"
                : options.prompt.startsWith("# Documentation inventory");
            if (target && outcome === "fatal-partial")
              throw new RunFailure(
                "stage stopped",
                { usage, steps: 1, usageComplete: true, ...route, ...privateMetadata },
                undefined,
                "exhausted",
              );
            if (options.agent === "fix-verifier")
              return { ...fixCheckResult("b".repeat(40), usage), billing: "api", endpoint: "review-api" };
            const result = await delegate.run(options);
            return {
              ...result,
              ...(target
                ? { ...route, ...privateMetadata }
                : { billing: "api" as const, endpoint: "review-api" }),
            };
          },
        };
        try {
          if (stage === "fix-documentation")
            await seedFixCheck(state, repo, "stage-stream-seed", "b".repeat(40));
          const result = runPrReview({
            number: 1,
            repo,
            dryRun: true,
            runId: "stage-stream",
            outputFormat: "stream-json",
            stdout: (line) => lines.push(line),
            config: ConfigSchema.parse({
              hindsight: { enabled: false },
              models: { correctness: "openai/review", gate: "openai/stage", verifier: "openai/stage" },
              prices: {
                "openai/review": { input: 1, output: 1 },
                ...(outcome === "unpriced" ? {} : { "openai/stage": { input: 2, output: 1 } }),
              },
              review: {
                gate: stage === "gate" ? "on" : "off",
                reviewers: ["correctness"],
                samples: { correctness: 1 },
                escalate_on_risk: false,
              },
              review_explicit_overrides: ["reviewers", "samples"],
            }),
            runner,
            provider: stage === "gate" ? new FakeVcs(repo) : fixCheckProvider(repo, "b".repeat(40)),
            context: ctx(),
            staticRunner: staticResolver(),
            state,
            preparedInput:
              stage === "gate"
                ? await cachePrInput(repo)
                : await preparedPr(repo, { hunks: [], full_added_lines: new Map() }),
          });
          if (outcome === "fatal-partial") await expect(result).rejects.toThrow();
          else await result;
          const events: OutputEvent[] = lines.map((line) => JSON.parse(line));
          expect(events).toEqual(state.listOutputEvents("stage-stream").map(({ event }) => event));
          for (const event of events) expect(() => validateOutputEvent(event)).not.toThrow();
          const progress = events.filter(
            (event) =>
              event.type === "task.completed" &&
              event.stage_attempts?.some((attempt) => attempt.stage === stage),
          );
          expect(progress).toHaveLength(1);
          const complete = outcome === "success";
          const cost = outcome === "unpriced" ? 0 : 2;
          expect(progress[0]).toMatchObject({
            type: "task.completed",
            cost_usd: outcome === "unpriced" ? null : cost,
            cost_complete: complete,
            cost_components: { [billing]: { cost_usd: cost, cost_complete: complete } },
            stage_attempts: [
              expect.objectContaining({
                ...route,
                stage,
                model: "openai/stage",
                usage,
                usage_complete: outcome !== "fatal-partial",
              }),
            ],
          });
          expect(
            state.getRun("stage-stream")?.stage_attempts?.filter((attempt) => attempt.stage === stage),
          ).toEqual(progress[0]?.type === "task.completed" ? progress[0].stage_attempts : undefined);
          const serialized = JSON.stringify({ events, run: state.getRun("stage-stream") });
          for (const canary of [
            "account-canary",
            "credential-canary",
            "native-history-canary",
            "auth_file",
            "accountId",
            "native_history",
          ])
            expect(serialized).not.toContain(canary);
        } finally {
          state.close();
          await rm(repo, { recursive: true, force: true });
        }
      }, 15_000);
    }
  }
}

describe("phase3c orchestration", () => {
  test("persists documentation snapshots in lifecycle order", async () => {
    const repo = await repoWithChange();
    const dir = await mkdtemp(join(tmpdir(), "revu-documentation-events-"));
    const statePath = join(dir, "state.db");
    const state = await StateDb.open(statePath);
    const output: string[] = [];
    try {
      const result = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        outputFormat: "json",
        runId: "documentation-events",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          documentation: { enabled: true },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)])]),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stdout: (line) => output.push(line),
      });
      const events = state.listOutputEvents("documentation-events");
      const documentation = events.flatMap(({ event }) =>
        event.type === "documentation.updated" ? [event] : [],
      );
      const initial = documentation[0];
      const final = documentation[1];
      expect(initial?.type).toBe("documentation.updated");
      expect(initial?.documentation.diagnostics).toBeUndefined();
      expect(final?.type).toBe("documentation.updated");
      expect(final?.documentation.diagnostics?.qualified_findings).toBe(1);
      const types = events.map((item) => item.event.type);
      expect(types.indexOf("documentation.updated")).toBeGreaterThan(types.indexOf("run.started"));
      expect(types.lastIndexOf("documentation.updated")).toBeLessThan(types.indexOf("finding.added"));
      expect(types.indexOf("finding.added")).toBeLessThan(types.indexOf("run.completed"));
      expect((JSON.parse(output[0] ?? "") as { documentation: unknown }).documentation).toEqual(
        final?.documentation,
      );
      expect(await readFile(result.reportPath, "utf8")).toContain("## Documentation");
    } finally {
      state.close();
      const reloaded = await StateDb.open(statePath);
      try {
        expect(
          reloaded
            .listOutputEvents("documentation-events")
            .filter((item) => item.event.type === "documentation.updated"),
        ).toHaveLength(2);
      } finally {
        reloaded.close();
      }
      await rm(dir, { recursive: true, force: true });
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("fix verifier dispatch ignores documentation inventory heading", async () => {
    const configured = JSON.stringify([
      { id: "a".repeat(40), status: "still_present", line: 2, reason: "present" },
    ]);
    const result = await new FakeRunner([configured]).run({
      agent: "fix-verifier",
      prompt: "# Verify fixes\n\n## Documentation inventory",
      cwd: process.cwd(),
    });
    expect(result.text).toBe(configured);
  });

  test("verifier output consumption is opt-in", async () => {
    const malformed = "[";
    const error = new Error("verifier sentinel");
    const fix = JSON.stringify([{ id: "a".repeat(40), status: "still_present", line: 2, reason: "present" }]);
    const runner = new FakeRunner([malformed, error, fix], undefined, 3, {}, undefined, undefined, true);
    const inventory = await runner.run({
      agent: "verifier",
      prompt: '# Documentation inventory\n{"candidate_id": "fix-documentation-1"}',
      cwd: process.cwd(),
    });
    expect(inventory.text).toBe(
      JSON.stringify([
        { candidate_id: "fix-documentation-1", classification: "repository_only", claims: [] },
      ]),
    );
    expect(
      (await runner.run({ agent: "verifier", prompt: "# Verify findings", cwd: process.cwd() })).text,
    ).toBe(malformed);
    await expect(
      runner.run({ agent: "verifier", prompt: "# Verify findings", cwd: process.cwd() }),
    ).rejects.toThrow(error);
    expect(
      (await runner.run({ agent: "fix-verifier", prompt: "# Verify fixes", cwd: process.cwd() })).text,
    ).toBe(fix);
  });

  test("verifier dispatch ignores later documentation inventory heading", async () => {
    const queuedInventory = JSON.stringify([
      { candidate_id: "documentation-1", classification: "repository_only", claims: [] },
    ]);
    const runner = new FakeRunner([queuedInventory]);
    const result = await runner.run({
      agent: "verifier",
      prompt:
        '# Verify findings\n\n{"id": "a1234567-1234-4123-8123-123456789abc"}\n\n## Documentation inventory',
      cwd: process.cwd(),
    });
    expect(result.text).toBe(
      JSON.stringify([
        { id: "a1234567-1234-4123-8123-123456789abc", verdict: "real", line: 3, reason: "ok" },
      ]),
    );
    expect((await runner.run({ agent: "reviewer", prompt: "", cwd: process.cwd() })).text).toBe(
      queuedInventory,
    );
  });

  test("PR unknown documentation inventory completes without qualifying the candidate", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-documentation-unknown",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          documentation: { enabled: true },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new (class extends FakeRunner {
          override async run(opts: RunOptions): Promise<RunResult> {
            const result = await super.run(opts);
            if (opts.agent === "verifier" && opts.prompt.startsWith("# Documentation inventory")) {
              result.text = result.text.replaceAll("repository_only", "unknown");
            }
            return result;
          }
        })([json([finding("correctness", 2)])], undefined, 3, {}, true),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(result.exitCode).toBe(0);
      expect(state.getRun("pr-documentation-unknown")).toMatchObject({ status: "completed", failed: 0 });
      const updates = events
        .map((line) => JSON.parse(line))
        .filter((event) => event.type === "documentation.updated");
      expect(updates.at(-1)?.documentation.diagnostics).toMatchObject({
        inventory_complete: false,
        task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
        candidates: { unknown: 1 },
        suppressed_candidates: 1,
      });
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.completed",
        exit_code: 0,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR documentation inventory failure preserves suppression and makes review partial", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-documentation-failure",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          documentation: { enabled: true },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)])], undefined, 3, {}, true, (opts) =>
          opts.prompt.startsWith("# Documentation inventory")
            ? new RunFailure("inventory failed", {
                usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
                steps: 1,
                usageComplete: true,
              })
            : undefined,
        ),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(state.getRun("pr-documentation-failure")).toMatchObject({
        status: "partial",
        planned: 3,
        completed: 3,
        successful: 2,
        failed: 1,
      });
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.completed",
        status: "partial",
        exit_code: 2,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("cached PR findings have zero documentation obligations", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const config = cacheConfig(engine);
    const provider = new FakeVcs(repo);
    try {
      const first = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "documentation-cache-prime",
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])], undefined, 2, {}, true),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      const runner = new FakeRunner([]);
      const cached = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "documentation-cache-hit",
        config,
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(cached.findings).toEqual(first.findings);
      expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
      expect(runner.calls.filter((call) => call.prompt.startsWith("# Documentation inventory"))).toHaveLength(
        0,
      );
      expect(state.getRun("documentation-cache-hit")?.cost_usd).toBe(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 15_000);
  test("oversized documentation contributors are withheld", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      documentation: { enabled: true },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const body = "x".repeat(12_001);
    const localRunner = new FakeRunner([json([finding("correctness", 2, body)])]);
    const prRunner = new FakeRunner([json([finding("correctness", 2, body)])]);
    try {
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context: ctx("none"),
        staticRunner: staticResolver(),
      });
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-oversized-documentation",
        config,
        runner: prRunner,
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
      });
      expect(local.findings).toBe(0);
      expect(result.findings).toBe(0);
      expect(
        localRunner.calls.filter((call) => call.prompt.startsWith("# Documentation inventory")),
      ).toHaveLength(0);
      expect(
        prRunner.calls.filter((call) => call.prompt.startsWith("# Documentation inventory")),
      ).toHaveLength(0);
      expect(localRunner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(prRunner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(state.getRun("pr-oversized-documentation")).toMatchObject({
        planned: 2,
        completed: 2,
        successful: 2,
        failed: 0,
        status: "completed",
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test("renders rewritten tree-diff scope before chunk planning", () => {
    expect(
      planText(
        "standard",
        "default",
        {
          chunks: 2,
          reviewers: ["correctness"],
          runnable: [{ reviewer: "correctness" }, { reviewer: "correctness" }],
          reviewRuns: 2,
        },
        {
          kind: "incremental",
          reason: "tree diff, history rewritten",
          scopedFiles: 2,
          totalFiles: 4,
        },
      ),
    ).toBe(
      "Plan: profile standard (default), scope incremental (tree diff, history rewritten): 2 of 4 files, 2 chunks, 1 reviewers, routed tasks: correctness 2, cap: varies → 2 review runs + verify",
    );
    expect(
      planText(
        "triage",
        "default",
        { chunks: 1, reviewers: ["correctness"], runnable: [{ reviewer: "correctness" }], reviewRuns: 1 },
        undefined,
        undefined,
        false,
      ),
    ).not.toContain("+ verify");
    expect(
      planText(
        "triage",
        "default",
        { chunks: 1, reviewers: ["correctness"], runnable: [{ reviewer: "correctness" }], reviewRuns: 1 },
        undefined,
        undefined,
        true,
      ),
    ).toContain("+ verify");
  });
  test("prefix-cache measures unique review attempts only", () => {
    const usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const instance = (
      model: string,
      sample: number,
      first_turn_cache_read?: number,
    ): ReviewerInstanceStats => ({
      reviewer: "correctness",
      chunk: 0,
      sample,
      model,
      tokens_est: 0,
      usage: { ...usage, ...(first_turn_cache_read === undefined ? {} : { first_turn_cache_read }) },
    });
    expect(
      prefixCacheMeasurement([
        instance("model-a", 0, 9),
        instance("model-a", 0, 9),
        instance("model-a", 1, 0),
        instance("model-b", 0, 3),
        instance("model-b", 1),
      ]),
    ).toEqual({ hits: 2, measured: 3 });
  });

  test("legacy required stage without metadata stays partial", () => {
    expect(completeRun({})).toEqual({
      status: "partial",
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    });
  });

  test("PR plan poll tip starts above 20 chunks", () => {
    expect(plannedPollTip(20)).toBeUndefined();
    expect(plannedPollTip(21)).toBe("tip: enable poll for per-push reviews");
  });

  test("cost guards prefer excessive cost, then enforce run limits", () => {
    expect(selectCostGuard({ planned: 3, maxPlannedRuns: 1, estimatedCost: 0.5, maxCost: 1 })?.reason).toBe(
      "size",
    );
    expect(selectCostGuard({ planned: 3, maxPlannedRuns: 1, estimatedCost: 0, maxCost: 0 })?.reason).toBe(
      "size",
    );
    expect(selectCostGuard({ planned: 3, maxPlannedRuns: 1, estimatedCost: 2, maxCost: 1 })?.reason).toBe(
      "cost",
    );
    expect(selectCostGuard({ planned: 3, maxPlannedRuns: 1, estimatedCost: null, maxCost: 1 })?.reason).toBe(
      "size",
    );
    expect(selectCostGuard({ planned: 3, maxPlannedRuns: 1, estimatedCost: 0.5 })?.reason).toBe("size");
    expect(
      selectCostGuard({ force: true, planned: 3, maxPlannedRuns: 1, estimatedCost: 2, maxCost: 1 }),
    ).toBeNull();
    expect(selectCostGuard({ planned: 1, maxPlannedRuns: 1, estimatedCost: 0.5, maxCost: 1 })).toBeNull();
    expect(selectCostGuard({ planned: 1, maxPlannedRuns: 1, estimatedCost: null, maxCost: 1 })).toBeNull();
  });
  for (const mode of ["branch", "pr"] as const) {
    test(`${mode} terminal omits cache alias for incomplete evidence but retains measured subtotal`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const stdout: string[] = [];
      const usage = { input: 3000, cache_read: 2000, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
      const runner = new FakeRunner([
        {
          text: "[]",
          tokens_est: 3001,
          steps: 1,
          usage,
          usageComplete: true,
          cached_input_tokens: 2000,
          cacheReadComplete: true,
        },
        {
          text: "[]",
          tokens_est: 1,
          steps: 1,
          usage: { ...usage, input: 0, cache_read: 0 },
          usageComplete: true,
          usageDetailsComplete: false,
          cacheReadComplete: false,
        },
      ]);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        documentation: { enabled: false },
        review: { gate: "off", walkthrough: false, reviewers: ["correctness"], samples: { correctness: 2 } },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      try {
        const common = {
          repo,
          state,
          runner,
          config,
          context: ctx(),
          noCache: true,
          runId: `cache-subtotal-${mode}`,
          outputFormat: "json" as const,
          stdout: (line: string) => stdout.push(line),
        };
        if (mode === "branch") await runLocalReview({ ...common, mode, ref: "HEAD~1" });
        else
          await runPrReview({
            ...common,
            number: 1,
            dryRun: true,
            provider: new FakeVcs(repo),
            preparedInput: await preparedPr(repo),
          });
        const final = JSON.parse(stdout[0] as string);
        expect(final.stats).not.toHaveProperty("cached_input_tokens");
        expect(final.stats.usage_detail_complete).toBe(false);
        expect(final.stats.tokens_cache_read).toBe(2000);
        expect(state.getRun(`cache-subtotal-${mode}`)).toMatchObject({
          status: "completed",
          tokens_cache_read: 2000,
          successful: 2,
          failed: 0,
        });
        const completed = state
          .listOutputEvents(`cache-subtotal-${mode}`)
          .map(({ event }) => event)
          .find((event) => event.type === "run.completed");
        expect(completed?.type).toBe("run.completed");
        if (completed?.type !== "run.completed") throw new Error("missing completion");
        expect(completed.stats).not.toHaveProperty("cached_input_tokens");
        expect(completed.stats.tokens_cache_read).toBe(2000);
        const instances = state.getRun(`cache-subtotal-${mode}`)?.instances ?? [];
        expect(instances.filter((instance) => instance.cached_input_tokens !== undefined)).toHaveLength(1);
        expect(
          instances.some(
            (instance) =>
              instance.usage_detail_complete === false && instance.cached_input_tokens === undefined,
          ),
        ).toBe(true);
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
  for (const mode of ["branch", "pr"] as const) {
    test(`${mode} failed review checkpoint preserves measured cache subtotal`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const usage = { input: 100, cache_read: 10, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
      const runner = new FakeRunner([
        new RunFailure(
          "malformed continuation",
          {
            usage,
            steps: 2,
            usageComplete: false,
            usageDetailsComplete: false,
            cacheReadComplete: false,
          },
          undefined,
          "auth",
        ),
      ]);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        documentation: { enabled: false },
        review: { gate: "off", walkthrough: false, reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const runId = `failed-cache-subtotal-${mode}`;
      try {
        const common = { repo, state, runner, config, context: ctx(), noCache: true, runId };
        const run =
          mode === "branch"
            ? runLocalReview({ ...common, mode, ref: "HEAD~1" })
            : runPrReview({
                ...common,
                number: 1,
                dryRun: true,
                provider: new FakeVcs(repo),
                preparedInput: await preparedPr(repo),
              });
        await expect(run).rejects.toThrow("ChatGPT login expired");
        expect(state.getRun(runId)).toMatchObject({
          status: "failed",
          cached_input_tokens: 0,
          tokens_cache_read: 10,
          cost_complete: 0,
        });
        const events = state.listOutputEvents(runId).map(({ event }) => event);
        const terminal = events.find((event) => event.type === "run.failed");
        expect(terminal?.type).toBe("run.failed");
        if (terminal?.type !== "run.failed") throw new Error("missing failed terminal");
        expect(terminal.stats).toMatchObject({
          // The alias is absent; tokens_cache_read retains the measured lower bound.
          tokens_cache_read: 10,
          cost_complete: false,
        });
        expect(terminal.stats).not.toHaveProperty("cached_input_tokens");
        expect(state.getRun(runId)?.instances[0]).toMatchObject({ usage_detail_complete: false });
        expect(state.getRun(runId)?.instances[0]?.cache_read_complete).toBe(false);
        expect(state.getRun(runId)?.instances[0]?.cached_input_tokens).toBeUndefined();
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }
  test("local plan reports derived default and configured caps", async () => {
    const repo = await repoWithChange();
    try {
      const plan = async (maxTurns?: number) => {
        const out: string[] = [];
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            review: {
              reviewers: ["correctness"],
              samples: { correctness: 1 },
              ...(maxTurns ? { max_turns: { correctness: maxTurns } } : {}),
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner: new FakeRunner(["[]"]),
          context: ctx(),
          staticRunner: staticResolver(),
          stdout: (line) => out.push(line),
        });
        return out.find((line) => line.startsWith("Plan: profile"));
      };
      expect(await plan()).toBe(
        "Plan: profile standard (selected by global: standard; high risk entries: 0), 1 chunks, 1 reviewers, routed tasks: correctness 1, cap: 45 turns / 300 s → 1 review runs + verify",
      );
      expect(await plan(17)).toContain("cap: 17 turns / 300 s");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR plan reports derived default cap", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const out: string[] = [];
    try {
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stdout: (line) => out.push(line),
      });
      expect(out.find((line) => line.startsWith("Plan: profile"))).toBe(
        "Plan: profile standard (selected by global: standard; high risk entries: 0), scope full (no prior head): 1 of 1 files, 1 chunks, 1 reviewers, routed tasks: correctness 1, cap: 45 turns / 300 s → 1 review runs + verify",
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR and local size thresholds use filtered source input (§55)", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const base = await preparedPr(repo);
      const [firstHunk] = base.hunks;
      if (!firstHunk) throw new Error("missing fixture hunk");
      const chunks = chunkReviewInput(base, new Map(), { maxFiles: 1, maxDiffLines: 2 });
      const config = (ignore: string[] = [], chunkMaxLines = 2) =>
        ConfigSchema.parse({
          hindsight: { enabled: false },
          review: {
            reviewers: ["correctness"],
            chunk_max_files: 1,
            chunk_max_lines: chunkMaxLines,
            ...(ignore.length ? { ignore } : {}),
          },
          review_explicit_overrides: ["reviewers", "chunk_max_files", "chunk_max_lines"],
        });
      const run = async (
        preparedInput: PreparedPrInput,
        ignore: string[] = [],
        chunkMaxLines = 2,
        correctnessSamples?: 3,
      ) => {
        const runner = new FakeRunner(["[]", "[]"]);
        const result = await runPrReview({
          number: 1,
          repo,
          preparedInput,
          exactChunks: chunks,
          config: config(ignore, chunkMaxLines),
          runner,
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          ...(correctnessSamples === undefined ? {} : { correctnessSamples }),
        });
        return { result, runner };
      };
      expect((await run(base)).runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
      const extra = {
        file: "b.ts",
        text: "@@ -1 +1 @@\n-old\n+new",
        new_start: 1,
        new_lines: 1,
        added_lines: [1],
      };
      const fileLarge = {
        ...base,
        changed_files: ["a.ts", "b.ts"],
        hunks: [...base.hunks, extra],
        full_added_lines: new Map([...base.full_added_lines, ["b.ts", [1]]]),
      };
      expect(
        (await run(fileLarge, [], 10)).runner.calls.filter((call) => call.agent === "reviewer"),
      ).toHaveLength(1);
      expect(
        (await run(fileLarge, [], 10, 3)).runner.calls.filter((call) => call.agent === "reviewer"),
      ).toHaveLength(3);
      expect(
        (
          await run({
            ...base,
            hunks: [
              {
                ...firstHunk,
                text: "@@ -1 +1,2 @@\n-old\n+two\n+three",
                new_lines: 2,
                added_lines: [1, 2],
              },
            ],
            full_added_lines: new Map([["a.ts", [1, 2]]]),
          })
        ).runner.calls.filter((call) => call.agent === "reviewer"),
      ).toHaveLength(1);
      expect(
        (await run(fileLarge, ["b.ts"], 10)).runner.calls.filter((call) => call.agent === "reviewer"),
      ).toHaveLength(2);
      const localRunner = new FakeRunner(["[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: config([], 1),
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(localRunner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);
  test("PR sample threshold counts source files and lines, not non-source churn", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const base = await preparedPr(repo);
      const run = async (sourceCount: number, sourceLines = 1, maxPlannedRuns = 40, scopedCount?: number) => {
        const files = [
          ...Array.from({ length: sourceCount }, (_, i) => `src/file-${i}.ts`),
          ...Array.from({ length: 9 }, (_, i) => `docs/file-${i}.md`),
          ...Array.from({ length: 5 }, (_, i) => `test/file-${i}.test.ts`),
          ...Array.from({ length: 5 }, (_, i) => `.github/workflows/file-${i}.yaml`),
          ...Array.from({ length: 13 }, (_, i) => `src/generated/file-${i}.ts`),
          "src/layout.generated.dart",
          "src/pubspec.lock",
          "src/mockup.html",
        ];
        const hunks = files.map((file) => {
          const lines = file.startsWith("src/") ? sourceLines : 100;
          return {
            file,
            text: `@@ -0,0 +1,${lines} @@\n${"+new\n".repeat(lines)}`,
            new_start: 1,
            new_lines: lines,
            added_lines: Array.from({ length: lines }, (_, i) => i + 1),
          };
        });
        const preparedInput = {
          ...base,
          changed_files: files,
          hunks: scopedCount === undefined ? hunks : hunks.slice(0, 1),
          ...(scopedCount === undefined
            ? {}
            : { scope: "incremental" as const, scoped_files: files.slice(0, scopedCount) }),
          full_added_lines: new Map(hunks.map((hunk) => [hunk.file, hunk.added_lines])),
        };
        // Isolate threshold routing from chunk layout: one real source chunk.
        const exactChunks = chunkReviewInput(
          { ...base, changed_files: [files[0] as string], hunks: hunks.slice(0, 1) },
          new Map(),
          { maxFiles: 12, maxDiffLines: 800 },
        );
        const runner = new FakeRunner(["[]", "[]"]);
        const runId = `source-threshold-${sourceCount}-${sourceLines}-${maxPlannedRuns}-${scopedCount}`;
        const result = await runPrReview({
          number: 1,
          repo,
          preparedInput,
          exactChunks,
          runner,
          state,
          runId,
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            // Artifacts remain non-source even when the owner disables default ignores.
            review: { reviewers: ["correctness"], max_planned_runs: maxPlannedRuns, ignore: [] },
            review_explicit_overrides: ["reviewers"],
          }),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
        });
        return {
          result,
          row: state.getRun(runId),
          calls: runner.calls.filter((call) => call.agent === "reviewer"),
        };
      };
      const small = await run(9);
      expect(small.calls).toHaveLength(2);
      expect(small.row).toMatchObject({ samples: 2, planned: 2, status: "completed" });
      const incremental = await run(13, 1, 40, 1);
      expect(incremental.calls).toHaveLength(2);
      expect(incremental.result.exitCode).toBe(0);
      expect(incremental.row).toMatchObject({ samples: 2, planned: 2, status: "completed" });
      // Explicitly scoped hunkless source changes still count toward the file limit.
      const hunkless = await run(13, 1, 40, 13);
      expect(hunkless.calls).toHaveLength(1);
      expect(hunkless.row).toMatchObject({ samples: 1, planned: 1, status: "completed" });
      const large = await run(13);
      expect(large.calls).toHaveLength(1);
      expect(large.row).toMatchObject({ samples: 1, planned: 1, status: "completed" });
      expect((await run(9, 89)).calls).toHaveLength(1);
      const refused = await run(9, 1, 1);
      expect(refused.result).toMatchObject({ exitCode: 2, refusalReason: "size", plannedRuns: 4 });
      expect(refused.calls).toHaveLength(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("§55 local source sampling preserves precedence, scans, routed guards and cache safety", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const base = await preparedPr(repo);
      // Keep staged/changes fixtures nontrivial under the real whitespace-only guard.
      await writeFile(join(repo, "a.ts"), "one\ntwo\nthree\nfour\n");
      await git(repo, ["add", "a.ts"]);
      let sequence = 0;
      const run = async (
        options: {
          sourceCount?: number;
          sourceLines?: number;
          maxFiles?: number;
          maxLines?: number;
          ignore?: string[];
          samples?: number;
          profile?: string;
          mode?: "branch" | "staged" | "commit" | "changes" | "scan";
          work?: "body" | "file-level";
          light?: boolean;
          security?: boolean;
          maxRuns?: number;
          cache?: boolean;
        } = {},
      ) => {
        const { sourceCount = 9, sourceLines = 1, mode = "branch" } = options;
        const files = [
          "a.ts",
          ...Array.from({ length: sourceCount - 1 }, (_, i) => `src/file-${i}.ts`),
          ...Array.from({ length: 9 }, (_, i) => `docs/file-${i}.md`),
          ...Array.from({ length: 5 }, (_, i) => `test/file-${i}.test.ts`),
          ...Array.from({ length: 5 }, (_, i) => `.github/workflows/file-${i}.yaml`),
        ];
        const hunks = files.map((file, index) => ({
          file,
          text: `@@ -0,0 +1,${index < sourceCount ? sourceLines : 100} @@\n${"+new\n".repeat(index < sourceCount ? sourceLines : 100)}`,
          new_start: 1,
          new_lines: index < sourceCount ? sourceLines : 100,
          added_lines: [1],
        }));
        const input = {
          ...base,
          // Producers materialize changes as staged and commit reviews as branch snapshots.
          mode: mode === "changes" ? "staged" : mode === "commit" ? "branch" : mode,
          changed_files: files,
          hunks,
          prepared_changes: [],
          ...(mode === "scan" ? { files: [], exclusions: [] } : {}),
        };
        const chunks = chunkReviewInput(
          { ...base, changed_files: ["a.ts"], hunks: hunks.slice(0, 1) },
          new Map(),
          { maxFiles: 12, maxDiffLines: 800 },
        ).map((chunk) => ({
          ...chunk,
          ...(options.light ? { chunk: { ...chunk.chunk, gate_treatment: "light" as const } } : {}),
          ...(options.work === "body"
            ? {
                work: {
                  kind: "body" as const,
                  semantic_id: "body",
                  file: "a.ts",
                  file_end: 1,
                  declarations: [],
                  ranges: [{ start: 1, end: 1 }],
                  owned_added: [{ start: 1, end: 1 }],
                  header: { file: "a.ts", start: 1, end: 1, text: "new" },
                },
              }
            : options.work === "file-level"
              ? {
                  work: {
                    kind: "file-level" as const,
                    semantic_id: "file",
                    file: "a.ts",
                    file_end: 1,
                    exports: [],
                    callers: { status: "unavailable" as const, callers: [] as [] },
                  },
                }
              : {}),
        }));
        const runner = new FakeRunner(["[]", "[]", "[]"], undefined, undefined, undefined, true);
        const runId = `local-source-threshold-${++sequence}`;
        const events: string[] = [];
        const estimates = spyOn(state, "estimatedReviewCost");
        const result = await runIsolatedLocalReview({
          repo,
          mode,
          preparedInput: input,
          exactChunks: chunks,
          runner,
          state,
          runId,
          noCache: !options.cache,
          outputFormat: "json",
          stdout: (line) => events.push(line),
          ...(options.profile ? { profile: options.profile } : {}),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            review: {
              reviewers: ["correctness"],
              gate: "off",
              walkthrough: false,
              second_sample: options.security ? "risk" : "all",
              ignore: options.ignore ?? [],
              chunk_max_files: options.maxFiles ?? 12,
              chunk_max_lines: options.maxLines ?? 800,
              max_planned_runs: options.maxRuns ?? 40,
              max_cost_usd: 100,
              ...(options.samples === undefined ? {} : { samples: { correctness: options.samples } }),
            },
            review_explicit_overrides: [
              "reviewers",
              "chunk_max_files",
              "chunk_max_lines",
              ...(options.samples === undefined ? [] : ["samples"]),
            ],
            ...(options.security ? { repos: [{ path: repo, security_paths: ["a.ts"] }] } : {}),
          }),
          context: ctx("none"),
          staticRunner: staticResolver(),
        });
        const estimatedInstances = estimates.mock.calls.flatMap(([input]) =>
          input.reviewers
            .filter(({ reviewer }) => reviewer === "correctness")
            .map(({ instances }) => instances),
        );
        estimates.mockRestore();
        return {
          result,
          row: state.getRun(runId),
          calls: runner.calls.filter((call) => call.agent === "reviewer"),
          estimatedInstances,
        };
      };
      const small = await run();
      expect(small.calls).toHaveLength(2); // 9 source + 19 non-source is small.
      expect(small.row).toMatchObject({ samples: 2, planned: 2, status: "completed" });
      expect(small.estimatedInstances).toContain(2);
      expect((await run({ sourceCount: 12 })).calls).toHaveLength(2);
      expect((await run({ sourceCount: 1, sourceLines: 800 })).calls).toHaveLength(2);
      const large = await run({ sourceCount: 13 });
      expect(large.calls).toHaveLength(1);
      expect(large.row).toMatchObject({ samples: 1, planned: 1, status: "completed" });
      expect(large.estimatedInstances).toContain(1);
      expect((await run({ sourceCount: 1, sourceLines: 801 })).calls).toHaveLength(1);
      expect((await run({ sourceCount: 13, ignore: ["src/file-11.ts"] })).calls).toHaveLength(2);
      for (const mode of ["staged", "commit", "changes"] as const)
        expect((await run({ sourceCount: 13, mode })).calls).toHaveLength(1);
      expect((await run({ sourceCount: 13, samples: 3 })).calls).toHaveLength(3);
      expect((await run({ sourceCount: 13, profile: "deep" })).calls).toHaveLength(2);
      expect((await run({ sourceCount: 13, work: "file-level", samples: 3 })).calls).toHaveLength(1);
      expect((await run({ light: true })).calls).toHaveLength(1);
      expect((await run({ sourceCount: 13, light: true, samples: 3 })).calls).toHaveLength(3);
      expect((await run({ work: "body" })).calls).toHaveLength(2);
      expect((await run({ sourceCount: 13, work: "body" })).calls).toHaveLength(1);
      // Like §39 PR routing, size reduction precedes risk/security second-sample selection.
      expect((await run({ sourceCount: 13, security: true })).calls).toHaveLength(1);
      expect((await run({ sourceCount: 13, mode: "scan", work: "body" })).calls).toHaveLength(2);
      expect((await run({ sourceCount: 13, mode: "scan" })).calls).toHaveLength(1);
      const refused = await run({ maxRuns: 1 });
      expect(refused.result).toMatchObject({ exitCode: 2, maxPlannedRuns: 1, plannedRuns: 4 });
      expect(refused.calls).toHaveLength(0);
      expect((await run({ sourceCount: 13, maxRuns: 3 })).result.exitCode).toBe(0);
      // Existing cache groups are per-task: retain sample 0 across size changes,
      // but a newly required sample 1 must run when returning to small.
      const cachedLarge = await run({ cache: true, maxFiles: 8 });
      expect(cachedLarge.calls).toHaveLength(1);
      expect((await run({ cache: true, maxFiles: 8 })).calls).toHaveLength(0);
      expect((await run({ cache: true })).calls).toHaveLength(1);
      expect((await run({ cache: true })).calls).toHaveLength(0);
      expect((await run({ cache: true, maxFiles: 8 })).calls).toHaveLength(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 180_000);

  test("local verifies, merges static/risk, reports corrected line", async () => {
    const repo = await repoWithChange();
    try {
      const runner = new FakeRunner([json([finding("correctness", 2)])]);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
        repos: [
          { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
        ],
      });
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        failOn: "high",
        config,
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(result.exitCode).toBe(1);
      expect(result.findings).toBe(3);
      const verifierCalls = runner.calls.filter((call) => call.agent === "verifier");
      expect(verifierCalls).toHaveLength(2);
      expect(verifierCalls.some((call) => call.prompt.includes("# Documentation inventory"))).toBe(true);
      expect(verifierCalls.some((call) => !call.prompt.includes("# Documentation inventory"))).toBe(true);
      expect(runner.calls.find((call) => call.agent === "verifier")?.model).toBe(config.models.verifier);
      expect(await Bun.file(result.reportPath).text()).toContain("a\\.ts:3");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR review source-like JSON and runtime theme changes", async () => {
    const repo = await repoWithReviewableChanges();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const local = new FakeRunner(["[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: local,
        context: ctx("none"),
        staticRunner: staticResolver(),
      });
      const pr = new FakeRunner(["[]"]);
      await runPrReview({
        number: 1,
        repo,
        config,
        runner: pr,
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
      });
      expect(local.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(pr.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR summaries retain deduplicated working-tree rule shadow diagnostics", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      await mkdir(join(repo, "pkg"), { recursive: true });
      for (const path of [".revu.yaml", ".coderabbit.yaml", "pkg/.revu.yaml", "pkg/.coderabbit.yaml"])
        await Bun.write(join(repo, path), "reviews:\n  path_instructions: []\n");
      await Bun.write(join(repo, "a.ts"), "one\ntwo\nthree\nfour\n");
      await Bun.write(join(repo, "pkg/a.ts"), "one\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "shadow rules"]);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      });
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner(["[]"]),
        context: ctx(),
        staticRunner: staticResolver(),
      });
      const report = await Bun.file(local.reportPath).text();
      for (const diagnostic of [
        "Selection diagnostic: .revu.yaml: ignored .coderabbit.yaml",
        "Selection diagnostic: pkg/.revu.yaml: ignored pkg/.coderabbit.yaml",
      ])
        expect(report.match(new RegExp(diagnostic, "g"))?.length).toBe(1);
      const provider = new FakeVcs(repo);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config,
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      const summary = provider.postCalls[0]?.summaryMarkdown ?? "";
      for (const diagnostic of [
        "Diagnostic: .revu.yaml: ignored .coderabbit.yaml",
        "Diagnostic: pkg/.revu.yaml: ignored pkg/.coderabbit.yaml",
      ])
        expect(summary.match(new RegExp(diagnostic, "g"))?.length).toBe(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("root rule shadow diagnostic persists when only nested configuration is reviewed", async () => {
    const repo = await repoWithNestedConfigChange();
    const state = await StateDb.open(":memory:");
    const localEvents: string[] = [];
    const prEvents: string[] = [];
    const diagnostic = ".revu.yaml: ignored .coderabbit.yaml";
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      github: { approve: "shadow" },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
    });
    try {
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner(["[]"]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => localEvents.push(line),
        state,
        runId: "nested-shadow-local",
      });
      const report = await Bun.file(local.reportPath).text();
      expect(report.match(new RegExp(`Selection diagnostic: ${diagnostic}`, "g"))?.length).toBe(1);
      const localCompleted = state
        .listOutputEvents("nested-shadow-local")
        .find(({ event }) => event.type === "run.completed");
      expect(localCompleted?.event).toMatchObject({ stats: { selection_diagnostics: [diagnostic] } });
      const localStreamCompleted = localEvents
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(localStreamCompleted?.stats.selection_diagnostics).toEqual([diagnostic]);

      const provider = new FakeVcs(repo);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config,
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => prEvents.push(line),
        state,
        runId: "nested-shadow-pr",
      });
      const summary = provider.postCalls[0]?.summaryMarkdown ?? "";
      expect(summary.match(new RegExp(`Diagnostic: ${diagnostic}`, "g"))?.length).toBe(1);
      expect(summary).toContain("Approval (shadow): would approve — no blocking findings");
      const prCompleted = state
        .listOutputEvents("nested-shadow-pr")
        .find(({ event }) => event.type === "run.completed");
      expect(prCompleted?.event).toMatchObject({
        stats: {
          selection_diagnostics: [diagnostic],
          approval: {
            mode: "shadow",
            decision: "would_approve",
            reason: "no_blocking_findings",
            blocking: 0,
          },
        },
      });
      const prStreamCompleted = prEvents
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(prStreamCompleted?.stats.selection_diagnostics).toEqual([diagnostic]);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local high risk retains frozen §14q deep escalation", async () => {
    const repo = await repoWithChange();
    try {
      const runner = new FakeRunner(["[]", "[]", "[]", "[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner,
        context: ctx("high"),
        staticRunner: staticResolver(),
      });
      expect(runner.calls.filter((c) => c.agent === "reviewer")).toHaveLength(3);
      expect(runner.calls.some((c) => c.prompt.includes("Role instructions: security"))).toBe(true);
      const state = await StateDb.open(":memory:");
      const prRunner = new FakeRunner(["[]", "[]", "[]"]);
      const plans: string[] = [];
      try {
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config: ConfigSchema.parse({ hindsight: { enabled: false } }),
          runner: prRunner,
          provider: new FakeVcs(repo),
          context: ctx("high"),
          staticRunner: staticResolver(),
          state,
          stdout: (line) => plans.push(line),
        });
        expect(plans.find((line) => line.startsWith("Plan: profile"))).toContain("profile standard");
        expect(prRunner.calls.some((c) => c.prompt.includes("Role instructions: security"))).toBe(false);
      } finally {
        state.close();
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local partial Git risk stays standard and does not fail high risk", async () => {
    const repo = await repoWithChange();
    const stderr: string[] = [];
    try {
      const runner = new FakeRunner(["[]", "[]"]);
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        failOn: "high",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { samples: { correctness: 1 } },
          review_explicit_overrides: ["samples"],
        }),
        runner,
        context: partialGit(),
        staticRunner: staticResolver(),
        outputFormat: "text",
        stderr: (line) => stderr.push(line),
      });
      expect(result.exitCode).toBe(0);
      expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(stderr.join("\n")).toContain("escalation: not eligible (risk partial, provider git)");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local global deep profile fans out without CLI or operational overrides", async () => {
    const repo = await repoWithChange();
    try {
      const runner = new FakeRunner(["[]", "[]", "[]", "[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { profile: "deep", escalate_on_risk: false },
        }),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(runner.calls.filter((c) => c.agent === "reviewer")).toHaveLength(3);
      expect(runner.calls.some((c) => c.prompt.includes("Role instructions: guidelines"))).toBe(false);
      expect(runner.calls.some((c) => c.prompt.includes("Role instructions: security"))).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test.serial("pr closes owned db when default provider construction fails", async () => {
    const repo = await repoWithChange();
    const originalOpen = StateDb.open;
    let closes = 0;
    StateDb.open = async () =>
      ({
        close: () => {
          closes += 1;
        },
      }) as StateDb;
    const config = ConfigSchema.parse({ github: { auth: "gh" } });
    (config.github as { auth: "app" | "gh"; app_id?: number }).auth = "app";
    try {
      await expect(runPrReview({ number: 1, repo, config })).rejects.toThrow(/app_id/);
      expect(closes).toBe(1);
    } finally {
      StateDb.open = originalOpen;
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("pr max cost refuses from the last-20-run median unless forced", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      profiles: { standard: { verify: false } },
      review: { reviewers: ["correctness"], max_cost_usd: 1 },
      review_explicit_overrides: ["reviewers"],
    });
    try {
      // This fixture isolates historical admission, not missing post-inference telemetry.
      const measuredUsage = { input: 100, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 };
      const noHistoryState = await StateDb.open(":memory:");
      try {
        const noHistory = new FakeRunner(["[]"], measuredUsage, 3, {}, true);
        expect(
          (
            await runPrReview({
              number: 1,
              repo,
              dryRun: true,
              config,
              runner: noHistory,
              provider: new FakeVcs(repo),
              context: ctx(),
              staticRunner: staticResolver(),
              state: noHistoryState,
              runId: "no-history-complete",
            })
          ).exitCode,
        ).toBe(0);
        expect(noHistory.calls).toHaveLength(2);
        expect(noHistoryState.getRun("no-history-complete")).toMatchObject({
          status: "completed",
          cost_complete: 1,
          tokens_input: 200,
          tokens_output: 4,
        });
      } finally {
        noHistoryState.close();
      }
      state.startRun({
        id: "history",
        repo: "owner/name",
        pr: 1,
        mode: "pr",
        models: config.models,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 0,
            model: "costly",
            usage: { input: 2_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
            usage_complete: true,
          },
        ],
      });
      state.finishRun("history", { cost_usd: 2 });
      state.startRun({
        id: "aborted",
        repo: "owner/name",
        pr: 2,
        mode: "pr",
        models: config.models,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 0,
            usage: { input: 100_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          },
        ],
      });
      state.finishRun("aborted", { status: "aborted", cost_usd: 100 });
      state.startRun({ id: "continuity-refusal-seed", repo: "owner/name", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: "a".repeat(40),
        summary_comment_id: "continuity",
        run_id: "continuity-refusal-seed",
        findings: [],
        continuity: {
          base_sha: "b".repeat(40),
          tree_sha: "c".repeat(40),
          blobs_json: JSON.stringify({ version: 1, blobs: { "a.ts": "d".repeat(40) } }),
        },
      });
      const continuityBefore = state.getPrState("owner/name", 1);
      const blocked = new FakeRunner(["[]"]);
      const refused = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: blocked,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "cost-pr",
      });
      expect(refused.exitCode).toBe(2);
      expect(refused.text).toContain("estimated cost $4.00");
      expect(blocked.calls).toHaveLength(0);
      expect(state.getRun("cost-pr")).toMatchObject({
        status: "refused",
        profile: "standard",
        planned: 2,
        samples: 2,
      });
      expect(state.getRun("cost-pr")?.skipped).toMatchObject({ refusal: { reason: "cost" } });
      expect(state.getPrState("owner/name", 1)).toEqual(continuityBefore);
      expect(state.listRuns({ repo: "owner/name" }).filter((run) => run.id === "cost-pr")).toHaveLength(1);
      expect(state.getBenchmarkSnapshot("cost-pr")).toBeNull();
      expect(state.listOutputEvents("cost-pr").at(-1)?.event).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: { refusal: { reason: "cost" } },
      });
      const forced = new FakeRunner(["[]"], measuredUsage, 3, {}, true);
      expect(
        (
          await runPrReview({
            number: 1,
            repo,
            dryRun: true,
            force: true,
            runId: "forced-history-complete",
            config,
            runner: forced,
            provider: new FakeVcs(repo),
            context: ctx(),
            staticRunner: staticResolver(),
            state,
          })
        ).exitCode,
      ).toBe(0);
      expect(forced.calls).toHaveLength(2);
      expect(state.getRun("forced-history-complete")).toMatchObject({
        status: "completed",
        cost_complete: 1,
        tokens_input: 200,
        tokens_output: 4,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  for (const mixed of [false, true]) {
    test(`pr notional cost history refuses subsequent model dispatch (mixed API: ${mixed})`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "notional" },
        prices: { notional: { input: 1.25, output: 2 } },
        profiles: { standard: { verify: false } },
        review: { gate: "off", reviewers: ["correctness"], samples: { correctness: mixed ? 2 : 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const subscription: RunResult = {
        text: "[]",
        tokens_est: 1,
        steps: 1,
        usage,
        usageComplete: true,
        billing: "subscription",
        endpoint: "codex",
      };
      const history = new FakeRunner([
        subscription,
        ...(mixed
          ? [
              {
                ...subscription,
                billing: "api" as const,
                endpoint: "paid",
                fallback_from: "codex",
                cost_reported: 0.5,
              },
            ]
          : []),
      ]);
      try {
        const common = {
          number: 1,
          repo,
          dryRun: true,
          config,
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        };
        const completed = await runPrReview({
          ...common,
          runner: history,
          runId: "notional-history",
          preparedInput: await preparedPr(repo),
        });
        expect(completed.exitCode).toBe(0);
        expect(history.calls).toHaveLength(mixed ? 2 : 1);
        expect(state.getRun("notional-history")).toMatchObject({
          status: "completed",
          cost_usd: mixed ? 1.75 : 1.25,
          cost_components: {
            subscription: { cost_usd: 1.25, cost_complete: true },
            ...(mixed ? { api: { cost_usd: 0.5, cost_complete: true } } : {}),
          },
        });
        // Reused chunks create no physical instances and must not dilute history.
        state.startRun({ id: "zero-spend-cache", repo: "owner/name", mode: "pr" });
        state.finishRun("zero-spend-cache", {
          cost_usd: 0,
          cost_complete: true,
          cost_components: {},
          chunks_reused: 1,
        });
        const blocked = new FakeRunner([subscription]);
        const refused = await runPrReview({
          ...common,
          config: { ...config, review: { ...config.review, max_cost_usd: 1 } },
          runner: blocked,
          runId: "notional-refused",
          preparedInput: await preparedPr(repo),
        });
        expect(refused.exitCode).toBe(2);
        expect(refused.text).toContain(`estimated cost $${mixed ? "2.50" : "1.25"}`);
        expect(blocked.calls).toEqual([]);
        expect(state.getRun("notional-refused")).toMatchObject({ status: "refused" });
        expect(state.getRun("notional-refused")?.skipped).toMatchObject({ refusal: { reason: "cost" } });
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test("PR gate-on final cost includes fix inventory and checks", async () => {
    const repo = await repoWithFixedLineChange();
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const fingerprint = "c".repeat(40);
    const estimates: Array<{ reviewer: string; instances: number }> = [];
    state.estimatedReviewCost = ({ reviewers }) => {
      estimates.push(...reviewers.map(({ reviewer, instances }) => ({ reviewer, instances })));
      return reviewers.reduce((total, { instances }) => total + instances, 0);
    };
    try {
      await git(repo, ["reset", "--soft", "HEAD~1"]);
      await Bun.write(join(repo, "a.ts"), "one\nTWO\nexport function value() { return 3; }\n");
      await git(repo, ["add", "a.ts"]);
      await git(repo, ["commit", "-m", "fix"]);
      await seedFixCheck(state, repo, "final-cost-seed", fingerprint);
      const runner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]']);
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        profile: "standard",
        runId: "final-cost-refusal",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          models: { correctness: "metered", verifier: "metered" },
          prices: { metered: { input: 1, output: 1 } },
          review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 }, max_cost_usd: 3 },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner,
        provider: fixCheckProvider(repo, fingerprint),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: await preparedPr(repo, {
          hunks: [
            {
              file: "a.ts",
              text: "@@ -2 +2,2 @@\n-two\n+TWO\n+export function value() { return 3; }",
              new_start: 2,
              new_lines: 2,
              added_lines: [2, 3],
            },
          ],
          full_added_lines: new Map([["a.ts", [2, 3]]]),
        }),
      });
      expect(result).toMatchObject({ exitCode: 2 });
      expect(result.text).toContain("estimated cost $5.00");
      expect(state.getRun("final-cost-refusal")?.skipped).toMatchObject({ refusal: { reason: "cost" } });
      expect(runner.calls).toEqual([]);
      expect(estimates.filter(({ reviewer }) => reviewer === "verifier").at(-1)?.instances).toBe(4);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 15_000);
  test("local max cost refuses from reviewer history when verifier history is unavailable", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      review: { reviewers: ["correctness"], max_cost_usd: 1, samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const noHistoryState = await StateDb.open(":memory:");
      try {
        const noHistory = new FakeRunner(
          ["[]"],
          { input: 100, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
          3,
          {},
          true,
        );
        expect(
          (
            await runIsolatedLocalReview({
              mode: "branch",
              ref: "HEAD~1",
              repo,
              config,
              runner: noHistory,
              runId: "local-history-complete",
              context: ctx(),
              staticRunner: staticResolver(),
              state: noHistoryState,
            })
          ).exitCode,
        ).toBe(0);
        expect(noHistory.calls).toHaveLength(1);
        expect(noHistoryState.getRun("local-history-complete")).toMatchObject({
          cost_complete: 1,
          tokens_input: 100,
          tokens_output: 2,
        });
      } finally {
        noHistoryState.close();
      }
      state.startRun({
        id: "history",
        repo: "owner/name",
        mode: "branch",
        models: config.models,
        instances: [
          {
            reviewer: "correctness",
            chunk: 1,
            sample: 1,
            tokens_est: 0,
            model: "costly",
            usage: { input: 2_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
            usage_complete: true,
          },
        ],
      });
      state.finishRun("history", { cost_usd: 2 });
      const blocked = new FakeRunner(["[]"]);
      const refused = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: blocked,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "cost-local",
      });
      expect(refused.exitCode).toBe(2);
      expect(refused.text).toContain("estimated cost $2.00");
      expect(blocked.calls).toHaveLength(0);
      expect(state.getRun("cost-local")).toMatchObject({
        status: "refused",
        profile: "standard",
        planned: 3,
        samples: 1,
      });
      expect(refused.plannedRuns).toBe(3);
      expect(state.getRun("cost-local")?.skipped).toMatchObject({ refusal: { reason: "cost" } });
      expect(state.listRuns({ repo: "owner/name" }).filter((run) => run.id === "cost-local")).toHaveLength(1);
      expect(state.listOutputEvents("cost-local").at(-1)?.event).toMatchObject({
        type: "run.completed",
        exit_code: 2,
        stats: { tasks_total: 1, refusal: { planned: 3, reason: "cost" } },
      });
      const forced = new FakeRunner(
        ["[]"],
        { input: 100, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
        3,
        {},
        true,
      );
      expect(
        (
          await runIsolatedLocalReview({
            mode: "branch",
            ref: "HEAD~1",
            repo,
            force: true,
            config,
            runner: forced,
            runId: "local-forced-complete",
            context: ctx(),
            staticRunner: staticResolver(),
            state,
          })
        ).exitCode,
      ).toBe(0);
      expect(forced.calls).toHaveLength(1);
      expect(state.getRun("local-forced-complete")).toMatchObject({
        cost_complete: 1,
        tokens_input: 100,
        tokens_output: 2,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("pr dry-run orchestrates context, configured reviewers, verifier, summary state", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const out: string[] = [];
    try {
      const runner = new FakeRunner([json([finding("correctness", 2)]), new Error("guidelines down")]);
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness", "guidelines"] },
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
        }),
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(out),
        state,
        stdout: (s) => out.push(s),
      });
      expect(result.posted).toBe(false);
      expect(result.findings).toBeGreaterThanOrEqual(2);
      expect(runner.calls.some((c) => c.agent === "reviewer")).toBe(true);
      expect(runner.calls.some((c) => c.prompt.includes("Role instructions: guidelines"))).toBe(false);
      expect(runner.calls.some((c) => c.prompt.includes("risk summary"))).toBe(true);
      expect(runner.calls.some((c) => c.prompt.includes("static body"))).toBe(true);
      expect(out.join("\n")).toContain("Reviewer guidelines skipped: 1");
      expect(state.getPrState("owner/name", 1)).toBeNull();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR dry-run labels downgraded unsure findings safely", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const out: string[] = [];
    const fake = new FakeRunner([json([{ ...finding("correctness", 2), severity: "medium" }])]);
    const runner: Runner = {
      name: fake.name,
      check: () => fake.check(),
      signature: (...args) => fake.signature(...args),
      run: async (opts) => {
        const result = await fake.run(opts);
        if (opts.agent !== "verifier" || opts.prompt.startsWith("# Documentation inventory")) return result;
        return {
          ...result,
          text: JSON.stringify(
            JSON.parse(result.text).map((item: object) => ({
              ...item,
              verdict: "unsure",
              reason: "Read limit\n<unknown>\u001b[31m",
            })),
          ),
        };
      },
    };
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runner,
        state,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 1 }, walkthrough: false },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        stdout: (line) => out.push(line),
      });
      expect(result.posted).toBe(false);
      expect(out.join("\n")).toContain("verifier unsure: Read limit unknown [31m");
      expect(out.join("\n")).not.toContain("\u001b");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("pr post records comment ids and skips duplicate inline comments", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    try {
      const opts = {
        number: 1,
        repo,
        post: true,
        full: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)]), json([finding("correctness", 2)])]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      };
      const first = await runPrReview({ ...opts, runId: "posted-first" });
      const second = await runPrReview({ ...opts, runId: "posted-second" });
      expect(first.inline).toBe(2);
      expect(second.inline).toBe(0);
      expect(provider.postCalls.map((call) => call.comments.length)).toEqual([2, 0]);
      expect(state.postedFingerprints("owner/name", 1).size).toBe(2);
      expect(state.getPrState("owner/name", 1)?.summary_comment_id).toBe("s2");
      const posted = state.postedFingerprints("owner/name", 1);
      expect(
        state
          .getBenchmarkSnapshot("posted-second")
          ?.snapshot.predictions.some(
            (prediction) => prediction.fingerprint !== null && posted.has(prediction.fingerprint),
          ),
      ).toBeTrue();
      expect(state.getBenchmarkSnapshot("posted-second")?.snapshot.complete).toBeTrue();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test("partial local and PR runs preserve observed benchmark evidence without posting", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness", "guidelines"], samples: { correctness: 1, guidelines: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const partialRunner = () =>
      new FakeRunner([json([finding("correctness", 2)])], undefined, 3, {}, undefined, (opts) =>
        opts.agent === "verifier" && !opts.prompt.includes("# Documentation inventory")
          ? new Error("verifier down")
          : undefined,
      );
    try {
      await writeFile(
        join(repo, ".coderabbit.yaml"),
        "reviews:\n  path_instructions:\n    - path: a.ts\n      instructions: check it\n",
      );
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId: "partial-local-snapshot",
        config,
        runner: partialRunner(),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(local).toMatchObject({ exitCode: 2, runStatus: "partial" });
      const localSnapshot = state.getBenchmarkSnapshot("partial-local-snapshot")?.snapshot;
      expect(localSnapshot).toMatchObject({
        complete: false,
        completeness_reasons: ["prediction snapshot incomplete"],
      });
      expect(localSnapshot?.predictions).toHaveLength(2);

      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "partial-pr-snapshot",
        config,
        runner: partialRunner(),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(pr).toMatchObject({ exitCode: 2, posted: false, runStatus: "partial" });
      expect(provider.postCalls).toHaveLength(0);
      const prSnapshot = state.getBenchmarkSnapshot("partial-pr-snapshot")?.snapshot;
      if (!prSnapshot?.head_sha || !prSnapshot.target_base_sha)
        throw new Error("missing partial PR snapshot identity");
      expect(prSnapshot).toMatchObject({
        complete: false,
        completeness_reasons: ["prediction snapshot incomplete"],
      });
      expect(prSnapshot.predictions).toHaveLength(2);
      const scored = scoreGolden(
        parseGolden({
          version: 1,
          repo: "owner/name",
          pr: 1,
          head_sha: prSnapshot.head_sha,
          base_sha: prSnapshot.target_base_sha,
          captured_at: "2026-01-01T00:00:00.000Z",
          complete: true,
          entries: [],
        }),
        prSnapshot,
      );
      expect(scored).toMatchObject({ status: "unscorable" });
      expect(scored.reasons).toContain("prediction snapshot incomplete");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test("pr post persists prepared head blobs as finding anchors", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    try {
      const input = await preparedPr(repo);
      for (const [number, head_blobs, expectedBlob] of [
        [1, input.head_blobs ?? null, input.head_blobs?.get("a.ts") ?? null],
        [2, new Map<string, string>(), null],
      ] as const) {
        await runPrReview({
          number,
          repo,
          post: true,
          config: continuityConfig(repo),
          runner: new FakeRunner([json([finding("correctness", 1)])]),
          provider,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          runId: `anchor-${number}`,
          preparedInput: { ...input, pr: number, head_blobs },
        });
        const fingerprint = provider.postCalls.at(-1)?.comments[0]?.fingerprint;
        if (!fingerprint) throw new Error("missing posted finding");
        expect(state.lookupFeedbackState({ repo: "owner/name", pr: number, fingerprint })?.current_sha).toBe(
          input.head_sha,
        );
        expect(state.lookupFeedbackState({ repo: "owner/name", pr: number, fingerprint })?.current_blob).toBe(
          expectedBlob,
        );
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("regular PR post counts all final findings when only some comment IDs are returned", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runId = "regular-post-finding-count";
    const provider = new FakeVcs(repo);
    provider.postReview = async (_ref, opts) => {
      provider.postCalls.push(opts);
      return {
        commentIds: Object.fromEntries(
          opts.comments.slice(0, 1).map((comment) => [comment.fingerprint, "posted-comment"]),
        ),
        summaryId: "summary",
      };
    };
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        runId,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)])]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(result.posted).toBeTrue();
      const comments = provider.postCalls[0]?.comments ?? [];
      expect(comments).toHaveLength(2);
      const events = state.listOutputEvents(runId).map(({ event }) => event);
      const findings = events.filter((event) => event.type === "finding.added");
      expect(findings).toHaveLength(2);
      const terminal = events.at(-1);
      if (terminal?.type !== "run.completed") throw new Error("missing completion");
      expect(terminal.stats.findings_n).toBe(findings.length);
      expect(result.findings).toBe(findings.length);
      expect(state.getRun(runId)?.findings_n).toBe(findings.length);
      expect(state.postedFingerprints("owner/name", 1)).toEqual(
        new Set(comments.slice(0, 1).map((comment) => comment.fingerprint)),
      );
      for (const [index, comment] of comments.entries()) {
        const persisted = state.lookupFeedbackState({
          repo: "owner/name",
          pr: 1,
          fingerprint: comment.fingerprint,
        });
        if (index === 0) expect(persisted?.comment_id).toBe("posted-comment");
        else expect(persisted).toBeNull();
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("pr post with missing comment ids warns and still finishes state", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo, true);
    const out: string[] = [];
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)])]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stdout: (s) => out.push(s),
      });
      expect(result.posted).toBe(true);
      expect(out.join("\n")).toContain("Warning: missing 2 posted comment ids");
      expect(state.getPrState("owner/name", 1)?.summary_comment_id).toBe("s1");
      expect(state.postedFingerprints("owner/name", 1).size).toBe(0);
      const post = provider.postCalls[0];
      expect(post?.reviewBody?.context).toMatchObject({
        baseSha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
        headSha: post?.commitId,
        profile: "standard",
        scope: "full",
        runId: result.runId,
        status: "completed",
      });
      expect(post?.reviewBody?.context.skippedReason).toBeUndefined();
      expect(post?.reviewBody?.findings.map((item) => item.fingerprint)).toEqual(
        post?.comments.map((item) => item.fingerprint),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local docs reach risk and cheap routing can yield zero tasks", async () => {
    const repo = await repoWithDocChange();
    const events: string[] = [];
    const state = await StateDb.open(":memory:");
    const staticInputs: string[][] = [];
    const riskInputs: string[][] = [];
    try {
      const runner = new FakeRunner(["[]"]);
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
        }),
        runner,
        context: ctxSpy(riskInputs),
        staticRunner: inputSpyStatic(staticInputs),
        outputFormat: "stream-json",
        stdout: (s) => events.push(s),
        state,
        runId: "local-trivial-events",
      });
      expect(result.exitCode).toBe(0);
      expect(staticInputs).toEqual([["README.md"]]);
      expect(riskInputs).toEqual([["README.md"]]);
      expect(runner.calls).toHaveLength(0);
      expect(await Bun.file(result.reportPath).text()).not.toContain("Skipped review");
      expect(events.map((line) => JSON.parse(line).type)).not.toContain("run.skipped");
      expect(state.listOutputEvents("local-trivial-events").map(({ event }) => event)).toEqual(
        events.map((line) => JSON.parse(line)),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local docs full policy runs without force", async () => {
    const repo = await repoWithDocChange();
    try {
      const runner = new FakeRunner([json([finding("correctness", 1)])]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], review_tests: "full" },
          review_explicit_overrides: ["reviewers"],
        }),
        runner,
        context: ctx("none"),
        staticRunner: staticResolver(),
      });
      expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(runner.calls.filter((call) => call.agent === "verifier")).toHaveLength(2);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR selection filters static, risk, and review inputs and completes after an EOF drop", async () => {
    const repo = await repoWithIgnoredChange();
    const state = await StateDb.open(":memory:");
    const staticInputs: string[][] = [];
    const riskInputs: string[][] = [];
    try {
      const runner = new FakeRunner([json([finding("correctness", 2)])]);
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], ignore: [] },
          review_explicit_overrides: ["reviewers"],
          repos: [
            {
              path: repo,
              ignore: ["ignored.ts"],
              static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }],
            },
          ],
        }),
        runner,
        provider: new FakeVcs(repo),
        context: ctxSpy(riskInputs),
        staticRunner: inputSpyStatic(staticInputs),
        state,
      });
      expect(result.exitCode).toBe(0);
      expect(result.findings).toBe(2); // Static and risk findings survive the LLM location drop.
      expect(staticInputs).toEqual([["a.ts"]]);
      expect(riskInputs).toEqual([["a.ts"]]);
      expect(runner.calls.every((call) => !call.prompt.includes("ignored.ts"))).toBe(true);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("original size guard blocks deep escalation while downstream input stays filtered", async () => {
    const repo = await repoWithIgnoredChange();
    const state = await StateDb.open(":memory:");
    const riskInputs: string[][] = [];
    try {
      const runner = new FakeRunner(["[]"]);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { escalate_max_files: 1 },
          repos: [{ path: repo, ignore: ["ignored.ts"] }],
        }),
        runner,
        provider: new FakeVcs(repo),
        context: {
          ...ctx("high"),
          riskReport: async (input) => {
            riskInputs.push(input.changed_files);
            return ctx("high").riskReport(input);
          },
        },
        staticRunner: inputSpyStatic([]),
        state,
      });
      expect(riskInputs).toEqual([["a.ts"]]);
      expect(runner.calls.some((call) => call.prompt.includes("Role instructions: security"))).toBe(false);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("first PR review skips fix checks and Since last review", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    try {
      expect(state.getPrState("owner/name", 1)).toBeNull();
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
        }),
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(provider.listThreadCalls).toBe(0);
      expect(result.text ?? "").not.toContain("Since last review");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR refusal reconciles seeded findings before refusing normal review", async () => {
    const repo = await repoWithFixedLineChange();
    const state = await StateDb.open(":memory:");
    const fingerprint = "1".repeat(40);
    const provider = new FakeVcs(repo, false, [
      {
        id: "t1",
        fingerprint,
        file: "a.ts",
        line: 2,
        resolved: false,
        comments: [
          {
            id: "c1",
            author: "revu",
            author_is_bot: true,
            body: `body\n\n<!-- revu:${fingerprint} -->`,
            created_at: "2026-01-01T00:00:00.000Z",
            path: "a.ts",
            original_line: 2,
            original_commit_id: null,
          },
        ],
      },
    ]);
    Object.assign(provider, {
      originalRefExcerpt: async (
        _ref: unknown,
        input: { sha: string; path: string; original_line: number },
      ) => ({
        status: "ok" as const,
        path: input.path,
        sha: input.sha,
        original_line: input.original_line,
        start_line: 1,
        end_line: 3,
        text: "one\ntwo\nthree",
      }),
    });
    const runner = new FakeRunner([
      JSON.stringify([{ id: fingerprint, status: "fixed", line: 2, reason: "fixed" }]),
    ]);
    try {
      state.startRun({ id: "seed", repo: "owner/name", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
        summary_comment_id: "seed",
        run_id: "seed",
        findings: [
          { finding: { ...finding("correctness", 2), fingerprint }, comment_id: "c1", thread_id: "t1" },
        ],
      });
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          github: { approve: "shadow" },
          repos: [{ path: repo, post: true }],
          review: { max_planned_runs: 1 },
        }),
        runner,
        provider,
        context: ctx("high"),
        staticRunner: staticResolver(),
        state,
        runId: "refusal",
      });
      expect(result.exitCode).toBe(2);
      expect(runner.calls).toHaveLength(0);
      expect(provider.listThreadCalls).toBe(1);
      expect(provider.replies).toHaveLength(0);
      expect(provider.resolved).toEqual([]);
      expect(provider.postCalls).toHaveLength(0);
      expect(state.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint })?.outcome).toBe("open");
      expect(state.getRun("refusal")).toMatchObject({ status: "refused", fix_checks: 0 });
      expect(
        state.listOutputEvents("refusal").find(({ event }) => event.type === "run.completed")?.event,
      ).toMatchObject({
        stats: { approval: { mode: "shadow", decision: "not_eligible", reason: "run_refused" } },
      });
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha).toBe(
        await gitOut(repo, ["rev-parse", "HEAD~1"]),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR re-review fetches all existing threads once", async () => {
    const repo = await repoWithFixedLineChange();
    const state = await StateDb.open(":memory:");
    const fingerprints = ["a".repeat(40), "b".repeat(40)];
    const provider = new FakeVcs(
      repo,
      false,
      fingerprints.map((fingerprint, index) => ({
        id: `t${index + 1}`,
        fingerprint,
        file: "a.ts",
        line: 2,
        resolved: false,
        comments: [
          {
            id: `c${index + 1}`,
            author: "revu",
            author_is_bot: true,
            body: `body\n\n<!-- revu:${fingerprint} -->`,
            created_at: "2026-01-01T00:00:00.000Z",
            path: "a.ts",
            original_line: 2,
            original_commit_id: "old",
          },
        ],
      })),
    );
    Object.assign(provider, {
      originalRefExcerpt: async (
        _ref: PrRef,
        input: { sha: string; path: string; original_line: number },
      ) => ({
        status: "ok" as const,
        path: input.path,
        sha: input.sha,
        original_line: input.original_line,
        start_line: 1,
        end_line: 3,
        text: "one\ntwo\nthree",
      }),
    });
    const calls: RunOptions[] = [];
    const runner: Runner = {
      name: "re-review-runner",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async (opts) => {
        calls.push(opts);
        if (opts.agent === "fix-verifier") {
          const fingerprint = fingerprints[0];
          if (!fingerprint) throw new Error("missing fingerprint");
          return fixCheckResult(fingerprint, {
            input: 0,
            cache_read: 0,
            cache_write: 0,
            output: 0,
            reasoning: 0,
            turns: 1,
          });
        }
        return {
          text: correctnessResponse("[]", opts),
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      },
    };
    try {
      const oldSha = await gitOut(repo, ["rev-parse", "HEAD~1"]);
      state.startRun({ id: "thread-fetch-seed", repo: "owner/name", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: oldSha,
        summary_comment_id: "seed",
        run_id: "thread-fetch-seed",
        findings: fingerprints.map((fingerprint, index) => ({
          finding: { ...finding("correctness", 2), fingerprint },
          comment_id: `c${index + 1}`,
          thread_id: `t${index + 1}`,
        })),
      });
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: continuityConfig(repo),
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "thread-fetch-rereview",
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(provider.listThreadCalls).toBe(1);
      expect(provider.replies).toEqual([]);
      expect(provider.resolved).toEqual([]);
      expect(
        state.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fingerprints[0] ?? "" })?.outcome,
      ).toBe("open");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("trivial dependency PR re-review reconciles existing findings before advancing SHA", async () => {
    const repo = await repoWithDependencyChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    try {
      const oldSha = await gitOut(repo, ["rev-parse", "HEAD~1"]);
      state.startRun({ id: "seed", repo: "owner/name", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: oldSha,
        summary_comment_id: "seed",
        run_id: "seed",
        findings: [
          {
            finding: {
              ...finding("correctness", 3),
              file: "package.json",
              fingerprint: "1".repeat(40),
            },
            comment_id: "c1",
            thread_id: "t1",
          },
        ],
      });
      const runner = new FakeRunner([]);
      const opts = {
        number: 1,
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          repos: [{ path: repo, post: true }],
        }),
        runner,
        provider,
        context: ctxSpy([]),
        staticRunner: inputSpyStatic([]),
        state,
      };
      const first = await runPrReview(opts);
      await runPrReview(opts);
      expect(first.exitCode).toBe(0);
      expect(runner.calls.filter((call) => call.agent !== "verifier")).toHaveLength(0);
      expect(provider.listThreadCalls).toBe(1);
      expect(provider.postCalls).toHaveLength(1);
      expect(provider.postCalls.map((call) => call.comments.length)).toEqual([0]);
      expect(provider.postCalls[0]?.existingSummaryId).toBe("seed");
      for (const call of provider.postCalls)
        expect(call.summaryMarkdown).toContain("0 fixed, 1 still open, 0 unsure, 0 new");
      expect(state.getPrState("owner/name", 1)?.summary_comment_id).toBe("s1");
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha).toBe(
        await gitOut(repo, ["rev-parse", "HEAD"]),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("thread listing failure leaves ordinary review partial without fix tasks", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const fingerprint = "a".repeat(40);
    const usage = { input: 7, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const runner = new FakeRunner(["[]"], usage, 3, {}, true);
    try {
      await seedFixCheck(state, repo, "listing-failure-seed", fingerprint);
      const provider = new FakeVcs(repo);
      provider.listThreads = async () => Promise.reject(new Error("threads unavailable"));
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: pricedConfig(repo),
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "listing-failure-ordinary",
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(runner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
      expect(state.getRun("listing-failure-ordinary")).toMatchObject({
        status: "partial",
        planned: 1,
        completed: 1,
        successful: 1,
        failed: 0,
        fix_checks: 0,
        tokens_input: 7,
        cost_usd: 0.000007,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("partial thread listing makes persisted open fix check partial", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      await seedFixCheck(state, repo, "partial-listing-seed", "c".repeat(40));
      const provider = new FakeVcs(repo);
      provider.listThreads = (async () => ({
        status: "partial" as const,
        threads: [],
        notes: ["thread list capped"],
      })) as unknown as typeof provider.listThreads;
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: pricedConfig(repo),
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "partial-thread-listing",
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(provider.postCalls).toHaveLength(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("no open findings bypasses capped thread listing", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const provider = new FakeVcs(repo);
      provider.listThreads = (async () => ({
        status: "partial" as const,
        threads: [],
        notes: ["thread list capped"],
      })) as unknown as typeof provider.listThreads;
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: pricedConfig(repo),
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(provider.listThreadCalls).toBe(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("thread listing failure makes trivial re-review partial without model tasks", async () => {
    const repo = await repoWithDependencyChange();
    const state = await StateDb.open(":memory:");
    const fingerprint = "b".repeat(40);
    const runner = new FakeRunner([]);
    try {
      await seedFixCheck(state, repo, "listing-failure-trivial-seed", fingerprint);
      const provider = new FakeVcs(repo);
      provider.listThreads = async () => Promise.reject(new Error("threads unavailable"));
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: continuityConfig(repo),
        runner,
        provider,
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        runId: "listing-failure-trivial",
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(runner.calls).toEqual([]);
      expect(state.getRun("listing-failure-trivial")).toMatchObject({
        status: "partial",
        planned: 0,
        completed: 0,
        successful: 0,
        failed: 0,
        fix_checks: 0,
        tokens_input: 0,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR docs route instead of taking blanket trivial skip", async () => {
    const repo = await repoWithDocChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const riskInputs: string[][] = [];
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
        }),
        runner: new FakeRunner([]),
        provider,
        context: ctxSpy(riskInputs),
        staticRunner: pendingStaticResolver(),
        state,
        runId: "r1",
      });
      const prState = state.getPrState("owner/name", 1);
      expect(result.findings).toBe(1);
      expect(provider.postCalls[0]?.comments).toHaveLength(0);
      const events = state.listOutputEvents("r1").map(({ event }) => event);
      const findings = events.filter((event) => event.type === "finding.added");
      expect(findings).toHaveLength(1);
      expect(findings[0]?.finding).toMatchObject({ source: "static", file: "a.ts", body: "pending static" });
      const terminal = events.at(-1);
      if (terminal?.type !== "run.completed") throw new Error("missing completion");
      expect(terminal.stats.findings_n).toBe(findings.length);
      expect(result.findings).toBe(findings.length);
      expect(state.getRun("r1")?.findings_n).toBe(findings.length);
      expect(state.postedFingerprints("owner/name", 1).size).toBe(0);
      expect(prState?.static_pending).toBe(true);
      expect(prState?.last_reviewed_sha).toBe(await gitOut(repo, ["rev-parse", "HEAD"]));
      expect(state.getPendingStaticPrs("owner/name")).toHaveLength(1);
      expect(riskInputs).toEqual([["README.md"]]);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR §21 default static checks stay offline and project to summary/output", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    const provider = new FakeVcs(repo);
    const runner = new FakeRunner(["[]"]);
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        runId: "pr-static-default",
        config: ConfigSchema.parse({ hindsight: { enabled: false } }),
        runner,
        provider,
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        osvTransport: async () => {
          throw new Error("network must not run");
        },
        stdout: (line) => events.push(line),
      });
      const completed = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(result.exitCode).toBe(0);
      expect(result.runStatus).toBeUndefined();
      expect(completed.stats.static_checks).toEqual(
        expect.arrayContaining([expect.objectContaining({ tool: "osv", status: "skipped" })]),
      );
      const tasks = events.map((line) => JSON.parse(line)).filter((event) => event.type === "task.completed");
      expect(runner.calls).toHaveLength(2);
      expect(tasks).toHaveLength(2);
      expect(state.getRun("pr-static-default")?.instances).toHaveLength(2);
      expect(provider.postCalls[0]?.summaryMarkdown).toContain("Static tools");
      expect(provider.postCalls[0]?.summaryMarkdown).toContain("### Static checks");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR §21 OSV transport is allowlisted, private, and cost-free", async () => {
    const repo = await repoWithOsvDependency();
    const state = await StateDb.open(":memory:");
    const requests: Array<{ url: string; body?: string }> = [];
    const events: string[] = [];
    try {
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-static-osv",
        config: ConfigSchema.parse({ hindsight: { enabled: false }, checks: { osv_packages: ["leftpad"] } }),
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        osvTransport: async (url, init) => {
          requests.push({
            url: String(url),
            ...(typeof init?.body === "string" ? { body: init.body } : {}),
          });
          return String(url).endsWith("querybatch")
            ? new Response(JSON.stringify({ results: [{ vulns: [{ id: "OSV-1" }] }] }))
            : new Response(JSON.stringify({ id: "OSV-1" }));
        },
        stdout: (line) => events.push(line),
      });
      expect(requests).toEqual([
        {
          url: "https://api.osv.dev/v1/querybatch",
          body: JSON.stringify({
            queries: [{ package: { ecosystem: "npm", name: "leftpad" }, version: "1.0.1" }],
          }),
        },
        { url: "https://api.osv.dev/v1/vulns/OSV-1" },
      ]);
      expect(JSON.stringify(requests)).not.toContain(repo);
      const completed = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(completed.stats).toMatchObject({ tokens_est: 0, cost_usd: 0 });
      expect(completed.stats.static_checks).toEqual(
        expect.arrayContaining([expect.objectContaining({ tool: "osv", findings_n: 1 })]),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR §21 failed OSV builtin preserves static findings and becomes partial", async () => {
    const repo = await repoWithOsvDependency();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-static-osv-failed",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          checks: { osv_packages: ["leftpad"] },
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
        }),
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        osvTransport: async () => new Response("{"),
        stdout: (line) => events.push(line),
      });
      const completed = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial", findings: 1 });
      expect(state.getRun("pr-static-osv-failed")?.status).toBe("partial");
      expect(completed.stats.static_checks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ tool: "osv", status: "failed" }),
          expect.objectContaining({ tool: "eslint", findings_n: 1 }),
        ]),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and pr pass selection metadata into real input packs and risk", async () => {
    const repo = await repoWithPackChange();
    const state = await StateDb.open(":memory:");
    try {
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      });
      const localRunner = new FakeRunner(["[]"]);
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(local.findings).toBe(0);
      const localPrompt = localRunner.calls[0]?.prompt ?? "";
      expect(localPrompt).toContain("### a.ts:1");
      expect(localPrompt).toContain("+source-change");
      expect(localPrompt).not.toContain("### test/a.test.ts:2");
      expect(localPrompt).toContain('"path": "docs/a.md"');
      expect(localPrompt).toContain('"first_added_lines": [\n      "test-change"');

      const fullRunner = new FakeRunner(["[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
          repos: [{ path: repo, full_hunks: ["test/**"] }],
        }),
        runner: fullRunner,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(fullRunner.calls[0]?.prompt).toContain("### test/a.test.ts:1");

      const prRunner = new FakeRunner(["[]"]);
      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: prRunner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(pr.findings).toBe(0);
      expect(prRunner.calls[0]?.prompt).toContain("### a.ts:1");
      expect(prRunner.calls[0]?.prompt).not.toContain("### test/a.test.ts:2");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and pr query linked evidence once and render identical pack context", async () => {
    const repo = await repoWithChange();
    const linked = await mkdtemp(join(tmpdir(), "revu-linked-"));
    const state = await StateDb.open(":memory:");
    const calls: { linked: readonly string[]; changed: readonly string[] }[] = [];
    const context: ContextProvider = {
      ...ctx(),
      linkedConsumers: async (input, paths) => {
        calls.push({ linked: paths, changed: input.changed_files });
        return {
          status: "ok",
          exact: false,
          symbols: ["alpha"],
          consumers: [{ repo: linked, symbol: "alpha", file: "linked.ts", line: 1 }],
          provenance: [
            {
              repo: linked,
              branch: "main",
              commit: "a".repeat(40),
              index: "git-text",
              dirty: false,
            },
          ],
          diagnostics: ["linked diagnostic"],
          truncated: false,
        };
      },
    };
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      documentation: { enabled: false },
      profiles: { standard: { verify: false } },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
      repos: [{ path: repo, linked: [linked] }, { path: linked }],
    });
    try {
      const localOutput: string[] = [];
      const localRunner = new FakeRunner(["[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context,
        staticRunner: staticResolver(),
        stderr: (line) => localOutput.push(line),
      });
      const prOutput: string[] = [];
      const prRunner = new FakeRunner(["[]"]);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: prRunner,
        provider: new FakeVcs(repo),
        context,
        staticRunner: staticResolver(),
        state,
        stderr: (line) => prOutput.push(line),
      });
      expect(calls).toEqual([
        { linked: [linked], changed: ["a.ts"] },
        { linked: [linked], changed: ["a.ts"] },
      ]);
      expect(localOutput.filter((line) => line === "Linked: linked diagnostic")).toHaveLength(1);
      expect(prOutput.filter((line) => line === "Linked: linked diagnostic")).toHaveLength(1);
      const section = (prompt: string) => {
        const start = prompt.indexOf("## Linked repository evidence");
        return prompt.slice(start, prompt.indexOf("\n## Static analysis", start));
      };
      const localPrompt = localRunner.calls.find((call) => call.agent === "reviewer")?.prompt ?? "";
      const prPrompt = prRunner.calls.find((call) => call.agent === "reviewer")?.prompt ?? "";
      expect(section(localPrompt)).toContain("linked diagnostic");
      expect(section(localPrompt)).toBe(section(prPrompt));
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(linked, { recursive: true, force: true });
    }
  }, 15_000);

  test("trivial dependency PR bypasses over-limit guard without runner or post", async () => {
    const repo = await repoWithDependencyChange();
    const state = await StateDb.open(":memory:");
    try {
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { max_planned_runs: 1, samples: { correctness: 2 } },
      });
      const localRunner = new FakeRunner(["[]"]);
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context: ctx("none"),
        staticRunner: staticResolver(),
      });
      const provider = new FakeVcs(repo);
      const prRunner = new FakeRunner(["[]"]);
      const human: string[] = [];
      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: prRunner,
        provider,
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        stdout: (line) => human.push(line),
      });
      expect(local.exitCode).toBe(0);
      expect(pr.exitCode).toBe(0);
      expect(local.text).toContain("Skipped review: dependency-version-only");
      expect(pr.text).toContain("Skipped review: dependency-version-only");
      expect(pr.text).toContain("### Static checks");
      expect(localRunner.calls).toHaveLength(0);
      expect(prRunner.calls).toHaveLength(0);
      expect(provider.postCalls).toHaveLength(0);
      const plan = human.find((line) => line.startsWith("Plan: profile"));
      expect(plan).toContain("0 chunks");
      expect(plan).toContain("routed tasks: none");
      expect(plan).toContain("→ 0 review runs");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("trivial static findings use shared filtering and routing", async () => {
    const repo = await repoWithDependencyChange();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    const syntax = {
      ...finding("static", 2, "config syntax"),
      severity: "medium" as const,
      file: "package.json",
      rule_id: "static:config-syntax:json",
    };
    const ordinary = {
      ...finding("static", 3, "ordinary static"),
      file: "package.json",
      severity: "medium" as const,
    };
    const rejected = { ...finding("static", 4, "suppressed static"), file: "package.json" };
    const staticRunner = (): StaticRunner => ({
      kind: "ci",
      run: async (): Promise<StaticResult> => ({
        tool: "lint",
        status: "ok",
        findings: [syntax, ordinary, rejected],
      }),
    });
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      github: { approve: "shadow" },
      repos: [{ path: repo, static: [{ name: "lint", runner: "ci", source: "annotations", check: "lint" }] }],
    });
    try {
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner([]),
        context: ctx("none"),
        staticRunner: () => staticRunner(),
        state,
        runId: "local-trivial-filtered",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      expect(await readFile(local.reportPath, "utf8")).toContain("ordinary static");
      const localFinding = events
        .map((line) => JSON.parse(line) as { type: string; finding?: Finding })
        .find(
          (event) => event.type === "finding.added" && event.finding?.body === "ordinary static",
        )?.finding;
      expect(localFinding?.fingerprint).toMatch(/^[a-f0-9]{40}$/);
      expect(state.listOutputEvents("local-trivial-filtered").map(({ event }) => event)).toEqual(
        events.map((line) => JSON.parse(line)),
      );
      const localCompleted = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(localCompleted?.stats.approval).toMatchObject({
        decision: "not_eligible",
        reason: "blocking_findings",
        blocking: 1,
      });

      const rejectedFinding = events
        .map((line) => JSON.parse(line) as { type: string; finding?: Finding })
        .find(
          (event) => event.type === "finding.added" && event.finding?.body === "suppressed static",
        )?.finding;
      if (!rejectedFinding?.fingerprint) throw new Error("expected filtered rejected finding");
      state.retainOutcome("owner/name", rejectedFinding, "rejected");
      events.length = 0;
      const provider = new FakeVcs(repo);
      const pr = await runPrReview({
        number: 1,
        repo,
        post: true,
        config,
        runner: new FakeRunner([]),
        provider,
        context: ctx("none"),
        staticRunner: () => staticRunner(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      expect(pr).toMatchObject({ findings: 2, inline: 1 });
      expect(provider.postCalls[0]?.comments).toHaveLength(1);
      expect(state.postedFingerprints("owner/name", 1)).toHaveLength(1);
      expect(pr.text).toContain("Outside the diff");
      expect(pr.text).toContain("package.json:2");
      expect(pr.text).not.toContain("suppressed static");
      const prCompleted = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(prCompleted?.stats.approval).toMatchObject({
        decision: "not_eligible",
        reason: "blocking_findings",
        blocking: 1,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("recall selection honors explicit, disabled, and dev-bank clients", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const calls: string[][] = [];
    const explicit = {
      recall: async (queries: string[]) => {
        calls.push(queries);
        return {
          status: "ok" as const,
          hits: [{ id: "h1", text: "explicit recall hit", score: 1, tags: [], source: "dev" as const }],
          notes: [],
        };
      },
    };
    try {
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      });
      const explicitRunner = new FakeRunner(["[]"]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: explicitRunner,
        recallClient: explicit,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(calls).toHaveLength(1);
      expect(explicitRunner.calls[0]?.prompt).toContain("explicit recall hit");

      const disabledRunner = new FakeRunner(["[]"]);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: disabledRunner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(disabledRunner.calls[0]?.prompt).not.toContain("explicit recall hit");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("recall dev bank id routes through configured local and pr clients", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string | URL | Request) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ hits: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const config = ConfigSchema.parse({
        hindsight: { enabled: true, recall_dev_bank: true, url: "http://hindsight.test" },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      });
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner(["[]"]),
        recallClient: null,
        context: ctx(),
        staticRunner: staticResolver(),
      });
      expect(urls).toHaveLength(0);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner(["[]"]),
        devBankId: "opencode::dev",
        context: ctx(),
        staticRunner: staticResolver(),
      });
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        devBankId: "opencode::dev",
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(urls.filter((url) => url.includes("opencode%3A%3Adev")).length).toBeGreaterThanOrEqual(2);
    } finally {
      globalThis.fetch = originalFetch;
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("pr post failure preserves measured accounting", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    provider.postReview = async () => {
      throw new Error("post failed");
    };
    try {
      await expect(
        runPrReview({
          number: 1,
          repo,
          post: true,
          runId: "post-failure-accounting",
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "metered", verifier: "metered" },
            prices: { metered: { input: 1, output: 1 } },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner: new FakeRunner(
            [json([finding("correctness", 2)])],
            {
              input: 1_000_000,
              cache_read: 0,
              cache_write: 0,
              output: 0,
              reasoning: 0,
              turns: 1,
            },
            3,
            {},
            true,
          ),
          provider,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow("post failed");
      expect(state.getRun("post-failure-accounting")).toMatchObject({
        status: "failed",
        tokens_input: 3_000_000,
        cost_usd: 3,
        cost_complete: 1,
      });
      expect(state.runAccounting().cost_usd).toBe(3);
      expect(state.getBenchmarkSnapshot("post-failure-accounting")?.snapshot).toMatchObject({
        run_id: "post-failure-accounting",
        scope: "full",
        complete: true,
      });
      expect(state.postedFingerprints("owner/name", 1)).toEqual(new Set());
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("fatal reviewer failure persists partial accounting", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "fatal-review-accounting",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          models: { correctness: "metered" },
          prices: { metered: { input: 1, output: 1 } },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([
          new RunFailure("review failed", {
            usage: { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
            steps: 1,
          }),
        ]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(state.getRun("fatal-review-accounting")).toMatchObject({
        status: "partial",
        tokens_input: 1_000_000,
        cost_usd: 1,
        cost_complete: 0,
        successful: 0,
        failed: 1,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR abort retains partial reviewer accounting", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const events: string[] = [];
    const usage = {
      input: 1_000_000,
      cache_read: 2,
      cache_write: 3,
      output: 4,
      reasoning: 5,
      turns: 1,
      first_turn_cache_read: 7,
    };
    try {
      await expect(
        runPrReview({
          number: 1,
          repo,
          dryRun: true,
          runId: "aborted-review-accounting",
          outputFormat: "stream-json",
          stdout: (line) => {
            events.push(line);
            if (JSON.parse(line).type === "task.completed") abort.abort(new Error("signal stop"));
          },
          signal: abort.signal,
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "metered" },
            prices: { metered: { input: 1, output: 1 } },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner: new FakeRunner([new RunFailure("review failed", { usage, steps: 1 })]),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow("signal stop");
      const run = state.getRun("aborted-review-accounting");
      expect(run).toMatchObject({
        status: "aborted",
        tokens_input: 1_000_000,
        tokens_cache_read: 2,
        tokens_cache_write: 3,
        tokens_output: 4,
        tokens_reasoning: 5,
        cost_complete: 0,
        prefix_cache_hits: 1,
        prefix_cache_measured: 1,
      });
      expect(run?.cost_usd).toBeCloseTo(1.0000122);
      expect(run?.instances).toHaveLength(1);
      expect(state.getBenchmarkSnapshot("aborted-review-accounting")).toBeNull();
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.failed",
        status: "aborted",
        error: "signal stop",
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR pre-plan failure persists ordered terminal lifecycle evidence", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: OutputEvent[] = [];
    const failure = new Error("pre-plan failure");
    state.getPrState = (() => {
      throw failure;
    }) as StateDb["getPrState"];
    try {
      let thrown: unknown;
      try {
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          runId: "pre-plan-failure",
          outputFormat: "stream-json",
          stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
          config: ConfigSchema.parse({ hindsight: { enabled: false } }),
          runner: new FakeRunner([]),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBe(failure);
      expect(state.getRun("pre-plan-failure")).toMatchObject({ status: "failed" });
      const persisted = state.listOutputEvents("pre-plan-failure").map(({ event }) => event);
      for (const lifecycle of [events, persisted]) {
        expect(lifecycle.map((event) => event.type)).toEqual(["run.started", "run.failed"]);
        expect(
          lifecycle.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
        ).toHaveLength(1);
      }
      expect(events[0]).toMatchObject({
        type: "run.started",
        mode: "pr",
        profile: "unknown",
        reason: "unavailable",
        plan: { chunks: 0, reviewers: [], review_runs: 0 },
      });
      expect(events[1]).toMatchObject({ type: "run.failed", error: "pre-plan failure" });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR fix-inventory event failure retains priced checkpoint accounting", async () => {
    const repo = await repoWithFixedLineChange();
    const statePath = join(repo, "state.db");
    const state = await StateDb.open(statePath);
    const abort = new AbortController();
    const events: string[] = [];
    const calls: string[] = [];
    let threwFixInventoryEvent = false;
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const fingerprint = "e".repeat(40);
    const provider = fixCheckProvider(repo, fingerprint);
    const delegate = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
    const runner: Runner = {
      name: "fix-check-verifier-abort",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async (opts) => {
        const purpose =
          opts.agent === "verifier"
            ? opts.prompt.includes("# Documentation inventory")
              ? "inventory"
              : "verifier"
            : opts.agent;
        calls.push(purpose);
        if (opts.agent === "fix-verifier") return fixCheckResult(fingerprint, usage);
        const result = await delegate.run(opts);
        if (purpose === "verifier") {
          abort.abort(new Error("signal stop"));
          return { ...result, usageComplete: false };
        }
        return result;
      },
    };
    try {
      await seedFixCheck(state, repo, "seed-fix-verifier", fingerprint);
      await expect(
        runPrReview({
          number: 1,
          repo,
          post: true,
          runId: "fix-verifier-abort",
          outputFormat: "stream-json",
          stdout: (line) => {
            events.push(line);
            const event = JSON.parse(line);
            if (!threwFixInventoryEvent && event.type === "task.completed" && event.reviewer === "verifier") {
              threwFixInventoryEvent = true;
              throw new Error("fix inventory event failed");
            }
          },
          signal: abort.signal,
          config: pricedConfig(repo),
          runner,
          provider,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow("fix inventory event failed");
      expect(calls).toEqual(["inventory"]);
      const run = state.getRun("fix-verifier-abort");
      const terminal = JSON.parse(events.at(-1) ?? "{}");
      expect(run).toMatchObject({
        status: "failed",
        planned: 2,
        completed: 1,
        successful: 1,
        failed: 0,
        tokens_input: 1_000_000,
        cost_usd: 1,
        cost_complete: 1,
        fix_checks: 1,
      });
      expect(run?.instances).toHaveLength(0);
      expect(terminal).toMatchObject({
        type: "run.failed",
        error: "fix inventory event failed",
        stats: { tokens_input: 1_000_000, cost_usd: 1, cost_complete: true, attempts: 1, steps: 0 },
      });
      expect(threwFixInventoryEvent).toBeTrue();
      expect(provider.postCalls).toHaveLength(0);
      expect(state.getBenchmarkSnapshot("fix-verifier-abort")).toBeNull();
      state.close();
      const reopened = await StateDb.open(statePath);
      expect(reopened.getRun("fix-verifier-abort")).toMatchObject({
        planned: 2,
        completed: 1,
        successful: 1,
        failed: 0,
        tokens_input: 1_000_000,
      });
      expect(terminal.stats.task_counts).toEqual({ planned: 2, completed: 1, successful: 1, failed: 0 });
      reopened.close();
      expect(
        events
          .map((line) => JSON.parse(line).type)
          .filter((type) => ["run.completed", "run.failed"].includes(type)),
      ).toEqual(["run.failed"]);
      expect(
        events
          .map((line) => JSON.parse(line).type)
          .filter((type) => ["run.started", "run.completed", "run.failed"].includes(type)),
      ).toEqual(["run.started", "run.failed"]);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR review abort retains completed priced fix-check accounting", async () => {
    const repo = await repoWithFixedLineChange();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const events: string[] = [];
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const fingerprint = "f".repeat(40);
    const provider = fixCheckProvider(repo, fingerprint);
    const calls: string[] = [];
    const delegate = new FakeRunner([], usage, 2, {}, true);
    const runner: Runner = {
      name: "fix-check-review-abort",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async (opts) => {
        const purpose =
          opts.agent === "verifier" && opts.prompt.includes("# Documentation inventory")
            ? "inventory"
            : opts.agent;
        calls.push(purpose);
        if (opts.agent === "fix-verifier") return fixCheckResult(fingerprint, usage);
        if (opts.agent === "reviewer") {
          abort.abort(new Error("signal stop"));
          throw new RunFailure("review failed", { usage, steps: 1, usageComplete: true });
        }
        return delegate.run(opts);
      },
    };
    try {
      await seedFixCheck(state, repo, "seed-fix-review", fingerprint);
      await expect(
        runPrReview({
          number: 1,
          repo,
          post: true,
          runId: "fix-review-abort",
          outputFormat: "stream-json",
          stdout: (line) => {
            events.push(line);
            const event = JSON.parse(line);
            if (event.type === "task.completed" && event.agent === "correctness")
              abort.abort(new Error("signal stop"));
          },
          signal: abort.signal,
          config: pricedConfig(repo),
          runner,
          provider,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow("signal stop");
      expect(calls).toEqual(["inventory", "fix-verifier", "fix-verifier", "reviewer"]);
      const run = state.getRun("fix-review-abort");
      const terminal = JSON.parse(events.at(-1) ?? "{}");
      expect(run).toMatchObject({
        status: "aborted",
        planned: 3,
        completed: 3,
        successful: 1,
        failed: 2,
        tokens_input: 4_000_000,
        cost_usd: 4,
        cost_complete: 0,
        fix_checks: 1,
      });
      expect(run?.instances).toHaveLength(1);
      expect(terminal).toMatchObject({
        type: "run.failed",
        status: "aborted",
        error: "signal stop",
        stats: { tokens_input: 4_000_000, cost_usd: 4, cost_complete: false },
      });
      expect(terminal.stats.task_counts).toEqual({ planned: 3, completed: 3, successful: 1, failed: 2 });
      expect(provider.postCalls).toHaveLength(0);
      expect(state.getBenchmarkSnapshot("fix-review-abort")).toBeNull();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local verification abort preserves terminal task counts", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const events: string[] = [];
    const usage = { input: 1_000_000, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };
    const delegate = new FakeRunner([json([finding("correctness", 2)])], usage);
    const runner: Runner = {
      name: "abort-local-verifier",
      check: () => delegate.check(),
      run: async (opts) => {
        const result = await delegate.run(opts);
        if (opts.agent === "verifier") abort.abort(new Error("signal stop"));
        return result;
      },
    };
    try {
      await expect(
        runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          runId: "aborted-local-verify-accounting",
          outputFormat: "stream-json",
          stdout: (line) => events.push(line),
          signal: abort.signal,
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            models: { correctness: "metered" },
            prices: { metered: { input: 1, output: 1 } },
            review: { reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow();
      const run = state.getRun("aborted-local-verify-accounting");
      const terminal = JSON.parse(events.at(-1) ?? "{}");
      expect(run).toMatchObject({ status: "aborted", planned: 2, completed: 2, successful: 2, failed: 0 });
      expect(run?.tokens_input).toBe(2_000_000);
      expect(terminal).toMatchObject({ type: "run.failed", status: "aborted", error: "signal stop" });
      expect(terminal.stats.task_counts).toEqual({
        planned: run?.planned,
        completed: run?.completed,
        successful: run?.successful,
        failed: run?.failed,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR retain required-review repair partial accounting", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const run = (mode: "local" | "pr") => {
      const common = {
        repo,
        config,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json" as const,
        runner: new FakeRunner([
          "{}",
          new RunFailure("repair failed", {
            usage: { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
            steps: 1,
            usageComplete: false,
          }),
        ]),
      };
      return mode === "local"
        ? runIsolatedLocalReview({ ...common, mode: "branch", ref: "HEAD~1", runId: "local-required-repair" })
        : runPrReview({
            ...common,
            number: 1,
            dryRun: true,
            provider: new FakeVcs(repo),
            runId: "pr-required-repair",
          });
    };
    try {
      for (const mode of ["local", "pr"] as const) {
        const result = await run(mode);
        const id = `${mode}-required-repair`;
        expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
        expect(state.getRun(id)).toMatchObject({ status: "partial", failed: 1 });
        expect(state.listOutputEvents(id).map(({ event }) => event.type)).toContain("run.completed");
        expect(state.listOutputEvents(id).at(-1)?.event).toMatchObject({
          stats: { invalid_verifier_locations: { line_beyond_eof: 0, end_line_beyond_eof: 0 } },
        });
      }
      for (const mode of ["local", "pr"] as const) {
        const id = `${mode}-unmeasured`;
        const common = {
          repo,
          config,
          profile: "triage" as const,
          runner: new FakeRunner(["[]"]),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          outputFormat: "stream-json" as const,
          runId: id,
        };
        const result =
          mode === "local"
            ? await runIsolatedLocalReview({ ...common, mode: "branch", ref: "HEAD~1" })
            : await runPrReview({ ...common, number: 1, dryRun: true, provider: new FakeVcs(repo) });
        expect(result.exitCode).toBe(0);
        expect(state.listOutputEvents(id).at(-1)?.event).toMatchObject({ type: "run.completed" });
        expect(state.listOutputEvents(id).at(-1)?.event).not.toHaveProperty(
          "stats.invalid_verifier_locations",
        );
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);
  test("local stream-json emits one failed terminal after start but none before start", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const failed: string[] = [];
      const partial = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner([new Error("operation aborted but real failure")]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (s) => failed.push(s),
        state,
        runId: "failed-run",
      });
      expect(partial).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(failed.map((line) => JSON.parse(line).type).at(-1)).toBe("run.completed");
      expect((state.getRun("failed-run") as { status: string } | null)?.status).toBe("partial");

      const aborted: string[] = [];
      const abort = new AbortController();
      abort.abort(new Error("signal stop"));
      await expect(
        runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config,
          runner: new FakeRunner(["[]"]),
          context: ctx(),
          staticRunner: staticResolver(),
          outputFormat: "stream-json",
          stdout: (s) => aborted.push(s),
          signal: abort.signal,
          runId: "aborted-run",
        }),
      ).rejects.toThrow("signal stop");
      expect(aborted).toEqual([]);
      expect(state.getRun("aborted-run")).toBeNull();
      expect(state.getBenchmarkSnapshot("aborted-run")).toBeNull();
      expect((await gitOut(repo, ["worktree", "list", "--porcelain"])).match(/^worktree /gm)).toHaveLength(1);
      for (const line of [...failed, ...aborted]) expect(line).not.toContain("\n");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local state start failure disables later state use", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const messages: string[] = [];
    state.startRun = (() => {
      throw new Error("start unavailable");
    }) as StateDb["startRun"];
    state.finishRun = (() => {
      throw new Error("finish should stay disabled");
    }) as StateDb["finishRun"];
    try {
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
        }),
        runner: new FakeRunner(["[]"]),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stderr: (s) => messages.push(s),
      });
      expect(result.exitCode).toBe(0);
      expect(messages.join("\n")).toContain("State DB unavailable");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local abort during static emits one terminal and cleans worktree", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const events: string[] = [];
    let cwd = "";
    try {
      await expect(
        runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          runner: new FakeRunner(["[]"]),
          context: ctx(),
          staticRunner: () => ({
            kind: "ci",
            run: async (_tool, input) => {
              cwd = input.cwd;
              abort.abort(new Error("signal stop"));
              return { tool: "eslint", status: "ok", findings: [] };
            },
          }),
          state,
          signal: abort.signal,
          outputFormat: "stream-json",
          stdout: (s) => events.push(s),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            repos: [
              {
                path: repo,
                static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }],
              },
            ],
          }),
        }),
      ).rejects.toThrow("signal stop");
      const terminal = JSON.parse(events.at(-1) ?? "{}");
      expect(terminal).toMatchObject({
        type: "run.failed",
        status: "aborted",
        stats: { task_counts: { planned: 2, completed: 0, successful: 0, failed: 0 } },
      });
      expect(
        events
          .map((line) => JSON.parse(line).type)
          .filter((type) => ["run.completed", "run.failed"].includes(type)),
      ).toEqual(["run.failed"]);
      expect(cwd).not.toBe("");
      expect(await stat(cwd).catch(() => null)).toBeNull();
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local pre-plan failure persists placeholder terminal lifecycle evidence", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: OutputEvent[] = [];
    const failure = new Error("local pre-plan failure");
    const options = {
      mode: "branch" as const,
      ref: "HEAD~1",
      repo,
      runId: "local-pre-plan-failure",
      outputFormat: "stream-json" as const,
      stdout: (line: string) => events.push(JSON.parse(line) as OutputEvent),
      config: ConfigSchema.parse({ hindsight: { enabled: false } }),
      runner: new FakeRunner([]),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    };
    Object.defineProperty(options, "preparedInput", {
      enumerable: true,
      get: () => {
        throw failure;
      },
    });
    try {
      await expect(runLocalReview(options)).rejects.toBe(failure);
      expect(state.getRun("local-pre-plan-failure")).toMatchObject({ status: "failed" });
      const persisted = state.listOutputEvents("local-pre-plan-failure").map(({ event }) => event);
      for (const lifecycle of [events, persisted]) {
        expect(lifecycle.map((event) => event.type)).toEqual(["run.started", "run.failed"]);
        expect(lifecycle[0]).toMatchObject({
          type: "run.started",
          profile: "unknown",
          reason: "unavailable",
        });
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local gate abort emits planned lifecycle terminal evidence", async () => {
    const repo = await repoWithChange();
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const abort = new AbortController();
    const reason = new Error("local gate runner stop");
    const events: OutputEvent[] = [];
    const runner: Runner = {
      name: "local-gate-abort",
      check: async () => ({ ok: true, detail: "ok" }),
      signature: async () => "a".repeat(64),
      run: async (options) => {
        if (options.agent === "gate") {
          abort.abort(reason);
          throw reason;
        }
        return {
          text: "[]",
          tokens_est: 0,
          steps: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        };
      },
    };
    try {
      await expect(
        runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          runId: "local-gate-abort",
          signal: abort.signal,
          outputFormat: "stream-json",
          stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toBe(reason);
      expect(state.getRun("local-gate-abort")).toMatchObject({ status: "aborted" });
      const persisted = state.listOutputEvents("local-gate-abort").map(({ event }) => event);
      for (const lifecycle of [events, persisted]) {
        expect(
          lifecycle
            .map((event) => event.type)
            .filter((type) => ["run.started", "run.completed", "run.failed"].includes(type)),
        ).toEqual(["run.started", "run.failed"]);
        expect(lifecycle.find((event) => event.type === "run.failed")).toMatchObject({
          type: "run.failed",
          status: "aborted",
        });
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 15_000);

  test("local task.completed reports measured usage and cost", async () => {
    const repo = await repoWithChange();
    const usage = { input: 100, cache_read: 20, cache_write: 10, output: 50, reasoning: 25, turns: 1 };
    const events: string[] = [];
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
      prices: { "openai/gpt-5.5": { input: 2, cached_input: 1, cache_write: 3, output: 4 } },
    });
    try {
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])], usage),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      const task = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "task.completed" && event.reviewer === "correctness");
      expect(task.usage).toEqual(usage);
      expect(task.usage.input).toBeGreaterThan(0);
      expect(task.cost_usd).toBe(calculateCost(config.models.correctness, usage, config.prices).cost_usd);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local task cap outcomes agree across events, state, and report", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const lines: string[] = [];
    const usage = (turns: number) => ({
      input: turns,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns,
    });
    try {
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 3 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([
          { text: "[]", tokens_est: 7, steps: 1, usage: usage(7), timed_out: true },
          { text: "[]", tokens_est: 11, steps: 1, usage: usage(11), finalized_after_cap: true },
          { text: "[]", tokens_est: 13, steps: 1, usage: usage(13) },
        ]),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "local-cap-parity",
        outputFormat: "stream-json",
        stdout: (line) => lines.push(line),
      });
      const events = lines.map((line) => JSON.parse(line));
      const tasks = events.filter(
        (event) => event.type === "task.completed" && event.reviewer === "correctness",
      );
      const completed = events.find((event) => event.type === "run.completed");
      if (!completed) throw new Error("missing terminal event");
      expect(tasks.map((task) => [task.timed_out, task.finalized_after_cap, task.usage.turns])).toEqual([
        [true, undefined, 7],
        [undefined, true, 11],
        [undefined, undefined, 13],
      ]);
      expect(completed.stats).toMatchObject({
        timed_out: 1,
        finalized_after_cap: 1,
        task_counts: { planned: 3, completed: 3, successful: 3, failed: 0 },
      });
      const run = state.getRun("local-cap-parity");
      expect(run).toMatchObject({
        timed_out: 1,
        finalized_after_cap: 1,
        planned: 3,
        completed: 3,
        successful: 3,
        failed: 0,
      });
      expect(run?.instances.map((instance) => instance.usage?.turns)).toEqual([7, 11, 13]);
      expect(result.findings).toBe(completed.stats.findings_n);
      expect(await Bun.file(result.reportPath).text()).toContain(
        "Cap outcomes: 1 timed out; 1 finalized after cap",
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR dry-run task cap outcomes agree across events, state, and text", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const lines: string[] = [];
    const usage = (turns: number) => ({
      input: turns,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
      turns,
    });
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 3 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([
          { text: "[]", tokens_est: 17, steps: 1, usage: usage(17), finalized_after_cap: true },
          { text: "[]", tokens_est: 19, steps: 1, usage: usage(19), timed_out: true },
          { text: "[]", tokens_est: 23, steps: 1, usage: usage(23) },
        ]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "pr-cap-parity",
        stdout: (line) => lines.push(line),
      });
      const events = state.listOutputEvents("pr-cap-parity").map(({ event }) => event);
      const tasks = events
        .filter((event) => event.type === "task.completed")
        .filter((event) => event.reviewer === "correctness");
      const completed = events.find((event) => event.type === "run.completed");
      if (!completed) throw new Error("missing terminal event");
      expect(tasks.map((task) => [task.timed_out, task.finalized_after_cap, task.usage?.turns])).toEqual([
        [undefined, true, 17],
        [true, undefined, 19],
        [undefined, undefined, 23],
      ]);
      expect(completed.stats).toMatchObject({
        timed_out: 1,
        finalized_after_cap: 1,
        task_counts: { planned: 3, completed: 3, successful: 3, failed: 0 },
      });
      const run = state.getRun("pr-cap-parity");
      expect(run).toMatchObject({
        timed_out: 1,
        finalized_after_cap: 1,
        planned: 3,
        completed: 3,
        successful: 3,
        failed: 0,
      });
      expect(run?.instances.map((instance) => instance.usage?.turns)).toEqual([17, 19, 23]);
      expect(lines.join("\n")).toContain("Dry run: 1 findings (1 inline, 0 summary).");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("early refusal omits cap outcome stats and persists NULLs", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const lines: string[] = [];
    const runner = new FakeRunner(["[]"]);
    try {
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 2 }, max_planned_runs: 1 },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "early-null-cap-outcomes",
        outputFormat: "stream-json",
        stdout: (line) => lines.push(line),
      });
      const completed = lines.map((line) => JSON.parse(line)).find((event) => event.type === "run.completed");
      expect(result.exitCode).toBe(2);
      expect(runner.calls).toHaveLength(0);
      expect(completed.stats).not.toHaveProperty("timed_out");
      expect(completed.stats).not.toHaveProperty("finalized_after_cap");
      expect(state.getRun("early-null-cap-outcomes")).toMatchObject({
        status: "refused",
        timed_out: null,
        finalized_after_cap: null,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR task.completed preserve reviewer provenance", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const usage = { input: 7, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };
    const provenance = {
      sessionId: "ses-review",
      application_prompt: { bytes: 12, sha256: "a".repeat(64) },
      first_step_usage: usage,
      tool_evidence: [
        {
          name: "read",
          status: "completed" as const,
          input_bytes: 2,
          input_sha256: "b".repeat(64),
          input: { path: "a.ts" },
        },
      ],
    };
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
    });
    const runnerWithUnknownDetails = (): Runner => {
      const runner = new FakeRunner([json([finding("correctness", 2)])], usage, 3, provenance);
      return {
        name: runner.name,
        check: () => runner.check(),
        run: async (options) => ({ ...(await runner.run(options)), usageDetailsComplete: false }),
      };
    };
    try {
      const localLines: string[] = [];
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: runnerWithUnknownDetails(),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => localLines.push(line),
      });
      const prLines: string[] = [];
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: runnerWithUnknownDetails(),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => prLines.push(line),
      });
      for (const lines of [localLines, prLines]) {
        const events = lines.map((line) => JSON.parse(line));
        const task = events.find(
          (event) => event.type === "task.completed" && event.reviewer === "correctness",
        );
        expect(task?.provenance?.location?.file).toBe("a.ts");
        expect(task?.usage_detail_complete).toBe(false);
        expect(task?.provenance?.attempts).toEqual([
          {
            ordinal: 1,
            purpose: "initial",
            outcome: "success",
            usage,
            usage_complete: false,
            usage_detail_complete: false,
            session_id: "ses-review",
            application_prompt: provenance.application_prompt,
            first_step_usage: usage,
            tool_evidence: provenance.tool_evidence,
          },
        ]);
        expect(
          events.find((event) => event.type === "task.completed" && event.reviewer === "verifier")
            ?.provenance,
        ).toBeUndefined();
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("local and PR heartbeat forwards task_id matching each task's own identity, no cross-talk", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 2 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const localLines: string[] = [];
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new TurnSignalRunner([json([finding("correctness", 2)]), json([finding("correctness", 2)])]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => localLines.push(line),
      });
      const prLines: string[] = [];
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: new TurnSignalRunner([json([finding("correctness", 2)]), json([finding("correctness", 2)])]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => prLines.push(line),
      });
      for (const lines of [localLines, prLines]) {
        const events = lines.map((line) => JSON.parse(line));
        const heartbeats = events.filter(
          (event) => event.type === "heartbeat" && event.reviewer === "correctness",
        );
        const tasks = events.filter(
          (event) => event.type === "task.completed" && event.reviewer === "correctness",
        );
        expect(heartbeats.length).toBeGreaterThanOrEqual(2);
        const heartbeatTaskIds = new Set(heartbeats.map((h) => h.task_id));
        expect(heartbeatTaskIds.size).toBe(2);
        const taskIds = new Set(tasks.map((t) => t.task_id));
        expect(taskIds.size).toBe(2);
        for (const id of heartbeatTaskIds) expect(taskIds.has(id)).toBe(true);
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("partial verifier run preserves completed benchmark snapshot", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const runId = "local-incomplete-accounting";
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const events: string[] = [];
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "metered", verifier: "metered" },
      prices: { metered: { input: 1, output: 1 } },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId: "completed-benchmark",
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])], usage),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      const priorSnapshot = state.getBenchmarkSnapshot("completed-benchmark");
      expect(priorSnapshot).not.toBeNull();
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId,
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])], usage, 3, {}, undefined, (opts) =>
          opts.agent === "verifier" && !opts.prompt.startsWith("# Documentation inventory")
            ? new RunFailure("verifier timeout", { usage, steps: 1 })
            : undefined,
        ),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      expect(result).toMatchObject({ exitCode: 2, findings: 1, runStatus: "partial" });
      expect(state.getRun(runId)).toMatchObject({ planned: 3, completed: 3, successful: 2, failed: 1 });
      expect(state.getBenchmarkSnapshot(runId)?.snapshot).toMatchObject({
        complete: false,
        predictions: expect.any(Array),
      });
      expect(state.getBenchmarkSnapshot("completed-benchmark")).toEqual(priorSnapshot);
      expect(state.getRun(runId)).toMatchObject({ cost_complete: 0, cost_usd: 3 });
      const completed = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(completed.stats).toMatchObject({ bench_status: null, cost_complete: false, cost_usd: 3 });
      expect(state.runAccounting()).toMatchObject({ cost_complete: false });
      expect(await Bun.file(result.reportPath).text()).toContain("\u2265 $3.00");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("inventory batch failure retains one terminal accounting outcome", async () => {
    const repo = await repoWithChange();
    const usage = { input: 7, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const progress: string[] = [];
    const runner: Runner = {
      name: "inventory-failure",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async () => {
        throw new RunFailure("inventory failed", { usage, steps: 1, usageComplete: true });
      },
    };
    try {
      const result = await runDocumentationInventory({
        contributors: [
          documentationContributor("task", finding("correctness", 2, "inventory failure raw body")),
        ],
        cwd: repo,
        approvedPackages: new Set(),
        model: "metered",
        runner,
        onProgress: (event) => progress.push(event.event),
      });
      expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
      expect(result.usage).toEqual(usage);
      expect(progress).toEqual(["started", "completed"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("inventory abort after success leaves later batches unstarted", async () => {
    const repo = await repoWithChange();
    const abort = new AbortController();
    const progress: string[] = [];
    const runner: Runner = {
      name: "inventory-abort",
      check: async () => ({ ok: true, detail: "ok" }),
      run: async (opts) => {
        const ids = [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
          .map((match) => match[1])
          .filter((id) => id !== "...");
        abort.abort(new Error("stop"));
        return {
          text: JSON.stringify(
            ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
          ),
          tokens_est: 1,
          steps: 1,
          usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      },
    };
    const contributors = Array.from({ length: 6 }, (_, index) => {
      return documentationContributor(`task-${index}`, {
        ...finding("correctness", 2),
        title: `finding-${index}`,
        body: `abort raw body ${index}`,
      });
    });
    try {
      const result = await runDocumentationInventory({
        contributors,
        cwd: repo,
        approvedPackages: new Set(),
        model: "metered",
        runner,
        signal: abort.signal,
        onProgress: (event) => progress.push(event.event),
      });
      expect(result.task_counts).toEqual({ planned: 2, completed: 1, successful: 1, failed: 0 });
      expect(result.usage.turns).toBe(1);
      expect(progress).toEqual(["started", "completed"]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("pre-dispatch guard reserves post-review floor for local and PR", async () => {
    const repo = await repoWithChange();
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 1 },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const localState = await StateDb.open(":memory:");
    const prState = await StateDb.open(":memory:");
    const localEvents: string[] = [];
    const prEvents: string[] = [];
    try {
      const localRunner = new FakeRunner([json([finding("correctness", 2)])]);
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
        state: localState,
        runId: "post-guard-local",
        outputFormat: "stream-json",
        stdout: (line) => localEvents.push(line),
      });
      const prRunner = new FakeRunner([json([finding("correctness", 2)])]);
      const provider = new FakeVcs(repo);
      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: prRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
        runId: "post-guard-pr",
        outputFormat: "stream-json",
        stdout: (line) => prEvents.push(line),
      });
      for (const [result, runner, state, runId, events] of [
        [local, localRunner, localState, "post-guard-local", localEvents],
        [pr, prRunner, prState, "post-guard-pr", prEvents],
      ] as const) {
        expect(result.exitCode).toBe(2);
        expect(runner.calls).toEqual([]); //
        //
        //
        expect(state.getRun(runId)).toMatchObject({ status: "refused", planned: 3 });
        expect(events.map((line) => JSON.parse(line).type)).toContain("run.completed");
        expect(events.filter((line) => JSON.parse(line).type === "run.completed")).toHaveLength(1);
        expect(
          events.map((line) => JSON.parse(line)).find((event) => event.type === "run.completed"),
        ).toMatchObject({
          stats: { refusal: { planned: 3, max: 1, reason: "size" } },
        });
      }
      expect(provider.postCalls).toHaveLength(0);
    } finally {
      localState.close();
      prState.close();
      await rm(repo, { recursive: true, force: true });
    }
  });
  test("post-review refusal emits one final JSON document for local and PR", async () => {
    const repo = await repoWithChange();
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 3 },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const heavyFindings = Array.from({ length: 6 }, (_, index) => ({
      ...finding("correctness", 2, `body-${index}`),
      rule_id: `rule-${index}`,
    }));
    const localState = await StateDb.open(":memory:");
    const prState = await StateDb.open(":memory:");
    const localOutput: string[] = [];
    const prOutput: string[] = [];
    try {
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner([json(heavyFindings)]),
        context: ctx(),
        staticRunner: staticResolver(),
        state: localState,
        runId: "post-guard-json-local",
        outputFormat: "json",
        stdout: (line) => localOutput.push(line),
      });
      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: new FakeRunner([json(heavyFindings)]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
        runId: "post-guard-json-pr",
        outputFormat: "json",
        stdout: (line) => prOutput.push(line),
      });
      for (const [result, output, state, runId] of [
        [local, localOutput, localState, "post-guard-json-local"],
        [pr, prOutput, prState, "post-guard-json-pr"],
      ] as const) {
        expect(result).toMatchObject({ exitCode: 2, findings: 0, plannedRuns: 5, maxPlannedRuns: 3 });
        expect(output).toHaveLength(1);
        expect(JSON.parse(output[0] ?? "{}")).toMatchObject({
          exit_code: 2,
          stats: {
            planned: 5,
            completed: 1,
            findings_n: 0,
            task_counts: { planned: 5, completed: 1, successful: 1, failed: 0 },
            refusal: { planned: 5, max: 3, reason: "size" },
          },
        });
        expect(state.getRun(runId)).toMatchObject({
          status: "refused",
          planned: 5,
          completed: 1,
          findings_n: 0,
        });
      }
    } finally {
      localState.close();
      prState.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test.each([
    { name: "priced", model: "metered", cost: 48, costComplete: true, unpriced: [] as string[] },
    {
      name: "unpriced",
      model: "unpriced/test-variant",
      cost: null,
      costComplete: false,
      unpriced: ["unpriced/test-variant"],
    },
  ])(
    "post-review refusal preserves $name usage, cost, and task counts",
    async ({ model, cost, costComplete, unpriced }) => {
      const repo = await repoWithChange();
      const usage = {
        input: 1_000_000,
        cache_read: 2_000_000,
        cache_write: 3_000_000,
        output: 4_000_000,
        reasoning: 5_000_000,
        turns: 6,
      };
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: model },
        prices: { metered: { input: 1, cached_input: 1, cache_write: 3, output: 4 } },
        review: { reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 3 },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const heavyFindings = Array.from({ length: 6 }, (_, index) => ({
        ...finding("correctness", 2, `body-${index}`),
        rule_id: `rule-${index}`,
      }));
      try {
        for (const mode of ["local", "pr"] as const) {
          for (const outputFormat of ["json", "stream-json"] as const) {
            const state = await StateDb.open(":memory:");
            const output: string[] = [];
            const runId = `post-guard-${model.replaceAll("/", "-")}-${mode}-${outputFormat}`;
            try {
              const result =
                mode === "local"
                  ? await runIsolatedLocalReview({
                      mode: "branch",
                      ref: "HEAD~1",
                      repo,
                      config,
                      runner: new FakeRunner([json(heavyFindings)], usage, 3, {}, true),
                      context: ctx(),
                      staticRunner: staticResolver(),
                      state,
                      runId,
                      outputFormat,
                      stdout: (line) => output.push(line),
                    })
                  : await runPrReview({
                      number: 1,
                      repo,
                      dryRun: true,
                      config,
                      runner: new FakeRunner([json(heavyFindings)], usage, 3, {}, true),
                      provider: new FakeVcs(repo),
                      context: ctx(),
                      staticRunner: staticResolver(),
                      state,
                      runId,
                      outputFormat,
                      stdout: (line) => output.push(line),
                    });
              const document =
                outputFormat === "json"
                  ? JSON.parse(output[0] ?? "{}")
                  : output.map((line) => JSON.parse(line)).find((event) => event.type === "run.completed");
              const stats = document?.stats;
              const run = state.getRun(runId);
              expect(result).toMatchObject({ exitCode: 2, plannedRuns: 5, maxPlannedRuns: 3 });
              expect(run?.instances).toHaveLength(1);
              expect(
                run?.instances.reduce((sum, instance) => sum + (instance.usage?.cache_read ?? 0), 0),
              ).toBe(usage.cache_read);
              expect(
                run?.stage_attempts?.reduce((sum, attempt) => sum + attempt.usage.cache_read, 0) ?? 0,
              ).toBe(0);
              expect(stats).toMatchObject({
                usage,
                cost_usd: cost,
                cost_complete: costComplete,
                unpriced_models: unpriced,
                task_counts: { planned: 5, completed: 1, successful: 1, failed: 0 },
              });
              expect(stats).not.toHaveProperty("cached_input_tokens");
              expect(run).toMatchObject({
                status: "refused",
                planned: stats.task_counts.planned,
                completed: stats.task_counts.completed,
                successful: stats.task_counts.successful,
                failed: stats.task_counts.failed,
                tokens_input: usage.input,
                tokens_cache_read: usage.cache_read,
                tokens_cache_write: usage.cache_write,
                tokens_output: usage.output,
                tokens_reasoning: usage.reasoning,
                cost_usd: stats.cost_usd,
                cost_complete: costComplete ? 1 : 0,
              });
            } finally {
              state.close();
            }
          }
        }
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    },
    15_000,
  );
  test("completed snapshots publish valid findings while retaining EOF candidates in raw diagnostics only", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const memoWrites = spyOn(state, "upsertVerdict");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    let runnerInstance = 0;
    const eofRunner = (): Runner => {
      const signature = String(++runnerInstance).repeat(64);
      const valid = { ...finding("correctness", 2), title: "valid" };
      const eof = { ...finding("correctness", 999), title: "EOF unsure" };
      return {
        name: "eof-runner",
        signature: async () => signature,
        check: async () => ({ ok: true, detail: "ok" }),
        run: async (opts) => {
          if (opts.agent !== "verifier")
            return {
              text: correctnessResponse(json([valid, eof]), opts),
              tokens_est: 1,
              steps: 1,
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
              usageComplete: true,
            };
          if (opts.prompt.startsWith("# Documentation inventory")) {
            const candidateIds = [
              ...new Set(
                [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
                  .map((match) => match[1])
                  .filter((id) => id !== "..."),
              ),
            ];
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
              usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
              usageComplete: true,
            };
          }
          const ids = [...new Set([...opts.prompt.matchAll(/"id": "([^"]+)/g)].map((match) => match[1]))];
          const candidateIds = promptValues(opts.prompt, "candidate_id");
          const groupIds = promptValues(opts.prompt, "group_id");
          if (ids.length !== 2) throw new Error("missing verifier ids");
          return {
            text: JSON.stringify([
              {
                id: ids[0],
                verdict: "real",
                line: 2,
                reason: "valid",
                reason_source: "repository",
                evidence_claims: [],
                documentation: { candidate_id: candidateIds[0], group_id: groupIds[0], claims: [] },
              },
              {
                id: ids[1],
                verdict: "real",
                line: 999,
                reason: "EOF",
                reason_source: "repository",
                evidence_claims: [],
                documentation: { candidate_id: candidateIds[1], group_id: groupIds[1], claims: [] },
              },
            ]),
            tokens_est: 1,
            steps: 1,
            usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
            usageComplete: true,
          };
        },
      };
    };
    try {
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId: "eof-local-snapshot",
        config,
        runner: eofRunner(),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
      });
      expect(local).toMatchObject({ exitCode: 0, findings: 1 });
      expect(local.runStatus).not.toBe("partial");
      const localReport = await readFile(local.reportPath, "utf8");
      expect(localReport).toContain("valid");
      expect(localReport).not.toContain("EOF unsure");
      const localSnapshot = state.getBenchmarkSnapshot("eof-local-snapshot")?.snapshot;
      expect(localSnapshot?.complete).toBeTrue();
      expect(localSnapshot?.predictions.map(({ title }) => title)).toEqual(["valid"]);

      const pr = await runPrReview({
        number: 1,
        repo,
        post: true,
        runId: "eof-pr-snapshot",
        config,
        runner: eofRunner(),
        provider,
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
      });
      expect(pr).toMatchObject({ exitCode: 0, posted: true, findings: 1, inline: 1 });
      expect(pr.runStatus).not.toBe("partial");
      expect(provider.postCalls).toHaveLength(1);
      expect(provider.postCalls[0]?.summaryMarkdown).not.toContain("EOF unsure");
      const prSnapshot = state.getBenchmarkSnapshot("eof-pr-snapshot")?.snapshot;
      expect(prSnapshot?.complete).toBeTrue();
      expect(prSnapshot?.predictions.map(({ title }) => title)).toEqual(["valid"]);
      if (!prSnapshot) throw new Error("missing PR snapshot");
      const validFingerprint = prSnapshot.predictions.find(({ title }) => title === "valid")?.fingerprint;
      if (!validFingerprint) throw new Error("missing valid prediction fingerprint");
      expect(provider.postCalls[0]?.comments.map(({ fingerprint }) => fingerprint)).toEqual([
        validFingerprint,
      ]);
      expect(state.getRun("eof-pr-snapshot")?.bench_status).toBeNull();
      expect(state.getPrState("owner/name", 1)).toMatchObject({
        last_reviewed_sha: await gitOut(repo, ["rev-parse", "HEAD"]),
        summary_comment_id: "s1",
      });
      for (const runId of ["eof-local-snapshot", "eof-pr-snapshot"]) {
        expect(state.getRun(runId)).toMatchObject({ status: "completed", failed: 0 });
        const terminal = state.listOutputEvents(runId).at(-1)?.event;
        expect(terminal).toMatchObject({ type: "run.completed", exit_code: 0 });
        expect(terminal).not.toHaveProperty("status", "partial");
        expect(terminal).toMatchObject({
          stats: { invalid_verifier_locations: { line_beyond_eof: 1, end_line_beyond_eof: 0 } },
        });
        const raw = state.listReviewerOutputs(runId);
        expect(raw).toHaveLength(1);
        expect(raw[0]?.text).toContain("EOF unsure");
        expect(raw[0]?.candidate_count).toBe(2);
      }
      // Invalid locations are diagnostics, never reusable verifier verdicts.
      expect(memoWrites.mock.calls).toHaveLength(2);
      expect(memoWrites.mock.calls.every(([verdict]) => verdict.reason === "valid")).toBe(true);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("optional reviewer failure keeps completed status and finding exit policy", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const diagnostics: string[] = [];
    try {
      const result = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        failOn: "high",
        runId: "optional-reviewer-failure",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: {
            reviewers: ["correctness", "security"],
            profile: "deep",
            escalate_on_risk: false,
            samples: { correctness: 1 },
          },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner([json([finding("correctness", 2)]), new Error("security failed")]),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stderr: (line) => diagnostics.push(line),
      });
      expect(result).toMatchObject({ exitCode: 1, findings: 2 });
      expect(state.getRun("optional-reviewer-failure")).toMatchObject({
        status: "completed",
        failed: 1,
      });
      expect(diagnostics.join("\n")).toContain("security failed");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local unpriced task and run events use null cost", async () => {
    const repo = await repoWithChange();
    const events: string[] = [];
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
    });
    try {
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      const parsed = events.map((line) => JSON.parse(line));
      expect(parsed.find((event) => event.type === "task.completed")?.cost_usd).toBeNull();
      expect(parsed.find((event) => event.type === "run.completed")?.stats.cost_usd).toBeNull();
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR route cheap test correctness through its resolved model", async () => {
    const repo = await repoWithChangedPaths(["test/a.test.ts"]);
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "normal", correctness_tests: "cheap", verifier: "verifier" },
      prices: { cheap: { input: 1, output: 0 }, verifier: { input: 2, output: 0 } },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
    });
    const state = await StateDb.open(":memory:");
    const prState = await StateDb.open(":memory:");
    const events = (lines: string[]) => lines.map((line) => JSON.parse(line));
    const outputs = () => [json([{ ...finding("correctness", 2), file: "test/a.test.ts" }])];
    try {
      const localLines: string[] = [];
      const localRunner = new FakeRunner(outputs(), usage, 2, {}, true);
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => localLines.push(line),
        runId: "cheap-local",
      });
      expect(local.findings).toBe(1);
      const prLines: string[] = [];
      const prRunner = new FakeRunner(outputs(), usage, 2, {}, true);
      prState.getChunkResult = (() => {
        throw new Error("PR must not read the local chunk cache");
      }) as StateDb["getChunkResult"];
      prState.putVerifiedChunkResult = (() => {
        throw new Error("PR must not write the local chunk cache");
      }) as StateDb["putVerifiedChunkResult"];
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: prRunner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
        outputFormat: "stream-json",
        stdout: (line) => prLines.push(line),
        runId: "cheap-pr",
      });
      for (const runner of [localRunner, prRunner]) {
        expect(runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.model)).toEqual([
          "cheap",
        ]);
      }
      for (const output of [events(localLines), events(prLines)]) {
        const tasks = output.filter(
          (event) => event.type === "task.completed" && event.reviewer === "correctness",
        );
        expect(tasks).toHaveLength(1);
        expect(tasks.map((event) => event.model)).toEqual(["cheap"]);
        expect(tasks.map((event) => event.cost_usd)).toEqual([1]);
        expect(output.find((event) => event.type === "run.completed")?.stats).toMatchObject({
          cost_usd: 5,
          cost_complete: true,
        });
      }
      const report = await Bun.file(local.reportPath).text();
      expect(report).toContain(
        "| correctness/cheap/medium/test | cheap | medium | 1 | unavailable | unavailable | 0 | $1.00 |",
      );
      expect(report).toContain("| **TOTAL** |  |  | 3 | unavailable | unavailable | 0 | $5.00 |");

      const overrideLocal = new FakeRunner(outputs(), usage, 2, {}, true);
      const overridePr = new FakeRunner(outputs(), usage, 2, {}, true);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: overrideLocal,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        noCache: true,
        modelOverrides: { correctness: "override/model" },
      });
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: overridePr,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
        noCache: true,
        modelOverrides: { correctness: "override/model" },
      });
      for (const runner of [overrideLocal, overridePr])
        expect(runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.model)).toEqual([
          "cheap",
        ]);

      const triageLocal = new FakeRunner(outputs(), usage, 2, {}, true);
      const triagePr = new FakeRunner(outputs(), usage, 2, {}, true);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        profile: "triage",
        runner: triageLocal,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        noCache: true,
        modelOverrides: { correctness: "override/model" },
      });
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        profile: "triage",
        runner: triagePr,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
        noCache: true,
        modelOverrides: { correctness: "override/model" },
      });
      for (const runner of [triageLocal, triagePr])
        expect(runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.model)).toEqual([
          "override/model",
        ]);

      const sourceRepo = await repoWithChangedPaths(["a.ts"]);
      try {
        const sourceRunner = new FakeRunner(outputs(), usage, 2, {}, true);
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo: sourceRepo,
          config,
          runner: sourceRunner,
          context: ctx(),
          staticRunner: staticResolver(),
          noCache: true,
          modelOverrides: { correctness: "override/model" },
        });
        expect(
          sourceRunner.calls.filter((call) => call.agent === "reviewer").map((call) => call.model),
        ).toEqual(["override/model", "override/model"]);
      } finally {
        await rm(sourceRepo, { recursive: true, force: true });
      }
    } finally {
      state.close();
      prState.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("disabled verification bypasses verifier output, cache, and PR comments", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      models: { correctness: "normal", correctness_tests: "cheap", verifier: "verifier" },
      repos: [{ path: repo, post: true }],
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const prLines: string[] = [];
      const prRunner = new FakeRunner([json([finding("correctness", 2)])]);
      const provider = new FakeVcs(repo);
      await runPrReview({
        number: 1,
        repo,
        config,
        profile: "triage",
        runner: prRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => prLines.push(line),
        runId: "unverified-pr",
      });
      expect(state.getRun("unverified-pr")?.status).toBe("completed");
      const prEvents = prLines.map((line) => JSON.parse(line));
      const prFinding = prEvents.find((event) => event.type === "finding.added")?.finding;
      expect(prRunner.calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
      expect(prEvents.filter((event) => event.stage === "verify")).toHaveLength(0);
      expect(prEvents.find((event) => event.type === "run.completed")?.stats.cache).toEqual({
        status: "off",
        reason: "verifier disabled",
        reused: 0,
        total: 1,
      });
      expect(prFinding).toMatchObject({ source: "correctness", verdict: "n/a" });
      expect(prFinding?.verifier_reason).toBeUndefined();
      const post = provider.postCalls[0];
      expect(post?.event).toBe("COMMENT");
      expect(post?.comments).toHaveLength(1);
      expect(post?.summaryMarkdown).toContain("Unverified findings");
      expect(post?.summaryMarkdown).not.toContain("| verifier |");

      const dryLines: string[] = [];
      const dryRunner = new FakeRunner([json([finding("correctness", 2)])]);
      await runPrReview({
        number: 2,
        repo,
        dryRun: true,
        config,
        profile: "triage",
        runner: dryRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "text",
        stdout: (line) => dryLines.push(line),
        runId: "unverified-pr-dry",
      });
      expect(dryRunner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
      expect(dryLines.join("\n")).toContain("Review findings are unverified because verifier is disabled.");
      expect(dryLines.join("\n")).not.toContain("+ verify");
      expect(provider.replies).toEqual([]);
      expect(provider.resolved).toEqual([]);

      const incrementalRunner = new FakeRunner([]);
      const incrementalLines: string[] = [];
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        profile: "triage",
        runner: incrementalRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => incrementalLines.push(line),
        runId: "unverified-pr-incremental",
      });
      expect(incrementalRunner.calls).toEqual([]);
      expect(state.getRun("unverified-pr-incremental")).toMatchObject({
        fix_checks: 0,
        tokens_input: 0,
        cost_usd: 0,
      });
      expect(incrementalLines.some((line) => line.includes('"stage":"fix"'))).toBe(false);

      const localText: string[] = [];
      const localRunner = new FakeRunner([json([finding("correctness", 2)])]);
      const local = await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        profile: "triage",
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        stdout: (line) => localText.push(line),
        runId: "unverified-local",
      });
      expect(state.getRun("unverified-local")?.status).toBe("completed");
      const localEvents = state.listOutputEvents("unverified-local").map(({ event }) => event);
      const localFinding = localEvents.find((event) => event.type === "finding.added")?.finding;
      expect(localRunner.calls.filter((call) => call.agent === "verifier")).toHaveLength(0);
      expect(localEvents.filter((event) => "stage" in event && event.stage === "verify")).toHaveLength(0);
      expect(localEvents.find((event) => event.type === "run.completed")?.stats.cache).toEqual({
        status: "off",
        reason: "verifier disabled",
        reused: 0,
        total: 1,
      });
      expect(localFinding).toMatchObject({ source: "correctness", verdict: "n/a" });
      expect(localFinding?.verifier_reason).toBeUndefined();
      expect(
        state.getTuiFinding({ runId: "unverified-local", findingId: localFinding?.id ?? "" }),
      ).not.toBeNull();
      expect(localText.join("\n")).toContain("Review findings are unverified because verifier is disabled.");
      expect(await Bun.file(local.reportPath).text()).toContain(
        "Review findings are unverified because verifier is disabled.",
      );

      const verifiedRunner = new FakeRunner([json([finding("correctness", 2)])]);
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: verifiedRunner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "verified-local",
      });
      expect(state.getRun("verified-local")?.status).toBe("completed");
      const verifierCalls = verifiedRunner.calls.filter((call) => call.agent === "verifier");
      expect(verifierCalls).toHaveLength(2);
      expect(verifierCalls.some((call) => call.prompt.includes("# Documentation inventory"))).toBe(true);
      const verified = state
        .listOutputEvents("verified-local")
        .find(({ event }) => event.type === "run.completed");
      expect(verified?.event.type === "run.completed" && verified.event.stats.cache?.reason).not.toBe(
        "verifier disabled",
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("PR triage preserves ordinary findings without qualification", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const events: string[] = [];
    const runner = new FakeRunner([json([finding("correctness", 2)])]);
    const provider = new FakeVcs(repo);
    try {
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        profile: "triage",
        runId: "triage-preserves-findings",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      const output = events.map((line) => JSON.parse(line));
      expect(runner.calls.map((call) => call.agent)).toEqual(["reviewer"]);
      expect(runner.calls.some((call) => call.prompt.includes("# Documentation inventory"))).toBe(false);
      expect(output.find((event) => event.type === "finding.added")?.finding).toMatchObject({
        source: "correctness",
      });
      expect(output.find((event) => event.type === "run.completed")?.stats.cache).toMatchObject({
        status: "off",
        reason: "verifier disabled",
      });
      expect(state.getRun("triage-preserves-findings")?.status).toBe("completed");
      expect(provider.postCalls).toHaveLength(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local and PR apply routing policy without inventing reviewers", async () => {
    const cases = [
      { paths: ["README.md"], policy: "cheap", reviewers: ["correctness"], models: [] },
      { paths: [".github/workflows/ci.yml"], policy: "skip", reviewers: ["correctness"], models: [] },
      { paths: ["test/a.test.ts"], policy: "skip", reviewers: ["correctness"], models: [] },
      {
        paths: ["test/a.test.ts"],
        policy: "full",
        reviewers: ["correctness"],
        models: ["normal", "normal"],
        samples: { correctness: 2 },
      },
      { paths: ["a.ts"], policy: "skip", reviewers: ["correctness"], models: ["normal"] },
      {
        paths: ["README.md", "test/a.test.ts"],
        policy: "cheap",
        reviewers: ["correctness"],
        models: ["cheap"],
      },
      { paths: ["a.ts", "test/a.test.ts"], policy: "skip", reviewers: ["correctness"], models: ["normal"] },
    ] as const;
    for (const scenario of cases) {
      const repo = await repoWithChangedPaths(scenario.paths);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: { correctness: "normal", correctness_tests: "cheap" },
        review: {
          reviewers: scenario.reviewers,
          review_tests: scenario.policy,
          samples: "samples" in scenario ? scenario.samples : { correctness: 1 },
        },
        review_explicit_overrides: ["reviewers", "samples"],
      });
      const localEvents: OutputEvent[] = [];
      const prEvents: OutputEvent[] = [];
      const state = await StateDb.open(":memory:");
      try {
        const local = new FakeRunner([]);
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config,
          runner: local,
          outputFormat: "stream-json",
          stdout: (line) => localEvents.push(JSON.parse(line) as OutputEvent),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          force: true,
        });
        const pr = new FakeRunner([]);
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config,
          runner: pr,
          outputFormat: "stream-json",
          stdout: (line) => prEvents.push(JSON.parse(line) as OutputEvent),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          force: true,
        });
        for (const [runner, events] of [
          [local, localEvents],
          [pr, prEvents],
        ] as const) {
          const reviewerModels = runner.calls
            .filter((call) => call.agent === "reviewer")
            .map((call) => call.model);
          expect(reviewerModels).toEqual([...scenario.models]);
          if (scenario.paths.length === 2 && scenario.paths[0] === "README.md") {
            // §38 separates docs from tests; §14u.B routes the test-only task cheaply.
            const started = events.find((event) => event.type === "run.started");
            const references = started?.rerun?.chunks;
            expect(references).toHaveLength(2);
            const chunks = references?.map((reference) => {
              if (!("input_ref" in reference) || !started?.repo)
                throw new Error("missing recorded routing chunk");
              const recorded = state.getRunInput(started.run_id, started.repo, reference.input_ref);
              const result = reconstructRecordedChunk(recorded ?? undefined, reference, repo);
              if (!result.available) throw new Error("routing chunk reconstruction failed");
              return result.input.chunk;
            });
            expect(chunks?.map(({ files, classification }) => ({ files, classification }))).toEqual([
              { files: ["test/a.test.ts"], classification: "test" },
              { files: ["README.md"], classification: "docs" },
            ]);
            const completed = events.filter(
              (event) => event.type === "task.completed" && event.reviewer === "correctness",
            );
            expect(completed).toHaveLength(1);
            expect(completed[0]).toMatchObject({
              chunk_id: chunks?.[0]?.id,
              classification: "test",
              model: "cheap",
            });
            // No guidelines reviewer was configured for the docs chunk.
            expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
          }
        }
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test("local and PR route docs and config through effective test policy", async () => {
    const cases: {
      name: string;
      paths: string[];
      classification: "docs" | "config";
      policy: "cheap" | "full";
      profile?: string;
      expected: [string, string][];
    }[] = [
      {
        name: "docs cheap with guideline context",
        paths: ["README.md"],
        classification: "docs",
        policy: "cheap",
        expected: [["guidelines", "guidelines-normal"]],
      },
      {
        name: "config full",
        paths: [".github/workflows/ci.yml"],
        classification: "config",
        policy: "full",
        expected: [
          ["correctness", "correctness-normal"],
          ["guidelines", "guidelines-normal"],
          ["security", "security-normal"],
        ],
      },
      {
        name: "docs explicit deep",
        paths: ["README.md"],
        classification: "docs",
        policy: "cheap",
        profile: "deep",
        expected: [
          ["correctness", "correctness-normal"],
          ["correctness", "correctness-normal"],
          ["guidelines", "guidelines-normal"],
          ["security", "security-normal"],
        ],
      },
    ];
    for (const scenario of cases) {
      const repo = await repoWithGuidelineContext(scenario.paths);
      const config = ConfigSchema.parse({
        hindsight: { enabled: false },
        models: {
          correctness: "correctness-normal",
          correctness_tests: "test-cheap",
          guidelines: "guidelines-normal",
          security: "security-normal",
          verifier: "verifier",
        },
        review: {
          reviewers: ["correctness", "guidelines", "security"],
          review_tests: scenario.policy,
        },
        review_explicit_overrides: ["reviewers"],
      });
      const classifications = scenario.paths.map(classifyFile);
      expect(classifications).toEqual([scenario.classification]);
      const [chunk] = chunkReviewInput(
        {
          repo,
          cwd: repo,
          mode: "branch",
          base_sha: "base",
          head_sha: "head",
          changed_files: scenario.paths,
          hunks: scenario.paths.map((file) => ({
            file,
            text: "@@ -1 +1 @@\n-one\n+two",
            new_start: 1,
            new_lines: 1,
            added_lines: [1],
          })),
        } satisfies ReviewInput,
        new Map(),
        { maxFiles: 12, maxDiffLines: 800 },
      );
      expect(chunk?.chunk).toMatchObject({
        classification: scenario.classification,
        classification_mix: [scenario.classification],
      });
      const assertRouting = (runner: FakeRunner, runId: string) => {
        const reviewers = runner.calls.filter((call) => call.agent === "reviewer");
        const verifiers = runner.calls.filter((call) => call.agent === "verifier");
        expect(reviewers).toHaveLength(scenario.expected.length);
        expect(runner.calls.every((call) => call.agent === "reviewer" || call.agent === "verifier")).toBe(
          true,
        );
        expect(verifiers.every((call) => call.model === "verifier")).toBe(true);
        expect(
          reviewers
            .map((call) => [call.prompt.match(/Role instructions: (\w+)/)?.[1], call.model])
            .sort(([leftRole, leftModel], [rightRole, rightModel]) =>
              `${leftRole}\0${leftModel}`.localeCompare(`${rightRole}\0${rightModel}`),
            ),
        ).toEqual(
          [...scenario.expected].sort(([leftRole, leftModel], [rightRole, rightModel]) =>
            `${leftRole}\0${leftModel}`.localeCompare(`${rightRole}\0${rightModel}`),
          ),
        );
        const keys = reviewers.map((call) => call.cacheKey);
        expect(keys.every((key) => /^[a-f0-9]{32}$/.test(key ?? ""))).toBe(true);
        expect(keys).not.toContain(runId);
        const keysByModelVariant = new Map<string, Set<string>>();
        for (const call of reviewers) {
          const key = `${call.model}\0${call.variant}`;
          keysByModelVariant.set(key, new Set([...(keysByModelVariant.get(key) ?? []), call.cacheKey ?? ""]));
        }
        expect([...keysByModelVariant.values()].every((group) => group.size === 1)).toBe(true);
        expect(new Set(keys).size).toBe(keysByModelVariant.size);
        return new Set(keys.filter((key): key is string => !!key));
      };
      const localState = await StateDb.open(":memory:");
      const prState = await StateDb.open(":memory:");
      try {
        const local = new FakeRunner([]);
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config,
          runner: local,
          context: ctx(),
          staticRunner: staticResolver(),
          state: localState,
          noCache: true,
          force: false,
          ...(scenario.profile ? { profile: scenario.profile } : {}),
          runId: "local-authoritative-run",
        });
        const localKeys = assertRouting(local, "local-authoritative-run");
        const pr = new FakeRunner([]);
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config,
          runner: pr,
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state: prState,
          force: false,
          ...(scenario.profile ? { profile: scenario.profile } : {}),
          runId: "pr-authoritative-run",
        });
        const prKeys = assertRouting(pr, "pr-authoritative-run");
        expect([...localKeys].some((key) => prKeys.has(key))).toBe(false);
      } finally {
        localState.close();
        prState.close();
        await rm(repo, { recursive: true, force: true });
      }
    }
  }, 60_000);

  test("stream-json PR and local lines validate against the published schema", async () => {
    const repo = await repoWithChange();
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    const state = await StateDb.open(":memory:");
    try {
      const local: string[] = [];
      await runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        config,
        runner: new FakeRunner(["[]"]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => local.push(line),
        state,
        runId: "local-schema-events",
      });
      const pr: string[] = [];
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => pr.push(line),
        runId: "pr-schema-events",
      });
      const schema = JSON.parse(await Bun.file("docs/output-protocol.schema.json").text());
      for (const line of [...local, ...pr]) {
        const output = JSON.parse(line);
        const schemaOutput = { ...output };
        if (output.type === "run.completed" && output.run_id === "local-schema-events") {
          expect(output.stats.cache).toMatchObject({ status: "skipped", reason: "usage", total: 1 });
          expect(output.stats.tasks_reused).toBe(0);
          expect(output.stats.tasks_total).toBe(1);
          const { cache: _cache, tasks_reused: _reused, tasks_total: _total, ...stats } = output.stats;
          schemaOutput.stats = stats;
        }
        expect(validSchema(schemaOutput, schema, schema), JSON.stringify(schemaOutput)).toBe(true);
      }
      for (const events of [local, pr]) {
        const started = JSON.parse(events[0] ?? "{}");
        expect(started.rerun.chunks[0]).toMatchObject({
          version: 3,
          input_ref: expect.any(String),
          chunk_id: expect.any(String),
          digest: expect.any(String),
        });
        expect(JSON.stringify(started.rerun)).not.toContain("source_snapshot");
      }
      expect(state.listOutputEvents("local-schema-events").map(({ event }) => event)).toEqual(
        local.map((line) => JSON.parse(line)),
      );
      expect(state.listOutputEvents("pr-schema-events").map(({ event }) => event)).toEqual(
        pr.map((line) => JSON.parse(line)),
      );
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("local staged replay persists compact v3 events across a DB reopen", async () => {
    const repo = await repoWithChange();
    const dbPath = join(repo, "revu-events.sqlite");
    const runId = "large-staged-replay";
    const events: string[] = [];
    const warnings: string[] = [];
    const state = await StateDb.open(dbPath);
    try {
      await Bun.write(join(repo, "a.ts"), `one\n${"x".repeat(300_000)}\n`);
      await Bun.write(join(repo, "credential-sentinel.txt"), "ghp_untracked_secret");
      await git(repo, ["add", "a.ts"]);
      await runLocalReview({
        mode: "staged",
        repo,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"] },
          review_explicit_overrides: ["reviewers"],
          repos: [
            {
              path: repo,
              static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }],
            },
          ],
        }),
        runner: new FakeRunner(["[]"]),
        context: ctx(),
        staticRunner: staticResolver(),
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        stderr: (line) => warnings.push(line),
        state,
        runId,
      });
      state.close();
      const reopened = await StateDb.open(dbPath);
      try {
        const persisted = reopened.listOutputEvents(runId).map(({ event }) => event);
        expect(persisted.map((event) => event.type)).toEqual(events.map((line) => JSON.parse(line).type));
        expect(persisted[0]?.type).toBe("run.started");
        expect(persisted.some((event) => event.type === "finding.added")).toBe(true);
        expect(persisted.at(-1)?.type).toBe("run.completed");
        for (const event of persisted)
          expect(Buffer.byteLength(JSON.stringify(event))).toBeLessThanOrEqual(262_144);
        const started = persisted[0];
        if (started?.type !== "run.started") throw new Error("missing start");
        const ref = started.rerun?.chunks[0];
        if (!ref || !("input_ref" in ref)) throw new Error("missing compact rerun ref");
        const input = reopened.getRunInput(runId, "owner/name", ref.input_ref);
        expect(input?.source_snapshot?.patch.length).toBeGreaterThan(300_000);
        expect(JSON.stringify({ persisted, input })).not.toContain("ghp_untracked_secret");
        expect(JSON.stringify(started.rerun)).not.toContain("source");
        expect(warnings).not.toContainEqual(expect.stringContaining("event persistence unavailable"));
      } finally {
        reopened.close();
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test("all output modes persist lifecycle events without changing stdout shape", async () => {
    const repo = await repoWithChange();
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"] },
      review_explicit_overrides: ["reviewers"],
    });
    const state = await StateDb.open(":memory:");
    try {
      for (const outputFormat of [undefined, "json", "stream-json"] as const) {
        const label = outputFormat ?? "default";
        const localOut: string[] = [];
        const localId = `local-${label}`;
        await runIsolatedLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          config,
          runner: new FakeRunner(["[]"]),
          context: ctx(),
          staticRunner: staticResolver(),
          ...(outputFormat ? { outputFormat } : {}),
          stdout: (line) => localOut.push(line),
          state,
          runId: localId,
        });
        const localEvents = state.listOutputEvents(localId).map(({ event }) => event);
        expect(localEvents[0]?.type).toBe("run.started");
        expect(localEvents.at(-1)?.type).toBe("run.completed");
        const prOut: string[] = [];
        const prId = `pr-${label}`;
        // poller calls runPrReview without outputFormat, so undefined proves its default path.
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          config,
          runner: new FakeRunner(["[]"]),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          ...(outputFormat ? { outputFormat } : {}),
          stdout: (line) => prOut.push(line),
          state,
          runId: prId,
        });
        const prEvents = state.listOutputEvents(prId).map(({ event }) => event);
        expect(prEvents[0]?.type).toBe("run.started");
        expect(prEvents.at(-1)?.type).toBe("run.completed");
        if (outputFormat === "stream-json") {
          expect(localOut.map((line) => JSON.parse(line))).toEqual(localEvents);
          expect(prOut.map((line) => JSON.parse(line))).toEqual(prEvents);
        } else if (outputFormat === "json") {
          expect(JSON.parse(localOut[0] ?? "{}").run.id).toBe(localId);
          expect(JSON.parse(prOut[0] ?? "{}").run.id).toBe(prId);
        } else {
          expect(localOut.join("\n")).toContain("findings");
          expect(prOut.join("\n")).toContain("Dry run:");
        }
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 30_000);

  test("PR persists a benchmark snapshot before posting and fails closed on its insert", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 } },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    try {
      const provider = new FakeVcs(repo);
      let observed = false;
      provider.postReview = async () => {
        observed = state.getBenchmarkSnapshot("benchmark-order") !== null;
        return { commentIds: {}, summaryId: "summary" };
      };
      await runPrReview({
        number: 1,
        repo,
        post: true,
        runId: "benchmark-order",
        config,
        runner: new FakeRunner([json([finding("correctness", 2)])]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(observed).toBeTrue();
      const failing = new FakeVcs(repo);
      const record = state.recordBenchmarkSnapshot;
      state.recordBenchmarkSnapshot = () => {
        throw new Error("benchmark insert failed");
      };
      await expect(
        runPrReview({
          number: 1,
          repo,
          post: true,
          runId: "benchmark-insert-failure",
          full: true,
          config,
          runner: new FakeRunner([json([finding("correctness", 2)])]),
          provider: failing,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        }),
      ).rejects.toThrow("benchmark insert failed");
      state.recordBenchmarkSnapshot = record;
      expect(failing.postCalls).toHaveLength(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("PR posts when benchmark aggregate evidence is bounded incomplete", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const findings = Array.from({ length: 1_100 }, (_, index) => ({
      ...finding("static", 2, "x".repeat(16_000)),
      id: `large-static-${index}`,
      line: index + 2,
      title: `large static ${index}`,
    }));
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        runId: "benchmark-overflow-post",
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: () => ({
          kind: "ci",
          run: async (tool) => ({ tool: tool.name, status: "ok" as const, findings }),
        }),
        state,
      });
      expect(result).toMatchObject({ exitCode: 0, posted: true });
      expect(provider.postCalls).toHaveLength(1);
      expect(state.getRun("benchmark-overflow-post")?.status).toBe("completed");
      expect(state.getBenchmarkSnapshot("benchmark-overflow-post")?.snapshot).toMatchObject({
        complete: false,
        predictions: [],
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 60_000);

  for (const outputFormat of ["text", "json", "stream-json"] as const) {
    for (const filtered of [false, true]) {
      test(`empty PR scope preserves posted review (${outputFormat}, filtered=${filtered})`, async () => {
        const repo = await repoWithChange();
        const state = await StateDb.open(":memory:");
        const provider = new FakeVcs(repo);
        const runner = new FakeRunner([]);
        const lines: string[] = [];
        try {
          const input = await preparedPr(repo, {
            scope: "incremental",
            scope_reason: "unchanged rewrite",
            ...(filtered ? {} : { hunks: [] }),
          });
          state.startRun({ id: "prior", repo: "owner/name", pr: 1, mode: "pr" });
          state.recordSuccessfulPost({
            repo: "owner/name",
            pr: 1,
            head_sha: input.head_sha,
            summary_comment_id: "original-summary",
            summary_markdown: "original",
            run_id: "prior",
            findings: [],
            profile: "standard",
          });
          const before = state.getPrState("owner/name", 1);
          const result = await runPrReview({
            number: 1,
            repo,
            post: true,
            profile: "standard",
            config: {
              ...continuityConfig(repo),
              review: { ...continuityConfig(repo).review, ignore: filtered ? ["**"] : [] },
            },
            runner,
            provider,
            context: ctx(),
            staticRunner: staticResolver(),
            state,
            preparedInput: input,
            outputFormat,
            stdout: (line) => lines.push(line),
          });
          expect(result).toMatchObject({ exitCode: 0, posted: false, findings: 0, nothingReviewed: true });
          expect(provider.postCalls).toHaveLength(0);
          expect(provider.listThreadCalls).toBe(0);
          expect(provider.replies).toEqual([]);
          expect(provider.resolved).toEqual([]);
          expect(runner.calls).toHaveLength(0);
          expect(state.getPrState("owner/name", 1)).toEqual(before);
          const terminal = state
            .listOutputEvents(result.runId as string)
            .map(({ event }) => event)
            .find((event) => event.type === "run.completed");
          const skippedReason =
            "nothing reviewed: head unchanged since last review; use --full to review again";
          expect(terminal).toMatchObject({
            reviewed_files: 0,
            nothing_reviewed: true,
            exit_code: 0,
            stats: { skipped_reason: skippedReason },
          });
          if (outputFormat === "text")
            expect(lines.join("\n")).toContain(
              "nothing reviewed: head unchanged since last review; use --full to review again",
            );
          if (outputFormat === "json")
            expect(JSON.parse(lines[0] as string)).toMatchObject({
              reviewed_files: 0,
              nothing_reviewed: true,
              stats: { skipped_reason: skippedReason },
            });
        } finally {
          state.close();
          await rm(repo, { recursive: true, force: true });
        }
      }, 15_000);
    }
  }

  for (const fresh of [true, false]) {
    test(`empty PR re-review reopens scope and obeys guards (fresh=${fresh})`, async () => {
      const repo = await repoWithChange();
      const state = await StateDb.open(":memory:");
      const runner = new FakeRunner([]);
      try {
        const input = await preparedPr(repo);
        state.startRun({ id: "baseline", repo: "owner/name", pr: 1, mode: "pr" });
        state.recordSuccessfulPost({
          repo: "owner/name",
          pr: 1,
          head_sha: input.head_sha,
          summary_comment_id: "original",
          run_id: "baseline",
          findings: [],
          profile: "standard",
          continuity: { base_sha: input.base_sha, tree_sha: input.head_tree_oid ?? null, blobs_json: null },
        });
        const config = continuityConfig(repo);
        config.review.max_planned_runs = 0;
        const result = await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          fresh,
          profile: fresh ? "standard" : "deep",
          config,
          runner,
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
        });
        expect(result.exitCode).toBe(2);
        expect(runner.calls).toHaveLength(0);
        const started = state
          .listOutputEvents(result.runId as string)
          .map(({ event }) => event)
          .find((event) => event.type === "run.started");
        expect(started).toMatchObject({
          scope: "full",
          scope_reason: fresh
            ? "re-review requested with --fresh"
            : "profile deep stronger than last reviewed standard",
        });
        expect(state.getPrState("owner/name", 1)?.last_reviewed_profile).toBe("standard");
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test("PR post persists canonical prepared continuity", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const base = await gitOut(repo, ["rev-parse", "HEAD~1"]);
      await git(repo, ["checkout", "-b", "target", base]);
      await Bun.write(join(repo, "target.ts"), "target\n");
      await git(repo, ["add", "."]);
      await git(repo, ["commit", "-m", "target"]);
      const target = await gitOut(repo, ["rev-parse", "HEAD"]);
      await git(repo, ["checkout", "main"]);
      const input = await preparedPr(repo, { target_base_sha: target });
      const provider = new FakeVcs(repo);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config: continuityConfig(repo),
        runner: new FakeRunner(["[]"]),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
      });
      expect(state.getPrState("owner/name", 1)).toMatchObject({
        last_reviewed_sha: input.head_sha,
        last_reviewed_base_sha: input.base_sha,
        last_reviewed_tree: input.head_tree_oid,
        last_reviewed_profile: "standard",
        reviewed_blobs_json: JSON.stringify({
          version: 1,
          blobs: Object.fromEntries(input.head_blobs ?? []),
        }),
      });
      expect(input.base_sha).not.toBe(input.target_base_sha);
      expect(provider.postCalls).toHaveLength(1);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
  test("incremental comment-only scope reaches gate and reviewer", async () => {
    const repo = await repoWithChange();
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const output: string[] = [];
    try {
      const input = await preparedPr(repo, {
        scope: "incremental",
        hunks: [
          { file: "a.ts", text: "@@ -1 +1 @@\n+// comment", new_start: 1, new_lines: 1, added_lines: [1] },
        ],
        full_added_lines: new Map([["a.ts", [1]]]),
      });
      const runner = new FakeRunner(['[{"path":"a.ts","treatment":"full","reason":"review"}]', "[]"]);
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: {
            delta_classes: true,
            gate: "on",
            reviewers: ["correctness"],
            samples: { correctness: 1 },
          },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
        stdout: (line) => output.push(line),
      });
      expect(result.exitCode).toBe(0);
      expect(runner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
      expect(output.join("\n")).not.toContain("Delta classes:");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 15_000);

  test("empty rewrite runs fix check without reviewer and advances continuity", async () => {
    const repo = await repoWithFixedLineChange();
    const state = await StateDb.open(":memory:");
    const fingerprint = "a".repeat(40);
    const events: Record<string, unknown>[] = [];
    try {
      const input = await preparedPr(repo, { hunks: [], full_added_lines: new Map() });
      await seedFixCheck(state, repo, "continuity-seed", fingerprint);
      const sqlite = state as unknown as { db: { run(sql: string, args: unknown[]): void } };
      sqlite.db.run(
        "UPDATE prs SET last_reviewed_base_sha = ?, last_reviewed_tree = ?, reviewed_blobs_json = ? WHERE repo = ? AND number = ?",
        [
          input.base_sha,
          input.head_tree_oid,
          JSON.stringify({ version: 1, blobs: Object.fromEntries(input.head_blobs ?? []) }),
          "owner/name",
          1,
        ],
      );
      const provider = fixCheckProvider(repo, fingerprint);
      const listThreads = provider.listThreads.bind(provider);
      provider.listThreads = async (...args) => {
        const threads = await listThreads(...args);
        const thread = threads.threads[0];
        const comment = thread?.comments[0];
        if (thread && comment)
          thread.comments[0] = {
            ...comment,
            original_commit_id: await gitOut(repo, ["rev-parse", "HEAD~1"]),
          };
        return threads;
      };
      const calls: RunOptions[] = [];
      const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
      const runner: Runner = {
        name: "priced-empty-scope",
        check: async () => ({ ok: true, detail: "ok" }),
        run: async (opts) => {
          calls.push(opts);
          if (opts.agent === "reviewer") throw new Error("reviewer must not run");
          return fixCheckResult(fingerprint, usage);
        },
      };
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: pricedConfig(repo),
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "empty-continuity",
        preparedInput: input,
        outputFormat: "stream-json",
        stdout: (line) => events.push(JSON.parse(line)),
      });
      expect(calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
      expect(calls.filter((call) => call.agent === "fix-verifier")).toHaveLength(2);
      expect(calls.map((call) => call.agent).join(",")).toBe("verifier,verifier,fix-verifier,fix-verifier");
      expect(calls[0]?.prompt).toContain("# Documentation inventory");
      expect(calls[2]?.prompt).toContain("# Verify fixes");
      expect(provider.listThreadCalls).toBe(1);
      const run = state.getRun("empty-continuity");
      expect(run).toMatchObject({
        planned: 2,
        completed: 2,
        successful: 0,
        failed: 2,
        fix_checks: 1,
        tokens_input: 4_000_000,
        cost_usd: 4,
        cost_complete: 1,
      });
      expect(run?.instances).toEqual([]);
      expect(provider.postCalls).toHaveLength(1);
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(state.getRun("empty-continuity")?.status).toBe("partial");
      expect(events.find((event) => event.type === "run.completed")).toMatchObject({
        status: "partial",
        exit_code: 2,
        stats: { task_counts: { planned: 2, completed: 2, successful: 0, failed: 2 }, cost_complete: true },
      });
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha).not.toBe(input.head_sha);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  for (const repairFails of [false, true]) {
    test(`PR fix inventory repair progress matches terminal accounting (fails=${repairFails})`, async () => {
      const repo = await repoWithFixedLineChange();
      const state = await StateDb.open(":memory:");
      const fingerprint = "b".repeat(40);
      const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
      const delegate = new FakeRunner([], usage, 2, {}, true);
      const events: OutputEvent[] = [];
      const privateOutput = "PRIVATE_FIX_DOCUMENTATION_PROVIDER_OUTPUT";
      let calls = 0;
      const runner: Runner = {
        name: "fix-inventory-repair",
        check: () => delegate.check(),
        run: async (opts) => {
          if (opts.agent === "fix-verifier") return fixCheckResult(fingerprint, usage);
          const result = await delegate.run(opts);
          if (opts.agent !== "verifier") return result;
          if (calls++ === 0)
            return { ...result, text: privateOutput, billing: "subscription", endpoint: "subscription" };
          return {
            ...result,
            text: repairFails ? privateOutput : result.text,
            billing: "api",
            endpoint: "fallback",
            cost_reported: 10,
          };
        },
      };
      try {
        const input = await preparedPr(repo, { hunks: [], full_added_lines: new Map() });
        await seedFixCheck(state, repo, "repair-seed", fingerprint);
        await runPrReview({
          number: 1,
          repo,
          post: false,
          config: pricedConfig(repo),
          runner,
          provider: fixCheckProvider(repo, fingerprint),
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          runId: "repair-accounting",
          preparedInput: input,
          outputFormat: "stream-json",
          stdout: (line) => events.push(JSON.parse(line)),
        });
        const task = events.find(
          (event) =>
            event.type === "task.completed" &&
            event.stage_attempts?.some((attempt) => attempt.stage === "fix-documentation"),
        );
        const terminal = events.find((event) => event.type === "run.completed");
        expect(task?.type).toBe("task.completed");
        expect(terminal?.type).toBe("run.completed");
        if (task?.type !== "task.completed" || terminal?.type !== "run.completed") return;
        const stored = state.listOutputEvents("repair-accounting").map((row) => row.event);
        expect(
          stored.find(
            (event) =>
              event.type === "task.completed" &&
              event.stage_attempts?.some((attempt) => attempt.stage === "fix-documentation"),
          ),
        ).toEqual(task);
        expect(task).toMatchObject({
          classification: "documentation",
          task_id: expect.stringMatching(/^[0-9a-f]{64}$/),
          model: "metered",
        });
        if (repairFails) {
          expect(task).toMatchObject({
            failed: true,
            failure: {
              stage: "documentation",
              task_id: task.task_id,
              model: "metered",
              reason_code: "invalid_response",
              validation_code: "invalid_json",
              validation_phase: "repair",
            },
          });
        } else {
          expect(task.failed).toBeUndefined();
          expect(task.failure).toBeUndefined();
        }
        // The fixture also has one failed fix-check task, separate from inventory.
        expect(state.getRun("repair-accounting")?.failed).toBe(repairFails ? 2 : 1);
        for (const event of stored) validateOutputEvent(event);
        const inspected: string[] = [];
        await runRunsInspectCommand({
          state,
          runId: "repair-accounting",
          stdout: (line) => inspected.push(line),
        });
        const diagnostics = JSON.parse(inspected[0] ?? "null").failure_diagnostics;
        expect(diagnostics).toMatchObject({
          counted: repairFails ? 2 : 1,
          recorded: repairFails ? 1 : 0,
          unavailable: 1,
        });
        expect(diagnostics.rows).toHaveLength(repairFails ? 1 : 0);
        if (repairFails)
          expect(diagnostics.rows[0]).toMatchObject({
            task_id: task.task_id,
            model: "metered",
            stage: "documentation",
            failure: { reason_code: "invalid_response", validation_code: "invalid_json" },
          });
        expect(JSON.stringify({ events, stored, inspected })).not.toContain(privateOutput);
        const attempts = terminal.stats.stage_attempts?.filter(
          (attempt) => attempt.stage === "fix-documentation",
        );
        expect(attempts).toHaveLength(2);
        expect(task.stage_attempts).toEqual(attempts);
        const cost = aggregateRunCosts([], {}, pricedConfig(repo).prices, [
          {
            name: "fix-documentation",
            model: "metered",
            usage,
            attempts: 2,
            usageComplete: !repairFails,
            attempt_costs: attempts,
          },
        ]);
        expect(task.cost_usd).toBe(cost.cost_usd);
        expect(task.cost_complete).toBe(cost.cost_complete);
        expect(task.cost_components).toEqual(cost.cost_components);
        expect(terminal.stats.attempts).toBe(4);
        expect(terminal.stats.task_counts?.planned).toBe(2);
        expect(
          state
            .getRun("repair-accounting")
            ?.stage_attempts?.filter((attempt) => attempt.stage === "fix-documentation"),
        ).toEqual(attempts);
      } finally {
        state.close();
        await rm(repo, { recursive: true, force: true });
      }
    }, 15_000);
  }

  test("PR fix inventory qualifies single-hyphen candidate IDs", async () => {
    const repo = await repoWithFixedLineChange();
    const state = await StateDb.open(":memory:");
    const fingerprint = "b".repeat(40);
    const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
    const delegate = new FakeRunner([], usage, 2, {}, true);
    const calls: RunOptions[] = [];
    let inventoryResponse = "";
    const runner: Runner = {
      name: "fix-documentation-qualified",
      check: () => delegate.check(),
      run: async (opts) => {
        calls.push(opts);
        if (opts.agent === "fix-verifier") return fixCheckResult(fingerprint, usage);
        const result = await delegate.run(opts);
        if (opts.agent === "verifier") inventoryResponse = result.text;
        return result;
      },
    };
    try {
      const input = await preparedPr(repo, { hunks: [], full_added_lines: new Map() });
      await seedFixCheck(state, repo, "fix-documentation-seed", fingerprint);
      const provider = fixCheckProvider(repo, fingerprint);
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config: pricedConfig(repo),
        runner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "fix-documentation-qualified",
        preparedInput: input,
      });
      const inventoryPrompt = calls[0]?.prompt ?? "";
      expect(inventoryPrompt).toContain('"candidate_id":"fix-documentation-1"');
      expect(inventoryPrompt).not.toContain("fix-documentation--1");
      expect(inventoryResponse).toContain('"candidate_id":"fix-documentation-1"');
      expect(calls.filter((call) => call.agent === "fix-verifier")).toHaveLength(2);
      expect(state.getRun("fix-documentation-qualified")).toMatchObject({
        status: "partial",
        planned: 2,
        completed: 2,
        successful: 1,
        failed: 1,
        fix_checks: 1,
        tokens_input: 3_000_000,
        cost_usd: 3,
        cost_complete: 1,
      });
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial" });
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha).not.toBe(input.head_sha);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);

  test("malformed, unavailable, dry-run, and failed-post continuity stay safe", async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    try {
      const input = await preparedPr(repo);
      state.startRun({ id: "continuity-old", repo: "owner/name", pr: 1, mode: "pr" });
      state.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
        summary_comment_id: "old",
        run_id: "continuity-old",
        findings: [],
        continuity: {
          base_sha: input.base_sha,
          tree_sha: await gitOut(repo, ["rev-parse", "HEAD~1^{tree}"]),
          blobs_json: JSON.stringify({ version: 1, blobs: {} }),
        },
      });
      const sqlite = state as unknown as { db: { run(sql: string, args: unknown[]): void } };
      sqlite.db.run("UPDATE prs SET reviewed_blobs_json = ? WHERE repo = ? AND number = ?", [
        "{bad",
        "owner/name",
        1,
      ]);
      const full = new FakeRunner(["[]"]);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config: continuityConfig(repo),
        runner: full,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      expect(full.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(state.getPrState("owner/name", 1)?.reviewed_blobs_json).toBe(
        JSON.stringify({ version: 1, blobs: Object.fromEntries((await preparedPr(repo)).head_blobs ?? []) }),
      );
      const before = state.getPrState("owner/name", 1);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: continuityConfig(repo),
        runner: new FakeRunner(["[]"]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
      });
      expect(state.getPrState("owner/name", 1)).toEqual(before);
      const failing = new FakeVcs(repo);
      failing.postReview = async () => {
        throw new Error("post failed");
      };
      await expect(
        runPrReview({
          number: 1,
          repo,
          post: true,
          config: continuityConfig(repo),
          runner: new FakeRunner(["[]"]),
          provider: failing,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          preparedInput: input,
        }),
      ).rejects.toThrow("post failed");
      expect(state.getPrState("owner/name", 1)).toEqual(before);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config: continuityConfig(repo),
        runner: new FakeRunner([]),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: { ...input, head_blobs: null },
      });
      expect(state.getPrState("owner/name", 1)).toMatchObject({
        last_reviewed_base_sha: input.base_sha,
        last_reviewed_tree: input.head_tree_oid,
        last_reviewed_profile: "standard",
        reviewed_blobs_json: null,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR cache reuses a full dry-run with no continuity", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const config = cacheConfig(engine);
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    try {
      const firstEvents: string[] = [];
      const firstRunner = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      const first = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: firstRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "dry-cache-first",
        outputFormat: "stream-json",
        stdout: (line) => firstEvents.push(line),
      });
      const firstEvent = firstEvents
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.started");
      expect(firstEvent).toMatchObject({ scope: "full", scope_reason: "no prior head" });
      const reviewerCalls = firstRunner.calls.filter((call) => call.agent === "reviewer").length;
      expect(reviewerCalls).toBeGreaterThan(0);
      expect(firstEvents.join("\n")).not.toContain('"write_skipped"');
      expect(state.getPrState("owner/name", 1)?.last_reviewed_sha ?? null).toBeNull();
      const firstSnapshot = state.getBenchmarkSnapshot("dry-cache-first");
      expect(firstSnapshot).not.toBeNull();
      if (!firstSnapshot) throw new Error("missing first dry-run benchmark snapshot");
      const firstFingerprints = firstSnapshot.snapshot.predictions.map(
        (prediction) => prediction.fingerprint,
      );

      const secondEvents: string[] = [];
      const secondRunner = new FakeRunner([], usage, 2, {}, true);
      let cachedAdmissions = 0;
      const second = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: secondRunner,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        runId: "dry-cache-second",
        outputFormat: "stream-json",
        stdout: (line) => secondEvents.push(line),
        onModelExecution: () => {
          cachedAdmissions++;
        },
      });
      const events = secondEvents.map((line) => JSON.parse(line));
      const secondEvent = events.find((event) => event.type === "run.started");
      const completed = events.find((event) => event.type === "run.completed");
      const reused = events.filter((event) => event.type === "task.completed" && event.reused === true);
      expect(secondEvent).toMatchObject({ scope: "full", scope_reason: "no prior head" });
      expect(secondRunner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
      expect(secondRunner.calls).toHaveLength(0);
      expect(cachedAdmissions).toBe(0);
      expect(completed.stats).toMatchObject({
        tasks_total: reviewerCalls,
        tasks_reused: reviewerCalls,
        chunks_reused: expect.any(Number),
      });
      expect(state.getRun("dry-cache-second")?.chunks_reused).toBeGreaterThan(0);
      expect(reused).toHaveLength(reviewerCalls);
      for (const task of reused)
        expect(task).toMatchObject({
          reused: true,
          cost_usd: 0,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        });
      expect(second).toMatchObject({ findings: first.findings });
      expect(state.getPrState("owner/name", 1)).toBeNull();
      const secondSnapshot = state.getBenchmarkSnapshot("dry-cache-second");
      expect(secondSnapshot).not.toBeNull();
      if (!secondSnapshot) throw new Error("missing second dry-run benchmark snapshot");
      expect(secondSnapshot.snapshot.predictions.map((prediction) => prediction.fingerprint)).toEqual(
        firstFingerprints,
      );
      expect(state.getRun("dry-cache-second")?.cost_usd).toBe(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR cache updates persisted logical plan before fresh progress", async () => {
    const repo = await repoWithChangedPaths(["a.ts", "b.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], samples: { correctness: 1 }, chunk_max_files: 1 },
      review_explicit_overrides: ["reviewers", "samples", "chunk_max_files"],
    });
    const base = await cachePrInput(repo);
    const bHunk = {
      file: "b.ts",
      text: "@@ -1 +1,2 @@\n one\n+two",
      new_start: 1,
      new_lines: 2,
      added_lines: [2],
    };
    const cachedInput = {
      ...base,
      changed_files: ["a.ts", "b.ts"],
      hunks: [...base.hunks, bHunk],
      full_added_lines: new Map([...base.full_added_lines, ["b.ts", [2]]]),
    };
    const observedPlans: number[] = [];
    const events: Record<string, unknown>[] = [];
    const updateRunProgress = state.updateRunProgress.bind(state);
    state.updateRunProgress = (id, progress) => {
      observedPlans.push(state.getRun(id)?.planned ?? -1);
      return updateRunProgress(id, progress);
    };
    try {
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: new FakeRunner(["[]", "[]"], undefined, 2, {}, true),
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        preparedInput: cachedInput,
      });
      observedPlans.length = 0;
      const [aHunk] = cachedInput.hunks;
      if (!aHunk) throw new Error("missing a.ts cache hunk");
      const freshInput = {
        ...cachedInput,
        hunks: [aHunk, { ...bHunk, text: "@@ -1 +1,2 @@\n one\n+three" }],
      };
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "mixed-cache-progress",
        config,
        runner: new FakeRunner(["[]"], undefined, 2, {}, true),
        provider: new FakeVcs(repo),
        context: ctx("none"),
        staticRunner: staticResolver(),
        state,
        preparedInput: freshInput,
        outputFormat: "stream-json",
        stdout: (line) => events.push(JSON.parse(line) as Record<string, unknown>),
      });
      expect(observedPlans).toEqual([2]);
      expect(result).toMatchObject({ exitCode: 0, findings: 0 });
      const tasks = events.filter((event) => event.type === "task.completed");
      expect(tasks).toHaveLength(2);
      expect(tasks.map((event) => event.task_id)).toEqual(expect.arrayContaining([expect.any(String)]));
      expect(state.getRun("mixed-cache-progress")).toMatchObject({
        status: "completed",
        planned: 2,
        completed: 2,
        successful: 1,
        failed: 0,
        tasks_reused: 1,
        tasks_total: 2,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR cache reuses an unchanged chunk after head rewrite", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const config = cacheConfig(engine);
    const input = await cachePrInput(repo);
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    try {
      const firstEvents: string[] = [];
      const first = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner: first,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
        outputFormat: "stream-json",
        stdout: (line) => firstEvents.push(line),
      });
      expect(first.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(firstEvents.join("\n")).not.toContain('"write_skipped"');
      config.review.max_planned_runs = 0;

      const events: string[] = [];
      const cached = new FakeRunner([], usage, 2, {}, true);
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        config,
        runner: cached,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: { ...input, head_sha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
      });
      expect(cached.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
      expect(result.findings).toBe(2);
      expect(provider.postCalls.flatMap((call) => call.comments)).toHaveLength(2);
      expect(provider.postCalls[0]?.summaryMarkdown).toContain("Chunks: 1 (1 cached)");
      const task = events.map((line) => JSON.parse(line)).find((event) => event.type === "task.completed");
      const completed = events
        .map((line) => JSON.parse(line))
        .find((event) => event.type === "run.completed");
      expect(task).toMatchObject({ reused: true, cost_usd: 0, usage: { input: 0 } });
      expect(completed.stats).toMatchObject({ chunks_reused: 1, tasks_reused: 1, tasks_total: 1 });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(state.getRun(result.runId ?? "")).toMatchObject({ planned: 1, status: "completed" });
      expect(completed.stats).not.toHaveProperty("refusal");
      const duplicate = new FakeRunner([], usage, 2, {}, true);
      await runPrReview({
        number: 1,
        repo,
        post: true,
        config,
        runner: duplicate,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: { ...input, head_sha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" },
      });
      expect(duplicate.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
      expect(provider.postCalls.flatMap((call) => call.comments)).toHaveLength(2);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("shadow gate reuses a gate-off cache without rerouting", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const input = await cachePrInput(repo);
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    try {
      const warm = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config: cacheConfig(engine),
        runner: warm,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
      });
      const config = cacheConfig(engine);
      config.review.gate = "shadow";
      config.review.max_planned_runs = 1;
      const shadow = new FakeRunner(
        ['[{"path":"a.ts","treatment":"full","reason":"test"}]'],
        usage,
        2,
        {},
        true,
      );
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "shadow-cache-reused",
        config,
        runner: shadow,
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: input,
      });
      expect(result).toMatchObject({ exitCode: 0 });
      expect(shadow.calls.map((call) => call.agent)).toEqual(["gate"]);
      expect(state.getRun("shadow-cache-reused")).toMatchObject({
        planned: 2,
        chunks_reused: 1,
        tasks_reused: 1,
      });
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR cache controls bypass only the intended paths", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const config = cacheConfig(engine);
    const input = await cachePrInput(repo);
    const usage = { input: 1, cache_read: 0, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
    const variant = (head_sha: string, text: string) => ({
      ...input,
      head_sha,
      hunks: input.hunks.map((hunk) => ({ ...hunk, text })),
    });
    const execute = (
      runner: FakeRunner,
      preparedInput: PreparedPrInput,
      controls: { fresh?: boolean; noCache?: boolean; events?: string[] } = {},
    ) =>
      runPrReview({
        number: 1,
        repo,
        dryRun: true,
        config,
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput,
        outputFormat: "stream-json",
        ...(controls.events ? { stdout: (line: string) => controls.events?.push(line) } : {}),
        ...(controls.fresh ? { fresh: true } : {}),
        ...(controls.noCache ? { noCache: true } : {}),
      });
    try {
      const freshInput = variant("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "@@ -1 +1,2 @@\n one\n+three");
      const fresh = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await execute(fresh, freshInput, { fresh: true });
      expect(fresh.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      const freshHit = new FakeRunner([], usage, 2, {}, true);
      await execute(freshHit, freshInput);
      expect(freshHit.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);

      const noCacheInput = variant("cccccccccccccccccccccccccccccccccccccccc", "@@ -1 +1,2 @@\n one\n+four");
      const noCacheEvents: string[] = [];
      const noCache = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await execute(noCache, noCacheInput, { noCache: true, events: noCacheEvents });
      expect(noCache.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(noCacheEvents.join("\n")).toContain('"status":"off"');
      const noCacheMiss = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await execute(noCacheMiss, noCacheInput);
      expect(noCacheMiss.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);

      const bothEvents: string[] = [];
      const both = new FakeRunner([json([finding("correctness", 2)])], usage, 2, {}, true);
      await execute(both, variant("dddddddddddddddddddddddddddddddddddddddd", "@@ -1 +1,2 @@\n one\n+five"), {
        fresh: true,
        noCache: true,
        events: bothEvents,
      });
      expect(both.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(bothEvents.join("\n")).toContain('"status":"off"');
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR observer failure preserves completed review work without cache or post", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const events: string[] = [];
    const stderr: string[] = [];
    let faulted = false;
    try {
      const result = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-observer-fault",
        config: cacheConfig(engine),
        runner: new FakeRunner([json([finding("correctness", 2)])], undefined, 2, {}, true),
        provider,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        outputFormat: "stream-json",
        stdout: (line) => {
          events.push(line);
          const event = JSON.parse(line) as { type?: string; kind?: string };
          if (!faulted && event.type === "task.completed" && event.kind) {
            faulted = true;
            throw new Error("observer pr");
          }
        },
        stderr: (line) => stderr.push(line),
      });
      const task = events
        .map((line) => JSON.parse(line) as { type?: string; kind?: string; task_id?: string })
        .find((event) => event.type === "task.completed" && event.kind);
      expect(result).toMatchObject({ exitCode: 2, runStatus: "partial", findings: 2, posted: false });
      expect(state.getRun("pr-observer-fault")).toMatchObject({
        status: "partial",
        planned: 3,
        completed: 3,
        successful: 3,
        failed: 0,
        findings_n: 2,
      });
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain("observer pr");
      expect(stderr[0]).toContain(task?.task_id ?? "missing task id");
      expect(provider.postCalls).toHaveLength(0);
      expect(
        (state as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }).db
          .query("SELECT COUNT(*) AS count FROM chunk_results")
          .get().count,
      ).toBe(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);

  test("PR abort wins over observer infrastructure failure", async () => {
    const repo = await repoWithChangedPaths(["a.ts"]);
    const engine = await cacheEngine();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const abort = new AbortController();
    const events: string[] = [];
    const stderr: string[] = [];
    let faulted = false;
    try {
      await expect(
        runPrReview({
          number: 1,
          repo,
          dryRun: true,
          runId: "pr-abort-observer-fault",
          config: cacheConfig(engine),
          runner: new FakeRunner([json([finding("correctness", 2)])], undefined, 2, {}, true),
          provider,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          signal: abort.signal,
          outputFormat: "stream-json",
          stdout: (line) => {
            events.push(line);
            const event = JSON.parse(line) as { type?: string; kind?: string };
            if (!faulted && event.type === "task.completed" && event.kind) {
              faulted = true;
              abort.abort(new Error("signal stop"));
              throw new Error("abort observer boom");
            }
          },
          stderr: (line) => stderr.push(line),
        }),
      ).rejects.toThrow("signal stop");
      const task = events
        .map((line) => JSON.parse(line) as { type?: string; kind?: string; task_id?: string })
        .find((event) => event.type === "task.completed" && event.kind);
      expect(stderr).toHaveLength(1);
      expect(stderr[0]).toContain("abort observer boom");
      expect(stderr[0]).toContain(task?.task_id ?? "missing task id");
      expect(events.join("\n")).not.toContain("abort observer boom");
      expect(state.getRun("pr-abort-observer-fault")).toMatchObject({ status: "aborted" });
      expect(JSON.parse(events.at(-1) ?? "{}")).toMatchObject({
        type: "run.failed",
        status: "aborted",
        error: "signal stop",
      });
      expect(provider.postCalls).toHaveLength(0);
      expect(
        (state as unknown as { db: { query: (sql: string) => { get: () => { count: number } } } }).db
          .query("SELECT COUNT(*) AS count FROM chunk_results")
          .get().count,
      ).toBe(0);
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
      await rm(engine, { recursive: true, force: true });
    }
  }, 20_000);
});

test("PR gate uses executed treatments for routing and persists gate usage", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const human: string[] = [];
  try {
    const runner = new FakeRunner(['[{"path":"a.ts","treatment":"skip","reason":"small"}]'], {
      input: 7,
      cache_read: 2,
      cache_write: 1,
      output: 3,
      reasoning: 4,
      turns: 1,
    });
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-executed-routing",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
      stdout: (line) => human.push(line),
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate"]);
    const plans = human.filter((line) => line.startsWith("Plan: profile"));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("0 reviewers, routed tasks: none");
    expect(plans[0]).toContain("→ 1 review runs + verify");
    expect(human.findIndex((line) => line.startsWith("gate 1/1"))).toBeLessThan(
      human.indexOf(plans[0] as string),
    );
    expect(state.getRun("gate-executed-routing")).toMatchObject({
      status: "completed",
      tokens_input: 7,
      tokens_cache_read: 2,
      tokens_cache_write: 1,
      tokens_output: 3,
      tokens_reasoning: 4,
      cost_complete: 0,
    });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR human plan reflects executed light gate sample reduction", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const human: string[] = [];
  try {
    const runner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-human-light",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "on", reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
      stdout: (line) => human.push(line),
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    const plans = human.filter((line) => line.startsWith("Plan: profile"));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("1 reviewers, routed tasks: correctness 1");
    expect(plans[0]).toContain("→ 2 review runs + verify");
    expect(human.findIndex((line) => line.startsWith("gate 1/1"))).toBeLessThan(
      human.indexOf(plans[0] as string),
    );
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("PR rerun attribution fails closed after gate rechunking", async () => {
  const repo = await repoWithChangedPaths(["a.ts", "b.ts"]);
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    profiles: { standard: { verify: false } },
    review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  const prepared = await cachePrInput(repo);
  const bBlob = await gitOut(repo, ["rev-parse", `${prepared.head_sha}:b.ts`]);
  const input: PreparedPrInput = {
    ...prepared,
    changed_files: ["a.ts", "b.ts"],
    hunks: [
      ...prepared.hunks,
      { file: "b.ts", text: "@@ -1 +1 @@\n-one\n+two", new_start: 1, new_lines: 1, added_lines: [1] },
    ],
    full_added_lines: new Map([
      ["a.ts", [2]],
      ["b.ts", [1]],
    ]),
    head_blobs: new Map([...(prepared.head_blobs ?? []), ["b.ts", bBlob]]),
  };
  try {
    const gatedEvents: unknown[] = [];
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-rerun-mismatch",
      outputFormat: "stream-json",
      stdout: (line) => gatedEvents.push(JSON.parse(line)),
      config,
      runner: new FakeRunner([
        '[{"path":"a.ts","treatment":"light","reason":"test"},{"path":"b.ts","treatment":"skip","reason":"test"}]',
        json([finding("correctness", 2)]),
      ]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
      noCache: true,
    });
    const started = gatedEvents.find(
      (event): event is Extract<OutputEvent, { type: "run.started" }> =>
        typeof event === "object" && event !== null && (event as { type?: string }).type === "run.started",
    );
    expect(started?.rerun).toEqual({ chunks: [{ unavailable: "not-recorded" }] });
    const gatedFinding = gatedEvents.find(
      (event): event is { type: "finding.added"; chunk_id?: string; manifest_digest?: string } =>
        typeof event === "object" && event !== null && (event as { type?: string }).type === "finding.added",
    );
    expect(gatedFinding?.chunk_id).toBeUndefined();
    expect(gatedFinding?.manifest_digest).toBeUndefined();

    const controlEvents: unknown[] = [];
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-rerun-control",
      outputFormat: "stream-json",
      stdout: (line) => controlEvents.push(JSON.parse(line)),
      config: ConfigSchema.parse({ ...config, review: { ...config.review, gate: "off" } }),
      runner: new FakeRunner([json([finding("correctness", 2)])]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
      noCache: true,
    });
    const controlFinding = controlEvents.find(
      (event): event is { type: "finding.added"; chunk_id?: string; manifest_digest?: string } =>
        typeof event === "object" && event !== null && (event as { type?: string }).type === "finding.added",
    );
    expect(controlFinding?.chunk_id).toEqual(expect.any(String));
    expect(controlFinding?.manifest_digest).toEqual(expect.any(String));
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);
test("PR gate preserves rerun references when full rechunking reproduces recorded input", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const events: OutputEvent[] = [];
  try {
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-rerun-full-match",
      outputFormat: "stream-json",
      stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        profiles: { standard: { verify: false } },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner: new FakeRunner([
        '[{"path":"a.ts","treatment":"full","reason":"test"}]',
        json([finding("correctness", 2)]),
      ]),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
      noCache: true,
    });
    const started = events.find(
      (event): event is Extract<OutputEvent, { type: "run.started" }> => event.type === "run.started",
    );
    const reference = started?.rerun?.chunks[0];
    if (!reference || !("input_ref" in reference) || !started?.repo)
      throw new Error("missing rerun reference");
    const recorded = state.getRunInput("gate-rerun-full-match", started.repo, reference.input_ref);
    expect(result.exitCode).toBe(0);
    expect(events.filter((event) => event.type === "run.started")).toHaveLength(1);
    expect(reconstructRecordedChunk(recorded ?? undefined, reference, repo)).toMatchObject({
      available: true,
    });
    const added = events.find(
      (event): event is Extract<OutputEvent, { type: "finding.added" }> => event.type === "finding.added",
    );
    expect(added).toMatchObject({ chunk_id: reference.chunk_id, manifest_digest: reference.digest });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR clears rerun references when final gate rechunk recording fails", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const events: OutputEvent[] = [];
  const sourceSnapshot = { version: 1 as const, patch: "", entries: [], digest: "test" };
  const input = await cachePrInput(repo);
  input.source_snapshot = sourceSnapshot;
  const runner = new FakeRunner(
    ['[{"path":"a.ts","treatment":"full","reason":"test"}]', json([finding("correctness", 2)])],
    undefined,
    3,
    {},
    undefined,
    (options) => {
      if (options.agent === "gate") sourceSnapshot.patch = 1 as never;
      return undefined;
    },
  );
  try {
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-rerun-final-record-failure",
      outputFormat: "stream-json",
      stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        profiles: { standard: { verify: false } },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
      noCache: true,
    });
    const added = events.find(
      (event): event is Extract<OutputEvent, { type: "finding.added" }> => event.type === "finding.added",
    );
    const started = events.find(
      (event): event is Extract<OutputEvent, { type: "run.started" }> => event.type === "run.started",
    );
    expect(started?.rerun).toEqual({ chunks: [{ unavailable: "not-recorded" }] });
    expect(result.exitCode).toBe(0);
    expect(state.getRun("gate-rerun-final-record-failure")).toMatchObject({ status: "completed" });
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(added?.chunk_id).toBeUndefined();
    expect(added?.manifest_digest).toBeUndefined();
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("risk sample routing survives the PR gate and applies locally", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "on", reviewers: ["correctness"], second_sample: "risk" },
    review_explicit_overrides: ["reviewers"],
  });
  try {
    const prRunner = new FakeRunner(['[{"path":"a.ts","treatment":"full","reason":"keep"}]', "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "risk-sample-gate-pr",
      config,
      runner: prRunner,
      provider: new FakeVcs(repo),
      context: ctx("low"),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    expect(prRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);

    const localRunner = new FakeRunner(['[{"path":"a.ts","treatment":"full","reason":"keep"}]', "[]"]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "risk-sample-local",
      config,
      runner: localRunner,
      context: ctx("low"),
      staticRunner: staticResolver(),
      state,
    });
    expect(localRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("second-sample decisions use only final local and PR routing", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const calibrationDir = defaultConfigDir();
  const calibrationPath = join(calibrationDir, "decisions/calibration.json");
  await Promise.all([
    mkdir(join(engine, "decisions")),
    mkdir(join(calibrationDir, "decisions"), { recursive: true }),
  ]);
  let originalCalibration: string | null = null;
  try {
    originalCalibration = await readFile(calibrationPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const preservedCalibration = originalCalibration ?? "pre-existing calibration";
  if (originalCalibration === null) await writeFile(calibrationPath, preservedCalibration);
  await Promise.all([
    writeFile(
      join(engine, "decisions/calibration.json"),
      JSON.stringify([
        {
          model: "decision",
          question: "second_sample",
          options: [],
          instructions_version: "1",
          temperature: 1,
        },
      ]),
    ),
    writeFile(
      calibrationPath,
      JSON.stringify([
        {
          model: "decision",
          question: "second_sample",
          options: [],
          instructions_version: "2",
          temperature: 1,
        },
      ]),
    ),
  ]);
  const config = (
    gate: "off" | "on" | "shadow" = "on",
    mode: "active" | "shadow" | "off" = "active",
    security = false,
  ) =>
    ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { gate, reviewers: ["correctness"], second_sample: "risk" },
      review_explicit_overrides: ["reviewers"],
      decisions: { backend: "laya-http", second_sample: { mode, threshold: 0.3 } },
      ...(security ? { repos: [{ path: repo, security_paths: ["a.ts"] }] } : {}),
    });
  const review = async (
    kind: "local" | "pr",
    runId: string,
    gate: string,
    p: number,
    mode = "active",
    options: { context?: ContextProvider; security?: boolean; initialOnly?: boolean } = {},
    reviewGate: "off" | "on" | "shadow" = "on",
  ) => {
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner(
      gate === "light" ? [`[{"path":"a.ts","treatment":"light","reason":"gate"}]`, "[]"] : ["[]", "[]"],
    );
    let decisionCalls = 0;
    let decisionCloseCalls = 0;
    const decisionClient = {
      model: "decision",
      decide: async () => {
        decisionCalls++;
        return { answers: { second_sample: { p_true: p } }, latency_ms: 1 };
      },
      async close() {
        decisionCloseCalls++;
      },
    };
    const reviewConfig = config(reviewGate, mode as "active" | "shadow" | "off", options.security);
    if (options.initialOnly) reviewConfig.review.max_planned_runs = 0;
    try {
      if (kind === "pr")
        await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          runId,
          config: reviewConfig,
          runner,
          provider: new FakeVcs(repo),
          context: options.context ?? (gate === "light" ? ctx("low") : partialGit()),
          staticRunner: staticResolver(),
          state,
          decisionClient,
          preparedInput: await cachePrInput(repo),
        });
      else
        await runLocalReview({
          mode: "branch",
          ref: "HEAD~1",
          repo,
          runId,
          config: reviewConfig,
          runner,
          context: options.context ?? (gate === "light" ? ctx("low") : partialGit()),
          staticRunner: staticResolver(),
          state,
          decisionClient,
        });
      const rows = (
        state as unknown as {
          db: {
            query: (sql: string) => {
              all: () => { used: number; label: string | null; label_source: string | null }[];
            };
          };
        }
      ).db
        .query("SELECT used, label, label_source FROM decisions WHERE question = 'second_sample'")
        .all();
      return {
        runner,
        decisionCalls,
        rows,
        run: state.getRun(runId),
        decisionCloseCalls,
      };
    } finally {
      state.close();
    }
  };
  try {
    for (const kind of ["local", "pr"] as const) {
      const partial = await review(kind, `${kind}-decision-partial`, "floor", 0.1);
      expect(partial.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(partial.decisionCalls).toBe(1);
      expect(partial.decisionCloseCalls).toBe(0);
      expect(partial.rows).toEqual([{ used: 1, label: null, label_source: null }]);
      expect(partial.run).toMatchObject({ samples: 1, tokens_input: 0, tokens_output: 0 });
      expect(partial.runner.calls.map((call) => call.agent)).not.toContain("repair");

      const unavailable = await review(kind, `${kind}-decision-unavailable`, "floor", 0.1, "active", {
        context: unavailableGit(),
      });
      expect(unavailable.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(unavailable.decisionCalls).toBe(1);
      expect(unavailable.rows).toEqual([{ used: 1, label: null, label_source: null }]);
      expect(unavailable.run).toMatchObject({ samples: 1, tokens_input: 0, tokens_output: 0 });

      const shadowGate = await review(
        kind,
        `${kind}-decision-shadow-gate`,
        "floor",
        0.1,
        "active",
        {},
        "shadow",
      );
      expect(shadowGate.rows).toEqual([{ used: 1, label: null, label_source: null }]);
      expect(shadowGate.run).toMatchObject({ samples: 1, tokens_input: 0, tokens_output: 0 });

      const high = await review(kind, `${kind}-decision-high`, "floor", 0.9, "shadow");
      expect(high.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
      expect(high.decisionCalls).toBe(1);
      expect(high.rows).toEqual([{ used: 0, label: "false", label_source: "verified_samples" }]);

      const rule6 = await review(kind, `${kind}-decision-rule6`, "floor", 0.9, "active", {
        context: ctx("low"),
      });
      expect(rule6.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
      expect(rule6.decisionCalls).toBe(1);
      expect(rule6.rows).toEqual([{ used: 1, label: "false", label_source: "verified_samples" }]);

      if (kind === "local") {
        const rule6Off = await review(
          kind,
          "local-decision-rule6-off",
          "floor",
          0.9,
          "active",
          { context: ctx("low") },
          "off",
        );
        expect(rule6Off.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
        expect(rule6Off.decisionCalls).toBe(1);
        expect(rule6Off.rows).toEqual([{ used: 1, label: "false", label_source: "verified_samples" }]);
      }

      if (kind === "local") {
        const initialRule6 = await review(kind, "local-decision-rule6-initial", "floor", 0.9, "active", {
          context: ctx("low"),
          initialOnly: true,
        });
        expect(initialRule6.runner.calls).toHaveLength(0);
        expect(initialRule6.decisionCalls).toBe(1);
        expect(initialRule6.rows).toEqual([{ used: 0, label: null, label_source: null }]);
      }

      if (kind === "local") {
        const rule6Light = await review(kind, "local-decision-rule6-light", "light", 0.9, "active", {
          context: ctx("low"),
        });
        expect(rule6Light.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
        expect(rule6Light.decisionCalls).toBe(1);
        expect(rule6Light.rows).toEqual([{ used: 0, label: null, label_source: null }]);
      }

      const security = await review(kind, `${kind}-decision-security`, "floor", 0.1, "active", {
        security: true,
      });
      expect(security.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
      expect(security.decisionCalls).toBe(0);
      expect(security.rows).toEqual([]);

      const off = await review(kind, `${kind}-decision-off`, "floor", 0.1, "off");
      expect(off.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(2);
      expect(off.decisionCalls).toBe(0);
      expect(off.rows).toEqual([]);

      const light = await review(kind, `${kind}-decision-light`, "light", 0.1);
      expect(light.runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(1);
      expect(light.decisionCalls).toBe(1);
      expect(light.rows).toEqual([{ used: 0, label: null, label_source: null }]);
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
    if (originalCalibration === null) {
      await writeFile(calibrationPath, preservedCalibration);
      expect(await readFile(calibrationPath, "utf8")).toBe(preservedCalibration);
      await rm(calibrationPath, { force: true });
    } else {
      await writeFile(calibrationPath, originalCalibration);
      expect(await readFile(calibrationPath, "utf8")).toBe(originalCalibration);
    }
  }
}, 30_000);

test("shadow gate persists local and PR decisions without changing routing", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "shadow", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  try {
    const localRunner = new FakeRunner(['[{"path":"a.ts","treatment":"skip","reason":"small"}]', "[]"]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "shadow-local-gate-decisions",
      config,
      runner: localRunner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(localRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    const [localDecision] = state.listGateRunDecisions("shadow-local-gate-decisions");
    expect(localDecision).toMatchObject({
      path: "a.ts",
      treatment: "skip",
      reason: "small",
      source: "model",
    });
    expect(localDecision?.blob).toMatch(/^[0-9a-f]{40}$/);

    const prRunner = new FakeRunner(['[{"path":"a.ts","treatment":"skip","reason":"small"}]', "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "shadow-pr-gate-decisions",
      config,
      runner: prRunner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    expect(prRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(state.listGateRunDecisions("shadow-pr-gate-decisions")).toMatchObject([
      { path: "a.ts", treatment: "skip", reason: "small", source: "model" },
    ]);
    expect(state.listGateRunDecisions("shadow-pr-gate-decisions")[0]?.blob).toMatch(/^[0-9a-f]{40}$/);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("gate decision abort forwards the active signal without running gate or reviewers locally or on PRs", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
    decisions: { backend: "laya-http", gate: { mode: "shadow" } },
  });
  try {
    for (const kind of ["local", "pr"] as const) {
      const state = await StateDb.open(":memory:");
      const abort = new AbortController();
      const reason = new Error(`${kind} gate stop`);
      const calls: AbortSignal[] = [];
      const events: string[] = [];
      const runner = new FakeRunner(["[]"]);
      const decisionClient = {
        model: "decision",
        decide: async (
          _state: Record<string, unknown>,
          _questions: Record<string, unknown>,
          signal?: AbortSignal,
        ) => {
          if (signal) calls.push(signal);
          abort.abort(reason);
          return null;
        },
      };
      try {
        const options = {
          repo,
          runId: `${kind}-gate-decision-abort`,
          signal: abort.signal,
          config,
          runner,
          context: ctx(),
          staticRunner: staticResolver(),
          state,
          decisionClient,
          outputFormat: "stream-json" as const,
          stdout: (line: string) => events.push(line),
        };
        if (kind === "local")
          await expect(runLocalReview({ ...options, mode: "branch", ref: "HEAD~1" })).rejects.toThrow(reason);
        else
          await expect(
            runPrReview({
              ...options,
              number: 1,
              dryRun: true,
              provider: new FakeVcs(repo),
              preparedInput: await cachePrInput(repo),
            }),
          ).rejects.toThrow(reason);
        expect(calls).toHaveLength(1);
        expect(calls[0]).toBe(abort.signal);
        expect(abort.signal.aborted).toBe(true);
        expect(runner.calls).toHaveLength(0);
        expect(state.getRun(`${kind}-gate-decision-abort`)).toMatchObject({
          status: "aborted",
          planned: 0,
          completed: 0,
          successful: 0,
          failed: 0,
          tokens_input: 0,
        });
        expect(state.listOutputEvents(`${kind}-gate-decision-abort`)).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        state.close();
      }
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR gate runner abort emits planned lifecycle terminal evidence", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const abort = new AbortController();
  const reason = new Error("gate runner stop");
  const events: OutputEvent[] = [];
  const runner: Runner = {
    name: "gate-abort",
    check: async () => ({ ok: true, detail: "ok" }),
    signature: async () => "a".repeat(64),
    run: async (options) => {
      if (options.agent === "gate") {
        abort.abort(reason);
        throw reason;
      }
      return {
        text: "[]",
        tokens_est: 0,
        steps: 0,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      };
    },
  };
  try {
    await expect(
      runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "pr-gate-runner-abort",
        signal: abort.signal,
        outputFormat: "stream-json",
        stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
        }),
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
        preparedInput: await cachePrInput(repo),
      }),
    ).rejects.toThrow(reason);
    expect(state.getRun("pr-gate-runner-abort")).toMatchObject({ status: "aborted" });
    const persisted = state.listOutputEvents("pr-gate-runner-abort").map(({ event }) => event);
    for (const lifecycle of [events, persisted]) {
      expect(
        lifecycle
          .map((event) => event.type)
          .filter((type) => ["run.started", "run.completed", "run.failed"].includes(type)),
      ).toEqual(["run.started", "run.failed"]);
      expect(
        lifecycle.filter((event) => event.type === "run.completed" || event.type === "run.failed"),
      ).toHaveLength(1);
      expect(lifecycle.find((event) => event.type === "run.failed")).toMatchObject({
        type: "run.failed",
        status: "aborted",
      });
    }
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("shadow gate persists unavailable decisions after malformed model text", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "shadow", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  const malformed = `[{"path":"a.ts","treatment":"skip","reason":"line
break"}]`;
  try {
    const localRunner = new FakeRunner([malformed, "[]"]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "shadow-local-gate-malformed",
      config,
      runner: localRunner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    const prRunner = new FakeRunner([malformed, "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "shadow-pr-gate-malformed",
      config,
      runner: prRunner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    for (const runId of ["shadow-local-gate-malformed", "shadow-pr-gate-malformed"]) {
      expect(state.getRun(runId)).toMatchObject({ status: "partial" });
      expect(state.listGateRunDecisions(runId)).toMatchObject([
        { path: "a.ts", treatment: "full", reason: "gate unavailable", source: "unavailable" },
      ]);
    }
    expect(localRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(prRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("gate memo persistence failures remain nonfatal and visible", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  const upsert = state.upsertGateVerdict.bind(state);
  state.upsertGateVerdict = () => {
    throw new Error("secret database detail");
  };
  try {
    const localLogs: string[] = [];
    const localRunner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "gate-memo-local",
      config,
      runner: localRunner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      stderr: (line) => localLogs.push(line),
    });
    const prOutput: string[] = [];
    const prRunner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-memo-pr",
      config,
      runner: prRunner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
      outputFormat: "json",
      stdout: (line) => prOutput.push(line),
    });
    const diagnostic = "Gate verdict memo not persisted: a.ts";
    expect(localRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(prRunner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(localLogs.join("\n")).toContain(diagnostic);
    expect(prOutput.join("\n")).toContain(diagnostic);
    expect(state.getRun("gate-memo-local")).toMatchObject({ status: "completed", failed: 0 });
    expect(state.getRun("gate-memo-pr")).toMatchObject({ status: "completed", failed: 0 });
  } finally {
    state.upsertGateVerdict = upsert;
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("shadow gate appends memo diagnostics after late execution", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "shadow", reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  const upsert = state.upsertGateVerdict.bind(state);
  state.upsertGateVerdict = () => {
    throw new Error("secret database detail");
  };
  try {
    const output: string[] = [];
    const runner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "shadow-gate-memo-local",
      outputFormat: "json",
      stdout: (line) => output.push(line),
      config,
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    const diagnostic = "Gate verdict memo not persisted: a.ts";
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
    expect(output.join("\n")).toContain(diagnostic);
    expect(output.join("\n").match(new RegExp(diagnostic, "g")) ?? []).toHaveLength(1);
    expect(state.getRun("shadow-gate-memo-local")).toMatchObject({ status: "completed", failed: 0 });
  } finally {
    state.upsertGateVerdict = upsert;
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR gate refuses after treatment splitting exceeds final run limit", async () => {
  const repo = await repoWithChangedPaths(["a.ts", "b.ts"]);
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const prepared = await preparedPr(repo);
  const bBlob = await gitOut(repo, ["rev-parse", `${prepared.head_sha}:b.ts`]);
  const preparedInput: PreparedPrInput = {
    ...prepared,
    changed_files: ["a.ts", "b.ts"],
    hunks: [
      ...prepared.hunks,
      { file: "b.ts", text: "@@ -1 +1 @@\n-one\n+two", new_start: 1, new_lines: 1, added_lines: [1] },
    ],
    full_added_lines: new Map([
      ["a.ts", [1]],
      ["b.ts", [1]],
    ]),
    head_blobs: new Map([
      ["a.ts", prepared.head_blobs?.get("a.ts") ?? ""],
      ["b.ts", bBlob],
    ]),
  };
  try {
    const runner = new FakeRunner([
      '[{"path":"a.ts","treatment":"full","reason":"risk"},{"path":"b.ts","treatment":"light","reason":"small"}]',
    ]);
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-final-guard",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 3 },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput,
    });
    expect(result).toMatchObject({ exitCode: 2, plannedRuns: 5, maxPlannedRuns: 3 });
    expect(state.getRun("gate-final-guard")?.status).toBe("refused");
    expect(runner.calls.filter((call) => call.agent === "reviewer")).toHaveLength(0);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR gate run-limit refusal uses gate batches before execution", async () => {
  const repo = await repoWithChangedPaths(["a.ts", "b.ts"]);
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const prepared = await preparedPr(repo);
  const body = "x".repeat(800);
  const hunk = (file: string) => ({
    file,
    text: `@@ -1,0 +1,40 @@\n${Array.from({ length: 40 }, () => `+${body}`).join("\n")}`,
    new_start: 1,
    new_lines: 40,
    added_lines: Array.from({ length: 40 }, (_, index) => index + 1),
  });
  try {
    const runner = new FakeRunner([]);
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-size-guard",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 1 },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: {
        ...prepared,
        changed_files: ["a.ts", "b.ts"],
        hunks: [hunk("a.ts"), hunk("b.ts")],
        full_added_lines: new Map([
          ["a.ts", Array.from({ length: 40 }, (_, index) => index + 1)],
          ["b.ts", Array.from({ length: 40 }, (_, index) => index + 1)],
        ]),
      },
    });
    expect(result).toMatchObject({ exitCode: 2, plannedRuns: 2 });
    expect(state.getRun("gate-size-guard")).toMatchObject({
      status: "refused",
      planned: 2,
      skipped: { refusal: { reason: "size" } },
    });
    expect(runner.calls).toEqual([]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR initial guard permits gate work before the final complete-plan guard", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  try {
    const runner = new FakeRunner(['[{"path":"a.ts","treatment":"full","reason":"risk"}]']);
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-initial-complete-guard",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "on", reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 1 },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    expect(result).toMatchObject({ exitCode: 2, plannedRuns: 4, maxPlannedRuns: 1 });
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR gate defers the stale guard until cache-aware planning", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { gate: "priced" },
    prices: { priced: { input: 1, output: 1 } },
    review: {
      gate: "on",
      reviewers: ["correctness"],
      samples: { correctness: 1 },
      max_planned_runs: 1,
      max_cost_usd: 0,
    },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  try {
    // This zero-cap fixture tests cache-aware planning with complete measured zero usage.
    const runner = new FakeRunner(
      ['[{"path":"a.ts","treatment":"skip","reason":"small"}]'],
      undefined,
      undefined,
      {},
      true,
    );
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-final-guard",
      config,
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    expect(result).toMatchObject({ exitCode: 0 });
    expect(runner.calls.map((call) => call.agent)).toEqual(["gate"]);
    expect(state.getRun("gate-final-guard")).toMatchObject({
      status: "completed",
      planned: 2,
      completed: 2,
      successful: 1,
    });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR gate-off enforces the cache-aware final guard", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  try {
    const runner = new FakeRunner([]);
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-off-final-guard",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { gate: "off", reviewers: ["correctness"], samples: { correctness: 1 }, max_planned_runs: 1 },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: await cachePrInput(repo),
    });
    expect(result).toMatchObject({ exitCode: 2, plannedRuns: 3, maxPlannedRuns: 1 });
    expect(runner.calls).toEqual([]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR default-off preserves untreated P1 chunks and cache identity", async () => {
  const repo = await repoWithChange();
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { gate: "off", reviewers: ["correctness"], samples: { correctness: 1 } },
    decisions: { gate: { mode: "off" } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  try {
    const input = await cachePrInput(repo);
    const p1Chunks = chunkReviewInput(input, new Map(), { maxFiles: 12, maxDiffLines: 800 });
    expect(p1Chunks.every((chunk) => chunk.chunk.gate_treatment === undefined)).toBe(true);
    const first = new FakeRunner([json([finding("correctness", 2)])]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-warm-cache-first",
      config,
      runner: first,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
    });
    expect(first.calls.map((call) => call.agent)).toContain("reviewer");

    const second = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "gate-warm-cache-second",
      config: ConfigSchema.parse({ ...config, review: { ...config.review, gate: "on" } }),
      runner: second,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
    });
    expect(second.calls.map((call) => call.agent)).toEqual(["gate", "reviewer"]);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

test("PR post-gate rebuild retains fix-local delta treatment", async () => {
  const repo = await repoWithChangedPaths(["a.ts", "b.ts"]);
  const engine = await cacheEngine();
  const state = await StateDb.open(":memory:");
  const fingerprint = "d".repeat(40);
  try {
    const prepared = await preparedPr(repo);
    const input = { ...prepared, scope: "incremental" as const, delta_hunks: prepared.hunks };
    state.startRun({ id: "delta-seed", repo: "owner/name", pr: 1, mode: "pr" });
    state.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
      summary_comment_id: "seed",
      run_id: "delta-seed",
      findings: [
        {
          finding: { ...finding("correctness", 1), file: "b.ts", fingerprint },
          comment_id: "c1",
          thread_id: "t1",
        },
      ],
    });
    const listOpenFindings = state.listOpenFindings.bind(state);
    let openFindingReads = 0;
    state.listOpenFindings = (...args) => (++openFindingReads === 2 ? [] : listOpenFindings(...args));
    const thread = {
      id: "t1",
      fingerprint,
      file: "b.ts",
      line: 1,
      resolved: false,
      comments: [
        {
          id: "c1",
          author: "revu",
          author_is_bot: true,
          body: `x\n\n<!-- revu:${fingerprint} -->`,
          created_at: "2026-01-01T00:00:00.000Z",
          path: "b.ts",
          original_line: 1,
          original_commit_id: await gitOut(repo, ["rev-parse", "HEAD~1"]),
        },
      ],
    };
    const provider = Object.assign(new FakeVcs(repo, false, [thread]), {
      originalRefExcerpt: async (
        _ref: PrRef,
        item: { sha: string; path: string; original_line: number },
      ) => ({
        status: "ok" as const,
        path: item.path,
        sha: item.sha,
        original_line: item.original_line,
        start_line: 1,
        end_line: 2,
        text: "one\ntwo",
      }),
    });
    const runner = new FakeRunner(['[{"path":"a.ts","treatment":"light","reason":"small"}]', "[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      profile: "standard",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { delta_classes: true, gate: "on", reviewers: ["correctness"], samples: { correctness: 1 } },
        review_explicit_overrides: ["reviewers", "samples"],
      }),
      runner,
      provider,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      preparedInput: input,
    });
    const reviewers = runner.calls.filter((call) => call.agent === "reviewer");
    expect(runner.calls.findIndex((call) => call.agent === "gate")).toBeLessThan(
      runner.calls.findIndex((call) => call.agent === "reviewer"),
    );
    expect(reviewers).toHaveLength(1);
    expect(reviewers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ model: "openai/gpt-5.6-luna", cacheKey: expect.any(String) }),
      ]),
    );
    expect(reviewers.every((call) => call.model === "openai/gpt-5.6-luna")).toBe(true);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
    await rm(engine, { recursive: true, force: true });
  }
}, 15_000);

async function cacheEngine(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-pr-cache-engine-"));
  return dir;
}

function cacheConfig(engine: string) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    review: { reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

async function cachePrInput(repo: string): Promise<PreparedPrInput> {
  const input = await preparedPr(repo);
  return {
    ...input,
    hunks: [
      { file: "a.ts", text: "@@ -1 +1,2 @@\n one\n+two", new_start: 1, new_lines: 2, added_lines: [2] },
    ],
    full_added_lines: new Map([["a.ts", [2]]]),
  };
}

function validSchema(value: unknown, schema: unknown, root: unknown): boolean {
  const rule = record(schema);
  const document = record(root);
  if (!rule || !document) return false;
  const ref = rule.$ref;
  if (typeof ref === "string")
    return validSchema(
      value,
      ref
        .split("/")
        .slice(1)
        .reduce<unknown>((node, key) => record(node)?.[key], document),
      document,
    );
  const oneOf = rule.oneOf;
  if (Array.isArray(oneOf)) return oneOf.some((branch) => validSchema(value, branch, document));
  const values = rule.enum;
  if (Array.isArray(values) && !values.includes(value)) return false;
  const types = Array.isArray(rule.type) ? rule.type : rule.type === undefined ? [] : [rule.type];
  if (types.length > 0 && !types.some((type) => typeof type === "string" && matchesType(value, type)))
    return false;
  if (rule.type === "array")
    return Array.isArray(value) && value.every((item) => validSchema(item, rule.items, document));
  if (rule.type !== "object") return true;
  const output = record(value);
  if (!output) return false;
  const required = Array.isArray(rule.required) ? rule.required : [];
  if (required.some((key) => typeof key !== "string" || !(key in output))) return false;
  const properties = record(rule.properties) ?? {};
  return Object.entries(output).every(([key, item]) => {
    const property = properties[key];
    if (property !== undefined) return validSchema(item, property, document);
    return rule.additionalProperties === false
      ? false
      : validSchema(item, rule.additionalProperties, document);
  });
}

function matchesType(value: unknown, type: string): boolean {
  if (type === "null") return value === null;
  if (type === "integer") return typeof value === "number" && Number.isInteger(value);
  if (type === "array") return Array.isArray(value);
  if (type === "object") return record(value) !== undefined;
  if (type === "boolean") return typeof value === "boolean";
  if (type === "number") return typeof value === "number";
  if (type === "string") return typeof value === "string";
  return false;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

class FakeRunner implements Runner {
  readonly name: string = "fake";
  async signature(_model?: string, agent?: string): Promise<string | null> {
    return (agent === "gate" ? "a" : "b").repeat(64);
  }
  calls: RunOptions[] = [];
  constructor(
    private outputs: (string | Error | RunResult)[],
    private readonly usage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
    private readonly verifierLine = 3,
    private readonly reviewProvenance: Pick<
      RunResult,
      "sessionId" | "application_prompt" | "first_step_usage" | "tool_evidence" | "tool_evidence_truncated"
    > = {},
    private readonly usageComplete?: true,
    private readonly failure?: (opts: RunOptions) => Error | undefined,
    private readonly consumeVerifierOutputs = false,
  ) {}
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    const failure = this.failure?.(opts);
    if (failure) throw failure;
    if (opts.agent === "verifier" && opts.prompt.startsWith("# Documentation inventory")) {
      const ids = [
        ...new Set(
          [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
            .map((match) => match[1])
            .filter((id): id is string => typeof id === "string" && /^(?:fix-)?documentation-\d+$/.test(id)),
        ),
      ];
      return {
        text: JSON.stringify(
          ids.map((candidate_id) => ({ candidate_id, classification: "repository_only", claims: [] })),
        ),
        tokens_est: 2,
        steps: 1,
        usage: this.usage,
        ...(this.usageComplete ? { usageComplete: true } : {}),
      };
    }
    if (opts.agent === "verifier" && this.consumeVerifierOutputs && this.outputs.length > 0)
      return this.output(opts);
    if (opts.agent === "verifier") {
      const ids = [
        ...new Set(
          [...opts.prompt.matchAll(/\"id\": \"([^\"]+)/g)]
            .map((match) => match[1])
            .filter(
              (id): id is string =>
                typeof id === "string" &&
                /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id),
            ),
        ),
      ];
      const documentationIds = [
        ...new Set(
          [...opts.prompt.matchAll(/"candidate_id"\s*:\s*"([^"\n]+)/g)]
            .map((match) => match[1])
            .filter((id): id is string => typeof id === "string" && /^(?:fix-)?documentation-\d+$/.test(id)),
        ),
      ];
      const documentationGroups = [
        ...new Set([...opts.prompt.matchAll(/"group_id"\s*:\s*"([^"\n]+)/g)].map((match) => match[1])),
      ];
      return {
        text: JSON.stringify(
          ids.map((id, index) => ({
            id,
            verdict: "real",
            line: this.verifierLine,
            reason: "ok",
            ...(documentationIds[index] && documentationGroups[index]
              ? { reason_source: "repository" as const, evidence_claims: [] }
              : {}),
            ...(documentationIds[index] && documentationGroups[index]
              ? {
                  documentation: {
                    candidate_id: documentationIds[index],
                    group_id: documentationGroups[index],
                    claims: [],
                  },
                }
              : {}),
          })),
        ),
        tokens_est: 2,
        steps: 1,
        usage: this.usage,
        ...(this.usageComplete ? { usageComplete: true } : {}),
      };
    }
    return this.output(opts);
  }
  private output(opts: RunOptions): RunResult {
    const out = this.outputs.shift() ?? "[]";
    if (out instanceof Error) throw out;
    if (typeof out !== "string") return { ...out, text: correctnessResponse(out.text, opts) };
    return {
      text: correctnessResponse(out, opts),
      tokens_est: 2,
      steps: 1,
      usage: this.usage,
      ...(this.usageComplete ? { usageComplete: true } : {}),
      ...this.reviewProvenance,
    };
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

/** Wraps FakeRunner to also trigger the runner's initial-turn telemetry callback
 * (real runners report this from step_finish events; the fake needs to opt in
 * explicitly so tests can assert heartbeat forwarding without a real engine). */
class TurnSignalRunner implements Runner {
  readonly name = "fake-turn-signal";
  calls: RunOptions[] = [];
  private readonly inner: FakeRunner;
  constructor(outputs: (string | Error | RunResult)[], consumeVerifierOutputs = false) {
    this.inner = new FakeRunner(
      outputs,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      consumeVerifierOutputs,
    );
  }
  async run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    const telemetry = opts.telemetry as
      | (RunTelemetry & {
          onInitialTurn?: (event: { agent: string; attempt: number; turns: number }) => void;
        })
      | undefined;
    telemetry?.onInitialTurn?.({ agent: opts.agent, attempt: 1, turns: this.calls.length });
    return this.inner.run(opts);
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function correctnessResponse(out: string, opts: RunOptions): string {
  if (!opts.prompt.includes("Role instructions: correctness") || !out.trimStart().startsWith("[")) return out;
  return [
    "<!-- lenses -->",
    "contracts: checked, none",
    "lifecycle: checked, none",
    "error flow: checked, none",
    "placeholders/drift: checked, none",
    "persistence: checked, none",
    "concurrency/ordering: checked, none",
    "inputs and boundaries: checked, none",
    "<!-- /lenses -->",
    out,
  ].join("\n");
}

function promptValues(prompt: string, key: string): string[] {
  const expression = new RegExp(`"${key}"\\s*:\\s*"([^"\\n]+)`, "g");
  return [
    ...new Set(
      [...prompt.matchAll(expression)]
        .map((match) => match[1])
        .filter((value): value is string => value !== undefined),
    ),
  ];
}

test("PR custom agents use prepared input, diagnostics, and guard routing", async () => {
  const repo = await repoWithChange();
  const prepared = await mkdtemp(join(tmpdir(), "revu-pr-custom-"));
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(
      join(repo, ".revu.yaml"),
      "revu:\n  agents:\n    - name: Head\n      file: agent.md\n    - name: Missing\n      file: missing.md\n",
    );
    await writeFile(join(repo, "agent.md"), "caller instructions");
    await cloneRepo(repo, prepared);
    await writeFile(join(prepared, "agent.md"), "head instructions");
    const input = await preparedPr(repo, { cwd: prepared, cleanup: async () => undefined });
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], max_planned_runs: 4 },
      review_explicit_overrides: ["reviewers"],
    });
    config.review.reviewers = [];
    const runner = new FakeRunner(["[]"]);
    const logs: string[] = [];
    await runPrReview({
      number: 1,
      repo,
      preparedInput: input,
      dryRun: true,
      config,
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      stdout: (line) => logs.push(line),
    });
    const calls = runner.calls.filter((call) => call.agent === "reviewer");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("## Custom agent instructions");
    expect(calls[0]?.prompt).toContain("head instructions");
    expect(calls[0]?.prompt).not.toContain("caller instructions");
    expect(logs).toContain("Custom agent Missing skipped: agent file is missing");

    await writeFile(
      join(repo, ".revu.yaml"),
      "revu:\n  agents:\n    - name: One\n      instructions: first\n    - name: Two\n      instructions: second\n",
    );
    const guardConfig = ConfigSchema.parse({
      hindsight: { enabled: false },
      review: { reviewers: ["correctness"], max_planned_runs: 1 },
      review_explicit_overrides: ["reviewers"],
    });
    guardConfig.review.reviewers = [];
    const guardRunner = new FakeRunner([]);
    const refused = await runPrReview({
      number: 1,
      repo,
      preparedInput: input,
      dryRun: true,
      config: guardConfig,
      runner: guardRunner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(refused).toMatchObject({ exitCode: 2, maxPlannedRuns: 1 });
    expect(refused.plannedRuns).toBeGreaterThan(1);
    expect(guardRunner.calls).toHaveLength(0);
  } finally {
    state.close();
    await rm(prepared, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("PR ignores custom-agent declarations that exist only in prepared input", async () => {
  const repo = await repoWithChange();
  const prepared = await mkdtemp(join(tmpdir(), "revu-pr-declaration-source-"));
  const state = await StateDb.open(":memory:");
  try {
    await cloneRepo(repo, prepared);
    await writeFile(
      join(prepared, ".revu.yaml"),
      "revu:\n  agents:\n    - name: Prepared\n      instructions: prepared-only instructions\n",
    );
    const input = await preparedPr(repo, { cwd: prepared, cleanup: async () => undefined });
    const runner = new FakeRunner(["[]"]);
    const logs: string[] = [];
    await runPrReview({
      number: 1,
      repo,
      preparedInput: input,
      dryRun: true,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      stdout: (line) => logs.push(line),
    });
    const reviewCalls = runner.calls.filter((call) => call.agent === "reviewer");
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls.some((call) => call.prompt.includes("Role instructions: correctness"))).toBe(true);
    expect(reviewCalls.every((call) => !call.prompt.includes("prepared-only instructions"))).toBe(true);
    expect(logs.join("\n")).not.toContain("Custom agent Prepared");
  } finally {
    state.close();
    await rm(prepared, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("PR skips invoking-checkout agents whose files are absent from prepared input", async () => {
  const repo = await repoWithChange();
  const prepared = await mkdtemp(join(tmpdir(), "revu-pr-agent-file-missing-"));
  const state = await StateDb.open(":memory:");
  try {
    await writeFile(
      join(repo, ".revu.yaml"),
      "revu:\n  agents:\n    - name: Invoking\n      file: agent.md\n",
    );
    await cloneRepo(repo, prepared);
    await writeFile(join(repo, "agent.md"), "invoking-only instructions");
    const input = await preparedPr(repo, { cwd: prepared, cleanup: async () => undefined });
    const runner = new FakeRunner(["[]"]);
    const logs: string[] = [];
    await runPrReview({
      number: 1,
      repo,
      preparedInput: input,
      dryRun: true,
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"] },
        review_explicit_overrides: ["reviewers"],
      }),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
      stdout: (line) => logs.push(line),
    });
    const reviewCalls = runner.calls.filter((call) => call.agent === "reviewer");
    expect(reviewCalls).toHaveLength(2);
    expect(reviewCalls.some((call) => call.prompt.includes("Role instructions: correctness"))).toBe(true);
    expect(reviewCalls.every((call) => !call.prompt.includes("invoking-only instructions"))).toBe(true);
    expect(logs).toContain("Custom agent Invoking skipped: agent file is missing");
  } finally {
    state.close();
    await rm(prepared, { recursive: true, force: true });
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);
class FakeVcs implements VcsProvider {
  readonly name = "fake";
  postCalls: ReviewPostOptions[] = [];
  listThreadCalls = 0;
  replies: string[] = [];
  resolved: string[] = [];
  constructor(
    private repo: string,
    private missingCommentIds = false,
    private readonly threads: ReviewThread[] = [],
  ) {}
  async prInfo(ref: PrRef): Promise<PrInfo> {
    return {
      ...ref,
      repo: "owner/name",
      base_sha: await gitOut(this.repo, ["rev-parse", "HEAD~1"]),
      head_sha: await gitOut(this.repo, ["rev-parse", "HEAD"]),
      base_ref: "main",
      head_ref: "pr",
      author: "bob",
    };
  }
  async prDiff() {
    return "";
  }
  async listOpenPrs() {
    return [];
  }
  async checkoutWorktree(_ref: PrRef, dest: string) {
    await cloneRepo(this.repo, dest);
  }
  async postReview(_ref: PrRef, opts: ReviewPostOptions) {
    this.postCalls.push(opts);
    const index = this.postCalls.length;
    const commentIds = this.missingCommentIds
      ? {}
      : Object.fromEntries(
          opts.comments.map((comment, commentIndex) => [comment.fingerprint, `c${index}-${commentIndex}`]),
        );
    return { commentIds, summaryId: `s${index}` };
  }
  async currentUser() {
    return "me";
  }
  async listThreads() {
    this.listThreadCalls++;
    return { status: "ok" as const, threads: this.threads, notes: [] };
  }
  async reply(_ref: PrRef, threadId: string) {
    this.replies.push(threadId);
  }
  async resolveThread(_ref: PrRef, threadId: string) {
    this.resolved.push(threadId);
  }
  async checkRunAnnotations(repo: string) {
    if (repo !== "owner/name") throw new Error(repo);
    return { status: "ok" as const, annotations: [] };
  }
  async downloadArtifact() {
    return "missing" as const;
  }
  async check() {
    return { ok: true, detail: "ok" };
  }
}

function continuityConfig(repo: string) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    repos: [{ path: repo, post: true }],
    review: { reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

async function preparedPr(repo: string, overrides: Partial<PreparedPrInput> = {}): Promise<PreparedPrInput> {
  const head_sha = await gitOut(repo, ["rev-parse", "HEAD"]);
  const base_sha = await gitOut(repo, ["merge-base", "HEAD~1", "HEAD"]);
  const head_tree_oid = await gitOut(repo, ["rev-parse", `${head_sha}^{tree}`]);
  const blob = await gitOut(repo, ["rev-parse", `${head_sha}:a.ts`]);
  return {
    repo,
    cwd: repo,
    mode: "pr",
    pr: 1,
    base_sha,
    head_sha,
    changed_files: ["a.ts"],
    hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n-one\n+two", new_start: 1, new_lines: 1, added_lines: [1] }],
    cleanup: async () => undefined,
    scope: "full",
    full_added_lines: new Map([["a.ts", [1]]]),
    target_base_sha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
    head_tree_oid,
    head_blobs: new Map([["a.ts", blob]]),
    ...overrides,
  };
}

function pricedConfig(repo: string) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { correctness: "metered", verifier: "metered" },
    prices: { metered: { input: 1, output: 1 } },
    repos: [{ path: repo, post: true }],
    review: { reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

function fixCheckResult(fingerprint: string, usage: RunResult["usage"], line = 2): RunResult {
  return {
    text: JSON.stringify([{ id: fingerprint, status: "still_present", line, reason: "present" }]),
    tokens_est: 2,
    steps: 1,
    usage,
    usageComplete: true,
  };
}

async function seedFixCheck(
  state: StateDb,
  repo: string,
  runId: string,
  fingerprint: string,
  line = 2,
  ref = "HEAD~1",
) {
  state.startRun({ id: runId, repo: "owner/name", pr: 1, mode: "pr" });
  state.recordSuccessfulPost({
    repo: "owner/name",
    pr: 1,
    head_sha: await gitOut(repo, ["rev-parse", ref]),
    summary_comment_id: "seed",
    run_id: runId,
    findings: [
      { finding: { ...finding("correctness", line), fingerprint }, comment_id: "c1", thread_id: "t1" },
    ],
  });
}

function fixCheckProvider(repo: string, fingerprint: string, line = 2) {
  const provider = new FakeVcs(repo, false, [
    {
      id: "t1",
      fingerprint,
      file: "a.ts",
      line,
      resolved: false,
      comments: [
        {
          id: "c1",
          author: "revu",
          author_is_bot: true,
          body: `x\n\n<!-- revu:${fingerprint} -->`,
          created_at: "2026-01-01T00:00:00.000Z",
          path: "a.ts",
          original_line: line,
          original_commit_id: "old",
        },
      ],
    },
  ]);
  return Object.assign(provider, {
    originalRefExcerpt: async (_ref: PrRef, input: { sha: string; path: string; original_line: number }) => ({
      status: "ok" as const,
      path: input.path,
      sha: input.sha,
      original_line: input.original_line,
      start_line: 1,
      end_line: 3,
      text: "one\ntwo\nthree",
    }),
  });
}

function staticResolver(log: string[] = []): () => StaticRunner {
  return () => ({
    kind: "ci",
    run: async (tool: StaticToolConfig): Promise<StaticResult> => {
      log.push(`static:${tool.name}`);
      return { tool: tool.name, status: "ok", findings: [finding("static", 2, "static body")] };
    },
  });
}
function inputSpyStatic(log: string[][]): () => StaticRunner {
  return () => ({
    kind: "ci",
    run: async (tool: StaticToolConfig, input): Promise<StaticResult> => {
      log.push(input.changed_files);
      return { tool: tool.name, status: "ok", findings: [finding("static", 1, "static body")] };
    },
  });
}
function pendingStaticResolver(): () => StaticRunner {
  return () => ({
    kind: "ci",
    run: async (tool: StaticToolConfig): Promise<StaticResult> => ({
      tool: tool.name,
      status: "pending",
      findings: [finding("static", 1, "pending static")],
    }),
  });
}
function ctxSpy(log: string[][]): ContextProvider {
  return {
    ...ctx("low"),
    riskReport: async (input) => {
      log.push(input.changed_files);
      return ctx("low").riskReport(input);
    },
  };
}
function ctx(priority: "high" | "low" | "none" = "low"): ContextProvider {
  return {
    name: "ctx",
    toolHints: () => "ctx",
    riskReport: async (): Promise<RiskReport> => ({
      status: "ok",
      summary: "risk summary",
      entries:
        priority === "none"
          ? []
          : [
              {
                file: "a.ts",
                symbol: "a",
                fan_in: priority === "high" ? 5 : 1,
                flows: [],
                has_test: "no",
                priority,
              },
            ],
    }),
    excerpt: async () => "x",
    check: async () => ({ ok: true, detail: "ok" }),
  };
}

function partialGit(): ContextProvider {
  return {
    ...ctx("low"),
    name: "git",
    riskReport: async (): Promise<RiskReport> => ({
      status: "partial",
      summary: "risk summary",
      entries: [{ file: "a.ts", symbol: "a", fan_in: -1, flows: [], has_test: "no", priority: "high" }],
    }),
  };
}
function unavailableGit(): ContextProvider {
  return {
    ...ctx("low"),
    name: "git",
    riskReport: async (): Promise<RiskReport> => ({
      status: "unavailable",
      summary: "risk unavailable",
      entries: [],
    }),
  };
}
function finding(source: Finding["source"], line: number, body = "body"): Finding {
  return {
    id: crypto.randomUUID(),
    source,
    kind: source === "risk" ? "test-gap" : "bug",
    severity: "high",
    file: "a.ts",
    line,
    title: source,
    body,
    confidence: 1,
    verdict: source === "static" ? "real" : "n/a",
  };
}

function documentationContributor(task_id: string, raw: Finding) {
  const canonical = { ...raw, id: crypto.randomUUID() };
  return {
    task_id,
    raw_id: raw.id,
    canonical_finding_id: canonical.id,
    finding: raw,
    canonical_finding: canonical,
  };
}
function json(items: Finding[]) {
  return JSON.stringify(items);
}
async function repoWithDocChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "README.md"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "README.md"), "one\ntwo\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function repoWithGuidelineContext(paths: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  const rules =
    "reviews:\n  path_instructions:\n    - path: '**'\n      instructions: Follow project conventions.\n";
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, ".revu.yaml"), rules);
  for (const path of paths) {
    if (path === ".revu.yaml") continue;
    await mkdir(join(dir, path, ".."), { recursive: true });
    await Bun.write(join(dir, path), "one\n");
  }
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  for (const path of paths)
    await Bun.write(join(dir, path), path === ".revu.yaml" ? `${rules}# changed\n` : "one\ntwo\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function repoWithChangedPaths(paths: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  for (const path of paths) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await Bun.write(join(dir, path), "one\n");
  }
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  for (const path of paths) await Bun.write(join(dir, path), "one\ntwo\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}
async function repoWithDependencyChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "package.json"), JSON.stringify({ dependencies: { leftpad: "1.0.0" } }, null, 2));
  await Bun.write(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3 }, null, 2));
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "package.json"), JSON.stringify({ dependencies: { leftpad: "1.0.1" } }, null, 2));
  await Bun.write(
    join(dir, "package-lock.json"),
    JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2),
  );
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}
async function repoWithOsvDependency(): Promise<string> {
  const dir = await repoWithDependencyChange();
  await Bun.write(
    join(dir, "package-lock.json"),
    JSON.stringify(
      {
        lockfileVersion: 3,
        packages: {
          "node_modules/leftpad": {
            version: "1.0.1",
            resolved: "https://registry.npmjs.org/leftpad/-/leftpad-1.0.1.tgz",
          },
        },
      },
      null,
      2,
    ),
  );
  await git(dir, ["add", "package-lock.json"]);
  await git(dir, ["commit", "-m", "lock dependency"]);
  return dir;
}
async function repoWithIgnoredChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "a.ts"), "one\ntwo\n");
  await Bun.write(join(dir, "ignored.ts"), "ignored\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "head"]);
  return dir;
}
async function repoWithChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "a.ts"), "one\ntwo\nthree\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function repoWithFixedLineChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await Bun.write(join(dir, "a.ts"), "one\ntwo\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "a.ts"), "one\nTWO\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function repoWithNestedConfigChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await mkdir(join(dir, "pkg"), { recursive: true });
  await Bun.write(join(dir, ".revu.yaml"), "reviews:\n  path_instructions: []\n");
  await Bun.write(join(dir, ".coderabbit.yaml"), "reviews:\n  path_instructions: []\n");
  await Bun.write(join(dir, "pkg/.revu.yaml"), "reviews:\n  path_instructions: []\n");
  await Bun.write(join(dir, "pkg/a.ts"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "pkg/a.ts"), "one\ntwo\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}
async function repoWithPackChange(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await mkdir(join(dir, "test"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  await Bun.write(join(dir, "a.ts"), "one\n");
  await Bun.write(join(dir, "test/a.test.ts"), "one\n");
  await Bun.write(join(dir, "docs/a.md"), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  await Bun.write(join(dir, "a.ts"), "one\nsource-change\n");
  await Bun.write(join(dir, "test/a.test.ts"), "one\ntest-change\n");
  await Bun.write(join(dir, "docs/a.md"), "one\ndoc-change\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}

async function repoWithReviewableChanges(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "revu-p3c-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "a@b.c"]);
  await git(dir, ["config", "user.name", "A"]);
  await git(dir, ["remote", "add", "origin", "https://github.com/owner/name.git"]);
  await mkdir(join(dir, "src/auth"), { recursive: true });
  await mkdir(join(dir, "schemas"), { recursive: true });
  await mkdir(join(dir, "themes"), { recursive: true });
  for (const path of ["src/auth/policy.json", "schemas/request.json", "themes/runtime.ts"])
    await Bun.write(join(dir, path), "one\n");
  await git(dir, ["add", "."]);
  await git(dir, ["commit", "-m", "base"]);
  for (const path of ["src/auth/policy.json", "schemas/request.json", "themes/runtime.ts"])
    await Bun.write(join(dir, path), "two\n");
  await git(dir, ["commit", "-am", "head"]);
  return dir;
}
async function cloneRepo(src: string, dest: string): Promise<void> {
  await git(src, ["clone", src, dest]);
}
async function git(cwd: string, args: string[]): Promise<void> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
  if (code !== 0) throw new Error(stderr);
}
async function gitOut(cwd: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if (code !== 0) throw new Error(stderr);
  return stdout.trim();
}

class WalkthroughRunner extends FakeRunner {
  constructor(
    outputs: (string | Error | RunResult)[],
    private readonly walkthrough: string | Error | RunResult,
    usage: RunResult["usage"],
  ) {
    super(outputs, usage, 3, {}, true);
  }
  override async run(opts: RunOptions): Promise<RunResult> {
    if (!opts.prompt.startsWith("Summarize this comparison.")) return await super.run(opts);
    this.calls.push(opts);
    if (this.walkthrough instanceof Error) throw this.walkthrough;
    if (typeof this.walkthrough !== "string") return this.walkthrough;
    return {
      text: this.walkthrough,
      tokens_est: 7,
      steps: 1,
      usage: { input: 7, cache_read: 3, cache_write: 0, output: 2, reasoning: 1, turns: 1 },
      usageComplete: true,
    };
  }
}

function walkthroughConfig(repo: string, walkthrough: boolean) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    documentation: { enabled: false },
    models: { correctness: "metered", verifier: "metered" },
    prices: { metered: { input: 1, output: 1 } },
    review: { reviewers: ["correctness"], samples: { correctness: 1 }, walkthrough },
    review_explicit_overrides: ["reviewers", "samples"],
    repos: [{ path: repo }],
  });
}

const walkthroughRows = JSON.stringify({
  rows: [{ path: "a.ts", change: "updated implementation", reason: "tests cover it" }],
});

// §26: orchestration only; parsing/rendering stays in walkthrough.test.ts.
test("PR walkthrough is opt-in, bounded, evented, and accounted", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const off = new FakeRunner([json([finding("correctness", 2)])]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-pr-off",
      config: walkthroughConfig(repo, false),
      runner: off,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(off.calls.filter((call) => call.prompt.startsWith("Summarize this comparison."))).toHaveLength(0);

    const events: string[] = [];
    const runner = new WalkthroughRunner([json([finding("correctness", 2)])], walkthroughRows, {
      input: 1,
      cache_read: 0,
      cache_write: 0,
      output: 1,
      reasoning: 0,
      turns: 1,
    });
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-pr-on",
      outputFormat: "stream-json",
      stdout: (line) => events.push(line),
      config: walkthroughConfig(repo, true),
      runner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    const calls = runner.calls.filter((call) => call.prompt.startsWith("Summarize this comparison."));
    expect(result).toMatchObject({ exitCode: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain("Base:");
    expect(calls[0]?.prompt).toContain("Head:");
    expect(calls[0]?.prompt).toContain("@@");
    expect(state.listOutputEvents("walkthrough-pr-on").map(({ event }) => event)).toEqual(
      events.map((line) => JSON.parse(line)),
    );
    const persisted = state.listOutputEvents("walkthrough-pr-on").map(({ event }) => event);
    expect(
      persisted.filter((event) => event.type === "stage.started" && event.stage === "walkthrough"),
    ).toHaveLength(1);
    expect(
      persisted.filter((event) => event.type === "stage.completed" && event.stage === "walkthrough"),
    ).toHaveLength(1);
    const onStats = state.getRun("walkthrough-pr-on");
    expect(onStats?.status).toBe("completed");
    expect(onStats?.tokens_input).toBeGreaterThanOrEqual(7);
    expect(onStats?.tokens_cache_read).toBe(3);
    expect(onStats?.tokens_output).toBeGreaterThanOrEqual(2);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local walkthrough adds one call, table, Profile entry, and lifecycle events", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const off = new FakeRunner([json([finding("correctness", 2)])]);
    await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "walkthrough-local-off",
      config: walkthroughConfig(repo, false),
      runner: off,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(off.calls.filter((call) => call.prompt.startsWith("Summarize this comparison."))).toHaveLength(0);

    const runner = new WalkthroughRunner([json([finding("correctness", 2)])], walkthroughRows, {
      input: 1,
      cache_read: 0,
      cache_write: 0,
      output: 1,
      reasoning: 0,
      turns: 1,
    });
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "walkthrough-local-on",
      config: walkthroughConfig(repo, true),
      runner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(runner.calls.filter((call) => call.prompt.startsWith("Summarize this comparison."))).toHaveLength(
      1,
    );
    const report = await Bun.file(result.reportPath).text();
    expect(report).toContain("### Walkthrough");
    expect(report).toContain("| walkthrough | metered |");
    const events = state.listOutputEvents("walkthrough-local-on").map(({ event }) => event);
    expect(
      events.filter((event) => event.type === "stage.started" && event.stage === "walkthrough"),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.type === "stage.completed" && event.stage === "walkthrough"),
    ).toHaveLength(1);
    const onStats = state.getRun("walkthrough-local-on");
    expect(onStats?.status).toBe("completed");
    expect(onStats?.tokens_input).toBeGreaterThanOrEqual(7);
    expect(onStats?.tokens_cache_read).toBe(3);
    expect(onStats?.tokens_output).toBeGreaterThanOrEqual(2);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("walkthrough invalid output fails open; refusal path does not call it", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    const invalid = new WalkthroughRunner([json([finding("correctness", 2)])], "not json", {
      input: 1,
      cache_read: 0,
      cache_write: 0,
      output: 1,
      reasoning: 0,
      turns: 1,
    });
    const result = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-invalid",
      config: walkthroughConfig(repo, true),
      runner: invalid,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(result).toMatchObject({ exitCode: 0, findings: 2 });
    expect(invalid.calls.filter((call) => call.prompt.startsWith("Summarize this comparison."))).toHaveLength(
      1,
    );
    expect(state.getRun("walkthrough-invalid")).toMatchObject({ status: "completed" });

    const refusal = new FakeRunner(["[]"]);
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-refusal",
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        review: { reviewers: ["correctness"], max_planned_runs: 1, walkthrough: true },
        review_explicit_overrides: ["reviewers"],
      }),
      runner: refusal,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(refusal.calls).toHaveLength(0);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("walkthrough runner failure retains partial usage without changing PR or local outcomes", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const partial = new RunFailure("walkthrough failed", {
    usage: { input: 1_000_000, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 },
    steps: 1,
  });
  try {
    const pr = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-partial-pr",
      config: walkthroughConfig(repo, true),
      runner: new WalkthroughRunner([json([finding("correctness", 2)])], partial, {
        input: 1,
        cache_read: 0,
        cache_write: 0,
        output: 1,
        reasoning: 0,
        turns: 1,
      }),
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    const local = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "walkthrough-partial-local",
      config: walkthroughConfig(repo, true),
      runner: new WalkthroughRunner([json([finding("correctness", 2)])], partial, {
        input: 1,
        cache_read: 0,
        cache_write: 0,
        output: 1,
        reasoning: 0,
        turns: 1,
      }),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(pr).toMatchObject({ exitCode: 0, findings: 2 });
    expect(local).toMatchObject({ exitCode: 0, findings: 2 });
    for (const id of ["walkthrough-partial-pr", "walkthrough-partial-local"]) {
      expect(state.getRun(id)).toMatchObject({
        status: "completed",
        tokens_input: expect.any(Number),
        cost_complete: 0,
        planned: 3,
        completed: 3,
        successful: 3,
        failed: 0,
      });
      expect(state.getRun(id)?.tokens_input).toBeGreaterThanOrEqual(1_000_000);
    }
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("PR walkthrough abort preserves reported-cost metadata while retaining incomplete pricing", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const abort = new AbortController();
  const reason = new Error("walkthrough stop");
  let reportedCostReads = 0;
  const delegate = new FakeRunner([json([finding("correctness", 2)])]);
  const runner: Runner = {
    name: "abort-walkthrough",
    check: () => delegate.check(),
    run: async (opts) => {
      if (!opts.prompt.startsWith("Summarize this comparison.")) return await delegate.run(opts);
      abort.abort(reason);
      throw new RunFailure("walkthrough stopped", {
        usage: { input: 1_000_000, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 },
        steps: 1,
        get cost_reported() {
          reportedCostReads += 1;
          return 0.25;
        },
      });
    },
  };
  try {
    await expect(
      runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "walkthrough-abort",
        signal: abort.signal,
        config: walkthroughConfig(repo, true),
        runner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      }),
    ).rejects.toThrow("walkthrough stop");
    expect(state.getRun("walkthrough-abort")).toMatchObject({ status: "aborted" });
    expect(state.getRun("walkthrough-abort")?.tokens_input).toBeGreaterThanOrEqual(1_000_000);
    expect(state.getRun("walkthrough-abort")).toMatchObject({ cost_complete: 0, cost_usd: 1.0000122 });
    expect(reportedCostReads).toBe(3);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("local walkthrough abort preserves reported-cost metadata while retaining incomplete pricing", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const abort = new AbortController();
  const reason = new Error("local walkthrough stop");
  let reportedCostReads = 0;
  const events: string[] = [];
  const delegate = new FakeRunner([json([finding("correctness", 2)])]);
  const runner: Runner = {
    name: "abort-local-walkthrough",
    check: () => delegate.check(),
    run: async (opts) => {
      if (!opts.prompt.startsWith("Summarize this comparison.")) return await delegate.run(opts);
      abort.abort(reason);
      throw new RunFailure("walkthrough stopped", {
        usage: { input: 1_000_000, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 },
        steps: 1,
        get cost_reported() {
          reportedCostReads += 1;
          return 0.25;
        },
      });
    },
  };
  try {
    await expect(
      runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId: "local-walkthrough-abort",
        outputFormat: "stream-json",
        stdout: (line) => events.push(line),
        signal: abort.signal,
        config: walkthroughConfig(repo, true),
        runner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      }),
    ).rejects.toThrow("local walkthrough stop");
    expect(state.getRun("local-walkthrough-abort")).toMatchObject({
      status: "aborted",
      tokens_input: 1_000_000,
      tokens_cache_read: 2,
      tokens_cache_write: 3,
      tokens_output: 4,
      tokens_reasoning: 5,
      cost_complete: 0,
      cost_usd: 1.0000122,
    });
    expect(events.map((line) => JSON.parse(line))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "stage.completed",
          stage: "walkthrough",
          counts: expect.objectContaining({ failure: 1 }),
        }),
        expect.objectContaining({ type: "run.failed", status: "aborted" }),
      ]),
    );
    expect(reportedCostReads).toBe(3);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("trivial local walkthrough skip invokes no runner", async () => {
  const repo = await repoWithDependencyChange();
  const state = await StateDb.open(":memory:");
  try {
    const runner = new FakeRunner(["[]"]);
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "walkthrough-trivial-local",
      config: walkthroughConfig(repo, true),
      runner,
      context: ctx("none"),
      staticRunner: staticResolver(),
      state,
    });
    expect(result.exitCode).toBe(0);
    expect(runner.calls).toHaveLength(0);
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("walkthrough adds one planned run before PR and local guard refusal", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    documentation: { enabled: false },
    review: {
      reviewers: ["correctness"],
      samples: { correctness: 1 },
      walkthrough: true,
      max_planned_runs: 2,
    },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  try {
    const prRunner = new FakeRunner(["[]"]);
    const pr = await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      runId: "walkthrough-pr-guard",
      config,
      runner: prRunner,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    const localRunner = new FakeRunner(["[]"]);
    const local = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo,
      runId: "walkthrough-local-guard",
      config,
      runner: localRunner,
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
    expect(pr).toMatchObject({ exitCode: 2, plannedRuns: 4 });
    expect(local).toMatchObject({ exitCode: 2, plannedRuns: 4 });
    expect(prRunner.calls).toHaveLength(0);
    expect(localRunner.calls).toHaveLength(0);
    expect(state.getRun("walkthrough-pr-guard")).toMatchObject({ status: "refused", planned: 4 });
    expect(state.getRun("walkthrough-local-guard")).toMatchObject({ status: "refused", planned: 4 });
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("reported verifier costs reach local and PR totals", async () => {
  const repo = await repoWithChange();
  const config = ConfigSchema.parse({
    hindsight: { enabled: false },
    documentation: { enabled: false },
    models: { correctness: "reported", verifier: "reported" },
    prices: { reported: { input: 1, output: 1 } },
    profiles: { standard: { verify: true } },
    review: { gate: "off", max_planned_runs: 5, reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
  const runner = (): Runner => ({
    name: "reported-verifier",
    check: async () => ({ ok: true, detail: "ok" }),
    run: async (opts) => {
      if (opts.agent !== "verifier")
        return {
          text: correctnessResponse(json([finding("correctness", 2)]), opts),
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      if (opts.prompt.startsWith("# Documentation inventory"))
        return {
          text: "[]",
          tokens_est: 0,
          steps: 1,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
          usageComplete: true,
        };
      const id = /\"id\": \"([^\"]+)/.exec(opts.prompt)?.[1];
      return {
        text: JSON.stringify([{ id, verdict: "real", line: 2, reason: "ok" }]),
        tokens_est: 0,
        steps: 1,
        usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
        usageComplete: true,
        cost_reported: 0.25,
      };
    },
  });
  try {
    for (const mode of ["local", "pr"] as const) {
      const state = await StateDb.open(":memory:");
      state.estimatedReviewCost = () => 0;
      try {
        const id = `reported-verifier-${mode}`;
        const result =
          mode === "local"
            ? await runIsolatedLocalReview({
                mode: "branch",
                ref: "HEAD~1",
                repo,
                runId: id,
                config,
                runner: runner(),
                context: ctx(),
                staticRunner: staticResolver(),
                state,
              })
            : await runPrReview({
                number: 1,
                repo,
                runId: id,
                dryRun: true,
                config,
                runner: runner(),
                provider: new FakeVcs(repo),
                context: ctx(),
                staticRunner: staticResolver(),
                state,
              });
        expect(result.exitCode).toBe(2);
        expect(state.getRun(id)).toMatchObject({ cost_usd: 0.25, cost_complete: 1 });
      } finally {
        state.close();
      }
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

for (const history of [0, null, 1] as const) {
  test(`incomplete metered post-review cost refusal skips walkthrough in PR and local runs (history ${history})`, async () => {
    const repo = await repoWithChange();
    const state = await StateDb.open(":memory:");
    const config = ConfigSchema.parse({
      hindsight: { enabled: false },
      documentation: { enabled: false },
      models: { correctness: "costly", verifier: "costly" },
      prices: { costly: { input: 1, output: 1 } },
      profiles: { standard: { verify: false } },
      review: {
        reviewers: ["correctness"],
        samples: { correctness: 1 },
        walkthrough: true,
        max_cost_usd: history === 1 ? 1.5 : 0,
      },
      review_explicit_overrides: ["reviewers", "samples"],
    });
    state.estimatedReviewCost = ({ reviewers }) =>
      reviewers.some(({ reviewer }) => reviewer === "verifier") ? history : 0;
    const { complete, ...measured } = codexUsage({
      input_tokens: 1_000_000,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 0,
      output_tokens_details: { reasoning_tokens: 0 },
    });
    expect(complete).toBeFalse();
    const response: RunResult = {
      text: json([finding("correctness", 2)]),
      tokens_est: 0,
      steps: 1,
      usage: { ...measured, turns: 1 },
      usageComplete: complete,
      billing: "api",
    };
    try {
      const prEvents: string[] = [];
      const prRunner = new FakeRunner([response]);
      const pr = await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        runId: "walkthrough-post-cost-pr",
        outputFormat: "stream-json",
        stdout: (line) => prEvents.push(line),
        config,
        runner: prRunner,
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      const localEvents: string[] = [];
      const localRunner = new FakeRunner([response]);
      const local = await runLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        repo,
        runId: "walkthrough-post-cost-local",
        outputFormat: "stream-json",
        stdout: (line) => localEvents.push(line),
        config,
        runner: localRunner,
        context: ctx(),
        staticRunner: staticResolver(),
        state,
      });
      for (const [result, runner, id, events] of [
        [pr, prRunner, "walkthrough-post-cost-pr", prEvents],
        [local, localRunner, "walkthrough-post-cost-local", localEvents],
      ] as const) {
        const walkthroughCalls = runner.calls.filter((call) =>
          call.prompt.startsWith("Summarize this comparison."),
        );
        expect(result).toMatchObject({ exitCode: 2 });
        expect(result.text).toContain("accounting is incomplete");
        expect(result.text).not.toContain("--force");
        if (result === pr) expect(pr.refusalReason).toBe("cost");
        expect(walkthroughCalls).toHaveLength(0);
        expect(runner.calls.filter((call) => call.agent === "reviewer").length).toBeGreaterThan(0);
        expect(state.getRun(id)).toMatchObject({
          status: "refused",
          cost_complete: 0,
          cost_components: { api: { cost_usd: 0, cost_complete: false } },
          skipped: { refusal: { reason: "cost" } },
        });
        expect(state.getRun(id)?.instances[0]?.usage_complete).toBeFalse();
        expect(state.getRun(id)?.planned).toBe(runner.calls.length + 1);
        const parsed = events.map((line) => JSON.parse(line) as { type: string; stage?: string });
        expect(parsed.some((event) => event.stage === "walkthrough")).toBeFalse();
        expect(parsed.at(-1)).toMatchObject({ type: "run.completed" });
      }
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

class DirectSignatureRunner extends FakeRunner {
  readonly name = "direct";
  readonly signatureCalls: string[] = [];
  constructor(
    outputs: (string | Error | RunResult)[],
    private readonly signatures: Record<string, string | null>,
  ) {
    super(outputs, undefined, 2);
  }
  async signature(_model?: string, agent?: string): Promise<string | null> {
    const role = agent ?? "";
    this.signatureCalls.push(role);
    return this.signatures[role] ?? null;
  }
}

function directVerifierConfig(verify: boolean, walkthrough = false, verifier = "direct-verifier") {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { correctness: "direct-reviewer", verifier },
    profiles: { standard: { verify } },
    review: { gate: "off", walkthrough, reviewers: ["correctness"], samples: { correctness: 1 } },
    review_explicit_overrides: ["reviewers", "samples"],
  });
}

test("direct signature prevalidation follows profile verification in local and PR modes", async () => {
  const repo = await repoWithChange();
  try {
    const config = directVerifierConfig(false);
    const local = new DirectSignatureRunner([json([finding("correctness", 2)])], { reviewer: "review" });
    await runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      profile: "standard",
      repo,
      config,
      runner: local,
      context: ctx(),
      staticRunner: staticResolver(),
    });
    const pr = new DirectSignatureRunner([json([finding("correctness", 2)])], { reviewer: "review" });
    await runPrReview({
      number: 1,
      repo,
      dryRun: true,
      profile: "standard",
      config,
      runner: pr,
      provider: new FakeVcs(repo),
      context: ctx(),
      staticRunner: staticResolver(),
    });
    for (const runner of [local, pr]) {
      expect(runner.signatureCalls).toContain("reviewer");
      expect(runner.signatureCalls).not.toContain("verifier");
      expect(runner.signatureCalls).not.toContain("fix-verifier");
    }
    const walkthrough = directVerifierConfig(false, true);
    for (const [mode, runner] of [
      ["local", new DirectSignatureRunner([], { reviewer: "review" })],
      ["pr", new DirectSignatureRunner([], { reviewer: "review" })],
    ] as const) {
      const run =
        mode === "local"
          ? runIsolatedLocalReview({
              mode: "branch",
              ref: "HEAD~1",
              profile: "standard",
              repo,
              config: walkthrough,
              runner,
              context: ctx(),
              staticRunner: staticResolver(),
            })
          : runPrReview({
              number: 1,
              repo,
              dryRun: true,
              profile: "standard",
              config: walkthrough,
              runner,
              provider: new FakeVcs(repo),
              context: ctx(),
              staticRunner: staticResolver(),
            });
      await expect(run).rejects.toThrow(/signature unavailable for verifier/);
      expect(runner.calls).toHaveLength(0);
    }

    const required = directVerifierConfig(true);
    await expect(
      runIsolatedLocalReview({
        mode: "branch",
        ref: "HEAD~1",
        profile: "standard",
        repo,
        config: required,
        runner: new DirectSignatureRunner([], { reviewer: "review" }),
        context: ctx(),
        staticRunner: staticResolver(),
      }),
    ).rejects.toThrow(/signature unavailable for verifier/);
    await expect(
      runPrReview({
        number: 1,
        repo,
        dryRun: true,
        profile: "standard",
        config: required,
        runner: new DirectSignatureRunner([], { reviewer: "review", verifier: "verify" }),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
      }),
    ).rejects.toThrow(/signature unavailable for fix-verifier/);
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

test("direct verifier memo hashes long model identities and separates backend signatures", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  const stored: string[] = [];
  const upsert = state.upsertVerdict.bind(state);
  state.upsertVerdict = (entry) => {
    stored.push(entry.model);
    upsert(entry);
  };
  const model = "m".repeat(255);
  const config = directVerifierConfig(true, false, model);
  const run = (runId: string, signature: string) =>
    runIsolatedLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      profile: "standard",
      repo,
      runId,
      fresh: true,
      config,
      runner: new DirectSignatureRunner([json([finding("correctness", 2)])], {
        reviewer: "review",
        verifier: signature,
      }),
      context: ctx(),
      staticRunner: staticResolver(),
      state,
    });
  try {
    await run("direct-memo-a", "signature-a");
    await run("direct-memo-b", "signature-b");
    expect(stored).toHaveLength(2);
    expect(stored).toEqual(stored.map((value) => expect.stringMatching(/^[a-f0-9]{64}$/)));
    expect(stored[0]).not.toBe(stored[1]);
    const first = stored[0];
    if (!first) throw new Error("missing direct verifier memo");

    const prState = await StateDb.open(":memory:");
    const prStored: string[] = [];
    const prUpsert = prState.upsertVerdict.bind(prState);
    prState.upsertVerdict = (entry) => {
      prStored.push(entry.model);
      prUpsert(entry);
    };
    try {
      await runPrReview({
        number: 1,
        repo,
        dryRun: true,
        profile: "standard",
        config,
        runner: new DirectSignatureRunner([json([finding("correctness", 2)])], {
          reviewer: "review",
          verifier: "signature-a",
          "fix-verifier": "fix",
        }),
        provider: new FakeVcs(repo),
        context: ctx(),
        staticRunner: staticResolver(),
        state: prState,
      });
      expect(prStored).toEqual([first]);
    } finally {
      prState.close();
    }
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 15_000);

for (const trivial of [false, true]) {
  test(`review body context preserves partial ${trivial ? "static-only" : "ordinary"} posting`, async () => {
    const repo = trivial ? await repoWithDependencyChange() : await repoWithChange();
    const state = await StateDb.open(":memory:");
    const provider = new FakeVcs(repo);
    const runner = new FakeRunner(["[]"]);
    try {
      const runId = `review-body-partial-${trivial}`;
      const result = await runPrReview({
        number: 1,
        repo,
        post: true,
        runId,
        config: ConfigSchema.parse({
          hindsight: { enabled: false },
          review: { reviewers: ["correctness"], samples: { correctness: 1 } },
          review_explicit_overrides: ["reviewers", "samples"],
          repos: [
            { path: repo, static: [{ name: "eslint", runner: "ci", source: "annotations", check: "lint" }] },
          ],
        }),
        runner,
        provider,
        context: ctx("none"),
        state,
        staticRunner: () => ({
          kind: "ci",
          run: async (tool): Promise<StaticResult> => ({
            tool: tool.name,
            status: "failed",
            builtin: true,
            findings: [
              {
                ...finding("static", trivial ? 3 : 2, "retained static issue"),
                file: trivial ? "package.json" : "a.ts",
              },
            ],
          }),
        }),
      });
      expect(result).toMatchObject({ posted: true, exitCode: 2, runStatus: "partial" });
      expect(provider.postCalls).toHaveLength(1);
      const post = provider.postCalls[0];
      expect(post?.comments).toHaveLength(1);
      expect(post?.reviewBody?.context).toMatchObject({
        baseSha: await gitOut(repo, ["rev-parse", "HEAD~1"]),
        headSha: await gitOut(repo, ["rev-parse", "HEAD"]),
        profile: "standard",
        scope: "full",
        runId,
        status: "partial",
      });
      expect(post?.reviewBody?.findings.map((item) => item.fingerprint)).toEqual(
        post?.comments.map((item) => item.fingerprint),
      );
      expect(post?.reviewBody?.findings.every((item) => item.source === "static")).toBe(true);
      if (trivial) {
        expect(post?.reviewBody?.context.skippedReason).toBeTruthy();
        expect(runner.calls).toHaveLength(0);
      } else expect(post?.reviewBody?.context.skippedReason).toBeUndefined();
      expect(state.getRun(runId)?.status).toBe("partial");
    } finally {
      state.close();
      await rm(repo, { recursive: true, force: true });
    }
  }, 15_000);
}

test("incremental scheduling excludes prior files but preserves scoped hunkless work before and after gate", async () => {
  const repo = await repoWithChange();
  const state = await StateDb.open(":memory:");
  try {
    for (const scope of ["incremental", "full"] as const) {
      for (const gate of ["off", "on"] as const) {
        const base = await preparedPr(repo);
        const scoped = ["a.ts", "binary.bin", "renamed.ts", "deleted.ts", "mode-only.ts"];
        const gateOutput = JSON.stringify(
          [...scoped, "prior.ts"].map((path) => ({ path, treatment: "full", reason: "review" })),
        );
        const runner = new FakeRunner([]);
        runner.run = async (options) => {
          runner.calls.push(options);
          return {
            text: correctnessResponse(options.agent === "gate" ? gateOutput : "[]", options),
            tokens_est: 0,
            steps: 1,
            usage: { input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, turns: 0 },
          };
        };
        const events: OutputEvent[] = [];
        const result = await runPrReview({
          number: 1,
          repo,
          dryRun: true,
          noCache: true,
          state,
          runner,
          outputFormat: "stream-json",
          stdout: (line) => events.push(JSON.parse(line) as OutputEvent),
          runId: `scoped-hunkless-${scope}-${gate}`,
          preparedInput: { ...base, scope, scoped_files: scoped, changed_files: [...scoped, "prior.ts"] },
          config: ConfigSchema.parse({
            hindsight: { enabled: false },
            review: {
              gate,
              delta_classes: true,
              reviewers: ["correctness"],
              samples: { correctness: 1 },
              ignore: [],
            },
            review_explicit_overrides: ["reviewers", "samples"],
          }),
          provider: new FakeVcs(repo),
          context: ctx(),
          staticRunner: staticResolver(),
        });
        expect(result.posted).toBe(false);
        const prompts = runner.calls.filter((call) => call.agent === "reviewer").map((call) => call.prompt);
        expect(prompts.length).toBeGreaterThan(0);
        const expectedFiles = scope === "incremental" ? scoped : [...scoped, "prior.ts"];
        const expectedChunks = chunkReviewInput(
          { ...base, changed_files: expectedFiles },
          new Map(),
          { maxFiles: 12, maxDiffLines: 800 },
          undefined,
          gate === "on" ? new Map(expectedFiles.map((file) => [file, "full" as const])) : undefined,
          scope === "incremental" ? new Map() : undefined,
        );
        const completed = events.filter(
          (event) => event.type === "task.completed" && event.reviewer === "correctness",
        );
        expect(completed.map((event) => ("chunk_id" in event ? event.chunk_id : undefined)).sort()).toEqual(
          expectedChunks
            .filter((chunk) => chunk.chunk.classification === "source")
            .map((chunk) => chunk.chunk.id)
            .sort(),
        );
      }
    }
  } finally {
    state.close();
    await rm(repo, { recursive: true, force: true });
  }
}, 20_000);
