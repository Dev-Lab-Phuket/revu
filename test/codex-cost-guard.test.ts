import { expect, test } from "bun:test";
import { aggregateInstanceCosts } from "../src/cost.ts";
import { selectCostGuard } from "../src/cost-guard.ts";
import { codexUsage } from "../src/runner/codex-raw-response.ts";
import { StateDb } from "../src/state/db.ts";
import type { ReviewerInstanceStats } from "../src/types.ts";

const model = "openai/codex";
const prices = { [model]: { input: 2, cached_input: 1, output: 4 } };
const { complete, ...measured } = codexUsage({
  input_tokens: 1_000_000,
  input_tokens_details: { cached_tokens: 200_000 },
  output_tokens: 100_000,
  output_tokens_details: { reasoning_tokens: 40_000 },
});
const instance: ReviewerInstanceStats = {
  reviewer: "correctness",
  model,
  chunk: 1,
  sample: 1,
  tokens_est: 0,
  billing: "subscription",
  usage_complete: complete,
  usage: { ...measured, turns: 1 },
};

test("production incomplete Codex usage seeds notional run-budget history without claiming completeness", async () => {
  const state = await StateDb.open(":memory:");
  try {
    expect(complete).toBeFalse();
    const cost = aggregateInstanceCosts([instance], { correctness: model }, prices);
    expect(cost.cost_usd).toBeCloseTo(0.6);
    expect(cost.cost_complete).toBeFalse();
    state.startRun({ id: "subscription", repo: "owner/name", mode: "branch", instances: [instance] });
    state.finishRun("subscription");
    expect(state.getRun("subscription")?.instances?.[0]?.usage_complete).toBeFalse();
    const estimate = state.estimatedReviewCost({
      repo: "owner/name",
      prices,
      reviewers: [{ reviewer: "correctness", model, instances: 2 }],
    });
    expect(estimate).toBeCloseTo(1.2);
    expect(
      selectCostGuard({ planned: 2, maxPlannedRuns: 40, estimatedCost: estimate, maxCost: 1 })?.reason,
    ).toBe("cost");
    expect(state.medianTaskCost({ reviewer: "correctness", model, prices: {} })).toBeNull();
  } finally {
    state.close();
  }
});

test("incomplete API usage and unmeasured subscription usage do not seed history", async () => {
  const state = await StateDb.open(":memory:");
  try {
    for (const [id, value] of [
      ["api", { ...instance, billing: "api" as const }],
      [
        "unmeasured",
        {
          ...instance,
          usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
        },
      ],
    ] as const) {
      state.startRun({ id, repo: "owner/name", mode: "branch", instances: [value] });
      state.finishRun(id);
    }
    expect(state.medianTaskCost({ reviewer: "correctness", model, prices })).toBeNull();
  } finally {
    state.close();
  }
});

for (const cache_write of [0.5, 5])
  test(`partial native input partitions remain lower bounds with write price ${cache_write}`, () => {
    const native = {
      input_tokens: 1_000_000,
      input_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 300_000 },
      output_tokens: 100_000,
      output_tokens_details: { reasoning_tokens: 40_000 },
    };
    const price = { [model]: { input: 2, cached_input: 1, cache_write, output: 4 } };
    const costOf = (value: unknown) => {
      const { complete, ...usage } = codexUsage(value);
      return aggregateInstanceCosts(
        [{ ...instance, usage: { ...usage, turns: 1 }, usage_complete: complete }],
        {},
        price,
      );
    };
    const full = costOf(native);
    expect(full.cost_complete).toBe(true);
    expect(full.cost_usd).toBeCloseTo(1.6 + 0.3 * cache_write);
    for (const [value, expected] of [
      [{ ...native, input_tokens: undefined }, 0.6 + 0.3 * cache_write],
      [{ ...native, input_tokens_details: { cache_write_tokens: 300_000 } }, 0.4 + 0.3 * cache_write],
      [{ ...native, input_tokens_details: { cached_tokens: 200_000 } }, 0.6],
      [{ ...native, input_tokens_details: {} }, 0.4],
    ] as const) {
      expect(codexUsage(value).input).toBe(0);
      const partial = costOf(value);
      expect(partial.cost_complete).toBe(false);
      expect(partial.cost_usd).toBeCloseTo(expected);
      expect(partial.cost_usd).toBeLessThanOrEqual(full.cost_usd);
    }
  });

test("complete native buckets conserve inclusive totals at equal rates", () => {
  const { complete, ...usage } = codexUsage({
    input_tokens: 1_000_000,
    input_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 300_000 },
    output_tokens: 100_000,
    output_tokens_details: { reasoning_tokens: 40_000 },
  });
  const cost = aggregateInstanceCosts(
    [{ ...instance, usage: { ...usage, turns: 1 }, usage_complete: complete }],
    {},
    { [model]: { input: 2, cached_input: 2, cache_write: 2, output: 2 } },
  );
  expect(Object.values(usage).reduce((sum, value) => sum + value, 0)).toBe(1_100_000);
  expect(cost.cost_usd).toBeCloseTo(2.2);
  expect(cost.cost_complete).toBe(true);
});

for (const estimatedCost of [0, null, 0.5]) {
  for (const force of [false, true]) {
    test(`known-incomplete zero refuses capped admission with history ${estimatedCost}, force ${force}`, () => {
      const guard = selectCostGuard({
        planned: 1,
        maxPlannedRuns: 1,
        estimatedCost,
        measuredCost: 0,
        measuredCostComplete: false,
        maxCost: 1,
        force,
      });
      expect(guard?.reason).toBe("cost");
      expect(guard?.accountingIncomplete).toBe(true);
      expect(guard?.text).toContain("incomplete");
      expect(guard?.text).not.toContain("--force");
    });
  }
}

test("observed completeness leaves uncapped, planning and complete-zero admission unchanged", () => {
  const base = { planned: 1, maxPlannedRuns: 1, estimatedCost: null, measuredCost: 0 };
  expect(selectCostGuard({ ...base, measuredCostComplete: false })).toBeNull();
  expect(selectCostGuard({ ...base, maxCost: 0 })).toBeNull();
  expect(selectCostGuard({ ...base, maxCost: 0, measuredCostComplete: false })?.accountingIncomplete).toBe(
    true,
  );
  expect(selectCostGuard({ ...base, maxCost: 0, measuredCostComplete: true })).toBeNull();
  expect(selectCostGuard({ ...base, estimatedCost: 1, maxCost: 1, measuredCostComplete: true })).toBeNull();
  expect(selectCostGuard({ ...base, measuredCost: 1, maxCost: 1, measuredCostComplete: true })).toBeNull();
  expect(selectCostGuard({ ...base, measuredCostComplete: false, planned: 2 })?.reason).toBe("size");
  expect(selectCostGuard({ ...base, measuredCostComplete: false, planned: 2, force: true })).toBeNull();
});

test("numeric cost retains priority over size and both retain force bypass", () => {
  const base = { planned: 2, maxPlannedRuns: 1, estimatedCost: 2, maxCost: 1 };
  expect(selectCostGuard(base)?.reason).toBe("cost");
  expect(selectCostGuard({ ...base, measuredCostComplete: true })?.reason).toBe("cost");
  expect(selectCostGuard({ ...base, estimatedCost: 1 })?.reason).toBe("size");
  expect(selectCostGuard({ ...base, estimatedCost: null })?.reason).toBe("size");
  expect(selectCostGuard({ ...base, force: true })).toBeNull();
  expect(selectCostGuard({ ...base, estimatedCost: null, force: true })).toBeNull();
});

test("measured lower bound protects a budget even without a future estimate", () => {
  const base = { planned: 1, maxPlannedRuns: 40, estimatedCost: null, measuredCost: 0.6, maxCost: 0.5 };
  expect(selectCostGuard(base)?.reason).toBe("cost");
  expect(selectCostGuard({ ...base, force: true })).toBeNull();
  expect(selectCostGuard({ ...base, maxCost: 3 })).toBeNull();
  expect(selectCostGuard({ ...base, estimatedCost: 1 })?.reason).toBe("cost");
  expect(selectCostGuard({ ...base, measuredCost: 0 })).toBeNull();
});
