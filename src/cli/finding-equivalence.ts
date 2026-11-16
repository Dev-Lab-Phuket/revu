import type { Config } from "../config.ts";
import { type Prices, type UsageCostTotals, aggregateRunCosts, realSpendCost } from "../cost.ts";
import { estimatedMeteredReviewCost, selectCostGuard } from "../cost-guard.ts";
import { effectiveReviewIgnore } from "../input/selection.ts";
import type { JsonEventSink } from "../output/protocol.ts";
import type { RunOptions, Runner } from "../runner/runner.ts";
import {
  type EquivalenceStageResult,
  partialEquivalence,
  runEquivalenceStage,
} from "../stages/equivalence.ts";
import { type FilterInput, finalizeFindings, prepareFindings } from "../stages/filter.ts";
import {
  type Contributor,
  type EquivalenceEligibility,
  type PairVerdict,
  canonicalFindingKey,
  prepareEquivalencePairs,
} from "../stages/finding-equivalence.ts";
import type { ReviewStageResult } from "../stages/review.ts";
import type { VerifyStageResult } from "../stages/verify.ts";
import type { StateDb } from "../state/db.ts";
import { normalizeToolPolicy } from "../tools/policy.ts";
import type { ModelStats, TaskCounts } from "../types.ts";

export function freshEquivalenceEligibility(
  verify: Pick<VerifyStageResult, "findings" | "dispositions">,
  review?: ReviewStageResult,
): Map<string, EquivalenceEligibility> {
  const result = new Map<string, EquivalenceEligibility>();
  for (const finding of verify.findings) {
    const d = verify.dispositions?.[finding.id];
    if (
      !d ||
      !["runner", "memo"].includes(d.source) ||
      !d.successful ||
      d.kind !== "real" ||
      d.verdict !== "real" ||
      finding.verdict !== "real" ||
      d.reason !== finding.verifier_reason ||
      (d.line !== undefined && d.line !== finding.line)
    )
      continue;
    const observations = review?.attribution?.contributors[finding.id];
    const contributorsComplete =
      !!observations?.length &&
      observations.every(({ identity, raw_id }) =>
        review?.attribution?.observations.some(
          (o) =>
            o.identity.task_id === identity.task_id &&
            o.successful &&
            o.findings.some((f) => f.id === raw_id),
        ),
      );
    const contributors: Contributor[] = (observations ?? []).map(({ identity }) => ({
      identity: identity.task_id,
      ...(identity.custom_agent_name ? { customAgentName: identity.custom_agent_name } : {}),
    }));
    result.set(canonicalFindingKey(finding), {
      source: d.source as "runner" | "memo",
      verdict: "real",
      kind: "real",
      successful: true,
      contributors,
      contributorsComplete,
    });
  }
  return result;
}
export interface DuplicateCheckStats {
  enabled: boolean;
  status: "disabled" | "not-needed" | "complete" | "incomplete";
  candidate_pairs?: number;
  reasons?: string[];
  selected_pairs: number;
  omitted_pairs: number;
  requests: number;
  same: number;
  different: number;
  unsure: number;
  merged: number;
}
/** Admission and accounting are mandatory capabilities, never optional observers. */
export interface EquivalenceExecution {
  /** Replace the optional reservation with the bounded request roster. */
  plan?(requests: number): void;
  admit(requests: number, spent: readonly EquivalenceStageResult[]): boolean | Promise<boolean>;
  account(result: EquivalenceStageResult): void;
}
/** Shared optional-stage accounting. Each result is consumed once by the coordinator. */
export function createEquivalenceExecution(options: {
  verified: Pick<
    VerifyStageResult,
    | "usage"
    | "attempt_costs"
    | "attempts"
    | "tokens_est"
    | "steps"
    | "cached_input_tokens"
    | "usageComplete"
    | "cost_reported"
    | "task_counts"
  >;
  taskCounts: TaskCounts;
  base: Readonly<{
    tokens_est: number;
    cached_input_tokens?: number;
    attempts: number;
    steps: number;
    chargeable: number;
  }>;
  run: { id: string; repoKey: string; profile: string; chunks: number; samples: number };
  models: ModelStats;
  prices: Prices;
  runner?: Runner;
  review: Pick<Config["review"], "max_planned_runs" | "max_cost_usd" | "walkthrough" | "ignore">;
  repoIgnore?: string[] | undefined;
  state?: Pick<StateDb, "updateRunPlan" | "estimatedReviewCost"> | undefined;
  sink?: Pick<JsonEventSink, "emit"> | undefined;
  human?: ((message: string) => void) | undefined;
  observed(): UsageCostTotals;
  checkpoint(value: {
    stats: UsageCostTotals & TaskCounts & { tokens_est: number; cached_input_tokens?: number };
    attempts: number;
    steps: number;
  }): void;
}): { execution: EquivalenceExecution; ignore: readonly string[] } {
  const { verified, taskCounts, base, run, models, prices, review, state, sink, human } = options;
  const equivalenceBaseTasks = taskCounts.planned;
  const initialVerifierPlanned = verified.task_counts?.planned ?? 0;
  let verifierCompleted = verified.task_counts?.completed ?? 0;
  let verifierTotal = initialVerifierPlanned;
  const checkpointEquivalence = () => {
    const accounting = options.observed();
    options.checkpoint({
      stats: {
        ...accounting,
        ...taskCounts,
        tokens_est: base.tokens_est + verified.tokens_est,
        ...(accounting.cache_detail_complete === false
          ? {}
          : { cached_input_tokens: accounting.tokens_cache_read }),
      },
      attempts: base.attempts + verified.attempts,
      steps: base.steps + verified.steps,
    });
  };
  checkpointEquivalence();
  const execution: EquivalenceExecution = {
    plan: (requests) => {
      taskCounts.planned = equivalenceBaseTasks + requests;
      verifierTotal = initialVerifierPlanned + requests;
      state?.updateRunPlan(run.id, {
        planned: taskCounts.planned,
        profile: run.profile,
        chunks: run.chunks,
        samples: run.samples,
        models,
      });
    },
    admit: (requests, spent) => {
      const observed = realSpendCost(options.observed());
      const estimated =
        estimatedMeteredReviewCost(state, options.runner, {
          repo: run.repoKey,
          prices: prices,
          reviewers: [
            {
              reviewer: "verifier",
              model: models.verifier as string,
              instances: requests + (review.walkthrough ? 1 : 0),
            },
          ],
        }) ?? null;
      const refusal = selectCostGuard({
        planned: base.chargeable + requests + spent.reduce((n, result) => n + result.attempts, 0),
        maxPlannedRuns: review.max_planned_runs,
        measuredCost: observed.cost_usd,
        measuredCostComplete: observed.cost_complete,
        estimatedCost: estimated === null ? null : observed.cost_usd + estimated,
        ...(review.max_cost_usd === undefined ? {} : { maxCost: review.max_cost_usd }),
      });
      if (
        refusal ||
        (review.max_cost_usd === 0 &&
          options.runner?.billingForModel?.(models.verifier as string) !== "subscription")
      ) {
        human?.("Duplicate checking incomplete: admission refused.");
        return false;
      }
      state?.updateRunPlan(run.id, {
        planned: taskCounts.planned,
        profile: run.profile,
        chunks: run.chunks,
        samples: run.samples,
        models,
      });
      sink?.emit({ type: "stage.started", stage: "equivalence" });
      return true;
    },
    account: (result) => {
      // Ordinary verification and equivalence share the existing verifier accounting lane.
      for (const key of ["input", "cache_read", "cache_write", "output", "reasoning", "turns"] as const)
        verified.usage[key] += result.usage[key];
      verified.attempt_costs = [...(verified.attempt_costs ?? []), ...(result.attempt_costs ?? [])];
      verified.attempts += result.attempts;
      verified.tokens_est += result.tokens_est;
      verified.steps += result.steps;
      verified.cached_input_tokens = (verified.cached_input_tokens ?? 0) + result.cached_input_tokens;
      verified.usageComplete &&= result.usageComplete;
      verified.cost_reported =
        verified.cost_reported === undefined || result.cost_reported === undefined
          ? undefined
          : verified.cost_reported + result.cost_reported;
      for (const key of ["completed", "successful", "failed"] as const)
        taskCounts[key] += result.task_counts[key];
      verifierCompleted += result.task_counts.completed;
      checkpointEquivalence();
      const request = result.requests[0];
      if (request)
        sink?.emit({
          type: "task.completed",
          reviewer: "verifier",
          task_id: `equivalence:${request.payload_digest}`,
          model: models.verifier as string,
          chunk: 1,
          sample: 1,
          completed: verifierCompleted,
          total: verifierTotal,
          duration_ms: 0,
          findings_n: 0,
          usage: result.usage,
          tokens_est: result.tokens_est,
          cost_usd: (() => {
            const accounted = aggregateRunCosts([], models, prices, [
              {
                name: "equivalence",
                model: models.verifier as string,
                usage: result.usage,
                attempts: result.attempts,
                usageComplete: result.usageComplete,
                attempt_costs: result.attempt_costs,
                ...(result.cost_reported === undefined ? {} : { costReported: result.cost_reported }),
              },
            ]);
            return accounted.cost_complete ? accounted.cost_usd : null;
          })(),
          remaining_est_ms: 0,
        });
      sink?.emit({
        type: "stage.completed",
        stage: "equivalence",
        counts: { requests: result.attempts, failed: result.task_counts.failed },
      });
    },
  };
  return {
    execution,
    ignore: normalizeToolPolicy({
      ignore: effectiveReviewIgnore({
        reviewIgnore: review.ignore,
        ...(options.repoIgnore ? { repoIgnore: options.repoIgnore } : {}),
      }),
    }).ignore,
  };
}

export async function coordinateFindingEquivalence(args: {
  filter: FilterInput;
  verify: boolean;
  eligibility: ReadonlyMap<string, EquivalenceEligibility>;
  runner: Runner;
  model: string;
  execution: EquivalenceExecution;
  signal?: AbortSignal | undefined;
  runOptions?: Pick<RunOptions, "timeoutMs" | "variant" | "telemetry">;
  ignore?: readonly string[];
}) {
  const prepared = await prepareFindings(args.filter);
  // Fingerprinting is host work. Rebind only the identical content whose fingerprint changed.
  const eligibility = new Map<string, EquivalenceEligibility>();
  if (args.verify && args.eligibility.size) {
    const originals = new Map<string, EquivalenceEligibility | undefined>();
    for (const finding of args.filter.findings) {
      const key = canonicalFindingKey({ ...finding, fingerprint: "" });
      const evidence = args.eligibility.get(canonicalFindingKey(finding));
      // A missing receipt on any exact-content occurrence must remain ineligible.
      originals.set(key, originals.has(key) ? (evidence ? originals.get(key) : undefined) : evidence);
    }
    for (const candidate of prepared.candidates) {
      const evidence = originals.get(canonicalFindingKey({ ...candidate, fingerprint: "" }));
      if (evidence) eligibility.set(canonicalFindingKey(candidate), evidence);
    }
  }
  const pairs = args.verify
    ? await prepareEquivalencePairs({
        cwd: args.filter.cwd,
        findings: prepared.candidates,
        eligibility,
        ...(args.ignore ? { ignore: args.ignore } : {}),
      })
    : { pairs: [], omitted: 0, eligibility };
  args.execution.plan?.(Math.ceil(pairs.pairs.length / 5));
  const judgments = new Map<string, PairVerdict>();
  const spent: EquivalenceStageResult[] = [];
  let incomplete = pairs.omitted > 0;
  const reasons = pairs.omitted ? ["candidate evidence or pair limit omitted work"] : [];
  for (let offset = 0; offset < pairs.pairs.length; offset += 5) {
    args.signal?.throwIfAborted();
    if (!(await args.execution.admit(Math.ceil((pairs.pairs.length - offset) / 5), spent))) {
      incomplete = true;
      reasons.push("optional admission refused");
      args.execution.plan?.(spent.reduce((n, r) => n + r.task_counts.planned, 0));
      break;
    }
    try {
      const result = await runEquivalenceStage({
        pairs: pairs.pairs.slice(offset, offset + 5),
        runner: args.runner,
        cwd: args.filter.cwd,
        model: args.model,
        ...(args.signal ? { signal: args.signal } : {}),
        ...(args.runOptions ? { runOptions: args.runOptions } : {}),
      });
      args.execution.account(result);
      spent.push(result);
      incomplete ||= !result.complete;
      if (!result.complete && !reasons.includes("incomplete equivalence response"))
        reasons.push("incomplete equivalence response");
      for (const [key, verdict] of result.judgments) judgments.set(key, verdict);
    } catch (error) {
      const partial = partialEquivalence(error);
      if (partial) args.execution.account(partial);
      throw error;
    }
  }
  const filtered = finalizeFindings(prepared, pairs, judgments);
  const stats: DuplicateCheckStats = {
    enabled: args.verify,
    status: !args.verify
      ? "disabled"
      : incomplete
        ? "incomplete"
        : pairs.pairs.length
          ? "complete"
          : "not-needed",
    candidate_pairs: pairs.pairs.length + pairs.omitted,
    reasons,
    selected_pairs: pairs.pairs.length,
    omitted_pairs: pairs.omitted,
    requests: spent.reduce((n, r) => n + r.attempts, 0),
    same: [...judgments.values()].filter((v) => v === "same").length,
    different: [...judgments.values()].filter((v) => v === "different").length,
    unsure: [...judgments.values()].filter((v) => v === "unsure").length,
    merged: filtered.mergedDuplicates,
  };
  return { filtered, stats };
}
