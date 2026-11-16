import { expect, test } from "bun:test";
import {
  aggregateInstanceCosts,
  aggregateRunCosts,
  calculateCost,
  realSpendCost,
  reportedCostAccumulator,
} from "../src/cost.ts";

for (const cacheReadComplete of [undefined, false, true] as const) {
  for (const usageDetailsComplete of [undefined, false, true] as const) {
    for (const cached of [0, 10]) {
      test(`instance cache evidence ${cacheReadComplete}/${usageDetailsComplete}/${cached} preserves measured usage and pricing`, () => {
        const usage = { input: 100, cache_read: cached, cache_write: 0, output: 5, reasoning: 0, turns: 1 };
        const totals = aggregateInstanceCosts(
          [
            {
              reviewer: "correctness",
              chunk: 1,
              sample: 1,
              tokens_est: 105,
              usage,
              usage_complete: true,
              cached_input_tokens: cached,
              ...(cacheReadComplete === undefined ? {} : { cache_read_complete: cacheReadComplete }),
              ...(usageDetailsComplete === undefined ? {} : { usage_detail_complete: usageDetailsComplete }),
            },
          ],
          { correctness: "m" },
          { m: { input: 2, cached_input: 0.2, output: 12 } },
        );
        expect(totals.cache_detail_complete === false).toBe(cacheReadComplete === false);
        expect(totals.reviewers.get("correctness")?.cache_detail_complete === false).toBe(
          cacheReadComplete === false,
        );
        expect(totals.tokens_cache_read).toBe(cached);
        expect(totals.cost_usd).toBeCloseTo((100 * 2 + cached * 0.2 + 5 * 12) / 1e6, 10);
        expect(totals.cost_complete).toBe(true);
        expect(totals.measured_cache_read).toBe(cacheReadComplete === false ? undefined : cached);
      });
    }
  }
}
test("calculateCost applies defaults and explicit cache prices", () => {
  const million = {
    input: 1_000_000,
    cache_read: 1_000_000,
    cache_write: 1_000_000,
    output: 1_000_000,
    reasoning: 1_000_000,
  };
  expect(calculateCost("priced", million, { priced: { input: 2, output: 10 } })).toEqual({
    cost_usd: 24.2,
    priced: true,
  });
  expect(
    calculateCost("priced", million, { priced: { input: 2, cached_input: 0.5, cache_write: 3, output: 10 } }),
  ).toEqual({ cost_usd: 25.5, priced: true });
  expect(
    calculateCost("missing", { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5 }, {}),
  ).toEqual({ cost_usd: 0, priced: false });
});

test("aggregateInstanceCosts marks any unpriced model incomplete", () => {
  const instance = (reviewer: "correctness" | "guidelines", usage: Record<string, number>) =>
    ({ reviewer, chunk: 1, sample: 1, tokens_est: 0, usage }) as never;
  const totals = aggregateInstanceCosts(
    [
      instance("correctness", { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 1 }),
      instance("guidelines", { input: 6, cache_read: 7, cache_write: 8, output: 9, reasoning: 10, turns: 1 }),
    ],
    { correctness: "priced", guidelines: "missing" },
    { priced: { input: 1_000_000, output: 1_000_000 } },
  );
  expect(totals).toMatchObject({
    tokens_input: 7,
    tokens_cache_read: 9,
    tokens_cache_write: 11,
    tokens_output: 13,
    tokens_reasoning: 15,
    cost_complete: false,
    unpriced_models: ["missing"],
  });
  expect(
    aggregateInstanceCosts(
      [
        instance("correctness", {
          input: 0,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          reasoning: 0,
          turns: 0,
        }),
      ],
      { correctness: "priced" },
      { priced: { input: 1, output: 1 } },
    ).cost_complete,
  ).toBe(true);
});

test("aggregateRunCosts includes verifier and fix-check usage", () => {
  const totals = aggregateRunCosts([], {}, { priced: { input: 1_000_000, output: 1_000_000 } }, [
    {
      name: "verifier",
      model: "priced",
      usage: { input: 2, cache_read: 0, cache_write: 0, output: 3, reasoning: 0, turns: 1 },
      attempts: 1,
      usageComplete: true,
    },
    {
      name: "fix-check",
      model: "missing",
      usage: { input: 5, cache_read: 0, cache_write: 0, output: 7, reasoning: 0, turns: 1 },
      attempts: 1,
      usageComplete: true,
    },
  ]);
  expect(totals).toMatchObject({
    tokens_input: 7,
    tokens_output: 10,
    cost_complete: false,
    unpriced_models: ["missing"],
  });
  expect([...totals.reviewers.keys()]).toEqual(["verifier", "fix-check"]);
});

test("aggregateRunCosts treats incomplete measured usage as incomplete pricing", () => {
  const stage = (usageComplete: boolean) => ({
    name: "verifier",
    model: "priced",
    usage: { input: 2, cache_read: 0, cache_write: 0, output: 3, reasoning: 0, turns: 1 },
    attempts: 2,
    usageComplete,
  });
  const prices = { priced: { input: 1_000_000, output: 1_000_000 } };
  expect(aggregateRunCosts([], {}, prices, [stage(false)]).cost_complete).toBe(false);
  expect(aggregateRunCosts([], {}, prices, [stage(true)]).cost_complete).toBe(true);
});

test("aggregateInstanceCosts prefers valid complete provider-reported cost", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const instance = (cost_reported?: number, usage_complete = true) =>
    ({
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      tokens_est: 0,
      usage,
      usage_complete,
      ...(cost_reported === undefined ? {} : { cost_reported }),
    }) as never;
  const prices = { priced: { input: 10, output: 10 } };
  expect(aggregateInstanceCosts([instance(0.25)], { correctness: "priced" }, prices)).toMatchObject({
    cost_usd: 0.25,
    cost_complete: true,
    unpriced_models: [],
  });
  expect(aggregateInstanceCosts([instance()], { correctness: "priced" }, prices).cost_usd).toBe(10);
  expect(aggregateInstanceCosts([instance(-1)], { correctness: "priced" }, prices).cost_usd).toBe(10);
  expect(aggregateInstanceCosts([instance(Number.NaN)], { correctness: "priced" }, prices).cost_usd).toBe(10);
  expect(aggregateInstanceCosts([instance(0.25, false)], { correctness: "priced" }, prices)).toMatchObject({
    cost_usd: 10,
    cost_complete: false,
  });
});

test("aggregateRunCosts prefers complete reported stage costs", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const totals = aggregateRunCosts([], {}, { priced: { input: 10, output: 10 } }, [
    { name: "verifier", model: "priced", usage, attempts: 1, usageComplete: true, costReported: 0.25 },
    { name: "gate", model: "unpriced", usage, attempts: 1, usageComplete: true, costReported: 0.5 },
  ]);
  expect(totals).toMatchObject({ cost_usd: 0.75, cost_complete: true, unpriced_models: [] });
  expect(totals.reviewers.get("verifier")).toMatchObject({ cost_usd: 0.25, cost_complete: true });
  expect(totals.reviewers.get("gate")).toMatchObject({ cost_usd: 0.5, cost_complete: true });
});

test("aggregateRunCosts falls back when reported stage cost is incomplete or invalid", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const stage = (costReported?: number, usageComplete = true) => ({
    name: "verifier",
    model: "priced",
    usage,
    attempts: 1,
    usageComplete,
    ...(costReported === undefined ? {} : { costReported }),
  });
  const prices = { priced: { input: 10, output: 10 } };
  expect(aggregateRunCosts([], {}, prices, [stage(0.25, false)])).toMatchObject({
    cost_usd: 10,
    cost_complete: false,
  });
  expect(aggregateRunCosts([], {}, prices, [stage()])).toMatchObject({ cost_usd: 10, cost_complete: true });
  expect(aggregateRunCosts([], {}, prices, [stage(Number.NaN)])).toMatchObject({
    cost_usd: 10,
    cost_complete: true,
  });
  expect(aggregateRunCosts([], {}, prices, [stage(-1)])).toMatchObject({ cost_usd: 10, cost_complete: true });
});

test("aggregateRunCosts preserves OpenCode-shaped stage accounting", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const totals = aggregateRunCosts([], {}, { priced: { input: 10, output: 10 } }, [
    { name: "verifier", model: "priced", usage, attempts: 2, usageComplete: true },
  ]);
  expect(totals).toMatchObject({ cost_usd: 10, cost_complete: true, unpriced_models: [] });
  expect(totals.reviewers.get("verifier")).toMatchObject({ cost_usd: 10, runs: 2 });
});

test("reportedCostAccumulator requires every actual call to report a valid cost", () => {
  const complete = reportedCostAccumulator();
  complete.add(0);
  complete.add(0.25);
  expect(complete.cost_reported).toBe(0.25);

  const missing = reportedCostAccumulator();
  missing.add(0.25);
  missing.add(undefined);
  expect(missing.cost_reported).toBeUndefined();

  const invalid = reportedCostAccumulator();
  invalid.add(Number.NaN);
  expect(invalid.cost_reported).toBeUndefined();

  expect(reportedCostAccumulator().cost_reported).toBeUndefined();
});

test("subscription notional prices ignore SDK money and preserve API components", () => {
  const usage = {
    input: 1_000_000,
    cache_read: 0,
    cache_write: 0,
    output: 500_000,
    reasoning: 500_000,
    turns: 1,
  };
  const instance = (billing: "api" | "subscription", cost_reported: number) => ({
    reviewer: "correctness" as const,
    chunk: 1,
    sample: 1,
    tokens_est: 0,
    model: "priced",
    usage,
    usage_complete: true,
    billing,
    cost_reported,
  });
  const totals = aggregateInstanceCosts(
    [instance("subscription", 999), instance("api", 3)],
    {},
    { priced: { input: 2, output: 4 } },
  );
  expect(totals).toMatchObject({
    cost_usd: 9,
    cost_complete: true,
    cost_components: {
      subscription: { cost_usd: 6, cost_complete: true },
      api: { cost_usd: 3, cost_complete: true },
    },
  });
  expect(aggregateInstanceCosts([instance("subscription", 999)], {}, {})).toMatchObject({
    cost_usd: 0,
    cost_complete: false,
    cost_components: { subscription: { cost_usd: 0, cost_complete: false } },
  });
});

test("incomplete instance taints every touched component despite complete route attempts", () => {
  const usage = { input: 10, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const totals = aggregateRunCosts([], {}, { priced: { input: 1, output: 1 } }, [
    {
      name: "verifier",
      model: "priced",
      usage,
      attempts: 1,
      usageComplete: false,
      attempt_costs: [{ usage, usage_complete: true, billing: "api" }],
    },
  ]);
  expect(totals.cost_components?.api?.cost_complete).toBe(false);
  expect(realSpendCost(totals).cost_complete).toBe(false);
});

test("absent usage never becomes complete merely because prices exist", () => {
  expect(
    aggregateInstanceCosts(
      [
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 0,
          model: "priced",
          billing: "subscription",
        } as never,
      ],
      {},
      { priced: { input: 2, output: 4 } },
    ).cost_complete,
  ).toBe(false);
});

test("repairs retain route components without duplicating usage", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const totals = aggregateInstanceCosts(
    [
      {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        tokens_est: 0,
        model: "priced",
        usage: { ...usage, input: 2_000_000, turns: 2 },
        usage_complete: false,
        provenance: {
          attempts: [
            {
              ordinal: 1,
              purpose: "initial",
              outcome: "invalid_response",
              usage,
              usage_complete: true,
              billing: "subscription",
              cost_reported: 999,
            },
            {
              ordinal: 2,
              purpose: "format_repair",
              outcome: "error",
              usage,
              usage_complete: false,
              billing: "api",
              fallback_from: "sub",
            },
          ],
        },
      } as never,
    ],
    {},
    { priced: { input: 2, output: 4 } },
  );
  expect(totals).toMatchObject({
    tokens_input: 2_000_000,
    cost_usd: 4,
    cost_complete: false,
    cost_components: {
      subscription: { cost_usd: 2, cost_complete: false },
      api: { cost_usd: 2, cost_complete: false },
    },
  });
});

test("partial field presence prices measured tokens without claiming complete usage", () => {
  const totals = aggregateInstanceCosts(
    [
      {
        reviewer: "correctness",
        chunk: 1,
        sample: 1,
        tokens_est: 0,
        model: "priced",
        billing: "subscription",
        usage: { input: 1_000_000, output: 1_000_000 },
        usage_complete: true,
      } as never,
    ],
    {},
    { priced: { input: 2, output: 4 } },
  );
  expect(totals).toMatchObject({
    tokens_input: 1_000_000,
    tokens_output: 1_000_000,
    tokens_reasoning: 0,
    cost_usd: 6,
    cost_complete: false,
  });
});
