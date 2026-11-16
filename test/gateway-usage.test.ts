import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/cli/doctor.ts";
import { runLocalReview } from "../src/cli/local.ts";
import { runRunsCommand } from "../src/cli/runs.ts";
import { ConfigSchema } from "../src/config.ts";
import { aggregateInstanceCosts, aggregateRunCosts, calculateCost, stageAttemptCost } from "../src/cost.ts";
import { renderProfile } from "../src/output/summary.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { type ChatCompletionResult, complete } from "../src/runner/openai-compatible.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import { RunFailure } from "../src/runner/runner.ts";
import { runGate } from "../src/stages/gate.ts";
import { prefixCacheMeasurement, runConfiguredReviews } from "../src/stages/review.ts";
import { StateDb } from "../src/state/db.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { ReviewerInstanceStats } from "../src/types.ts";
import { fakeServer } from "./runner-contract/fake-server.ts";

const totals = { prompt_tokens: 2493, completion_tokens: 5 };
const prices = { m: { input: 2, cached_input: 0.2, output: 12 } };

for (const repaired of [false, true]) {
  test(`explicit false cache evidence overrides a supplied count and complete details${repaired ? " after repair" : ""}`, async () => {
    let calls = 0;
    const result = await runConfiguredReviews(
      {
        cwd: ".",
        repo: "test/repo",
        mode: "branch",
        base_sha: "a",
        head_sha: "b",
        changed_files: ["a.ts"],
        hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
      },
      new Map(),
      {
        name: "fake",
        check: async () => ({ ok: true, detail: "fake" }),
        run: async () => {
          calls++;
          return {
            text:
              repaired && calls === 1
                ? "invalid"
                : "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
            tokens_est: 1,
            steps: 1,
            usage: { input: 100, cache_read: 10, cache_write: 0, output: 1, reasoning: 0, turns: 1 },
            usageComplete: true,
            usageDetailsComplete: true,
            cached_input_tokens: 10,
            cacheReadComplete: false,
          };
        },
      },
      [{ source: "correctness", model: "m", variant: "medium" }],
      undefined,
      { routing: { reviewTests: "full", correctnessTestsModel: "m" } },
    );
    expect(calls).toBe(repaired ? 2 : 1);
    expect(result.cacheReadComplete).toBe(false);
    expect(result).not.toHaveProperty("cached_input_tokens");
    expect(result.instances?.[0]?.cache_read_complete).toBe(false);
    expect(result.instances?.[0]).not.toHaveProperty("cached_input_tokens");
    expect(result.usage.cache_read).toBe(repaired ? 20 : 10);
    expect(aggregateInstanceCosts(result.instances ?? [], {}, prices).cache_detail_complete).toBe(false);
  });
}
test("HTTP 200 gateway usage with only measured totals normalizes without aliases", async () => {
  const server = fakeServer(() =>
    Response.json({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { ...totals, total_tokens: 2498 },
    }),
  );
  try {
    const response = await complete({ baseUrl: server.baseUrl }, { model: "m", messages: [] });
    expect(response.usage).toEqual({ ...totals, cached_tokens: undefined, reasoning_tokens: undefined });
    expect((await execute(response.usage)).usageComplete).toBe(true);
  } finally {
    server.stop();
  }
});
function runner(usage: ChatCompletionResult["usage"], content = "[]") {
  return new DirectRunner({
    endpoints: {
      gateway: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["m", "gateway"]],
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    request: async () => ({ content, finish_reason: "stop", ...(usage ? { usage } : {}) }),
  });
}
const execute = (usage: ChatCompletionResult["usage"]) =>
  runner(usage).run({ agent: "gate", model: "m", cwd: ".", prompt: "review" });

test("gateway totals are complete billable usage without fabricated detail measurements", async () => {
  const result = await execute(totals);
  expect(result.usageComplete).toBe(true);
  expect(result.usageDetailsComplete).toBe(false);
  expect(result.usage).toEqual({
    input: 2493,
    cache_read: 0,
    cache_write: 0,
    output: 5,
    reasoning: 0,
    turns: 1,
  });
  expect(result.cached_input_tokens).toBeUndefined();
  expect(result.usage.first_turn_cache_read).toBeUndefined();
  expect(calculateCost("m", result.usage, prices).cost_usd).toBeCloseTo((2493 * 2 + 5 * 12) / 1e6, 10);
  const detailed = await execute({ ...totals, cached_tokens: 2000, reasoning_tokens: 3 });
  expect(detailed.usageComplete).toBe(true);
  expect(detailed.usageDetailsComplete).toBe(true);
  expect(detailed.usage).toMatchObject({
    input: 493,
    cache_read: 2000,
    output: 2,
    reasoning: 3,
    first_turn_cache_read: 2000,
  });
  expect(calculateCost("m", result.usage, prices).cost_usd).toBeGreaterThan(
    calculateCost("m", detailed.usage, prices).cost_usd,
  );
});

test("missing totals and impossible or malformed supplied detail counts fail closed", async () => {
  for (const usage of [
    undefined,
    { prompt_tokens: 2493 },
    { completion_tokens: 5 },
    { ...totals, cached_tokens: 2494 },
    { ...totals, reasoning_tokens: 6 },
    { ...totals, cached_tokens: -1 },
    { ...totals, reasoning_tokens: 0.5 },
  ]) {
    const result = await execute(usage);
    expect(result.usageComplete).toBe(false);
    expect(result.usageDetailsComplete).toBe(false);
    expect(result.usage.input).toBeGreaterThanOrEqual(0);
    expect(result.usage.output).toBeGreaterThanOrEqual(0);
  }
});

test("cache pricing cannot exceed full input, including built-in defaults", () => {
  expect(() => ConfigSchema.parse({ prices: { m: { input: 1, cached_input: 2, output: 3 } } })).toThrow(
    "cached_input must not exceed input",
  );
  for (const price of Object.values(ConfigSchema.parse({}).prices))
    expect(price.cached_input ?? price.input * 0.1).toBeLessThanOrEqual(price.input);
  const configured: Record<string, { cached_input?: number }> = ConfigSchema.parse({
    prices: { m: { input: 1, cached_input: 1, output: 3 } },
  }).prices;
  expect(configured.m?.cached_input).toBe(1);
});

test("unchanged gate semantics accept valid totals and reject genuinely missing totals", async () => {
  for (const usage of [totals, { prompt_tokens: 2493 }]) {
    const result = await runGate({
      mode: "on",
      profile: "standard",
      repo: "owner/repo",
      cwd: ".",
      model: "m",
      files: [
        {
          path: "a.ts",
          blob_id: "a".repeat(40),
          diff_hash: "b".repeat(64),
          classification: "source",
          added: 1,
          removed: 0,
          hunk_headers: ["@@"],
          changed_lines: ["x"],
          total_changed_lines: 1,
          truncated: false,
          risk: [],
          rule_ids: [],
          security: false,
          open_finding: false,
          new_source: true,
        },
      ],
      runner: runner(usage, JSON.stringify([{ path: "a.ts", treatment: "light", reason: "local fix" }])),
      store: { lookupGateVerdict: () => null, upsertGateVerdict: () => {} },
      engineSignature: "engine",
    });
    expect(result.usageComplete).toBe(usage === totals);
    expect(result.verdicts[0]?.treatment).toBe(usage === totals ? "light" : "full");
  }
});

test("unknown details round-trip strictly and remain unavailable in output", async () => {
  const result = await execute(totals);
  const instance: ReviewerInstanceStats = {
    reviewer: "correctness",
    chunk: 1,
    sample: 1,
    tokens_est: result.tokens_est,
    model: "m",
    usage: result.usage,
    usage_complete: true,
    usage_detail_complete: false,
  };
  const state = await StateDb.open(":memory:");
  try {
    state.startRun({ id: "gateway", repo: "owner/repo", mode: "branch" });
    state.finishRun("gateway", {
      instances: [instance],
      tokens_input: 2493,
      cost_usd: 0.005046,
      cost_complete: true,
    });
    expect(state.getRun("gateway")?.instances[0]?.usage_detail_complete).toBe(false);
    expect(() =>
      state.finishRun("gateway", { instances: [{ ...instance, usage_detail_complete: "false" } as never] }),
    ).toThrow("invalid reviewer instance");
    const output: string[] = [];
    const runs = await runRunsCommand({ state, stdout: (line) => output.push(line), stderr: () => {} });
    expect(runs.runs[0]?.tokens_cache_read).toBeNull();
    expect(output.join("\n")).toContain("unavailable");
    const profile = { name: "standard", reason: "test" } as Parameters<typeof renderProfile>[0]["profile"];
    const rendered = renderProfile({
      profile,
      instances: [instance],
      prices,
      models: { correctness: "m" },
    }).join("\n");
    expect(rendered).toContain("Cache hit rate: unavailable");
    expect(rendered).toContain("conservatively");
    expect(prefixCacheMeasurement([instance])).toEqual({ hits: 0, measured: 0 });
    const known = {
      ...instance,
      sample: 2,
      usage_detail_complete: true,
      usage: { ...result.usage, input: 10, cache_read: 90 },
    };
    const mixed = renderProfile({ profile, instances: [instance, known], prices }).join("\n");
    expect(mixed).toContain("Cache hit rate: 90.0% (known breakdowns only)");
    const costs = aggregateInstanceCosts([instance], {}, prices);
    expect(costs.cost_complete).toBe(true);
    const stage = stageAttemptCost(result);
    expect(stage.usage_detail_complete).toBe(false);
    const aggregated = aggregateRunCosts([], {}, prices, [
      {
        name: "gate",
        model: "m",
        usage: result.usage,
        attempts: 1,
        usageComplete: true,
        attempt_costs: [stage],
      },
    ]);
    expect(aggregated.usage_detail_complete).toBe(false);
  } finally {
    state.close();
  }
});

test("minimal local review persists totals-only gateway accounting without partial status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-gateway-"));
  const state = await StateDb.open(":memory:");
  const events: string[] = [];
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
    const error = await new Response(proc.stderr).text();
    if (await proc.exited) throw new Error(error);
  };
  try {
    await git("init", "-b", "main");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.com");
    await writeFile(join(dir, "a.ts"), "export const x = 1;\n");
    await git("add", ".");
    await git("commit", "-m", "base");
    await writeFile(join(dir, "a.ts"), "export const x = 2;\n");
    await git("commit", "-am", "change");
    const result = await runLocalReview({
      mode: "branch",
      ref: "HEAD~1",
      repo: dir,
      runId: "gateway-local",
      state,
      outputFormat: "stream-json",
      stdout: (line) => events.push(line),
      config: ConfigSchema.parse({
        hindsight: { enabled: false },
        models: {
          correctness: "m",
          correctness_tests: "m",
          verifier: "m",
          guidelines: "m",
          security: "m",
          classifier: "m",
        },
        review: { profile: "triage", gate: "off" },
        prices,
      }),
      runner: runner(
        totals,
        "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
      ),
    });
    expect(result.exitCode).toBe(0);
    expect(state.getRun("gateway-local")?.status).toBe("completed");
    expect(state.getRun("gateway-local")?.instances[0]).toMatchObject({
      usage_complete: true,
      usage_detail_complete: false,
    });
    expect(
      state.getRun("gateway-local")?.instances[0]?.provenance?.attempts?.[0]?.usage_detail_complete,
    ).toBe(false);
    expect(await readFile(result.reportPath, "utf8")).toContain("unavailable");
    const task = events
      .map((line) => JSON.parse(line))
      .find((event) => event.type === "task.completed" && event.reviewer === "correctness");
    expect(task).toMatchObject({ usage_detail_complete: false });
    expect(task.cached_input_tokens).toBeUndefined();
    expect(
      state
        .listOutputEvents("gateway-local")
        .find(({ event }) => event.type === "task.completed" && event.reviewer === "correctness")?.event,
    ).toHaveProperty("usage_detail_complete", false);
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("doctor probe marks unknown cache and reasoning unavailable", async () => {
  const state = await StateDb.open(":memory:");
  const text =
    "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]";
  try {
    const result = await runDoctor({
      modelProbe: "openai/test",
      loadConfig: async () => ConfigSchema.parse({ prices }),
      probeRunner: () => {
        const direct = runner(totals, text);
        return {
          name: direct.name,
          check: () => direct.check(),
          run: (options) => direct.run({ ...options, model: "m" }),
        };
      },
      runnerCheck: async () => ({ ok: true, detail: "mock" }),
      gh: async () => ({ ok: true, detail: "mock" }),
      state,
    });
    const detail = result.checks.find((check) => check.name === "model-probe")?.detail;
    expect(detail).toContain("cache_read:unavailable");
    expect(detail).toContain("reasoning:unavailable");
    expect(detail).not.toContain("cache_read:0");
  } finally {
    state.close();
  }
});

test("multi-turn usage keeps details incomplete and omits unknown first-turn cache", async () => {
  let calls = 0;
  const registry = loadAgentRegistry();
  const direct = new DirectRunner({
    endpoints: {
      gateway: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["m", "gateway"]],
    registry,
    policy: normalizeToolPolicy({ ignore: [] }),
    request: async () =>
      ++calls === 1
        ? {
            content: null,
            finish_reason: "tool_calls",
            usage: totals,
            tool_calls: [{ id: "x", function: { name: "unknown", arguments: "{}" } }],
          }
        : {
            content: "[]",
            finish_reason: "stop",
            usage: { ...totals, cached_tokens: 10, reasoning_tokens: 1 },
          },
  });
  const result = await direct.run({ agent: "gate", model: "m", cwd: ".", prompt: "review" });
  expect(result.usageComplete).toBe(true);
  expect(result.usageDetailsComplete).toBe(false);
  expect(result.usage.first_turn_cache_read).toBeUndefined();
  expect(result.usage.cache_read).toBe(10);
  expect(result.usage.input + result.usage.cache_read).toBe(4986);
});

for (const cached of [0, 2000]) {
  test(`nested cache ${cached} stays known without reasoning and diagnostics reveal only allowlisted paths`, async () => {
    const server = fakeServer(() =>
      Response.json({
        choices: [{ message: { content: "[]" }, finish_reason: "stop" }],
        usage: {
          ...totals,
          total_tokens: 2498,
          cached_tokens: 999,
          prompt_tokens_details: { cached_tokens: cached, private_name: "private_value" },
          extra_field: "secret_value",
        },
      }),
    );
    try {
      const response = await complete({ baseUrl: server.baseUrl }, {});
      expect(response.usage_fields).toEqual([
        "cached_tokens",
        "completion_tokens",
        "prompt_tokens",
        "prompt_tokens_details.cached_tokens",
        "total_tokens",
      ]);
      expect(response.usage_fields_other).toBe(2);
      expect(JSON.stringify(response)).not.toContain("private_");
      expect(JSON.stringify(response)).not.toContain("secret_value");
      const result = await execute(response.usage);
      expect(result.cacheReadComplete).toBe(true);
      expect(result.usageDetailsComplete).toBe(false);
      expect(result.cached_input_tokens).toBe(cached);
      expect(result.usage.first_turn_cache_read).toBe(cached);
      const instance: ReviewerInstanceStats = {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        tokens_est: result.tokens_est,
        model: "m",
        usage: result.usage,
        usage_complete: true,
        usage_detail_complete: false,
        cached_input_tokens: cached,
      };
      const accounting = aggregateInstanceCosts([instance], {}, prices);
      expect(accounting.cache_detail_complete).not.toBe(false);
      expect(accounting.usage_detail_complete).toBe(false);
      const rendered = renderProfile({
        profile: { name: "standard", reason: "test" } as never,
        instances: [instance],
        prices,
      }).join("\n");
      expect(rendered).not.toContain("known breakdowns only");
      expect(rendered).toContain(`| ${2493 - cached} | ${cached} |`);
      expect(rendered).toContain("Reasoning token breakdown unavailable");
      expect(accounting.cost_usd).toBeCloseTo(((2493 - cached) * 2 + cached * 0.2 + 5 * 12) / 1e6, 10);
    } finally {
      server.stop();
    }
  });
}

test("reasoning-only usage does not fabricate cache evidence", async () => {
  const result = await execute({ ...totals, reasoning_tokens: 3 });
  expect(result.cacheReadComplete).toBe(false);
  expect(result.cached_input_tokens).toBeUndefined();
});

test("repair attempts require cache evidence from every executed attempt", async () => {
  for (const failed of [false, true]) {
    let calls = 0;
    const first = await execute({ ...totals, cached_tokens: 0 });
    const unknown = await execute(totals);
    const output = await runConfiguredReviews(
      {
        cwd: ".",
        repo: "test/repo",
        mode: "branch",
        base_sha: "a",
        head_sha: "b",
        changed_files: ["a.ts"],
        hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
      },
      new Map(),
      {
        name: "fake",
        check: async () => ({ ok: true, detail: "fake" }),
        run: async () => {
          if (++calls === 1) return { ...first, text: "invalid" };
          if (failed) throw new RunFailure("failed", unknown);
          return { ...unknown, text: "[]" };
        },
      },
      [{ source: "correctness", model: "m", variant: "medium" }],
      undefined,
      { routing: { reviewTests: "full", correctnessTestsModel: "m" } },
    );
    expect(calls).toBe(2);
    expect(output.cacheReadComplete).toBe(false);
    expect(output.cached_input_tokens).toBeUndefined();
    expect(output.usage.input).toBe(4986);
  }
});

test("doctor unions allowlisted fields across turns while keeping cache independent of reasoning", async () => {
  let calls = 0;
  const server = fakeServer(() => {
    const first = ++calls === 1;
    return Response.json({
      choices: [
        {
          message: first
            ? {
                content: null,
                tool_calls: [{ id: "x", type: "function", function: { name: "unknown", arguments: "{}" } }],
              }
            : {
                content:
                  "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
              },
          finish_reason: first ? "tool_calls" : "stop",
        },
      ],
      usage: {
        ...totals,
        prompt_tokens_details: { cached_tokens: 0 },
        ...(first ? { total_tokens: 2498 } : { cache_creation_input_tokens: 0 }),
        hidden_field: { nested_name: "hidden_value" },
      },
    });
  });
  const state = await StateDb.open(":memory:");
  try {
    const direct = new DirectRunner({
      endpoints: {
        gateway: {
          transport: "openai-compatible",
          base_url: server.baseUrl,
          request_timeout_ms: 1000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      models: [["m", "gateway"]],
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
    });
    const report = await runDoctor({
      modelProbe: "openai/test",
      loadConfig: async () => ConfigSchema.parse({ prices }),
      probeRunner: () => ({
        name: direct.name,
        check: () => direct.check(),
        run: (options) => direct.run({ ...options, model: "m" }),
      }),
      runnerCheck: async () => ({ ok: true, detail: "mock" }),
      gh: async () => ({ ok: true, detail: "mock" }),
      state,
    });
    const detail = report.checks.find((check) => check.name === "model-probe")?.detail ?? "";
    expect(calls).toBe(2);
    expect(detail).toContain("cache_read:0");
    expect(detail).toContain("reasoning:unavailable");
    expect(detail).toContain(
      "usage_fields=cache_creation_input_tokens,completion_tokens,prompt_tokens,prompt_tokens_details.cached_tokens,total_tokens; other=2",
    );
    expect(detail).not.toContain("hidden_");
    expect(detail).not.toContain("nested_name");
  } finally {
    state.close();
    server.stop();
  }
});

test("known reasoning with unknown cache does not claim reasoning is unavailable", async () => {
  const result = await execute({ ...totals, reasoning_tokens: 3 });
  const rendered = renderProfile({
    profile: { name: "standard", reason: "test" } as never,
    instances: [
      {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        tokens_est: result.tokens_est,
        model: "m",
        usage: result.usage,
        usage_complete: true,
        usage_detail_complete: false,
      },
    ],
    prices,
  }).join("\n");
  expect(rendered).toContain("Cache hit rate: unavailable");
  expect(rendered).toContain(
    "Optional token breakdowns unavailable; configured-price costs conservatively charge unknown cache at full input rate, not exact invoices.",
  );
  expect(rendered).not.toContain("Reasoning token breakdown unavailable");
});

test("stage-only combined detail telemetry conservatively omits independent known cache", async () => {
  const result = await execute({ ...totals, cached_tokens: 0 });
  expect(result.cacheReadComplete).toBe(true);
  expect(result.usageDetailsComplete).toBe(false);
  const attempt = stageAttemptCost(result);
  expect(attempt).not.toHaveProperty("cacheReadComplete");
  expect(attempt).not.toHaveProperty("cached_input_tokens");
  const accounting = aggregateRunCosts([], {}, prices, [
    {
      name: "gate",
      model: "m",
      usage: result.usage,
      attempts: 1,
      usageComplete: true,
      attempt_costs: [attempt],
    },
  ]);
  expect(accounting.cache_detail_complete).toBe(false);
  expect(accounting.reviewers.get("gate")?.cache_detail_complete).toBe(false);
  expect(accounting.measured_cache_input).toBe(0);
  expect(accounting.measured_cache_read).toBe(0);
  const rendered = renderProfile({
    profile: { name: "standard", reason: "test" } as never,
    accounting,
  }).join("\n");
  expect(rendered).toContain("Cache hit rate: unavailable");
  expect(rendered).not.toContain("Reasoning token breakdown unavailable");
  expect(accounting.cost_complete).toBe(true);
  expect(accounting.cost_usd).toBeCloseTo(calculateCost("m", result.usage, prices).cost_usd, 10);
});

for (const failure of ["malformed", "429-retry", "429-terminal"] as const) {
  test(`continuation ${failure} preserves measured usage and truthful cache completeness`, async () => {
    let calls = 0;
    const server = fakeServer(() => {
      calls++;
      if (calls === 2) {
        if (failure === "malformed") return new Response("not json");
        return new Response("rate limited", { status: 429 });
      }
      const first = calls === 1;
      return Response.json({
        choices: [
          {
            message: first
              ? {
                  content: null,
                  tool_calls: [{ id: "x", type: "function", function: { name: "unknown", arguments: "{}" } }],
                }
              : { content: "[]" },
            finish_reason: first ? "tool_calls" : "stop",
          },
        ],
        usage: {
          ...totals,
          prompt_tokens_details: { cached_tokens: 10 },
          completion_tokens_details: { reasoning_tokens: 0 },
        },
        cost_reported: 0.1,
      });
    });
    try {
      const direct = new DirectRunner({
        endpoints: {
          gateway: {
            transport: "openai-compatible",
            base_url: server.baseUrl,
            request_timeout_ms: 1000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
        models: [["m", "gateway"]],
        registry: loadAgentRegistry(),
        policy: normalizeToolPolicy({ ignore: [] }),
        random: () => 0,
      });
      const options = {
        agent: "gate",
        model: "m",
        cwd: ".",
        prompt: "review",
        transportRetries: failure === "429-retry",
      };
      if (failure === "429-retry") {
        const result = await direct.run(options);
        expect(calls).toBe(3);
        expect(result.cacheReadComplete).toBe(true);
        expect(result.usageDetailsComplete).toBe(true);
        expect(result.cached_input_tokens).toBe(20);
        expect(result.usageComplete).toBe(true);
        expect(result.cost_reported).toBeCloseTo(0.2, 10);
        expect(result.usage.input).toBe(4966);
      } else {
        let caught: unknown;
        try {
          await direct.run(options);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(RunFailure);
        const partial = (caught as RunFailure).partial;
        expect(calls).toBe(2);
        expect(partial.cacheReadComplete).toBe(failure === "429-terminal");
        expect(partial.usageDetailsComplete).toBe(failure === "429-terminal");
        expect(partial.cached_input_tokens).toBe(failure === "429-terminal" ? 10 : undefined);
        expect(partial.usage).toMatchObject({ input: 2483, cache_read: 10, output: 5, turns: 1 });
        expect(partial.cost_reported).toBeCloseTo(0.1, 10);
        expect(calculateCost("m", partial.usage, prices).cost_usd).toBeCloseTo(
          (2483 * 2 + 10 * 0.2 + 5 * 12) / 1e6,
          10,
        );
      }
    } finally {
      server.stop();
    }
  });
}

test("undispatched continuation failure does not invalidate measured cache evidence", async () => {
  let calls = 0;
  const direct = new DirectRunner({
    endpoints: {
      gateway: {
        transport: "openai-compatible",
        base_url: "http://127.0.0.1:1",
        request_timeout_ms: 1000,
        prompt_cache_key: false,
        reasoning_effort: false,
        provider_routing: false,
      },
    },
    models: [["m", "gateway"]],
    registry: loadAgentRegistry(),
    policy: normalizeToolPolicy({ ignore: [] }),
    request: async (_endpoint, _body, _signal, onDispatch) => {
      if (++calls === 2) throw new Error("pre-dispatch refusal");
      onDispatch?.();
      return {
        content: null,
        finish_reason: "tool_calls",
        tool_calls: [{ id: "x", function: { name: "unknown", arguments: "{}" } }],
        usage: { ...totals, cached_tokens: 10, reasoning_tokens: 0 },
        cost_reported: 0.1,
      };
    },
  });
  let caught: unknown;
  try {
    await direct.run({ agent: "gate", model: "m", cwd: ".", prompt: "review" });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RunFailure);
  const partial = (caught as RunFailure).partial;
  expect(partial.cacheReadComplete).toBe(true);
  expect(partial.usageDetailsComplete).toBe(true);
  expect(partial.cached_input_tokens).toBe(10);
  expect(partial.cost_reported).toBeCloseTo(0.1, 10);
  expect(partial.usage).toMatchObject({ input: 2483, cache_read: 10, output: 5, turns: 1 });
});

for (const malformed of [false, true]) {
  test(`persisted cache remains ${malformed ? "unknown after malformed continuation" : "known without reasoning"}`, async () => {
    let calls = 0;
    const server = fakeServer(() => {
      if (++calls === 2) return new Response("not json");
      return Response.json({
        choices: [
          {
            message: malformed
              ? {
                  content: null,
                  tool_calls: [{ id: "x", type: "function", function: { name: "unknown", arguments: "{}" } }],
                }
              : {
                  content:
                    "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n[]",
                },
            finish_reason: malformed ? "tool_calls" : "stop",
          },
        ],
        usage: {
          ...totals,
          prompt_tokens_details: { cached_tokens: 10 },
          ...(malformed ? { completion_tokens_details: { reasoning_tokens: 1 } } : {}),
        },
      });
    });
    const state = await StateDb.open(":memory:");
    try {
      const direct = new DirectRunner({
        endpoints: {
          gateway: {
            transport: "openai-compatible",
            base_url: server.baseUrl,
            request_timeout_ms: 1000,
            prompt_cache_key: false,
            reasoning_effort: false,
            provider_routing: false,
          },
        },
        models: [["m", "gateway"]],
        registry: loadAgentRegistry(),
        policy: normalizeToolPolicy({ ignore: [] }),
      });
      const result = await runConfiguredReviews(
        {
          cwd: ".",
          repo: "owner/repo",
          mode: "branch",
          base_sha: "a",
          head_sha: "b",
          changed_files: ["a.ts"],
          hunks: [{ file: "a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
        },
        new Map(),
        direct,
        [{ source: "correctness", model: "m", variant: "medium" }],
        undefined,
        { routing: { reviewTests: "full", correctnessTestsModel: "m" } },
      );
      const instances = result.instances ?? [];
      expect(instances).toHaveLength(1);
      expect(instances[0]?.usage_detail_complete).toBe(false);
      expect(instances[0]?.cached_input_tokens).toBe(malformed ? undefined : 10);
      expect(instances[0]?.cache_read_complete).toBe(!malformed);
      state.startRun({ id: "persisted-cache", repo: "owner/repo", mode: "branch" });
      state.finishRun("persisted-cache", { instances, tokens_input: 2483, tokens_cache_read: 10 });
      const persisted = state.getRun("persisted-cache")?.instances ?? [];
      const costs = aggregateInstanceCosts(persisted, {}, prices);
      expect(costs.cache_detail_complete === false).toBe(malformed);
      expect(costs.tokens_cache_read).toBe(10);
      expect(costs.cost_usd).toBeCloseTo((2483 * 2 + 10 * 0.2 + 5 * 12) / 1e6, 10);
      const runs = await runRunsCommand({ state, stderr: () => {} });
      expect(runs.runs[0]?.tokens_input).toBe(malformed ? null : 2483);
      expect(runs.runs[0]?.tokens_cache_read).toBe(malformed ? null : 10);
    } finally {
      state.close();
      server.stop();
    }
  });
}
