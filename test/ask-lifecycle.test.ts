import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askPr } from "../src/ask/service.ts";
import { admittedRunner, dailyBudgetRunner, guardedRunner } from "../src/cli/admitted-runner.ts";
import { ConfigSchema } from "../src/config.ts";
import { git } from "../src/input/git.ts";
import { DirectRunner, defaultDirectRunnerOptions } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure, type RunOptions, type RunResult, type Runner } from "../src/runner/runner.ts";
import { StateDb } from "../src/state/db.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { VcsProvider } from "../src/vcs/provider.ts";

const usage = { input: 10, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 };

class FakeRunner implements Runner {
  readonly name = "ask-test";
  readonly calls: RunOptions[] = [];
  readonly heads: string[] = [];

  constructor(
    private readonly next: RunResult | Error = answer(),
    private readonly afterRun?: (options: RunOptions) => Promise<void>,
  ) {}

  check = async () => ({ ok: true, detail: "ok" });

  run = async (options: RunOptions): Promise<RunResult> => {
    this.calls.push(options);
    this.heads.push(await git(options.cwd, ["rev-parse", "HEAD"]));
    await this.afterRun?.(options);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  };
}

class FakeVcs implements VcsProvider {
  readonly name = "ask-test";
  readonly calls: Array<{ method: string; value?: unknown }> = [];
  readonly writes: string[] = [];

  constructor(
    private readonly repo: string,
    private readonly base: string,
    private readonly head: string,
    private readonly failCheckout?: Error,
  ) {}

  prInfo = async (ref: { repo: string; number: number }) => {
    this.calls.push({ method: "prInfo", value: ref });
    return {
      repo: ref.repo,
      number: ref.number,
      base_ref: "main",
      base_sha: this.base,
      head_ref: "ask-head",
      head_sha: this.head,
      author: "test",
    };
  };
  prDiff = async () => "";
  listOpenPrs = async () => [];
  checkoutWorktree = async (ref: { repo: string; number: number }, destination: string, repoPath: string) => {
    this.calls.push({ method: "checkoutWorktree", value: { ref, destination, repoPath } });
    if (this.failCheckout) throw this.failCheckout;
    await git(repoPath, ["worktree", "add", "--detach", destination, this.head]);
  };
  postReview = async () => this.write("postReview");
  currentUser = async () => "test";
  listThreads = async () => ({ status: "ok" as const, threads: [], notes: [] });
  reply = async () => this.write("reply");
  resolveThread = async () => this.write("resolveThread");
  checkRunAnnotations = async () => ({ status: "missing" as const, annotations: [] });
  downloadArtifact = async () => "missing" as const;
  check = async () => ({ ok: true, detail: "ok" });

  private write(method: string): never {
    this.writes.push(method);
    throw new Error(`unexpected provider write: ${method}`);
  }
}

function answer(overrides: Partial<RunResult> = {}): RunResult {
  return {
    text: JSON.stringify({ answer: "answer", citations: [{ path: "a.ts", line: 2, quote: "head" }] }),
    tokens_est: 24,
    usage,
    usageComplete: true,
    steps: 1,
    ...overrides,
  };
}

function config(overrides: Record<string, unknown> = {}) {
  return ConfigSchema.parse({
    hindsight: { enabled: false },
    models: { ask: "openai/ask-model", verifier: "openai/verifier-model" },
    prices: { "openai/ask-model": { input: 1, cached_input: 1, output: 1, cache_write: 1 } },
    engine: { task_timeout_ms: 12_345 },
    ...overrides,
  });
}

async function fixture() {
  const repo = await mkdtemp(join(tmpdir(), "revu-ask-lifecycle-"));
  await git(repo, ["init", "-b", "main"]);
  await git(repo, ["config", "user.email", "test@example.com"]);
  await git(repo, ["config", "user.name", "Test"]);
  await git(repo, ["remote", "add", "origin", "git@github.com:owner/name.git"]);
  await writeFile(join(repo, "a.ts"), "base\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "base"]);
  const base = await git(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["checkout", "-b", "ask-head"]);
  await writeFile(join(repo, "a.ts"), "base\nhead\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-m", "head"]);
  const head = await git(repo, ["rev-parse", "HEAD"]);
  await git(repo, ["checkout", "main"]);
  return { repo, base, head };
}

function counts(state: StateDb) {
  const db = (state as unknown as { db: { query(sql: string): { get(): { n: number } } } }).db;
  return Object.fromEntries(
    ["prs", "findings", "pr_commands"].map((table) => [
      table,
      db.query(`SELECT COUNT(*) AS n FROM ${table}`).get().n,
    ]),
  );
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected value");
  return value;
}

async function withFixture(run: (value: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const value = await fixture();
  try {
    await run(value);
  } finally {
    await rm(value.repo, { recursive: true, force: true });
  }
}

function seedAsk(
  state: StateDb,
  input: {
    id: string;
    repo?: string;
    model?: string;
    complete?: boolean;
    status?: "completed" | "failed";
    cost?: number;
  },
) {
  const repo = input.repo ?? "owner/name";
  const model = input.model ?? "openai/ask-model";
  state.startRun({ id: input.id, repo, pr: 1, mode: "ask", profile: "ask", models: { ask: model } });
  state.finishRun(input.id, {
    status: input.status ?? "completed",
    cost_usd: input.cost ?? 2,
    cost_complete: input.complete ?? true,
    models: { ask: model },
  });
}

describe("askPr lifecycle and accounting", () => {
  test("DirectRunner sends the Ask system contract and parses its answer without retries", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      const cfg = config({
        engine: {
          direct: {
            endpoints: { local: { transport: "openai-compatible", base_url: "http://127.0.0.1:1" } },
            models: { "openai/**": "local" },
          },
        },
      });
      let calls = 0;
      const runner = new DirectRunner({
        ...defaultDirectRunnerOptions(cfg, normalizeToolPolicy({ ignore: [] })),
        request: async (_endpoint, body) => {
          calls++;
          const messages = body.messages as Array<{ role: string; content: string }>;
          expect(messages[0]).toEqual({ role: "system", content: loadAgentRegistry().ask.prompt });
          expect(messages[0]?.content).toContain("answer");
          expect(messages[0]?.content).toContain("citations");
          expect(messages[0]?.content).not.toContain("Finding[]");
          expect(messages[1]?.content).toContain("Why did this change?");
          const tools = body.tools as Array<{ function: { name: string } }>;
          expect(tools.map((tool) => tool.function.name)).toContain("read_file");
          expect(tools.map((tool) => tool.function.name)).not.toContain("edit_file");
          return {
            content: answer().text,
            finish_reason: "stop",
            usage: { prompt_tokens: 10, cached_tokens: 2, completion_tokens: 4, reasoning_tokens: 1 },
          };
        },
      });
      try {
        const result = await askPr({
          number: 1,
          question: "Why did this change?",
          repo,
          config: cfg,
          state,
          runner,
          provider: new FakeVcs(repo, base, head),
        });
        expect(calls).toBe(1);
        expect(result).toMatchObject({
          status: "completed",
          answer: "answer",
          head_sha: head,
          citations: [{ path: "a.ts", line: 2, quote: "head" }],
          dropped_citations: 0,
        });
        expect(result.usage.turns).toBe(1);
        expect(state.getRun(required(result.runId))?.status).toBe("completed");
      } finally {
        state.close();
      }
    });
  });
  test("refuses invalid PR and questions before state, provider, or runner", async () => {
    const state = await StateDb.open(":memory:");
    const runner = new FakeRunner();
    try {
      const zero = await askPr({ number: 0, question: "ok", config: config(), state, runner });
      expect(zero).toMatchObject({ status: "refused", exitCode: 2, message: "ask needs a PR" });
      expect(state.listRuns()).toHaveLength(0);
      const blank = await askPr({ number: 1, question: "   ", config: config(), state, runner });
      const long = await askPr({ number: 1, question: "😀".repeat(2_001), config: config(), state, runner });
      expect(blank.message).toBe("question must be 1-2000 Unicode code points");
      expect(long.message).toBe("question must be 1-2000 Unicode code points");
      expect(runner.calls).toHaveLength(0);
      expect(state.listRuns()).toHaveLength(0);
    } finally {
      state.close();
    }
  });

  test("accepts exactly 2000 Unicode code points and pins full exact-head preparation", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      const runner = new FakeRunner();
      const provider = new FakeVcs(repo, base, head);
      try {
        const result = await askPr({
          number: 7,
          question: "😀".repeat(2_000),
          repo,
          config: config(),
          state,
          runner,
          provider,
        });
        expect(result.exitCode).toBe(0);
        expect(provider.calls[0]).toEqual({ method: "prInfo", value: { repo: "owner/name", number: 7 } });
        expect(provider.calls[1]?.method).toBe("checkoutWorktree");
        expect(runner.heads).toEqual([head]);
        expect(required(runner.calls[0]).prompt).toContain("+head");
        expect(result.base_sha).toBe(base);
        expect(result.head_sha).toBe(head);
      } finally {
        state.close();
      }
    });
  });

  test("selects ask override, config ask, then verifier and passes exact runner options", async () => {
    await withFixture(async ({ repo, base, head }) => {
      for (const [input, model] of [
        [{ modelOverrides: { ask: "openai/override" } }, "openai/override"],
        [{}, "openai/ask-model"],
        [{ config: config({ models: { verifier: "openai/fallback" } }) }, "openai/fallback"],
      ] as const) {
        const state = await StateDb.open(":memory:");
        const runner = new FakeRunner();
        try {
          await askPr({
            number: 1,
            question: "q",
            repo,
            config: input.config ?? config(),
            ...(input.modelOverrides ? { modelOverrides: input.modelOverrides } : {}),
            state,
            runner,
            provider: new FakeVcs(repo, base, head),
          });
          expect(runner.calls).toHaveLength(1);
          expect(runner.calls[0]).toMatchObject({
            agent: "ask",
            model,
            maxTurns: 20,
            timeoutMs: 12_345,
          });
          expect(runner.heads).toEqual([head]);
        } finally {
          state.close();
        }
      }
    });
  });

  test("persists completed accounting only and never mutates forbidden tables or provider", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      const provider = new FakeVcs(repo, base, head);
      const before = counts(state);
      try {
        const result = await askPr({
          number: 1,
          question: "secret question",
          repo,
          config: config(),
          state,
          runner: new FakeRunner(answer({ cost_reported: 0.25 }), async () =>
            expect(state.inFlightRuns()[0]?.pid).toBe(process.pid),
          ),
          provider,
        });
        const row = state.getRun(required(result.runId));
        expect(row).toMatchObject({
          mode: "ask",
          profile: "ask",
          status: "completed",
          planned: 1,
          completed: 1,
          successful: 1,
          failed: 0,
          models: { ask: "openai/ask-model" },
          tokens_input: 10,
          tokens_cache_read: 2,
          tokens_cache_write: 3,
          tokens_output: 4,
          tokens_reasoning: 5,
          cost_complete: 1,
        });
        expect(row?.cost_usd).toBe(0.25);
        expect(JSON.stringify(row)).not.toContain("secret question");
        expect(JSON.stringify(row)).not.toContain("answer");
        expect(counts(state)).toEqual(before);
        expect(provider.writes).toEqual([]);
      } finally {
        state.close();
      }
    });
  });

  test("invalid response and RunFailure preserve billed accounting", async () => {
    await withFixture(async ({ repo, base, head }) => {
      for (const runner of [
        new FakeRunner(answer({ text: "not json", usageDetailsComplete: false })),
        new FakeRunner(
          new RunFailure("runner failed", {
            usage,
            steps: 1,
            usageComplete: true,
            usageDetailsComplete: false,
          }),
        ),
      ]) {
        const state = await StateDb.open(":memory:");
        try {
          const result = await askPr({
            number: 1,
            question: "q",
            repo,
            config: config(),
            state,
            runner,
            provider: new FakeVcs(repo, base, head),
          });
          expect(result).toMatchObject({
            status: "failed",
            exitCode: 1,
            usage,
            usage_detail_complete: false,
            cost_usd: 0.000024,
            cost_complete: true,
          });
          expect(state.getRun(required(result.runId))).toMatchObject({
            status: "failed",
            completed: 1,
            successful: 0,
            failed: 1,
            tokens_input: 10,
            cost_usd: 0.000024,
            cost_complete: 1,
          });
          expect(state.getRun(required(result.runId))?.stage_attempts?.[0]?.usage_detail_complete).toBe(
            false,
          );
        } finally {
          state.close();
        }
      }
    });
  });

  test("host admission refusal is a zero-cost refusal, not a failure", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      try {
        const runner = new FakeRunner();
        const result = await askPr({
          number: 1,
          question: "q",
          repo,
          config: config(),
          state,
          runner,
          provider: new FakeVcs(repo, base, head),
          wrapRunner: (inner) =>
            admittedRunner(
              dailyBudgetRunner(inner, () => ({ cost_usd: 1, cost_complete: true }), 1),
              () => {},
            ),
        });
        expect(runner.calls).toHaveLength(0);
        expect(result).toMatchObject({
          status: "refused",
          exitCode: 2,
          head_sha: head,
          message: "Daily dollar budget unavailable for effective route",
          cost_usd: 0,
          cost_complete: true,
        });
        expect(state.getRun(required(result.runId))).toMatchObject({
          status: "refused",
          cost_usd: 0,
          cost_complete: 1,
          completed: 0,
          successful: 0,
          failed: 0,
        });
      } finally {
        state.close();
      }
    });
  });

  test("ownership loss before dispatch stays a failure", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      try {
        const runner = new FakeRunner();
        const result = await askPr({
          number: 1,
          question: "q",
          repo,
          config: config(),
          state,
          runner,
          provider: new FakeVcs(repo, base, head),
          wrapRunner: (inner) =>
            guardedRunner(inner, () => {
              throw new Error("lease lost");
            }),
        });
        expect(runner.calls).toHaveLength(0);
        expect(result).toMatchObject({ status: "failed", exitCode: 1 });
      } finally {
        state.close();
      }
    });
  });

  test("cost guard uses only matching completed complete priced ask history", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      try {
        const first = new FakeRunner();
        expect(
          (
            await askPr({
              number: 1,
              question: "q",
              repo,
              config: config({ review: { max_cost_usd: 1 } }),
              state,
              runner: first,
              provider: new FakeVcs(repo, base, head),
            })
          ).exitCode,
        ).toBe(0);
        expect(first.calls).toHaveLength(1);
        seedAsk(state, { id: "matching", cost: 2 });
        seedAsk(state, { id: "wrong-repo", repo: "other/repo", cost: 100 });
        seedAsk(state, { id: "wrong-model", model: "other", cost: 100 });
        seedAsk(state, { id: "incomplete", complete: false, cost: 100 });
        const blocked = new FakeRunner();
        const result = await askPr({
          number: 2,
          question: "q",
          repo,
          config: config({ review: { max_cost_usd: 1 } }),
          state,
          runner: blocked,
          provider: new FakeVcs(repo, base, head),
        });
        expect(result).toMatchObject({ status: "refused", exitCode: 2, cost_usd: 0, cost_complete: true });
        expect(result.message).toContain("estimated cost $2.00");
        expect(blocked.calls).toHaveLength(0);
        expect(state.getRun(required(result.runId))).toMatchObject({
          status: "refused",
          cost_usd: 0,
          cost_complete: 1,
          completed: 0,
          successful: 0,
          failed: 0,
        });
      } finally {
        state.close();
      }
    });
  });

  test("prepare failure, pre-run abort, and mid-run abort retain coherent receipts", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const cases = [
        {
          provider: new FakeVcs(repo, base, head, new Error("x".repeat(2_000))),
          runner: new FakeRunner(),
          signal: undefined,
          status: "failed",
          exitCode: 1,
          completed: 0,
        },
        {
          provider: new FakeVcs(repo, base, head),
          runner: new FakeRunner(),
          signal: AbortSignal.abort(),
          status: "aborted",
          exitCode: 130,
          completed: 0,
        },
      ] as const;
      for (const item of cases) {
        const state = await StateDb.open(":memory:");
        try {
          const result = await askPr({
            number: 1,
            question: "q",
            repo,
            config: config(),
            state,
            runner: item.runner,
            provider: item.provider,
            ...(item.signal ? { signal: item.signal } : {}),
          });
          expect(result).toMatchObject({ status: item.status, exitCode: item.exitCode });
          expect(result.message?.length).toBeLessThanOrEqual(1_000);
          expect(state.getRun(required(result.runId))).toMatchObject({
            status: item.status,
            cost_usd: 0,
            cost_complete: 1,
            completed: item.completed,
          });
        } finally {
          state.close();
        }
      }

      const abort = new AbortController();
      const state = await StateDb.open(":memory:");
      const provider = new FakeVcs(repo, base, head);
      try {
        const result = await askPr({
          number: 1,
          question: "q",
          repo,
          config: config(),
          state,
          signal: abort.signal,
          provider,
          runner: new FakeRunner(
            new RunFailure("stopped", { usage, steps: 1, usageComplete: true }),
            async () => {
              expect(state.inFlightRuns()[0]?.pid).toBe(process.pid);
              abort.abort();
            },
          ),
        });
        expect(result).toMatchObject({ status: "aborted", exitCode: 130, usage, cost_usd: 0.000024 });
        expect(state.getRun(required(result.runId))).toMatchObject({
          status: "aborted",
          completed: 1,
          successful: 0,
          failed: 0,
          tokens_input: 10,
          cost_usd: 0.000024,
        });
        const worktree = provider.calls.find((call) => call.method === "checkoutWorktree")?.value as {
          destination: string;
        };
        expect(await Bun.file(worktree.destination).exists()).toBe(false);
      } finally {
        state.close();
      }
    });
  });

  test("runner failure without telemetry remains incomplete", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      const runner = new FakeRunner(new Error("runner started"));
      try {
        const result = await askPr({
          number: 1,
          question: "q",
          repo,
          config: config(),
          state,
          runner,
          provider: new FakeVcs(repo, base, head),
        });
        expect(runner.calls).toHaveLength(1);
        expect(result).toMatchObject({ status: "failed", cost_complete: false });
        expect(state.getRun(required(result.runId))).toMatchObject({
          status: "failed",
          completed: 1,
          cost_complete: 0,
        });
      } finally {
        state.close();
      }
    });
  });

  test("cleanup failure turns completed ask into failed receipt", async () => {
    await withFixture(async ({ repo, base, head }) => {
      const state = await StateDb.open(":memory:");
      try {
        const result = await askPr({
          number: 1,
          question: "q",
          repo,
          config: config(),
          state,
          provider: new FakeVcs(repo, base, head),
          runner: new FakeRunner({ ...answer(), billing: "subscription" }, async () =>
            rm(join(repo, ".git"), { recursive: true, force: true }),
          ),
        });
        expect(result).toMatchObject({ status: "failed", exitCode: 1 });
        expect(result.message).toContain("cleanup failed");
        expect(state.getRun(required(result.runId))).toMatchObject({
          status: "failed",
          completed: 1,
          successful: 0,
          failed: 1,
          tokens_input: 10,
          cost_usd: 0.000024,
          cost_components: { subscription: { cost_usd: 0.000024 } },
        });
        expect(state.dailyRunCost({ repo: "owner/repo" })).toBe(0);
      } finally {
        state.close();
      }
    });
  });
});
