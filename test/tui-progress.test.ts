import { expect, test } from "bun:test";
import { initialTuiState } from "../src/tui/events.ts";
import { computeTotals } from "../src/tui/progress.ts";

test("reused tasks are known zero-cost and do not contribute tokens", () => {
  const reused = { reused: true, tokens_est: 99, cost_usd: null };
  const priced = { tokens_est: 3, cost_usd: 0.25 };
  expect(computeTotals({ ...initialTuiState(), tasks: [reused] } as never)).toMatchObject({
    tokens: 0,
    costUsd: 0,
    costComplete: true,
  });
  expect(computeTotals({ ...initialTuiState(), tasks: [reused, priced] } as never)).toMatchObject({
    tokens: 3,
    costUsd: 0.25,
    costComplete: true,
  });
});
