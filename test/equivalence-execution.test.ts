import { expect, test } from "bun:test";
import { createEquivalenceExecution } from "../src/cli/finding-equivalence.ts";
import { ConfigSchema } from "../src/config.ts";
import { aggregateRunCosts, stageAttemptCost } from "../src/cost.ts";
import { effectiveReviewIgnore } from "../src/input/selection.ts";
import type { EquivalenceStageResult } from "../src/stages/equivalence.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";

type Options = Parameters<typeof createEquivalenceExecution>[0];
function fixture(extra = false) {
  const verified: Options["verified"] = {
    usage: { input: 10, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
    attempts: 1,
    tokens_est: 17,
    steps: 6,
    cached_input_tokens: 2,
    usageComplete: true,
    cost_reported: 0.1,
    task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
  };
  const checkpoints: Parameters<Options["checkpoint"]>[0][] = [];
  const events: unknown[] = [];
  const plans: unknown[] = [];
  const estimates: unknown[] = [];
  const messages: string[] = [];
  const state = {
    updateRunPlan(...args: Parameters<NonNullable<Options["state"]>["updateRunPlan"]>) {
      expect(this).toBe(state);
      plans.push(args);
    },
    estimatedReviewCost(args: Parameters<NonNullable<Options["state"]>["estimatedReviewCost"]>[0]) {
      expect(this).toBe(state);
      estimates.push(args);
      return 0.01;
    },
  };
  const sink = {
    emit(event: Parameters<NonNullable<Options["sink"]>["emit"]>[0]) {
      expect(this).toBe(sink);
      events.push(structuredClone(event));
      return true;
    },
  };
  const options: Options = {
    verified,
    taskCounts: { planned: 8, completed: 8, successful: 8, failed: 0 },
    base: {
      tokens_est: 100 + (extra ? 304 : 0),
      cached_input_tokens: 20 + (extra ? 28 : 0),
      attempts: 7 + (extra ? 6 : 0),
      steps: 10 + (extra ? 8 : 0),
      chargeable: 9 + (extra ? 6 : 0),
    },
    run: { id: "run", repoKey: "owner/repo", profile: "standard", chunks: 2, samples: 3 },
    models: { verifier: "test/model" },
    prices: { "test/model": { input: 1, output: 1, cached_input: 1 } },
    review: ConfigSchema.parse({}).review,
    state,
    sink,
    observed: () => ({
      ...aggregateRunCosts([], {}, {}, []),
      tokens_cache_read: (options.base.cached_input_tokens ?? 0) + (verified.cached_input_tokens ?? 0),
    }),
    checkpoint: (value) => checkpoints.push(structuredClone(value)),
    human: (message) => messages.push(message),
  };
  return { options, verified, checkpoints, events, plans, estimates, messages };
}

test("equivalence dollar admission excludes subscription planning and observed notional cost", async () => {
  const f = fixture();
  f.options.review.max_cost_usd = 0;
  f.options.runner = {
    name: "gateway",
    billingForModel: () => "subscription",
    check: async () => ({ ok: true, detail: "" }),
    run: async () => {
      throw new Error("not dispatched");
    },
  };
  f.options.observed = () => ({
    ...aggregateRunCosts([], {}, {}, []),
    cost_usd: 100,
    cost_complete: false,
    cost_components: { subscription: { cost_usd: 100, cost_complete: false } },
  });
  expect(await createEquivalenceExecution(f.options).execution.admit(1, [])).toBe(true);
  expect(f.estimates).toEqual([]);
  f.options.review.max_cost_usd = 1;
  f.options.observed = () => ({
    ...aggregateRunCosts([], {}, {}, []),
    cost_usd: 102,
    cost_complete: true,
    cost_components: {
      subscription: { cost_usd: 100, cost_complete: true },
      api: { cost_usd: 2, cost_complete: true },
    },
  });
  expect(await createEquivalenceExecution(f.options).execution.admit(1, [])).toBe(false);
  f.options.observed = () => ({
    ...aggregateRunCosts([], {}, {}, []),
    cost_usd: 100,
    cost_complete: false,
    cost_components: {
      subscription: { cost_usd: 100, cost_complete: false },
      api: { cost_usd: 0, cost_complete: false },
    },
  });
  expect(await createEquivalenceExecution(f.options).execution.admit(1, [])).toBe(false);
  f.options.runner.billingForModel = () => "api";
  f.options.observed = () => aggregateRunCosts([], {}, {}, []);
  expect(await createEquivalenceExecution(f.options).execution.admit(1, [])).toBe(true);
  expect(f.estimates).toHaveLength(1);
});
function batch(id: string): EquivalenceStageResult {
  return {
    judgments: new Map(),
    requests: [{ payload_digest: id, policy_digest: "policy", complete: true }],
    attempts: 1,
    tokens_est: 23,
    steps: 2,
    cached_input_tokens: 7,
    usage: { input: 11, cache_read: 7, cache_write: 3, output: 5, reasoning: 2, turns: 2 },
    usageComplete: true,
    cost_reported: 0.2,
    complete: true,
    task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
  };
}

test("characterized checkpoint, plan, admission, accounting and ordered events", () => {
  const f = fixture();
  const { execution } = createEquivalenceExecution(f.options);
  expect(f.checkpoints[0]).toMatchObject({
    attempts: 8,
    steps: 16,
    stats: { tokens_est: 117, cached_input_tokens: 22, planned: 8, completed: 8 },
  });
  execution.plan?.(2);
  execution.plan?.(2);
  expect(f.options.taskCounts.planned).toBe(10);
  expect(execution.admit(2, [])).toBe(true);
  const first = batch("first");
  execution.account(first);
  expect(f.checkpoints[1]).toMatchObject({
    attempts: 9,
    steps: 18,
    stats: { tokens_est: 140, cached_input_tokens: 29, completed: 9 },
  });
  expect(execution.admit(1, [first])).toBe(true);
  execution.account(batch("second"));
  expect(f.checkpoints).toHaveLength(3);
  expect(f.verified).toMatchObject({
    attempts: 3,
    tokens_est: 63,
    steps: 10,
    cached_input_tokens: 16,
    usageComplete: true,
  });
  expect(f.verified.usage).toEqual({
    input: 32,
    cache_read: 16,
    cache_write: 9,
    output: 14,
    reasoning: 9,
    turns: 10,
  });
  expect(f.verified.cost_reported).toBeCloseTo(0.5);
  expect(f.verified.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
  expect(f.events).toEqual([
    { type: "stage.started", stage: "equivalence" },
    {
      type: "task.completed",
      reviewer: "verifier",
      task_id: "equivalence:first",
      model: "test/model",
      chunk: 1,
      sample: 1,
      completed: 2,
      total: 3,
      duration_ms: 0,
      findings_n: 0,
      usage: first.usage,
      tokens_est: 23,
      cost_usd: 0.2,
      remaining_est_ms: 0,
    },
    { type: "stage.completed", stage: "equivalence", counts: { requests: 1, failed: 0 } },
    { type: "stage.started", stage: "equivalence" },
    {
      type: "task.completed",
      reviewer: "verifier",
      task_id: "equivalence:second",
      model: "test/model",
      chunk: 1,
      sample: 1,
      completed: 3,
      total: 3,
      duration_ms: 0,
      findings_n: 0,
      usage: first.usage,
      tokens_est: 23,
      cost_usd: 0.2,
      remaining_est_ms: 0,
    },
    { type: "stage.completed", stage: "equivalence", counts: { requests: 1, failed: 0 } },
  ]);
  expect(f.plans).toEqual(
    Array(4).fill([
      "run",
      { planned: 10, profile: "standard", chunks: 2, samples: 3, models: f.options.models },
    ]),
  );
  expect(f.estimates).toEqual(
    [2, 1].map((instances) => ({
      repo: "owner/repo",
      prices: f.options.prices,
      reviewers: [{ reviewer: "verifier", model: "test/model", instances }],
    })),
  );
  f.options.review.max_planned_runs = 10;
  expect(execution.admit(1, [first])).toBe(false);
  execution.plan?.(1);
  expect(f.options.taskCounts.planned).toBe(9);
  expect(f.checkpoints).toHaveLength(3);
  expect(f.messages).toEqual(["Duplicate checking incomplete: admission refused."]);
});

test("distinct attempt billing survives accounting, checkpoints and task pricing", () => {
  const f = fixture();
  f.options.observed = () =>
    aggregateRunCosts([], f.options.models, f.options.prices, [
      {
        name: "verifier",
        model: "test/model",
        usage: f.verified.usage,
        attempts: f.verified.attempts,
        usageComplete: f.verified.usageComplete,
        attempt_costs: f.verified.attempt_costs,
      },
    ]);
  const initial = stageAttemptCost({ usage: f.verified.usage, usageComplete: true, cost_reported: 0.1 });
  f.verified.attempt_costs = [initial];
  const first = batch("subscription");
  const second = batch("fallback");
  first.attempt_costs = [
    stageAttemptCost({
      usage: first.usage,
      usageComplete: true,
      billing: "subscription",
      endpoint: "owner",
      cost_reported: 0.07,
    }),
  ];
  second.attempt_costs = [
    stageAttemptCost({
      usage: second.usage,
      usageComplete: true,
      billing: "api",
      endpoint: "fallback",
      cost_reported: 0.37,
    }),
  ];
  // Neither the aggregate model price nor batch-level reported cost represents these routes.
  const { execution } = createEquivalenceExecution(f.options);
  execution.account(first);
  expect(f.checkpoints[1]?.stats.cost_usd).toBeCloseTo(0.100028, 10);
  execution.account(second);
  expect(f.verified.attempt_costs).toEqual([initial, ...first.attempt_costs, ...second.attempt_costs]);
  expect(f.checkpoints[2]?.stats.cost_usd).toBeCloseTo(0.470028, 10);
  expect(f.checkpoints[2]?.stats.cost_complete).toBe(true);
  expect(f.checkpoints[2]?.stats.stage_attempts).toEqual(
    [initial, ...first.attempt_costs, ...second.attempt_costs].map((attempt) => ({
      ...attempt,
      stage: "verifier",
      model: "test/model",
    })),
  );
  expect(f.events.filter((event) => (event as { type: string }).type === "task.completed")).toMatchObject([
    { task_id: "equivalence:subscription", cost_usd: 0.000028 },
    { task_id: "equivalence:fallback", cost_usd: 0.37 },
  ]);
  expect(f.checkpoints).toHaveLength(3);
});

test("PR baseline deltas affect checkpoint and live admission without replay", () => {
  const local = fixture();
  const pr = fixture(true);
  const a = createEquivalenceExecution(local.options);
  const b = createEquivalenceExecution(pr.options);
  const prCheckpoint = pr.checkpoints[0];
  const localCheckpoint = local.checkpoints[0];
  if (!prCheckpoint || !localCheckpoint) throw new Error("missing initial checkpoint");
  if (
    prCheckpoint.stats.cached_input_tokens === undefined ||
    localCheckpoint.stats.cached_input_tokens === undefined
  )
    throw new Error("missing complete cache evidence");
  expect(prCheckpoint.stats.tokens_est - localCheckpoint.stats.tokens_est).toBe(304);
  expect(prCheckpoint.stats.cached_input_tokens - localCheckpoint.stats.cached_input_tokens).toBe(28);
  expect(prCheckpoint.attempts - localCheckpoint.attempts).toBe(6);
  expect(prCheckpoint.steps - localCheckpoint.steps).toBe(8);
  local.options.review.max_planned_runs = pr.options.review.max_planned_runs = 12;
  expect(a.execution.admit(2, [])).toBe(true);
  expect(b.execution.admit(2, [])).toBe(false);
});

test("live observed PR costs and completeness gate each admission", () => {
  const f = fixture();
  let cost = 0.2;
  let complete = true;
  f.options.observed = () => ({
    ...aggregateRunCosts([], {}, {}, []),
    cost_usd: cost,
    cost_complete: complete,
  });
  f.options.review.max_cost_usd = 0.5;
  const { execution } = createEquivalenceExecution(f.options);
  expect(execution.admit(1, [])).toBe(true);
  cost = 0.51;
  expect(execution.admit(1, [])).toBe(false);
  cost = 0.2;
  complete = false;
  expect(execution.admit(1, [])).toBe(false);
  expect(f.verified.attempts).toBe(1);
});

test("absent receivers, zero cost, unknown partials and pending walkthrough", () => {
  const f = fixture();
  f.options.state = undefined;
  f.options.sink = undefined;
  f.options.review.max_cost_usd = 0;
  const { execution } = createEquivalenceExecution(f.options);
  expect(execution.admit(1, [])).toBe(false);
  f.options.review.max_cost_usd = undefined;
  expect(execution.admit(1, [])).toBe(true);
  const partial = batch("partial");
  partial.requests = [];
  partial.usageComplete = false;
  partial.cost_reported = undefined;
  execution.account(partial);
  expect(f.verified.cost_reported).toBeUndefined();
  expect(f.verified.usageComplete).toBe(false);
  expect(f.checkpoints).toHaveLength(2);
  expect(f.events).toEqual([]);
  const g = fixture();
  g.options.review.walkthrough = true;
  const adapter = createEquivalenceExecution(g.options);
  adapter.execution.admit(2, []);
  expect(g.estimates[0]).toMatchObject({ reviewers: [{ instances: 3 }] });
  expect(g.checkpoints[0]?.attempts).toBe(8);
  g.options.prices = {};
  const unknown = batch("unknown");
  unknown.cost_reported = undefined;
  const unpriced = createEquivalenceExecution(g.options);
  unpriced.execution.account(unknown);
  expect(g.events.at(-2)).toMatchObject({ type: "task.completed", cost_usd: null });
});

for (const reviewIgnore of [undefined, [], ["hidden/", "hidden/", " src\\cache/ ", "!bad", "../unsafe"]]) {
  test(`ignore policy remains exact ${JSON.stringify(reviewIgnore)}`, () => {
    const f = fixture();
    if (reviewIgnore) f.options.review.ignore = reviewIgnore;
    f.options.repoIgnore = ["repo/", "hidden/"];
    expect(createEquivalenceExecution(f.options).ignore).toEqual(
      normalizeToolPolicy({
        ignore: effectiveReviewIgnore({
          ...(reviewIgnore ? { reviewIgnore } : {}),
          repoIgnore: f.options.repoIgnore,
        }),
      }).ignore,
    );
  });
}
