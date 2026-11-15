import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRunsCommand } from "../src/cli/runs.ts";
import { type CostComponents, aggregateInstanceCosts } from "../src/cost.ts";
import { JsonEventSink, finalJson, toOutputStats } from "../src/output/protocol.ts";
import { StateDb } from "../src/state/db.ts";

const components: CostComponents = {
  subscription: { cost_usd: 1.25, cost_complete: true },
  api: { cost_usd: 0.5, cost_complete: false },
};
const start = {
  id: "mixed",
  repo: "owner/repo",
  mode: "branch" as const,
  cost_usd: 1.75,
  cost_complete: false,
  cost_components: components,
};

test("run components round-trip start, finish, abort, list, prefix and runs output", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun(start);
    expect(state.getRun("mixed")).toHaveProperty("cost_components", components);
    state.finishRun("mixed");
    expect(state.getRun("mixed")).toHaveProperty("cost_components", components);
    expect(state.listRuns()[0]).toHaveProperty("cost_components", components);
    expect(state.findRunsByPrefix("mix")[0]).toHaveProperty("cost_components", components);
    const update = { cost_components: { subscription: { cost_usd: 2, cost_complete: false } }, cost_usd: 2 };
    state.startRun({ ...start, id: "aborted" });
    state.abortRun("aborted", update);
    expect(state.getRun("aborted")).toHaveProperty("cost_components", update.cost_components);
    expect(state.dailyRunCost({ repo: "owner/repo" })).toBe(0.5);
    const text: string[] = [];
    await runRunsCommand({ state, stdout: (line) => text.push(line), stderr: () => {} });
    expect(text.join("\n")).toContain("subscription notional ≥ $2.00");
    state.finishRun("aborted", start);
    const json: string[] = [];
    await runRunsCommand({ state, json: true, stdout: (line) => json.push(line), stderr: () => {} });
    expect(JSON.parse(json[0] ?? "{}").runs[0].cost_components).toEqual(components);
    text.length = 0;
    await runRunsCommand({ state, stdout: (line) => text.push(line), stderr: () => {} });
    expect(text.join("\n")).toContain("subscription notional $1.25; API ≥ $0.50");
  } finally {
    state.close();
  }
});

test("component migration is idempotent and never reclassifies historical cost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cost-components-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "historical", repo: "owner/repo", mode: "branch", cost_usd: 3 });
    initial.close();
    const raw = new Database(path);
    if (
      raw
        .query("PRAGMA table_info(runs)")
        .all()
        .some((col) => (col as { name: string }).name === "cost_components_json")
    )
      raw.exec("ALTER TABLE runs DROP COLUMN cost_components_json");
    raw.close();
    for (let pass = 0; pass < 2; pass++) {
      const state = await StateDb.open(path);
      const check = new Database(path);
      expect(
        check
          .query("PRAGMA table_info(runs)")
          .all()
          .some((col) => (col as { name: string }).name === "cost_components_json"),
      ).toBe(true);
      check.close();
      expect(state.getRun("historical")?.cost_usd).toBe(3);
      expect(state.getRun("historical")).not.toHaveProperty("cost_components");
      state.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("strict component storage refuses unknown fields, nonfinite money and invalid completeness", async () => {
  const state = await StateDb.open(":memory:");
  try {
    for (const invalid of [
      { token: "secret" },
      { api: { cost_usd: -1, cost_complete: true } },
      { api: { cost_usd: Number.NaN, cost_complete: true } },
      { api: { cost_usd: 1, cost_complete: 1 } },
      { subscription: { cost_usd: 1, cost_complete: true, accountId: "secret" } },
      [],
      null,
      new Date(),
      new Map(),
    ]) {
      const input = { ...start, cost_components: invalid as CostComponents };
      expect(() => state.startRun(input)).toThrow("invalid cost components");
    }
    expect(state.listRuns()).toEqual([]);
    state.startRun(start);
    const invalid = { cost_components: { api: { cost_usd: Number.POSITIVE_INFINITY, cost_complete: true } } };
    expect(() => state.finishRun("mixed", invalid)).toThrow("invalid cost components");
    expect(state.getRun("mixed")?.status).toBe("running");
  } finally {
    state.close();
  }
});

test("terminal stats retain mixed components and reject secret-bearing extras", () => {
  const stats = { findings_n: 0, cost_usd: 1.75, cost_complete: false, cost_components: components };
  const projected = toOutputStats(stats);
  expect(projected).toHaveProperty("cost_components", components);
  const output = {
    schema_version: 1 as const,
    run: { id: "mixed", mode: "branch" as const, repo: "owner/repo" },
    profile: { name: "standard" as const, reason: "test" },
    plan: {
      chunks: 0,
      reviewers: [],
      samples: { correctness: 0, guidelines: 0, security: 0 },
      review_runs: 0,
    },
    skipped: {},
    exit_code: 1,
    findings: [],
    stats: projected,
    status: "partial" as const,
  };
  expect(finalJson(output).stats).toHaveProperty("cost_components", components);
  const invalid = {
    ...projected,
    cost_components: { subscription: { cost_usd: 1, cost_complete: true, token: "secret" } },
  };
  expect(() => finalJson({ ...output, stats: invalid })).toThrow("invalid cost components");
});

test("posted completion and terminal stream persistence retain components", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ ...start, mode: "pr", pr: 1 });
    state.recordSuccessfulPost({
      repo: "owner/repo",
      pr: 1,
      run_id: "mixed",
      head_sha: "a".repeat(40),
      summary_comment_id: "summary",
      findings: [],
      cost_usd: 1.75,
      cost_complete: false,
      cost_components: components,
    });
    expect(state.getRun("mixed")).toHaveProperty("cost_components", components);
    const lines: string[] = [];
    const sink = new JsonEventSink({
      runId: "mixed",
      write: (line) => lines.push(line),
      persist: (event) => state.appendOutputEvent(event),
    });
    sink.emit({
      type: "run.started",
      mode: "pr",
      repo: "owner/repo",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 0,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    sink.emit({ type: "run.completed", stats: toOutputStats({ cost_components: components }), exit_code: 0 });
    expect(JSON.parse(lines[1] ?? "{}").stats.cost_components).toEqual(components);
    expect(state.listOutputEvents("mixed")[1]).toHaveProperty("event.stats.cost_components", components);
  } finally {
    state.close();
  }
});

test("runs reports explicit API fallback without exposing native metadata", async () => {
  const state = await StateDb.open(":memory:");
  try {
    state.startRun(start);
    state.finishRun("mixed", {
      instances: [
        {
          reviewer: "correctness",
          chunk: 0,
          sample: 1,
          tokens_est: 0,
          billing: "api",
          endpoint: "paid",
          fallback_from: "codex",
        },
      ],
    });
    const lines: string[] = [];
    const result = await runRunsCommand({ state, stdout: (line) => lines.push(line), stderr: () => {} });
    expect(lines.join("\n")).toContain("Explicit fallback: codex → paid");
    expect(result.runs[0]).toHaveProperty("fallbacks", [{ from: "codex", endpoint: "paid" }]);
  } finally {
    state.close();
  }
});

test("posted stage-only fallback retains attempts and runs projections", async () => {
  const state = await StateDb.open(":memory:");
  const stage_attempts = [
    {
      stage: "verifier",
      model: "openai/gpt",
      usage: { input: 10, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
      usage_complete: true,
      billing: "api" as const,
      endpoint: "paid",
      fallback_from: "codex",
    },
  ];
  try {
    state.startRun({ id: "posted", repo: "owner/repo", mode: "pr", pr: 1 });
    state.recordSuccessfulPost({
      repo: "owner/repo",
      pr: 1,
      run_id: "posted",
      head_sha: "a".repeat(40),
      summary_comment_id: "summary",
      findings: [],
      stage_attempts,
    });
    expect(state.getRun("posted")).toHaveProperty("stage_attempts", stage_attempts);
    const text: string[] = [];
    await runRunsCommand({ state, stdout: (line) => text.push(line), stderr: () => {} });
    expect(text.join("\n")).toContain("Explicit fallback: codex → paid");
    const json: string[] = [];
    await runRunsCommand({ state, json: true, stdout: (line) => json.push(line), stderr: () => {} });
    expect(JSON.parse(json[0] ?? "{}").runs[0].fallbacks).toEqual([{ from: "codex", endpoint: "paid" }]);
  } finally {
    state.close();
  }
});

test("corrupt persisted components fail closed without echoing secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-cost-corrupt-"));
  const path = join(dir, "state.db");
  const state = await StateDb.open(path);
  try {
    state.startRun(start);
    const raw = new Database(path);
    raw.run("UPDATE runs SET cost_components_json = ?", [JSON.stringify({ token: "fake-secret" })]);
    raw.close();
    for (const read of [
      () => state.getRun("mixed"),
      () => state.listRuns(),
      () => state.findRunsByPrefix("mix"),
    ])
      expect(read).toThrow("invalid cost components");
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("notional and API components charge daily quota without inventing cached spend", async () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const totals = aggregateInstanceCosts(
    [
      {
        reviewer: "correctness",
        chunk: 0,
        sample: 1,
        tokens_est: 1,
        model: "model",
        billing: "subscription",
        usage,
        usage_complete: true,
      },
      {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        tokens_est: 1,
        model: "model",
        billing: "api",
        fallback_from: "codex",
        usage,
        usage_complete: true,
        cost_reported: 0.5,
      },
    ],
    {},
    { model: { input: 1.25, output: 2 } },
  );
  expect(totals.cost_usd).toBe(1.75);
  expect(totals.cost_components).toEqual({
    subscription: { cost_usd: 1.25, cost_complete: true },
    api: { cost_usd: 0.5, cost_complete: true },
  });
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ ...start, cost_components: totals.cost_components ?? {} });
    state.finishRun("mixed", { cost_usd: totals.cost_usd, cost_complete: totals.cost_complete });
    state.startRun({ id: "cached", repo: "owner/repo", mode: "branch" });
    state.finishRun("cached", { cost_usd: 0, cost_complete: true, cost_components: {}, chunks_reused: 1 });
    expect(state.dailyRunCost({ repo: "owner/repo" })).toBe(0.5);
  } finally {
    state.close();
  }
});
