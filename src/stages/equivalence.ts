import template from "../../prompts/verify-equivalence.md" with { type: "text" };
import {
  type StageAttemptCost,
  captureStageCosts,
  reportedCostAccumulator,
  stageAttemptCost,
} from "../cost.ts";
import {
  type PartialRunResult,
  type RunOptions,
  type RunResult,
  type RunUsage,
  type Runner,
  fatalRunCode,
  partialRun,
} from "../runner/runner.ts";
import { digest, EQUIVALENCE_LIMITS as limits } from "./equivalence-source.ts";
import type { EquivalencePair, PairVerdict } from "./finding-equivalence.ts";
import { extractJson } from "./json-fence.ts";

export function equivalencePolicyDigest(prompt = template): string {
  return digest(JSON.stringify(["finding-equivalence-execution-v1", limits, prompt]));
}
export function renderEquivalencePrompt(pairs: readonly EquivalencePair[]): string {
  // Re-serialize rather than interpolate raw JSON: embedded newlines/headings remain data.
  return template
    .replace("{{pairs}}", () => JSON.stringify(pairs.map((pair) => JSON.parse(pair.payload))))
    .trimEnd();
}
/** Batch-atomic parser. No salvage, repair, or model-owned grouping authority. */
export function parseEquivalenceResponse(
  text: string,
  ids: readonly string[],
): Map<string, PairVerdict> | undefined {
  if (Buffer.byteLength(text) > limits.responseBytes || new Set(ids).size !== ids.length) return;
  try {
    const value: unknown = JSON.parse(extractJson(text));
    if (!Array.isArray(value) || value.length !== ids.length) return;
    const expected = new Set(ids);
    const judgments = new Map<string, PairVerdict>();
    for (const item of value) {
      if (
        !item ||
        typeof item !== "object" ||
        Array.isArray(item) ||
        Object.keys(item).sort().join(",") !== "pair_id,reason,verdict" ||
        typeof item.pair_id !== "string" ||
        !expected.delete(item.pair_id) ||
        !["same", "different", "unsure"].includes(item.verdict) ||
        typeof item.reason !== "string" ||
        !item.reason.trim() ||
        item.reason.length > 800
      )
        return;
      judgments.set(item.pair_id, item.verdict);
    }
    return expected.size ? undefined : judgments;
  } catch {
    return;
  }
}
export interface EquivalenceProgress {
  index: number;
  total: number;
  event: "started" | "completed";
  payload_digest: string;
  failed?: boolean;
  result?: PartialRunResult & { tokens_est: number };
}
export interface EquivalenceStageArgs {
  pairs: readonly EquivalencePair[];
  runner: Runner;
  cwd: string;
  model: string;
  signal?: AbortSignal;
  runOptions?: Pick<RunOptions, "timeoutMs" | "variant" | "telemetry">;
  onProgress?: (progress: EquivalenceProgress) => void;
}
export interface EquivalenceStageResult {
  judgments: Map<string, PairVerdict>;
  requests: { payload_digest: string; policy_digest: string; complete: boolean }[];
  attempt_costs?: StageAttemptCost[];
  attempts: number;
  tokens_est: number;
  steps: number;
  cached_input_tokens: number;
  usage: RunUsage;
  usageComplete: boolean;
  cost_reported?: number | undefined;
  complete: boolean;
  task_counts: { planned: number; completed: number; successful: number; failed: number };
}
export class EquivalenceStageFailure extends Error {
  constructor(
    readonly partial: EquivalenceStageResult,
    cause: unknown,
  ) {
    super("equivalence execution interrupted", { cause });
  }
}
export function partialEquivalence(error: unknown): EquivalenceStageResult | undefined {
  return error instanceof EquivalenceStageFailure ? error.partial : undefined;
}
export function runEquivalenceStage(args: EquivalenceStageArgs): Promise<EquivalenceStageResult> {
  return captureStageCosts(args.runner, (runner) => execute({ ...args, runner }), partialEquivalence);
}
async function execute(args: EquivalenceStageArgs): Promise<EquivalenceStageResult> {
  // Snapshot before the first await: later caller mutations cannot change a request.
  const pairs = args.pairs.slice(0, limits.pairs).map((pair) => ({ ...pair }));
  const batches = Array.from({ length: Math.ceil(pairs.length / limits.batchPairs) }, (_, i) =>
    pairs.slice(i * limits.batchPairs, (i + 1) * limits.batchPairs),
  ).slice(0, limits.requests);
  const usage: RunUsage = { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
  const cost = reportedCostAccumulator();
  const value: EquivalenceStageResult = {
    judgments: new Map(),
    requests: [],
    attempts: 0,
    tokens_est: 0,
    steps: 0,
    cached_input_tokens: 0,
    usage,
    usageComplete: true,
    complete: args.pairs.length <= limits.pairs,
    task_counts: { planned: batches.length, completed: 0, successful: 0, failed: 0 },
  };
  const account = (attempt: PartialRunResult | undefined, tokens?: number) => {
    cost.add(attempt?.cost_reported);
    value.usageComplete &&= attempt?.usageComplete ?? false;
    if (attempt) {
      for (const key of ["input", "cache_read", "cache_write", "output", "reasoning", "turns"] as const)
        usage[key] += attempt.usage[key];
      value.steps += attempt.steps;
      value.tokens_est +=
        tokens ??
        attempt.usage.input +
          attempt.usage.cache_read +
          attempt.usage.cache_write +
          attempt.usage.output +
          attempt.usage.reasoning;
      value.cached_input_tokens += attempt.cached_input_tokens ?? attempt.usage.cache_read;
    }
    value.cost_reported = cost.cost_reported;
  };
  const abort = () => {
    if (args.signal?.aborted) {
      value.complete = false;
      throw new EquivalenceStageFailure(value, args.signal.reason);
    }
  };
  try {
    abort();
    for (let index = 0; index < batches.length; index++) {
      abort();
      const batch = batches[index] ?? [];
      let prompt: string;
      try {
        prompt = renderEquivalencePrompt(batch);
      } catch {
        value.complete = false;
        continue;
      }
      if (
        Buffer.byteLength(prompt) > limits.requestBytes ||
        batch.some((pair) => Buffer.byteLength(pair.payload) > limits.pairBytes) ||
        new Set(batch.map((pair) => pair.id)).size !== batch.length
      ) {
        value.complete = false;
        continue;
      }
      const request = {
        payload_digest: digest(prompt),
        policy_digest: equivalencePolicyDigest(),
        complete: false,
      };
      value.requests.push(request);
      args.onProgress?.({
        index: index + 1,
        total: batches.length,
        event: "started",
        payload_digest: request.payload_digest,
      });
      abort();
      value.attempts++;
      let partial: PartialRunResult | undefined;
      let result: RunResult | undefined;
      let failed = true;
      let terminal: unknown;
      try {
        result = await args.runner.run({
          ...(args.runOptions?.timeoutMs === undefined ? {} : { timeoutMs: args.runOptions.timeoutMs }),
          ...(args.runOptions?.variant === undefined ? {} : { variant: args.runOptions.variant }),
          telemetry: args.runOptions?.telemetry,
          agent: "verifier",
          model: args.model,
          cwd: args.cwd,
          prompt,
          signal: args.signal,
          maxTurns: 1,
          toolBudget: 0,
          finalizeOnLimit: false,
          transportRetries: false,
        });
      } catch (error) {
        partial = partialRun(error);
        account(partial);
        value.usageComplete = false;
        if (args.signal?.aborted || fatalRunCode(error)) terminal = error;
      }
      if (result) {
        account({ ...result, usageComplete: result.usageComplete ?? true }, result.tokens_est);
        const parsed =
          !args.signal?.aborted &&
          !result.timed_out &&
          !result.finalized_after_cap &&
          result.usageComplete !== false &&
          !result.tool_evidence_truncated &&
          !result.tool_targets_truncated &&
          !result.tool_evidence?.length &&
          result.steps <= 1 &&
          result.usage.turns <= 1
            ? parseEquivalenceResponse(
                result.text,
                batch.map((pair) => pair.id),
              )
            : undefined;
        if (parsed) {
          for (const [id, verdict] of parsed) value.judgments.set(id, verdict);
          failed = false;
          request.complete = true;
        }
      }
      value.task_counts.completed++;
      if (failed) {
        value.task_counts.failed++;
        value.complete = false;
      } else value.task_counts.successful++;
      try {
        args.onProgress?.({
          index: index + 1,
          total: batches.length,
          event: "completed",
          payload_digest: request.payload_digest,
          failed,
          result: {
            ...stageAttemptCost(result ?? partial, !result),
            usage: result?.usage ??
              partial?.usage ?? {
                input: 0,
                cache_read: 0,
                cache_write: 0,
                output: 0,
                reasoning: 0,
                turns: 0,
              },
            steps: result?.steps ?? partial?.steps ?? 0,
            tokens_est:
              result?.tokens_est ??
              (partial
                ? partial.usage.input +
                  partial.usage.cache_read +
                  partial.usage.cache_write +
                  partial.usage.output +
                  partial.usage.reasoning
                : 0),
            usageComplete: result ? (result.usageComplete ?? true) : false,
          },
        });
      } catch (error) {
        // Observers cannot replace a mandatory stop after its work was accounted.
        throw terminal ?? error;
      }
      if (terminal) throw terminal;
      abort();
    }
    return value;
  } catch (error) {
    value.complete = false;
    if (error instanceof EquivalenceStageFailure) throw error;
    throw new EquivalenceStageFailure(value, error);
  }
}
