import { createHash } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import verifyBatchPrompt from "../../prompts/verify-batch.md" with { type: "text" };
import retryPromptBytes from "../../prompts/verify-retry.md" with { type: "text" };
import { type StageAttemptCost, captureStageCosts, reportedCostAccumulator } from "../cost.ts";
import type { DocumentationAssessment } from "../documentation.ts";
import { promptDigest, renderLearnings } from "../input/pack.ts";
import { isRepoRelativePath } from "../path.ts";
import {
  type RunFailureDiagnostic,
  type RunResult,
  type RunTelemetry,
  type Runner,
  fatalRunCode,
  partialRun,
  taskRunFailure,
} from "../runner/runner.ts";
import { type VerdictMemoEntry, findingFingerprint } from "../state/db.ts";
import type { Finding, Learning, ReviewInput, TaskCounts } from "../types.ts";
import type { DecisionCoordinator } from "./decision-coordinator.ts";
import {
  type DocumentationCandidateRecord,
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationPromptProjection,
  documentationReceiptDigest,
} from "./documentation.ts";
import { extractJson } from "./json-fence.ts";

export interface VerifyDisposition {
  source: "memo" | "runner" | "fail-open" | "decision";
  kind: "real" | "false" | "unsure" | "missing" | "invalid" | "failure";
  verdict?: "real" | "false" | "unsure";
  reason?: string;
  line?: number;
  successful: boolean;
  cache_eligible: boolean;
}
/** Event correlation only; never part of verifier memo or cache identity. */
export function verifyTaskId(model: string, findingIds: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(["verify-task-v1", model, [...findingIds].sort()]))
    .digest("hex");
}

export interface VerifyTaskFailure extends RunFailureDiagnostic {
  stage: "verify";
  task_id: string;
  model: string;
}

export interface VerifyStageResult {
  failure?: VerifyTaskFailure;
  failureClassification?: RunFailureDiagnostic;
  attempt_costs?: StageAttemptCost[];
  findings: Finding[];
  attempts: number;
  tokens_est: number;
  cost_reported?: number | undefined;
  steps: number;
  cached_input_tokens?: number;
  usage: RunResult["usage"];
  usageComplete: boolean;
  failures: VerifyFailure[];
  reused: number;
  dispositions?: Record<string, VerifyDisposition>;
  task_counts?: TaskCounts;
  complete?: boolean;
  /** Untrusted documentation sidecars updated by the verifier. */
  documentation?: Readonly<{
    assessments: readonly DocumentationAssessment[];
    candidates: readonly DocumentationCandidateRecord[];
  }>;
}

export interface InvalidVerifierLocationStats {
  line_beyond_eof: number;
  end_line_beyond_eof: number;
}

export function invalidVerifierLocationCounts(
  dispositions?: Record<string, VerifyDisposition>,
): InvalidVerifierLocationStats | undefined {
  if (!dispositions) return undefined;
  let line_beyond_eof = 0;
  let end_line_beyond_eof = 0;
  for (const { reason } of Object.values(dispositions)) {
    if (reason === "invalid verifier location: line beyond EOF") line_beyond_eof++;
    if (reason === "invalid verifier location: end_line beyond EOF") end_line_beyond_eof++;
  }
  return { line_beyond_eof, end_line_beyond_eof };
}

class VerifyAbortError extends Error {
  constructor(
    readonly partial: VerifyStageResult,
    cause: unknown,
  ) {
    super(fatalRunCode(cause) ? "verifier stopped" : "verifier aborted", { cause });
    this.name = fatalRunCode(cause) ? "VerifyFatalError" : "AbortError";
  }
}

class VerifyBatchAbort extends Error {
  constructor(
    readonly partial: VerifyStageResult,
    cause: unknown,
  ) {
    super("verifier batch aborted", { cause });
  }
}

/** Extract verifier evidence from this invocation's abort wrapper. */
export function partialVerify(error: unknown): VerifyStageResult | undefined {
  return error instanceof VerifyAbortError ? error.partial : undefined;
}
export interface VerifyProgress
  extends Pick<VerifyStageResult, "attempts" | "attempt_costs" | "cost_reported" | "usageComplete"> {
  failed?: true;
  task_id?: string;
  model?: string;
  failure?: VerifyTaskFailure;
  stage: "verify";
  reviewer: "verifier";
  chunk: number;
  sample: number;
  completed: number;
  total: number;
  duration_ms: number;
  findings_n: number;
  tokens_est: number;
  usage: RunResult["usage"];
  cached_input_tokens?: number;
  remaining_est_ms: number;
}
export interface VerifyFailure {
  ids: string[];
  message: string;
}
export interface VerifyMemo {
  lookup(
    input: Pick<VerdictMemoEntry, "repo" | "fingerprint" | "head_line_text_hash" | "model">,
  ): VerdictMemoEntry | null;
  store(input: VerdictMemoEntry): void;
  warn?: ((message: string) => void) | undefined;
}
export interface VerifyMemoContext {
  repo: string;
  model: string;
  memo: VerifyMemo;
}
export interface VerifyOptions {
  maxParallel?: number;
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: VerifyProgress) => void) | undefined;
  now?: () => number;
  telemetry?: RunTelemetry | undefined;
  memo?: VerifyMemoContext | undefined;
  captureDispositions?: boolean;
  /** Untrusted Lane-A inventory; never interpolated as instructions. */
  documentation?: DocumentationInventoryResult | undefined;
  /** Fail-open decision prefilter, applied only after verifier-memo misses. */
  decision?: DecisionCoordinator | undefined;
  openPostedFingerprints?: ReadonlySet<string> | undefined;
}

const verifierRendererVersion = "renderer-v2-documentation";

export function verifierPromptDigest(): string {
  return promptDigest("verify-batch", verifyBatchPrompt, retryPromptBytes, verifierRendererVersion);
}

export const VERIFY_BATCH_SIZE = 5;
const verdictSchema = z
  .object({
    id: z.string(),
    verdict: z.enum(["real", "false", "unsure"]),
    line: z.number().int().positive(),
    reason: z.string().min(1).max(800),
    documentation: z.unknown().optional(),
    reason_source: z.enum(["repository", "documentation"]).optional(),
    evidence_claims: z.array(z.string()).max(3).optional(),
  })
  .strict();

export async function runVerifyStage(
  ...args: Parameters<typeof runVerifyStageInner>
): Promise<VerifyStageResult> {
  const [input, findings, runner, model, context, options] = args;
  return captureStageCosts(
    runner,
    (tracked) => runVerifyStageInner(input, findings, tracked, model, context, options),
    partialVerify,
  );
}

async function runVerifyStageInner(
  input: ReviewInput,
  findings: Finding[],
  runner: Runner,
  model: string,
  context: { learnings?: Learning[]; toolHints?: string } = {},
  options: VerifyOptions = {},
): Promise<VerifyStageResult> {
  if (findings.length === 0)
    return {
      findings: [],
      attempts: 0,
      tokens_est: 0,
      steps: 0,
      cached_input_tokens: 0,
      cost_reported: undefined,
      failures: [],
      reused: 0,
      usage: zeroUsage(),
      usageComplete: true,
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
      complete: true,
      ...(options.captureDispositions ? { dispositions: {} } : {}),
    };
  const memo = options.memo;
  const reused: Finding[] = [];
  const misses: MemoCandidate[] = [];
  const memoDispositions: Record<string, VerifyDisposition> = {};
  const memoFailures: VerifyFailure[] = [];
  const memoDocumentation: {
    assessments: DocumentationAssessment[];
    candidates: DocumentationCandidateRecord[];
  } = { assessments: [], candidates: [] };
  const sources = await sourceFiles(input.cwd, findings);
  const canonicalFindings = findings.map((finding) =>
    canonicalFinding(finding, memo?.repo ?? input.repo, sources),
  );
  let memoHits = 0;
  for (const finding of canonicalFindings) {
    const candidate = memo ? await memoCandidate(finding, memo, sources, options.documentation) : undefined;
    if (!candidate?.key) {
      misses.push({ finding });
      continue;
    }
    let hit: VerdictMemoEntry | null = null;
    try {
      hit = memo?.memo.lookup(candidate.key) ?? null;
    } catch (error) {
      memo?.memo.warn?.(`verifier memo lookup failed open: ${bounded(message(error))}`);
    }
    if (hit && memoCompatible(hit, candidate.key, finding)) {
      const accepted = acceptFinding(
        finding,
        { id: finding.id, verdict: hit.verdict, line: finding.line, reason: hit.reason },
        sources,
      );
      if (accepted.kind === "valid") {
        reused.push(...accepted.findings);
        memoHits += 1;
      } else if (accepted.kind !== "invalid-location") {
        memoFailures.push({ ids: [finding.id], message: accepted.reason ?? "memo assessment failed" });
      }
      if (accepted.kind === "valid" && options.documentation) {
        const update = memoDocumentationUpdate(options.documentation, finding, hit);
        memoDocumentation.assessments.push(...update.assessments);
        memoDocumentation.candidates.push(...update.candidates);
      }
      if (options.captureDispositions) memoDispositions[finding.id] = disposition("memo", accepted);
    } else misses.push(candidate);
  }
  const prefilterDispositions: Record<string, VerifyDisposition> = {};
  const prefilterRows = new Map<string, string>();
  const runnable: MemoCandidate[] = [];
  for (const candidate of misses) {
    const prefilter = await verifyPrefilter(
      input,
      candidate.finding,
      sources,
      options.decision,
      options.openPostedFingerprints,
      options.documentation,
      options.signal,
    );
    if (prefilter.rowId) prefilterRows.set(candidate.finding.id, prefilter.rowId);
    if (prefilter.drop) {
      if (options.captureDispositions)
        prefilterDispositions[candidate.finding.id] = {
          source: "decision",
          kind: "false",
          verdict: "false",
          reason: "decision model",
          successful: true,
          cache_eligible: false,
        };
    } else runnable.push(candidate);
  }
  if (runnable.length === 0)
    return {
      findings: reused,
      attempts: 0,
      tokens_est: 0,
      steps: 0,
      cached_input_tokens: 0,
      cost_reported: undefined,
      failures: memoFailures,
      reused: memoHits,
      usage: zeroUsage(),
      usageComplete: true,
      task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
      complete: memoFailures.length === 0,
      ...(memoDocumentation.candidates.length > 0 ? { documentation: memoDocumentation } : {}),
      ...(options.captureDispositions
        ? { dispositions: { ...memoDispositions, ...prefilterDispositions } }
        : {}),
    };
  const template = verifyBatchPrompt;
  const results: VerifyStageResult[] = [];
  const batches = chunks(runnable, VERIFY_BATCH_SIZE);
  let completed = 0;
  let terminalFailure: VerifyTaskFailure | undefined;
  let durationTotal = 0;
  const parallelism = Math.max(1, Math.trunc(options.maxParallel ?? 4));
  let unknownActualCalls = 0;
  const fatalController = new AbortController();
  // Preserve the caller signal when no sibling batch can be in flight.
  const stageSignal =
    parallelism > 1 && batches.length > 1
      ? options.signal
        ? AbortSignal.any([options.signal, fatalController.signal])
        : fatalController.signal
      : options.signal;
  for (const group of chunks(batches, parallelism)) {
    if (options.signal?.aborted)
      throw new VerifyAbortError(
        combineVerifyResults(
          results,
          reused,
          memoHits,
          memoFailures,
          { ...memoDispositions, ...prefilterDispositions },
          memoDocumentation,
          batches,
          options.captureDispositions ?? false,
          unknownActualCalls,
        ),
        options.signal.reason ?? new Error("aborted"),
      );
    const settled = await Promise.allSettled(
      group.map(async (batch) => {
        const started = (options.now ?? Date.now)();
        let result: VerifyStageResult;
        try {
          result = await captureStageCosts(
            runner,
            (tracked) =>
              verifyBatch(
                input,
                batch.map((item) => item.finding),
                tracked,
                model,
                template,
                context,
                stageSignal,
                options.telemetry,
                batch,
                sources,
                memo,
                options.captureDispositions,
                options.documentation,
              ),
            (error) => (error instanceof VerifyBatchAbort ? error.partial : undefined),
          );
        } catch (error) {
          if (fatalRunCode(error)) fatalController.abort(error);
          throw { batch, error, duration: Math.max(0, (options.now ?? Date.now)() - started) };
        }
        return { batch, result, duration: Math.max(0, (options.now ?? Date.now)() - started) };
      }),
    );
    let abortCause: unknown = options.signal?.aborted ? options.signal.reason : undefined;
    const notifications: VerifyProgress[] = [];
    for (const item of settled) {
      let value: { batch: MemoCandidate[]; result: VerifyStageResult; duration: number };
      let failure: VerifyTaskFailure | undefined;
      if (item.status === "rejected") {
        const { batch, error, duration } = item.reason;
        if (error instanceof VerifyBatchAbort) results.push(error.partial);
        else unknownActualCalls += 1;
        const cause = error instanceof VerifyBatchAbort ? error.cause : error;
        if (fatalRunCode(cause)) abortCause = cause;
        else abortCause ??= cause;
        if (
          !(error instanceof VerifyBatchAbort) ||
          !fatalRunCode(cause) ||
          error.partial.task_counts?.completed !== 1
        )
          continue;
        failure = {
          stage: "verify",
          task_id: verifyTaskId(
            model,
            batch.map((item: MemoCandidate) => item.finding.id),
          ),
          model,
          ...taskRunFailure(cause, options.signal?.aborted),
        };
        terminalFailure ??= failure;
        value = { batch, result: error.partial, duration };
      } else {
        value = item.value;
        results.push(value.result);
      }
      const { batch, result, duration } = value;
      if (!failure && (result.task_counts?.failed ?? 0) > 0) {
        failure = {
          stage: "verify",
          task_id: verifyTaskId(
            model,
            batch.map((item) => item.finding.id),
          ),
          model,
          reason_code: "invalid_assessment",
          ...result.failureClassification,
        };
      }
      durationTotal += duration;
      completed += 1;
      notifications.push({
        ...(failure ? { failed: true, task_id: failure.task_id, model, failure } : {}),
        stage: "verify",
        reviewer: "verifier",
        chunk: batches.indexOf(batch) + 1,
        sample: 1,
        completed,
        total: batches.length,
        duration_ms: duration,
        findings_n: result.findings.length,
        tokens_est: result.tokens_est,
        usage: result.usage,
        attempts: result.attempts,
        usageComplete: result.usageComplete,
        ...(result.attempt_costs === undefined ? {} : { attempt_costs: result.attempt_costs }),
        ...(result.cost_reported === undefined ? {} : { cost_reported: result.cost_reported }),
        ...(result.cached_input_tokens === undefined
          ? {}
          : { cached_input_tokens: result.cached_input_tokens }),
        remaining_est_ms: Math.round(
          ((durationTotal / completed) * (batches.length - completed)) / parallelism,
        ),
      });
    }
    // Drain and finalize every settled batch before observers can interrupt accounting.
    for (const notification of notifications) {
      try {
        options.onProgress?.(notification);
      } catch (error) {
        if (abortCause === undefined && !options.signal?.aborted) throw error;
        // Preserve the original terminal cause and all sibling accounting.
      }
    }
    if (abortCause !== undefined || options.signal?.aborted)
      throw new VerifyAbortError(
        {
          ...combineVerifyResults(
            results,
            reused,
            memoHits,
            memoFailures,
            { ...memoDispositions, ...prefilterDispositions },
            memoDocumentation,
            batches,
            options.captureDispositions ?? false,
            unknownActualCalls,
          ),
          ...(terminalFailure ? { failure: terminalFailure } : {}),
        },
        abortCause ?? new Error("aborted"),
      );
  }
  const combined = combineVerifyResults(
    results,
    reused,
    memoHits,
    memoFailures,
    { ...memoDispositions, ...prefilterDispositions },
    memoDocumentation,
    batches,
    options.captureDispositions ?? false,
    unknownActualCalls,
  );
  for (const [id, rowId] of prefilterRows) {
    const verdict = combined.dispositions?.[id];
    if (
      verdict?.source === "runner" &&
      verdict.successful &&
      (verdict.verdict === "real" || verdict.verdict === "false")
    )
      options.decision?.label(rowId, verdict.verdict, "verifier");
  }
  return combined;
}

function combineVerifyResults(
  results: VerifyStageResult[],
  reused: Finding[],
  memoHits: number,
  memoFailures: VerifyFailure[],
  memoDispositions: Record<string, VerifyDisposition>,
  memoDocumentation: { assessments: DocumentationAssessment[]; candidates: DocumentationCandidateRecord[] },
  batches: MemoCandidate[][],
  captureDispositions: boolean,
  unknownActualCalls: number,
): VerifyStageResult {
  const reportedCost = reportedCostAccumulator();
  for (const result of results) reportedCost.add(result.cost_reported);
  for (let index = 0; index < unknownActualCalls; index += 1) reportedCost.add(undefined);
  const usage = results.reduce((total, result) => addUsage(total, result.usage), zeroUsage());
  const first_turn_cache_read = results[0]?.usage.first_turn_cache_read;
  const counts = results.reduce<TaskCounts>(
    (total, result) => {
      const value = result.task_counts ?? {
        planned: 1,
        completed: 1,
        successful: result.failures.length === 0 ? 1 : 0,
        failed: result.failures.length > 0 ? 1 : 0,
      };
      return {
        planned: total.planned + value.planned,
        completed: total.completed + value.completed,
        successful: total.successful + value.successful,
        failed: total.failed + value.failed,
      };
    },
    { planned: 0, completed: 0, successful: 0, failed: 0 },
  );
  return {
    findings: [...reused, ...results.flatMap((result) => result.findings)],
    attempts: results.reduce((sum, result) => sum + result.attempts, 0),
    tokens_est: results.reduce((sum, result) => sum + result.tokens_est, 0),
    cost_reported: reportedCost.cost_reported,
    cached_input_tokens: results.reduce((sum, result) => sum + (result.cached_input_tokens ?? 0), 0),
    steps: results.reduce((sum, result) => sum + result.steps, 0),
    usage: { ...usage, ...(first_turn_cache_read === undefined ? {} : { first_turn_cache_read }) },
    usageComplete: results.every((result) => result.usageComplete === true),
    failures: [...memoFailures, ...results.flatMap((result) => result.failures)],
    reused: memoHits,
    task_counts: { ...counts, planned: batches.length },
    complete:
      memoFailures.length === 0 &&
      results.length === batches.length &&
      results.every((result) => result.complete ?? result.failures.length === 0),
    ...(captureDispositions
      ? {
          dispositions: Object.assign(
            memoDispositions,
            ...results.map((result) => result.dispositions ?? {}),
          ),
        }
      : {}),
    ...(results.some((result) => result.documentation) || memoDocumentation.candidates.length > 0
      ? { documentation: combineDocumentation([{ documentation: memoDocumentation }, ...results]) }
      : {}),
  };
}

async function verifyBatch(
  input: ReviewInput,
  batch: Finding[],
  runner: Runner,
  model: string,
  template: string,
  context: { learnings?: Learning[]; toolHints?: string },
  signal?: AbortSignal | undefined,
  telemetry?: RunTelemetry,
  memoBatch: MemoCandidate[] = [],
  sources: SourceFiles = new Map(),
  memo?: VerifyMemoContext,
  captureDispositions = false,
  documentation?: DocumentationInventoryResult,
): Promise<VerifyStageResult> {
  const prompt = fill(template, input, batch, context, documentation);
  let first: RunResult;
  try {
    first = await runner.run({ agent: "verifier", model, cwd: input.cwd, prompt, signal, telemetry });
  } catch (error) {
    const partial = partialRun(error);
    if (signal?.aborted || fatalRunCode(error))
      throw new VerifyBatchAbort(
        interruptedBatch(
          batch,
          1,
          0,
          partial?.steps ?? 0,
          partial?.cached_input_tokens ?? 0,
          partial?.usage ?? zeroUsage(),
          partial?.cost_reported,
          captureDispositions,
          fatalRunCode(error) !== undefined,
        ),
        error,
      );
    return failOpen(
      batch,
      1,
      0,
      partial?.steps ?? 0,
      partial?.cached_input_tokens ?? 0,
      message(error),
      partial?.usage ?? zeroUsage(),
      partial?.cost_reported,
      false,
      captureDispositions,
      "failure",
      taskRunFailure(error),
    );
  }
  if (fatalRunCode(signal?.reason))
    throw new VerifyBatchAbort(
      interruptedBatch(
        batch,
        1,
        first.tokens_est,
        first.steps,
        first.cached_input_tokens ?? 0,
        first.usage,
        first.cost_reported,
        captureDispositions,
      ),
      new Error("verifier stopped after sibling failure"),
    );
  try {
    return accept(
      batch,
      parseVerifier(first.text, batch, documentation),
      1,
      first,
      undefined,
      memoBatch,
      sources,
      memo,
      captureDispositions,
      documentation,
    );
  } catch (error) {
    const diagnostic = documentationRetryDiagnostic(error, batch, documentation);
    const correction = [
      prompt,
      "",
      retryPromptBytes.replace(/\{(error|previous)\}/g, (_placeholder, name) =>
        name === "error" ? diagnostic : bounded(first.text),
      ),
    ].join("\n");
    telemetry?.onRetry?.({ agent: "verifier", attempt: 2, reason: bounded(message(error)) });
    let second: RunResult;
    let repairAttempted = false;
    try {
      if (signal?.aborted) throw new Error("verifier stopped before repair");
      repairAttempted = true;
      second = await runner.run({
        agent: "verifier",
        model,
        cwd: input.cwd,
        prompt: correction,
        signal,
        telemetry,
      });
    } catch (secondError) {
      const partial = repairAttempted ? partialRun(secondError) : undefined;
      const attempts = repairAttempted ? 2 : 1;
      const costReported = repairAttempted
        ? combinedReportedCost(first.cost_reported, partial?.cost_reported)
        : first.cost_reported;
      if (signal?.aborted || fatalRunCode(secondError))
        throw new VerifyBatchAbort(
          interruptedBatch(
            batch,
            attempts,
            first.tokens_est,
            first.steps + (partial?.steps ?? 0),
            (first.cached_input_tokens ?? 0) + (partial?.cached_input_tokens ?? 0),
            addUsage(first.usage, partial?.usage ?? zeroUsage()),
            costReported,
            captureDispositions,
            fatalRunCode(secondError) !== undefined,
          ),
          secondError,
        );
      return failOpen(
        batch,
        attempts,
        first.tokens_est,
        first.steps + (partial?.steps ?? 0),
        (first.cached_input_tokens ?? 0) + (partial?.cached_input_tokens ?? 0),
        message(secondError),
        addUsage(first.usage, partial?.usage ?? zeroUsage()),
        costReported,
        false,
        captureDispositions,
        "failure",
        taskRunFailure(secondError),
      );
    }
    if (fatalRunCode(signal?.reason))
      throw new VerifyBatchAbort(
        interruptedBatch(
          batch,
          2,
          first.tokens_est + second.tokens_est,
          first.steps + second.steps,
          (first.cached_input_tokens ?? 0) + (second.cached_input_tokens ?? 0),
          addUsage(first.usage, second.usage),
          combinedReportedCost(first.cost_reported, second.cost_reported),
          captureDispositions,
        ),
        new Error("verifier stopped after sibling failure"),
      );
    try {
      return accept(
        batch,
        parseVerifier(second.text, batch, documentation),
        2,
        second,
        first,
        memoBatch,
        sources,
        memo,
        captureDispositions,
        documentation,
      );
    } catch (secondError) {
      return failOpen(
        batch,
        2,
        first.tokens_est + second.tokens_est,
        first.steps + second.steps,
        (first.cached_input_tokens ?? 0) + (second.cached_input_tokens ?? 0),
        message(secondError),
        addUsage(first.usage, second.usage),
        combinedReportedCost(first.cost_reported, second.cost_reported),
        first.usageComplete === true && second.usageComplete === true,
        captureDispositions,
        invalidKind(secondError),
        { reason_code: "invalid_response" },
      );
    }
  }
}

function accept(
  batch: Finding[],
  verdicts: VerifyVerdict[],
  attempts: number,
  result: RunResult,
  previous: RunResult | undefined,
  memoBatch: MemoCandidate[],
  sources: SourceFiles,
  memo: VerifyMemoContext | undefined,
  captureDispositions: boolean,
  documentation?: DocumentationInventoryResult,
): VerifyStageResult {
  const reportedCost = reportedCostAccumulator();
  if (previous) reportedCost.add(previous.cost_reported);
  reportedCost.add(result.cost_reported);
  const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
  const accepted = batch.map((finding) => acceptFinding(finding, byId.get(finding.id), sources));
  // Deterministic location drops are resolved, but never validated verdicts.
  const failed = accepted.filter((item) => item.kind !== "valid" && item.kind !== "invalid-location");
  const valid = new Map<string, VerifyVerdict>();
  for (const item of accepted) if (item.kind === "valid" && item.verdict) valid.set(item.id, item.verdict);
  if (memo) storeVerdicts(memo, memoBatch, valid);
  return {
    findings: accepted.flatMap((item) => item.findings),
    attempts,
    tokens_est: result.tokens_est + (previous?.tokens_est ?? 0),
    cost_reported: reportedCost.cost_reported,
    cached_input_tokens: (result.cached_input_tokens ?? 0) + (previous?.cached_input_tokens ?? 0),
    steps: result.steps + (previous?.steps ?? 0),
    usage: addUsage(previous?.usage, result.usage),
    usageComplete:
      (previous === undefined || previous.usageComplete === true) && result.usageComplete === true,
    failures: failed.map((item) => ({
      ids: [item.id],
      message: item.reason ?? "verifier assessment failed",
    })),
    reused: 0,
    task_counts: {
      planned: 1,
      completed: 1,
      successful: failed.length === 0 ? 1 : 0,
      failed: failed.length === 0 ? 0 : 1,
    },
    complete: failed.length === 0,
    ...(captureDispositions
      ? { dispositions: Object.fromEntries(accepted.map((item) => [item.id, disposition("runner", item)])) }
      : {}),
    ...(documentation ? { documentation: documentationUpdate(documentation, batch, verdicts) } : {}),
  };
}

export interface VerdictAssessment {
  finding: Finding;
  retained: boolean;
}

export function assessVerdict(finding: Finding, verdict: VerifyVerdict | undefined): VerdictAssessment {
  if (!verdict) return { finding, retained: false };
  const next = { ...finding, line: verdict.line, verdict: verdict.verdict, verifier_reason: verdict.reason };
  const assessed =
    finding.end_line === undefined
      ? next
      : { ...next, end_line: verdict.line + finding.end_line - finding.line };
  return {
    finding:
      verdict.verdict === "unsure" && (finding.severity === "medium" || finding.severity === "low")
        ? { ...assessed, severity: "low" }
        : assessed,
    retained: verdict.verdict !== "false",
  };
}

export function applyVerdict(finding: Finding, verdict: VerifyVerdict | undefined): Finding[] {
  const assessed = assessVerdict(finding, verdict);
  return assessed.retained ? [assessed.finding] : [];
}

function failOpen(
  batch: Finding[],
  attempts: number,
  tokens_est: number,
  steps: number,
  cached_input_tokens: number,
  error: string,
  usage: RunResult["usage"],
  cost_reported: number | undefined,
  usageComplete = false,
  captureDispositions = false,
  kind: "missing" | "invalid" | "failure" = "failure",
  failureClassification?: RunFailureDiagnostic,
): VerifyStageResult {
  return {
    ...(failureClassification ? { failureClassification } : {}),
    findings: batch,
    attempts,
    tokens_est,
    cached_input_tokens,
    steps,
    usage,
    cost_reported,
    usageComplete,
    failures: [{ ids: batch.map((finding) => finding.id), message: bounded(error) }],
    reused: 0,
    task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
    complete: false,
    ...(captureDispositions
      ? {
          dispositions: Object.fromEntries(
            batch.map((finding) => [
              finding.id,
              { source: "fail-open", kind, reason: bounded(error), successful: false, cache_eligible: false },
            ]),
          ),
        }
      : {}),
  };
}

function interruptedBatch(
  batch: Finding[],
  attempts: number,
  tokens_est: number,
  steps: number,
  cached_input_tokens: number,
  usage: RunResult["usage"],
  cost_reported: number | undefined,
  captureDispositions: boolean,
  terminalFailure = false,
): VerifyStageResult {
  const error = terminalFailure ? "verifier terminal failure" : "verifier interrupted";
  return {
    findings: [],
    attempts,
    tokens_est,
    steps,
    cached_input_tokens,
    usage,
    cost_reported,
    usageComplete: false,
    failures: [{ ids: batch.map((finding) => finding.id), message: error }],
    reused: 0,
    task_counts: {
      planned: 1,
      completed: terminalFailure ? 1 : 0,
      successful: 0,
      failed: terminalFailure ? 1 : 0,
    },
    complete: false,
    ...(captureDispositions
      ? {
          dispositions: Object.fromEntries(
            batch.map((finding) => [
              finding.id,
              {
                source: "fail-open" as const,
                kind: "failure" as const,
                reason: error,
                successful: false,
                cache_eligible: false,
              },
            ]),
          ),
        }
      : {}),
  };
}

export function skipVerifyStage(findings: Finding[]): VerifyStageResult {
  return {
    findings: findings.map(({ verifier_reason: _reason, ...finding }) => ({ ...finding, verdict: "n/a" })),
    attempts: 0,
    tokens_est: 0,
    steps: 0,
    usage: zeroUsage(),
    cost_reported: undefined,
    usageComplete: true,
    complete: true,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    failures: [],
    reused: 0,
  };
}

function combinedReportedCost(...costs: Array<number | undefined>): number | undefined {
  const total = reportedCostAccumulator();
  for (const cost of costs) total.add(cost);
  return total.cost_reported;
}

function zeroUsage(): RunResult["usage"] {
  return { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 };
}

function addUsage(a: RunResult["usage"] | undefined, b: RunResult["usage"]): RunResult["usage"] {
  return {
    input: (a?.input ?? 0) + b.input,
    cache_read: (a?.cache_read ?? 0) + b.cache_read,
    cache_write: (a?.cache_write ?? 0) + b.cache_write,
    output: (a?.output ?? 0) + b.output,
    reasoning: (a?.reasoning ?? 0) + b.reasoning,
    turns: (a?.turns ?? 0) + b.turns,
    ...(a
      ? a.first_turn_cache_read === undefined
        ? {}
        : { first_turn_cache_read: a.first_turn_cache_read }
      : b.first_turn_cache_read === undefined
        ? {}
        : { first_turn_cache_read: b.first_turn_cache_read }),
  };
}

export interface VerifyVerdict {
  id: string;
  verdict: "real" | "false" | "unsure";
  line: number;
  reason: string;
  reason_source?: "repository" | "documentation";
  evidence_claims?: string[];
  documentation?: unknown;
}
type MemoKey = Pick<VerdictMemoEntry, "repo" | "fingerprint" | "head_line_text_hash" | "model"> &
  Partial<
    Record<
      | "candidate_digest"
      | "documentation_policy_digest"
      | "inventory_prompt_digest"
      | "verifier_prompt_digest"
      | "group_id"
      | "final_receipt_digest",
      string
    >
  >;
interface MemoCandidate {
  finding: Finding;
  key?: MemoKey;
}
type SourceFiles = Map<string, { lines?: string[]; failure?: string }>;
type AcceptedFinding = {
  id: string;
  kind: "valid" | "invalid-location" | "invalid" | "failure";
  findings: Finding[];
  verdict?: VerifyVerdict;
  reason?: string;
};

async function verifyPrefilter(
  input: ReviewInput,
  finding: Finding,
  sources: SourceFiles,
  decision: DecisionCoordinator | undefined,
  openPostedFingerprints: ReadonlySet<string> | undefined,
  documentation: DocumentationInventoryResult | undefined,
  signal: AbortSignal | undefined,
): Promise<{ drop: boolean; rowId: string | null }> {
  if (finding.fingerprint && openPostedFingerprints?.has(finding.fingerprint))
    return { drop: true, rowId: null };
  if (!decision || sources.get(finding.file)?.failure || !sources.get(finding.file)?.lines)
    return { drop: false, rowId: null };
  if (
    finding.rule_id?.startsWith("docs:") ||
    documentation?.candidates.some((item) => item.canonical_finding_id === finding.id)
  )
    return { drop: false, rowId: null };
  const hunkLines = prefilterHunkLines(input, finding);
  if (!hunkLines) return { drop: false, rowId: null };
  const answer = await decision.ask(
    "verify_prefilter",
    finding.fingerprint ?? `${finding.file}:${finding.line}:${finding.id}`,
    {
      path: finding.file,
      title: finding.title,
      severity: finding.severity,
      rule_id: finding.rule_id ?? null,
      fingerprint: finding.fingerprint ?? null,
      body: finding.body.slice(0, 400),
      hunk_lines: hunkLines,
    },
    signal,
  );
  const p = answer.answer && "p_true" in answer.answer ? answer.answer.p_true : null;
  const drop =
    answer.mode === "active" &&
    (finding.severity === "medium" || finding.severity === "low") &&
    p !== null &&
    p <= decision.dropBelow("verify_prefilter");
  if (drop) decision.markUsed(answer.rowId);
  return { drop, rowId: answer.rowId };
}

function prefilterHunkLines(input: ReviewInput, finding: Finding): string[] | undefined {
  const hunk = input.hunks.find(
    (candidate) =>
      candidate.file === finding.file &&
      finding.line >= candidate.new_start &&
      finding.line < candidate.new_start + candidate.new_lines,
  );
  if (!hunk) return undefined;
  let line = hunk.new_start;
  const lines: string[] = [];
  for (const [index, text] of hunk.text.split(/\r\n|\n|\r/).entries()) {
    if (index === 0 && text.startsWith("@@")) continue;
    if (text.startsWith("\\ No newline") || text.startsWith("-")) continue;
    if (!text.startsWith("+") && !text.startsWith(" ")) continue;
    if (line >= finding.line - 6 && line <= finding.line + 6) lines.push(text.slice(1));
    line++;
  }
  return lines.length ? lines : undefined;
}
async function sourceFiles(cwd: string, findings: Finding[]): Promise<SourceFiles> {
  const paths = [...new Set(findings.map((finding) => finding.file).filter(isRepoRelativePath))];
  const entries = await Promise.all(
    paths.map(async (path) => {
      try {
        const file = Bun.file(join(cwd, path));
        if (!(await file.stat()).isFile())
          return [path, { failure: "verifier source read failed: not a file" }] as const;
        const text = await file.text();
        const lines = text === "" ? [] : text.split(/\r\n|\n|\r/);
        if (/\r\n$|\n$|\r$/.test(text)) lines.pop();
        return [path, { lines }] as const;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return [path, {}] as const;
        return [path, { failure: `verifier source read failed: ${bounded(message(error))}` }] as const;
      }
    }),
  );
  return new Map(entries);
}
function acceptFinding(
  finding: Finding,
  verdict: VerifyVerdict | undefined,
  sources: SourceFiles,
): AcceptedFinding {
  if (!verdict) return { id: finding.id, kind: "invalid", findings: [], reason: "missing verifier verdict" };
  const source = sources.get(finding.file);
  if (source?.failure)
    return { id: finding.id, kind: "failure", findings: [finding], reason: source.failure };
  const endLine = verdict.line + (finding.end_line === undefined ? 0 : finding.end_line - finding.line);
  const lines = source?.lines;
  const reason = !lines
    ? "invalid verifier location: missing file"
    : verdict.line > lines.length
      ? "invalid verifier location: line beyond EOF"
      : endLine > lines.length
        ? "invalid verifier location: end_line beyond EOF"
        : undefined;
  if (reason) return { id: finding.id, kind: "invalid-location", findings: [], reason };
  return { id: finding.id, kind: "valid", findings: applyVerdict(finding, verdict), verdict };
}
function disposition(source: VerifyDisposition["source"], item: AcceptedFinding): VerifyDisposition {
  const reason = item.reason ?? item.verdict?.reason;
  return {
    source,
    kind:
      item.kind === "valid"
        ? (item.verdict?.verdict ?? "invalid")
        : item.kind === "invalid-location"
          ? "invalid"
          : item.kind,
    ...(item.verdict ? { verdict: item.verdict.verdict, line: item.verdict.line } : {}),
    ...(reason ? { reason } : {}),
    successful: item.kind !== "failure",
    cache_eligible: item.kind === "valid",
  };
}
function canonicalFinding(finding: Finding, repo: string, sources: SourceFiles): Finding {
  if (finding.fingerprint) return finding;
  const lineText = sources.get(finding.file)?.lines?.[finding.line - 1];
  if (lineText === undefined) return finding;
  try {
    return {
      ...finding,
      fingerprint: findingFingerprint({
        repo,
        file: finding.file,
        ...(finding.rule_id ? { rule_id: finding.rule_id } : {}),
        kind: finding.kind,
        lineText,
      }),
    };
  } catch {
    return finding;
  }
}
async function memoCandidate(
  finding: Finding,
  memo: VerifyMemoContext,
  sources: SourceFiles,
  documentation?: DocumentationInventoryResult,
): Promise<MemoCandidate | undefined> {
  if (finding.rule_id?.startsWith("docs:")) return undefined;
  const lineText = sources.get(finding.file)?.lines?.[finding.line - 1];
  if (lineText === undefined) return undefined;
  const records = documentation?.candidates.filter((item) => item.canonical_finding_id === finding.id) ?? [];
  if (records.some((record) => record.kind !== "repository_only")) return undefined;
  const fingerprint = findingFingerprint({
    repo: memo.repo,
    file: finding.file,
    ...(finding.rule_id ? { rule_id: finding.rule_id } : {}),
    kind: finding.kind,
    lineText,
  });
  const groups = records
    .map(
      (record) =>
        `${record.candidate_id}\u0000${record.group_id}\u0000${documentationCandidateDigest(record.finding)}`,
    )
    .sort();
  return {
    finding,
    key: {
      repo: memo.repo,
      fingerprint,
      head_line_text_hash: lineTextHash(lineText),
      model: memo.model,
      ...(records.length > 0
        ? {
            candidate_digest: createHash("sha256").update(groups.join("\u0001")).digest("hex"),
            documentation_policy_digest: documentationPolicyDigest(),
            inventory_prompt_digest: documentationPolicyDigest(),
            verifier_prompt_digest: verifierPromptDigest(),
            group_id: groups.join("\u0001"),
          }
        : {}),
    },
  };
}
function storeVerdicts(
  memo: VerifyMemoContext,
  batch: MemoCandidate[],
  byId: Map<string, VerifyVerdict>,
): void {
  for (const item of batch) {
    if (!item.key) continue;
    const verdict = byId.get(item.finding.id);
    if (!verdict) continue;
    if (verdict.line !== item.finding.line) continue;
    try {
      memo.memo.store({
        ...item.key,
        verdict: verdict.verdict,
        reason: verdict.reason,
        verified_at: new Date().toISOString(),
        final_receipt_digest:
          item.key.candidate_digest === undefined
            ? null
            : (documentationReceiptDigest(assessVerdict(item.finding, verdict).finding) ?? null),
      });
    } catch (error) {
      memo.memo.warn?.(`verifier memo store failed open: ${bounded(message(error))}`);
    }
  }
}

function memoCompatible(hit: VerdictMemoEntry, key: MemoKey, finding: Finding): boolean {
  if (key.candidate_digest === undefined) return true;
  const receipt = documentationReceiptDigest(
    assessVerdict(finding, { id: finding.id, verdict: hit.verdict, line: finding.line, reason: hit.reason })
      .finding,
  );
  return (
    hit.candidate_digest === key.candidate_digest &&
    hit.group_id === key.group_id &&
    hit.documentation_policy_digest === key.documentation_policy_digest &&
    hit.inventory_prompt_digest === key.inventory_prompt_digest &&
    hit.verifier_prompt_digest === key.verifier_prompt_digest &&
    hit.final_receipt_digest === receipt
  );
}
function lineTextHash(value: string): string {
  return createHash("sha256").update(normalizeLine(value)).digest("hex");
}
function normalizeLine(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/[\t ]+/g, " ")
    .trim();
}
function parseVerifier(
  text: string,
  batch: Finding[],
  documentation?: DocumentationInventoryResult,
): VerifyVerdict[] {
  const parsed = z.array(verdictSchema).parse(JSON.parse(extractJson(text))) as VerifyVerdict[];
  const wanted = new Set(batch.map((finding) => finding.id));
  const seen = new Set<string>();
  for (const verdict of parsed) {
    if (!wanted.has(verdict.id)) throw new Error("unknown verifier id");
    if (seen.has(verdict.id)) throw new Error("duplicate verifier id");
    seen.add(verdict.id);
  }
  if (seen.size !== wanted.size) throw new Error("missing verifier id");
  if (documentation) validateDocumentationVerdicts(parsed, documentation);
  return parsed;
}

function documentationEntries(verdict: VerifyVerdict): Record<string, unknown>[] {
  if (!verdict.documentation || typeof verdict.documentation !== "object")
    throw Error("missing documentation assessment");
  const entries = Array.isArray(verdict.documentation) ? verdict.documentation : [verdict.documentation];
  if (entries.some((entry) => !entry || typeof entry !== "object"))
    throw Error("invalid documentation assessment");
  return entries as Record<string, unknown>[];
}

function unknownDocumentationEntry(record: DocumentationCandidateRecord) {
  return {
    candidate_id: record.candidate_id,
    group_id: record.group_id,
    reason_source: "documentation" as const,
    evidence_claims: [],
    claims: [],
  };
}

function documentationRetryDiagnostic(
  error: unknown,
  batch: readonly Finding[],
  documentation?: DocumentationInventoryResult,
): string {
  const reason = message(error);
  if (!documentation) return bounded(reason);
  const ids = new Set(batch.map((finding) => finding.id));
  const roster = documentation.candidates
    .filter((record) => ids.has(record.canonical_finding_id))
    .slice(0, 5)
    .map((record) => {
      if (record.kind === "unknown")
        return `${record.canonical_finding_id}: ${record.candidate_id}/${record.group_id} host-owned`;
      const claims = record.claims
        .slice(0, 3)
        .map((claim) => claim.claim_id)
        .join(",");
      return `${record.canonical_finding_id}: ${record.candidate_id}/${record.group_id}${claims ? ` claims=${claims}` : ""}`;
    })
    .join("; ");
  const diagnostic = `${reason}; required host-owned roster: ${roster}`;
  const suffix = "… truncated; reference original roster";
  return diagnostic.length <= 800 ? diagnostic : `${diagnostic.slice(0, 800 - suffix.length)}${suffix}`;
}

export function validateDocumentationVerdicts(
  verdicts: readonly VerifyVerdict[],
  documentation: DocumentationInventoryResult,
): void {
  const evidence = new Map(documentation.evidence.map((item) => [item.evidence_id, item]));
  const links = new Set(documentation.links.map((item) => `${item.claim_id}\u0000${item.evidence_id}`));
  const records = new Map<string, DocumentationCandidateRecord[]>();
  for (const record of documentation.candidates)
    records.set(record.canonical_finding_id, [...(records.get(record.canonical_finding_id) ?? []), record]);
  for (const verdict of verdicts) {
    const expected = records.get(verdict.id) ?? [];
    if (expected.length === 0) {
      if (verdict.documentation !== undefined) throw Error("unexpected documentation assessment");
      continue;
    }
    const entries = verdict.documentation === undefined ? [] : documentationEntries(verdict);
    const seen = new Set<string>();
    for (const value of entries) {
      const record = expected.find(
        (item) => item.candidate_id === value.candidate_id && item.group_id === value.group_id,
      );
      if (!record) throw Error("unlisted documentation candidate");
      const identity = `${record.candidate_id}\u0000${record.group_id}`;
      if (seen.has(identity)) throw Error("duplicate documentation candidate");
      seen.add(identity);
      if (record.kind === "unknown") continue;
      if (value.receipt_digest !== undefined || !Array.isArray(value.claims))
        throw Error("invalid documentation assessment fields");
      const provenance = {
        reason_source: value.reason_source ?? verdict.reason_source,
        evidence_claims: value.evidence_claims ?? verdict.evidence_claims,
      };
      if (!validDocumentationProvenance(provenance, record)) throw Error("documentation provenance mismatch");
      const claims = new Map(record.claims.map((claim) => [claim.claim_id, claim]));
      if (value.claims.length !== claims.size) throw Error("missing documentation claim");
      const claimed = new Set<string>();
      for (const item of value.claims) {
        if (!item || typeof item !== "object") throw Error("invalid documentation claim");
        const claim = item as Record<string, unknown>;
        const id = claim.claim_id;
        const disposition = claim.disposition;
        if (typeof id !== "string" || !claims.has(id) || claimed.has(id))
          throw Error("foreign documentation claim");
        claimed.add(id);
        if (disposition === "affirmative") {
          const source = typeof claim.evidence_id === "string" ? evidence.get(claim.evidence_id) : undefined;
          if (
            !source ||
            claim.excerpt !== source.excerpt ||
            !links.has(`${id}\u0000${source.evidence_id}`) ||
            source.version !== claims.get(id)?.resolved_version
          )
            throw Error("forged documentation evidence");
        } else if (disposition !== "negative" && disposition !== "unknown")
          throw Error("invalid documentation claim");
        else if (claim.evidence_id !== undefined || claim.excerpt !== undefined)
          throw Error("foreign documentation evidence");
      }
    }
    if (
      expected.some(
        (record) => record.kind !== "unknown" && !seen.has(`${record.candidate_id}\u0000${record.group_id}`),
      )
    )
      throw Error("missing documentation candidate");
  }
}

function validDocumentationProvenance(
  value: { reason_source?: unknown; evidence_claims?: unknown },
  record: DocumentationCandidateRecord,
): boolean {
  if (!Array.isArray(value.evidence_claims)) return false;
  const refs = new Set(value.evidence_claims);
  if (refs.size !== value.evidence_claims.length) return false;
  if (record.kind === "repository_only") return value.reason_source === "repository" && refs.size === 0;
  const claimIds = new Set(record.claims.map((claim) => claim.claim_id));
  return (
    value.reason_source === "documentation" &&
    refs.size === claimIds.size &&
    [...refs].every((id) => claimIds.has(id))
  );
}

export function documentationUpdate(
  input: DocumentationInventoryResult,
  batch: readonly Finding[],
  verdicts: readonly VerifyVerdict[],
): {
  assessments: readonly DocumentationAssessment[];
  candidates: readonly DocumentationCandidateRecord[];
} {
  const byId = new Map(verdicts.map((item) => [item.id, item]));
  const ids = new Set(batch.map((item) => item.id));
  const assessments: DocumentationAssessment[] = [];
  const candidates = input.candidates.flatMap((record) => {
    if (!ids.has(record.canonical_finding_id)) return [];
    const verdict = byId.get(record.canonical_finding_id);
    if (!verdict) return [];
    const entry =
      record.kind === "unknown"
        ? unknownDocumentationEntry(record)
        : documentationEntries(verdict).find(
            (item) => item.candidate_id === record.candidate_id && item.group_id === record.group_id,
          );
    if (!entry) return [];
    const base = batch.find((item) => item.id === record.canonical_finding_id) ?? record.finding;
    const finding = assessVerdict(base, { ...verdict, id: base.id }).finding;
    const receipt = documentationReceiptDigest(finding);
    for (const raw of entry.claims as Array<Record<string, unknown>>) {
      const claim_id = String(raw.claim_id);
      if (raw.disposition === "affirmative")
        assessments.push({
          candidate_id: record.candidate_id,
          digest: receipt ?? "",
          claim_id,
          disposition: "affirmative",
          evidence_id: String(raw.evidence_id),
          excerpt: String(raw.excerpt),
        });
      else
        assessments.push({
          candidate_id: record.candidate_id,
          digest: receipt ?? "",
          claim_id,
          disposition: raw.disposition as "negative" | "unknown",
        });
    }
    return [{ ...record, digest: documentationCandidateDigest(finding), receipt_digest: receipt, finding }];
  });
  return { assessments, candidates };
}
function memoDocumentationUpdate(
  input: DocumentationInventoryResult,
  finding: Finding,
  hit: VerdictMemoEntry,
) {
  return documentationUpdate(
    input,
    [finding],
    [
      {
        id: finding.id,
        verdict: hit.verdict,
        line: finding.line,
        reason: hit.reason,
        documentation: input.candidates
          .filter((record) => record.canonical_finding_id === finding.id)
          .map((record) => ({
            candidate_id: record.candidate_id,
            group_id: record.group_id,
            reason_source: "repository",
            evidence_claims: [],
            claims: [],
          })),
      },
    ],
  );
}

function combineDocumentation(results: readonly Pick<VerifyStageResult, "documentation">[]) {
  const candidates = new Map<string, DocumentationCandidateRecord>();
  const assessments = new Map<string, DocumentationAssessment>();
  for (const result of results) {
    for (const candidate of result.documentation?.candidates ?? []) {
      const prior = candidates.get(candidate.candidate_id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(candidate))
        throw Error("conflicting documentation candidate update");
      candidates.set(candidate.candidate_id, candidate);
    }
    for (const assessment of result.documentation?.assessments ?? []) {
      const prior = assessments.get(assessment.claim_id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(assessment))
        throw Error("conflicting documentation assessment update");
      assessments.set(assessment.claim_id, assessment);
    }
  }
  return { assessments: [...assessments.values()], candidates: [...candidates.values()] };
}

function invalidKind(error: unknown): "missing" | "invalid" {
  return message(error) === "missing verifier id" ? "missing" : "invalid";
}

function fill(
  template: string,
  input: ReviewInput,
  batch: Finding[],
  context: { learnings?: Learning[]; toolHints?: string },
  documentation?: DocumentationInventoryResult,
): string {
  const values: Record<string, string> = {
    repo: input.repo,
    head_sha: input.head_sha,
    learnings: renderLearnings(context.learnings),
    tool_hints: bounded(context.toolHints ?? "Use only read-only tools listed by the active provider."),
    static_findings: "Static/risk findings are verified outside this stage.",
    findings_json: JSON.stringify(batch.map(candidate), null, 2),
    documentation_json: JSON.stringify(
      documentationPromptProjection(documentation, new Set(batch.map((finding) => finding.id))),
      null,
      2,
    ),
  };
  for (const match of template.matchAll(/{{([a-z_]+)}}/g)) {
    const key = match[1];
    if (!key || !(key in values)) throw new Error("unknown verifier prompt placeholder");
  }
  return template.replace(/{{([a-z_]+)}}/g, (_placeholder, key: string) => values[key] ?? "");
}

function candidate(finding: Finding) {
  return {
    id: finding.id,
    source: finding.source,
    severity: finding.severity,
    file: finding.file,
    line: finding.line,
    end_line: finding.end_line,
    rule_id: finding.rule_id,
    title: finding.title,
    body: bounded(finding.body),
    suggestion: finding.suggestion ? bounded(finding.suggestion) : undefined,
    seen_in: finding.seen_in,
  };
}
function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}
function bounded(value: string): string {
  return value.length > 800 ? `${value.slice(0, 800)}…` : value;
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
}
