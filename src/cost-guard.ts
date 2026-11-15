export type CostGuardReason = "cost" | "size";

import type { Runner } from "./runner/runner.ts";
import type { StateDb } from "./state/db.ts";

/** Filter only dollar planning; native subscription quota estimates remain notional. */
export function estimatedMeteredReviewCost(
  state: Pick<StateDb, "estimatedReviewCost"> | undefined,
  runner: Pick<Runner, "billingForModel"> | undefined,
  input: Parameters<StateDb["estimatedReviewCost"]>[0],
): number | null {
  const reviewers = input.reviewers.filter(
    ({ model }) => runner?.billingForModel?.(model) !== "subscription",
  );
  return reviewers.length ? (state?.estimatedReviewCost({ ...input, reviewers }) ?? null) : 0;
}

export interface CostGuardDecision {
  reason: CostGuardReason;
  text: string;
  /** Observed accounting cannot establish the configured bound; force cannot bypass it. */
  accountingIncomplete?: true;
}

export function selectCostGuard(input: {
  force?: boolean;
  planned: number;
  maxPlannedRuns: number;
  estimatedCost: number | null;
  /** Already priced spend is a lower bound even when usage or history is incomplete. */
  measuredCost?: number;
  /** Undefined leaves planning unchanged; false means observed accounting cannot establish a bound. */
  measuredCostComplete?: boolean;
  maxCost?: number;
}): CostGuardDecision | null {
  if (input.maxCost !== undefined && input.measuredCostComplete === false)
    return {
      reason: "cost",
      accountingIncomplete: true,
      text: `Refusing further work: observed cost accounting is incomplete, so the $${input.maxCost.toFixed(2)} limit cannot be established.`,
    };
  if (input.force) return null;
  const cost = Math.max(input.estimatedCost ?? 0, input.measuredCost ?? 0);
  if (input.maxCost !== undefined) {
    if (cost > input.maxCost)
      return {
        reason: "cost",
        text: `Refusing estimated cost $${cost.toFixed(2)} (max $${input.maxCost.toFixed(2)}). Re-run with --force to continue.`,
      };
  }
  if (input.planned > input.maxPlannedRuns)
    return {
      reason: "size",
      text: `Refusing ${input.planned} planned review runs (max ${input.maxPlannedRuns}). Re-run with --force to continue.`,
    };
  return null;
}
