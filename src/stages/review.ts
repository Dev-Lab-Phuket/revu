import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import picomatch from "picomatch";
import { z } from "zod";
import correctnessPrompt from "../../prompts/correctness.md" with { type: "text" };
import guidelinesPrompt from "../../prompts/guidelines.md" with { type: "text" };
import maintainabilityPrompt from "../../prompts/maintainability.md" with { type: "text" };
import repairPromptBytes from "../../prompts/review-repair.md" with { type: "text" };
import securityPrompt from "../../prompts/security.md" with { type: "text" };
import securityLensPrompt from "../../prompts/security-lens.md" with { type: "text" };
import type { ReviewerEffort } from "../config.ts";
import { chunkReviewInput, isReportableSpan, projectOwnedRows } from "../input/chunk.ts";
import { type DocsContract, docsContractOwns, validateDocsContractTask } from "../input/docs-contract.ts";
import {
  type ChunkDocumentation,
  type DocumentationByChunk,
  gateChunkDocumentationFinding,
} from "../input/docs-drift.ts";
import {
  type InputPackContext,
  assembleInputPack,
  callerEvidenceStats,
  effectiveToolReadBudget,
  inputPackPromptDigest,
  prepareInputPack,
  promptDigest,
} from "../input/pack.ts";
import { isRepoRelativePath } from "../path.ts";
import { MAX_PROVENANCE_LOCATION_RANGES } from "../provenance.ts";
import type { ResolvedCustomAgent } from "../rules/custom-agents.ts";
import { CODEX_LOGIN_EXPIRED } from "../runner/codex-auth.ts";
import {
  type RunFailureDiagnostic,
  type RunResult,
  type RunTelemetry,
  type Runner,
  type ToolTarget,
  fatalRunCode,
  partialRun,
  safeRunFailure,
  taskRunFailure,
} from "../runner/runner.ts";
import { findingFingerprint } from "../state/db.ts";
import type {
  Finding,
  Learning,
  MatchedRule,
  ReviewInput,
  Reviewer,
  ReviewerAttemptProvenance,
  ReviewerInstanceStats,
  ReviewerSamples,
  ReviewerTaskLocation,
  RiskReport,
  TaskCounts,
} from "../types.ts";
import { planCustomAgentTasks } from "./custom-agent-tasks.ts";
import { extractFencedJson, extractJson } from "./json-fence.ts";
import type { VerifyDisposition } from "./verify.ts";

export type ReviewerSource = Reviewer;

export interface ReviewConfig {
  source: ReviewerSource;
  model: string;
  required?: boolean;
  variant: ReviewerEffort;
  task_timeout_ms?: number;
  max_turns?: number;
}

export interface CustomAgentReviewOptions {
  agents: readonly ResolvedCustomAgent[];
  reviewer: ReviewConfig;
}
export interface ReviewFailure {
  source: ReviewerSource;
  message: string;
}
export interface ReviewStageResult {
  findings: Finding[];
  attempts: number;
  tokens_est: number;
  steps: number;
  cached_input_tokens?: number;
  usage: RunResult["usage"];
  usageComplete: boolean;
  usageDetailsComplete?: boolean | undefined;
  cacheReadComplete?: boolean;
  sessionId?: string;
  backend?: RunResult["backend"];
  endpoint?: RunResult["endpoint"];
  provider?: RunResult["provider"];
  billing?: RunResult["billing"];
  fallback_from?: RunResult["fallback_from"];
  cost_reported?: RunResult["cost_reported"];
  failures?: ReviewFailure[];
  failure?: ReviewTaskFailure;
  failureClassification?: RunFailureDiagnostic;
  infrastructureErrors?: { task_ids: string[]; message: string }[];
  instances?: ReviewerInstanceStats[];
  skipped?: Partial<Record<ReviewerSource, number>> | undefined;
  attributions: Map<string, { chunk_id: string }>;
  attribution?: ReviewAttribution;
  provenance?: { attempts?: ReviewerAttemptProvenance[] };
  task_counts?: TaskCounts;
  complete?: boolean;
  timed_out?: boolean;
  finalized_after_cap?: boolean;
  variant_ignored?: boolean;
  effective_effort?: RunResult["effective_effort"];
  variant_downgraded?: boolean;
}

export interface ReviewTaskFailure extends RunFailureDiagnostic {
  stage: "review";
  task_id: string;
  model: string;
}

export interface ReviewTaskIdentity {
  reviewer: ReviewerSource;
  model: string;
  variant: ReviewerEffort;
  chunk_id: string;
  kind: "ordinary" | "body" | "file-level";
  task_id: string;
  classification?: ReturnType<typeof chunkReviewInput>[number]["chunk"]["classification"];
  classification_mix?: ReturnType<typeof chunkReviewInput>[number]["chunk"]["classification_mix"];
  chunk_index: number;
  sample_index: number;
  task_index: number;
  custom_agent_identity?: ResolvedCustomAgent["identity"];
  custom_agent_name?: string;
  security_lens?: true;
  /** Host-selected docs-contract digest, never repository-authored instructions. */
  docs_contract?: string;
}
export interface ReviewTaskObservation {
  identity: ReviewTaskIdentity;
  attempted: boolean;
  skipped: boolean;
  successful: boolean;
  skip_reason?: ReviewTaskSkipReason;
  findings: Finding[];
}
export interface ReviewChunkGroup {
  reviewer: ReviewerSource;
  model: string;
  variant: ReviewerEffort;
  chunk_id: string;
  chunk_index: number;
  custom_agent_identity?: ResolvedCustomAgent["identity"];
  expected_samples: number;
  terminal_samples: number;
  completed_samples: number;
  successful_samples: number;
  complete: boolean;
  successful: boolean;
}
export interface ReviewAttribution {
  observations: ReviewTaskObservation[];
  groups: ReviewChunkGroup[];
  contributors: Record<string, { raw_id: string; identity: ReviewTaskIdentity }[]>;
}

class ReviewRunError extends Error {
  constructor(
    readonly cause: unknown,
    readonly result: ReviewStageResult,
  ) {
    super(reviewFailureMessage(cause));
  }
}

const attemptedResults = new WeakSet<ReviewStageResult>();
function recordAttempted(result: ReviewStageResult, attempted: boolean): ReviewStageResult {
  if (attempted) attemptedResults.add(result);
  return result;
}
export function partialReview(error: unknown): ReviewStageResult | undefined {
  return error instanceof ReviewRunError ? error.result : undefined;
}
export interface ReviewProgress {
  effective_effort?: RunResult["effective_effort"];
  variant_ignored?: boolean;
  variant_downgraded?: boolean;
  failure?: ReviewTaskFailure;
  stage: "review";
  completed: number;
  total: number;
  reviewer: ReviewerSource;
  chunk: number;
  sample: number;
  kind: ReviewTaskIdentity["kind"];
  chunk_id: string;
  task_id: string;
  duration_ms: number;
  findings_n: number;
  tokens_est: number;
  usage: RunResult["usage"];
  usage_detail_complete?: boolean;
  cached_input_tokens?: number;
  model: string;
  variant: ReviewTaskIdentity["variant"];
  classification?: ReviewTaskIdentity["classification"];
  remaining_est_ms: number;
  provenance?: ReviewerInstanceStats["provenance"];
  current_turns?: number;
  max_turns?: number;
  timed_out?: boolean;
  finalized_after_cap?: boolean;
}

export interface ReviewTaskTurnProgress extends ReviewTaskIdentity {
  current_turns: number;
  max_turns: number;
}
export interface ReviewPlan {
  profile?: ReviewFanoutOptions["profile"];
  chunks: number;
  reviewers: ReviewerSource[];
  samples: ReviewerSamples;
  reviewRuns: number;
}
export interface ReviewTaskPlan {
  tasks: ReviewTaskIdentity[];
  runnable: ReviewTaskIdentity[];
  skipped: Partial<Record<ReviewerSource, number>>;
  skippedTaskIds: number[];
}

export type ReviewTaskSkipReason =
  | "policy:test"
  | "policy:docs-config"
  | "guidelines:no-context"
  | "gate:skip";

export type PlannedReviewTask = Omit<ReviewTaskIdentity, "classification" | "classification_mix"> & {
  classification: NonNullable<ReviewTaskIdentity["classification"]>;
  classification_mix: NonNullable<ReviewTaskIdentity["classification_mix"]>;
  runnable: boolean;
  skip_reason?: ReviewTaskSkipReason;
};

export interface ReviewTaskRoutingPlan {
  tasks: PlannedReviewTask[];
  runnable: PlannedReviewTask[];
  skipped: PlannedReviewTask[];
  logicalRuns: number;
  runnableRuns: number;
  skippedByReviewer: Partial<Record<ReviewerSource, number>>;
}

export interface SecondSampleDecision {
  answer: { p_true: number } | { probs: Record<string, number> } | null;
  mode: "active" | "shadow" | "off";
  rowId: string | null;
}

export interface ReviewRouting {
  reviewTests: "full" | "cheap" | "skip";
  correctnessTestsModel: string;
  singleSampleCorrectness?: boolean;
  largePr?: boolean;
  secondSample?: "all" | "risk";
  risk?: RiskReport | undefined;
  securityPaths?: ReadonlySet<string>;
  securityMode?: "separate" | "lens";
  secondSampleDecisions?: ReadonlyMap<string, SecondSampleDecision>;
  secondSampleThreshold?: number;
  onSecondSampleUsed?: (rowId: string | null) => void;
}

export interface ReviewTaskRoutingInput extends ReviewRouting {
  chunks: ReturnType<typeof chunkReviewInput>;
  reviewers: ReviewConfig[];
  rules: Map<string, MatchedRule[]>;
  learnings?: Learning[] | undefined;
  documentationByChunk?: DocumentationByChunk | undefined;
  profile?: ReviewFanoutOptions["profile"];
  customAgents?: CustomAgentReviewOptions;
}
export interface ReviewFanoutOptions {
  profile?: {
    samples: ReviewerSamples;
    chunk_max_files: number;
    chunk_max_lines: number;
    max_tool_reads: number;
    name?: string;
    max_tool_reads_explicit?: boolean;
    samples_explicit?: boolean;
    max_parallel: number;
    task_timeout_ms?: ReviewerSamples;
    max_turns?: Partial<Record<ReviewerSource, number>>;
  };
  maxParallel?: number;
  repoKey?: string;
  runId?: string;
  onReviewerOutput?: (output: { task_id: string; text: string; candidate_count: number | null }) => void;
  onReviewerOutputWarning?: () => void;
  onApplicationPrompt?: (output: { task_id: string; attempt: number; prompt: string }) => void;
  onApplicationPromptWarning?: () => void;
  onProgress?: ((progress: ReviewProgress) => void) | undefined;
  onInitialTurnProgress?: ((progress: ReviewTaskTurnProgress) => void) | undefined;
  now?: () => number;
  signal?: AbortSignal | undefined;
  telemetry?: RunTelemetry | undefined;
  assemblePack?: typeof assembleInputPack | undefined;
  exactChunks?: ReturnType<typeof chunkReviewInput>;
  captureAttribution?: boolean;
  selectTask?: (task: Readonly<ReviewTaskIdentity>) => "run" | "reuse";
  routing?: ReviewRouting;
  routingPlan?: ReviewTaskRoutingPlan;
  documentationByChunk?: DocumentationByChunk;
  docsContract?: DocsContract;
  onDocsContractDropped?: (count: number) => void;
  customAgents?: CustomAgentReviewOptions;
  allowMissingFindingIds?: boolean;
}

export type RoutedReviewFanoutOptions =
  | (ReviewFanoutOptions & { routing: ReviewRouting; routingPlan?: ReviewTaskRoutingPlan })
  | (ReviewFanoutOptions & { routingPlan: ReviewTaskRoutingPlan; routing?: ReviewRouting });

const reviewerSources = ["correctness", "guidelines", "security", "maintainability"] as const;
const rolePrompts: Partial<Record<string, string>> = {
  correctness: correctnessPrompt,
  guidelines: guidelinesPrompt,
  security: securityPrompt,
  maintainability: maintainabilityPrompt,
};

export function reviewPromptDigest(): string {
  return promptDigest(
    "revu-review-renderer-v2",
    inputPackPromptDigest(),
    correctnessPrompt,
    guidelinesPrompt,
    securityPrompt,
    repairPromptBytes,
  );
}

export function maintainabilityPromptDigest(): string {
  return promptDigest("revu-maintainability-v1", maintainabilityPrompt);
}

export function securityLensPromptDigest(): string {
  return promptDigest("revu-security-lens-v1", securityLensPrompt);
}

export function cacheAffinityKey(runId: string, model?: string, variant?: string): string {
  return createHash("sha256")
    .update(`revu-cache-affinity\0v1\0${runId}\0${model ?? ""}\0${variant ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}
const findingBaseSchema = z
  .object({
    id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i),
    source: z.enum(reviewerSources),
    kind: z.enum(["bug", "rule-violation", "test-gap", "security", "lint"]),
    severity: z.enum(["critical", "high", "medium", "low"]),
    file: z.string().refine(isRepoRelativePath, "file must be repo-relative"),
    line: z.number().int().positive(),
    end_line: z.number().int().positive().optional(),
    rule_id: z.string().optional(),
    title: z.string().min(1),
    body: z.string().min(1),
    suggestion: z.string().optional(),
    suggestion_base: z.string().optional().catch(undefined),
    confidence: z.number().min(0).max(1),
    fingerprint: z.string().optional(),
    verdict: z.enum(["real", "false", "unsure", "n/a"]),
    seen_in: z.object({ count: z.number().int().positive(), total: z.number().int().positive() }).optional(),
  })
  .refine((f) => f.end_line === undefined || f.end_line >= f.line, "end_line must be >= line")
  .transform((finding) => {
    if (finding.suggestion_base !== undefined) return finding;
    const { suggestion_base: _base, ...rest } = finding;
    return rest;
  });

export async function runCorrectnessReview(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  runner: Runner,
  model: string,
  variant: ReviewerEffort,
  context?: InputPackContext,
): Promise<ReviewStageResult> {
  try {
    return await runSingleReview(
      input,
      rules,
      runner,
      { source: "correctness", model, variant, required: true },
      context,
    );
  } catch (error) {
    throw error instanceof ReviewRunError ? error.cause : error;
  }
}
export function planReviewRuns(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  reviewers: ReviewConfig[],
  context: InputPackContext | undefined,
  options: RoutedReviewFanoutOptions,
): ReviewPlan {
  const customAgents = customAgentOptions(options.customAgents);
  if (
    input.hunks.length === 0 ||
    (reviewers.length === 0 &&
      !customAgents?.agents.length &&
      !options.routingPlan?.tasks.some((task) => task.custom_agent_identity))
  )
    return { chunks: 0, reviewers: [], samples: sampleMap(options.profile, reviewers), reviewRuns: 0 };
  const profile = options.profile;
  const chunks =
    options.exactChunks ??
    chunkReviewInput(input, rules, {
      maxFiles: profile?.chunk_max_files ?? Math.max(1, input.changed_files.length),
      maxDiffLines: profile?.chunk_max_lines ?? Number.MAX_SAFE_INTEGER,
    });
  const routing = routingPlanFor(
    chunks,
    reviewers,
    rules,
    context?.learnings,
    options.documentationByChunk,
    profile,
    options,
  );
  return {
    ...(profile ? { profile } : {}),
    chunks: chunks.length,
    reviewers: [...new Set(routing.runnable.map((task) => task.reviewer))],
    samples: sampleMap(profile, reviewers),
    reviewRuns: routing.runnableRuns,
  };
}
export async function runConfiguredReviews(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  runner: Runner,
  reviewers: ReviewConfig[],
  context: InputPackContext | undefined,
  options: RoutedReviewFanoutOptions,
): Promise<ReviewStageResult> {
  const customAgents = customAgentOptions(options.customAgents);
  if (
    input.hunks.length === 0 ||
    (reviewers.length === 0 &&
      !customAgents?.agents.length &&
      !options.routingPlan?.tasks.some((task) => task.custom_agent_identity))
  )
    return emptyResult();
  const profile = options.profile;
  const assemblePack = options.assemblePack ?? assembleInputPack;
  const chunks =
    options.exactChunks ??
    chunkReviewInput(input, rules, {
      maxFiles: profile?.chunk_max_files ?? Math.max(1, input.changed_files.length),
      maxDiffLines: profile?.chunk_max_lines ?? Number.MAX_SAFE_INTEGER,
    });
  const routing = routingPlanFor(
    chunks,
    reviewers,
    rules,
    context?.learnings,
    options.documentationByChunk,
    profile,
    options,
  );
  const tasks = materializeRoutedTasks(
    routing,
    chunks,
    reviewers,
    options.documentationByChunk,
    customAgents,
  );
  const skipped = routing.skippedByReviewer;
  const reusedTaskIds = new Set(
    routing.runnable.filter((task) => options.selectTask?.(task) === "reuse").map((task) => task.task_index),
  );
  const runnableTasks = tasks.filter((task) => task.runnable && !reusedTaskIds.has(task.index));
  let completed = 0;
  let durationTotal = 0;
  const total = runnableTasks.length;
  const parallelism = Math.max(
    1,
    Math.trunc(options.maxParallel ?? profile?.max_parallel ?? reviewers.length),
  );
  const groups = new Map<string, (typeof tasks)[number][]>();
  for (const task of runnableTasks) {
    const key = [
      task.chunk.chunk.id,
      task.reviewer.source,
      task.reviewer.model,
      task.reviewer.variant,
      task.identity.custom_agent_identity ?? "",
    ].join("\0");
    groups.set(key, [...(groups.get(key) ?? []), task]);
  }
  const fatalController = new AbortController();
  // Samples within a group are sequential; only concurrent groups need sibling cancellation.
  const stageSignal =
    parallelism > 1 && groups.size > 1
      ? options.signal
        ? AbortSignal.any([options.signal, fatalController.signal])
        : fatalController.signal
      : options.signal;
  const { limit, cancel, dispose } = createLimiter(parallelism, stageSignal);
  const prepared = options.assemblePack ? undefined : prepareInputPack(input, rules, context);
  let terminalError: unknown;
  let terminalFailure: ReviewTaskFailure | undefined;
  const infrastructureErrors: NonNullable<ReviewStageResult["infrastructureErrors"]> = [];
  let hasFirstInfrastructureError = false;
  let firstInfrastructureError: unknown;
  const infrastructureError = (taskId: string, error: unknown) => {
    if (!hasFirstInfrastructureError) {
      hasFirstInfrastructureError = true;
      firstInfrastructureError = error;
    }
    infrastructureErrors.push({
      task_ids: [taskId],
      message: bounded(String(error instanceof Error ? error.message : error)),
    });
  };
  const runTask = async (task: (typeof tasks)[number]) => {
    const started = (options.now ?? Date.now)();
    const identity = task.identity;
    const toolTargets =
      !task.customAgent && (task.reviewer.source === "correctness" || task.reviewer.source === "security")
        ? emptyToolTargetSink()
        : undefined;
    let result: ReviewStageResult;
    let runError: unknown;
    try {
      const contract = identity.docs_contract ? options.docsContract : undefined;
      if (identity.docs_contract) {
        if (!contract) throw new Error("missing docsContract data");
        validateDocsContractTask(identity, task.chunk, contract);
      }
      const { classifications: _compact, full_hunks: _full, ...fullContext } = context ?? {};
      const { documentation: _documentation, ...runContext } = (contract ? fullContext : context) ?? {};
      const documentation = task.documentation;
      const taskContext = {
        ...runContext,
        chunk: task.chunk,
        reviewer: task.reviewer.source,
        ...(documentation ? { documentation: documentation.projection } : {}),
        ...(task.customAgent
          ? {
              customAgent: {
                identity: task.customAgent.identity,
                name: task.customAgent.name,
                instructions: task.customAgent.instructions,
                custom_agents_hash: task.customAgent.custom_agents_hash,
              },
            }
          : {}),
      };
      const toolReadBudget = effectiveToolReadBudget(input, taskContext, profile);
      const packContext = { ...taskContext, toolReadBudget };
      const timeoutMs = task.reviewer.task_timeout_ms ?? profile?.task_timeout_ms?.[task.reviewer.source];
      const maxTurns =
        task.reviewer.max_turns ?? profile?.max_turns?.[task.reviewer.source] ?? toolReadBudget + 5;
      let initialTurnReported = false;
      const onInitialTurn = options.onInitialTurnProgress
        ? (current_turns: number) => {
            if (initialTurnReported) return;
            initialTurnReported = true;
            try {
              options.onInitialTurnProgress?.({ ...identity, current_turns, max_turns: maxTurns });
            } catch (error) {
              infrastructureError(identity.task_id, error);
            }
          }
        : undefined;
      const basePack = prepared
        ? prepared.render(packContext)
        : await assemblePack(input, rules, packContext);
      const pack = contract ? `${basePack}\n\n${contract.block}` : basePack;
      result = await runReviewWithPack(
        input,
        runner,
        task.reviewer,
        pack,
        stageSignal,
        options.telemetry,
        onInitialTurn,
        timeoutMs,
        maxTurns,
        toolReadBudget,
        options.runId
          ? cacheAffinityKey(options.runId, task.reviewer.model, task.reviewer.variant)
          : undefined,
        (error) => infrastructureError(identity.task_id, error),
        options.allowMissingFindingIds,
        identity.security_lens === true,
        toolTargets,
        (text, candidate_count) =>
          options.onReviewerOutput?.({ task_id: identity.task_id, text, candidate_count }),
        options.onReviewerOutputWarning,
        options.onApplicationPrompt
          ? (attempt, prompt) => options.onApplicationPrompt?.({ task_id: identity.task_id, attempt, prompt })
          : undefined,
        options.onApplicationPromptWarning,
      );
      const findings = gateTaskDocumentationFindings(
        task,
        result.findings.filter(
          (finding) => taskOwnsFinding(task, finding) && (!contract || docsContractOwns(contract, finding)),
        ),
      );
      const customAgent = task.customAgent;
      if (contract) {
        const dropped = result.findings.filter((finding) => !docsContractOwns(contract, finding)).length;
        if (dropped) {
          try {
            options.onDocsContractDropped?.(dropped);
          } catch (error) {
            infrastructureError(identity.task_id, error);
          }
        }
      }
      result = {
        ...result,
        findings: customAgent
          ? findings.map((finding) => ({ ...finding, custom_agent_name: customAgent.name }))
          : findings,
      };
    } catch (error) {
      runError = error;
      result = failure(task.reviewer.source, error);
      if (fatalRunCode(error)) {
        if (!terminalFailure) {
          terminalFailure = {
            stage: "review",
            task_id: identity.task_id,
            model: identity.model,
            ...taskRunFailure(error),
          };
          terminalError = error;
        }
        const cancellation = new Error("review cancelled after sibling terminal failure", { cause: error });
        cancel(cancellation);
        fatalController.abort(cancellation);
      } else if (options.signal?.aborted) terminalError ??= error;
    }
    const lastOutcome = result.provenance?.attempts?.at(-1)?.outcome;
    const failedAttempt =
      lastOutcome !== "cancelled" &&
      result.attempts > 0 &&
      ((result.task_counts?.failed ?? 0) > 0 || (result.failures?.length ?? 0) > 0);
    if (failedAttempt) {
      const classification =
        lastOutcome === "invalid_response"
          ? { reason_code: "invalid_response" as const }
          : {
              ...taskRunFailure(runError, options.signal?.aborted),
              ...result.failureClassification,
              ...(lastOutcome === "timeout" ? { reason_code: "timeout" as const } : {}),
            };
      result.failure = {
        ...classification,
        stage: "review",
        task_id: identity.task_id,
        model: identity.model,
      };
    }
    const duration = Math.max(0, (options.now ?? Date.now)() - started);
    durationTotal += duration;
    completed += 1;
    const provenance = provenanceForTask(task, result.provenance?.attempts);
    const callerEvidence = taskCallerEvidence(task);
    const evidence = callerEvidenceStats(callerEvidence);
    const redundantSearches =
      callerEvidence && evidence ? redundantCallerSearches(callerEvidence, provenance?.attempts) : undefined;
    const readTargets = readTargetStats(input, task, toolTargets);
    const instance: ReviewerInstanceStats = {
      reviewer: task.reviewer.source,
      chunk: task.chunkIndex + 1,
      sample: task.sampleIndex + 1,
      tokens_est: result.tokens_est,
      kind: identity.kind,
      chunk_id: identity.chunk_id,
      task_id: identity.task_id,
      model: task.reviewer.model,
      variant: identity.variant,
      ...(task.chunk.chunk.classification ? { classification: task.chunk.chunk.classification } : {}),
      ...(task.chunk.chunk.classification_mix
        ? { classification_mix: task.chunk.chunk.classification_mix }
        : {}),
      ...(!cacheKnown(result) ? {} : { cached_input_tokens: result.cached_input_tokens }),
      ...(result.usage ? { usage: result.usage } : {}),
      usage_complete: result.usageComplete,
      ...(result.usageDetailsComplete === undefined
        ? {}
        : { usage_detail_complete: result.usageDetailsComplete }),
      ...(result.cacheReadComplete === undefined ? {} : { cache_read_complete: result.cacheReadComplete }),
      ...(result.sessionId ? { session_id: result.sessionId } : {}),
      ...(result.backend ? { backend: result.backend } : {}),
      ...(result.endpoint ? { endpoint: result.endpoint } : {}),
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.billing ? { billing: result.billing } : {}),
      ...(result.fallback_from ? { fallback_from: result.fallback_from } : {}),
      ...(result.cost_reported === undefined ? {} : { cost_reported: result.cost_reported }),
      ...(provenance ? { provenance } : {}),
      ...(evidence ? { evidence } : {}),
      ...(redundantSearches === undefined ? {} : { redundant_searches: redundantSearches }),
      ...(readTargets ? { read_targets: readTargets.counts } : {}),
      ...(readTargets?.incomplete ? { read_targets_incomplete: true } : {}),
      ...(result.timed_out ? { timed_out: true } : {}),
      ...(result.finalized_after_cap ? { finalized_after_cap: true } : {}),
      ...(result.effective_effort ? { effective_effort: result.effective_effort } : {}),
      ...(result.variant_downgraded ? { variant_downgraded: true } : {}),
      ...(result.variant_ignored ? { variant_ignored: true } : {}),
    };
    try {
      options.onProgress?.({
        completed,
        total,
        reviewer: task.reviewer.source,
        chunk: task.chunkIndex + 1,
        sample: task.sampleIndex + 1,
        kind: identity.kind,
        chunk_id: identity.chunk_id,
        task_id: identity.task_id,
        stage: "review",
        ...(failedAttempt && result.failure ? { failure: result.failure } : {}),
        duration_ms: duration,
        findings_n: result.findings.length,
        tokens_est: result.tokens_est,
        usage: result.usage,
        ...(instance.usage_detail_complete === undefined
          ? {}
          : { usage_detail_complete: instance.usage_detail_complete }),
        model: task.reviewer.model,
        variant: identity.variant,
        ...(instance.effective_effort ? { effective_effort: instance.effective_effort } : {}),
        ...(instance.variant_ignored ? { variant_ignored: true } : {}),
        ...(instance.variant_downgraded ? { variant_downgraded: true } : {}),
        ...(task.chunk.chunk.classification ? { classification: task.chunk.chunk.classification } : {}),
        ...(!cacheKnown(result) ? {} : { cached_input_tokens: result.cached_input_tokens }),
        ...(instance.provenance ? { provenance: instance.provenance } : {}),
        ...(instance.timed_out ? { timed_out: true } : {}),
        ...(instance.finalized_after_cap ? { finalized_after_cap: true } : {}),
        remaining_est_ms: Math.round(((durationTotal / completed) * (total - completed)) / parallelism),
      });
    } catch (error) {
      infrastructureError(identity.task_id, error);
    }
    if (options.signal?.aborted && runError) terminalError ??= runError;
    return { task, result, instance };
  };
  const settled: Awaited<ReturnType<typeof runTask>>[] = [];
  const orderedGroups = [...groups.values()];
  let rejectedError: unknown;
  try {
    const groupResults = await Promise.allSettled(
      orderedGroups.map(async (group) => {
        for (const task of group.sort((a, b) => a.sampleIndex - b.sampleIndex))
          settled.push(await limit(() => runTask(task)));
      }),
    );
    for (const [index, groupResult] of groupResults.entries()) {
      if (groupResult.status !== "rejected") continue;
      rejectedError ??= groupResult.reason;
      if (!hasFirstInfrastructureError) {
        hasFirstInfrastructureError = true;
        firstInfrastructureError = groupResult.reason;
      }
      const task_ids = (orderedGroups[index] ?? [])
        .filter((task) => !settled.some((item) => item.task.index === task.index))
        .map((task) => reviewTaskIdentity(task).task_id);
      infrastructureErrors.push({ task_ids, message: bounded(message(groupResult.reason)) });
    }
  } finally {
    dispose();
  }
  settled.sort((a, b) => a.task.index - b.task.index);
  const findingTasks = new Map<string, (typeof tasks)[number]>();
  const out = settled.reduce<ReviewStageResult>(
    (acc, item) => {
      const findings = item.result.findings.map((finding) => {
        const id = randomUUID();
        findingTasks.set(id, item.task);
        acc.attributions.set(id, chunkAttribution(item.task.chunk));
        return { ...finding, id };
      });
      return {
        findings: [...acc.findings, ...findings],
        attributions: acc.attributions,
        attempts: acc.attempts + item.result.attempts,
        tokens_est: acc.tokens_est + item.result.tokens_est,
        ...cacheStats(...(acc.attempts ? [acc] : []), item.result),
        usage: acc.attempts ? addUsage(acc.usage, item.result.usage) : item.result.usage,
        usageComplete: acc.usageComplete && item.result.usageComplete,
        usageDetailsComplete:
          acc.usageDetailsComplete === false || item.result.usageDetailsComplete === false
            ? false
            : (item.result.usageDetailsComplete ?? acc.usageDetailsComplete),
        steps: acc.steps + item.result.steps,
        failures: [...(acc.failures ?? []), ...(item.result.failures ?? [])],
        ...(addSkipped(acc.skipped, item.result.skipped)
          ? { skipped: addSkipped(acc.skipped, item.result.skipped) }
          : {}),
        instances: [...(acc.instances ?? []), item.instance],
      };
    },
    { ...emptyResult(), skipped },
  );
  const terminal = settled.filter(
    (item) =>
      item.result.attempts > 0 &&
      !item.result.provenance?.attempts?.some((attempt) => attempt.outcome === "cancelled"),
  );
  const task_counts = {
    planned: tasks.length,
    completed: terminal.length + routing.skipped.length + reusedTaskIds.size,
    successful: terminal.filter((item) => (item.result.failures?.length ?? 0) === 0).length,
    failed: terminal.filter((item) => (item.result.failures?.length ?? 0) > 0).length,
  };
  const complete = reviewers
    .filter((reviewer) => reviewer.required)
    .every((reviewer) =>
      tasks
        .filter((task) => task.reviewer.source === reviewer.source)
        .every(
          (task) =>
            !task.runnable ||
            reusedTaskIds.has(task.index) ||
            settled.some(
              (item) =>
                item.task.index === task.index &&
                item.result.attempts > 0 &&
                (item.result.failures?.length ?? 0) === 0,
            ),
        ),
    );
  const accounted = {
    ...out,
    ...(terminalFailure ? { failure: terminalFailure } : {}),
    task_counts,
    complete: complete && infrastructureErrors.length === 0 && !fatalRunCode(terminalError),
    ...(infrastructureErrors.length ? { infrastructureErrors } : {}),
  };
  const deferredError = fatalRunCode(terminalError)
    ? terminalError
    : options.signal?.aborted
      ? (options.signal.reason ?? terminalError ?? rejectedError ?? new Error("aborted"))
      : hasFirstInfrastructureError
        ? firstInfrastructureError
        : (terminalError ?? rejectedError);
  const hasDeferredError =
    options.signal?.aborted === true ||
    hasFirstInfrastructureError ||
    terminalError !== undefined ||
    rejectedError !== undefined;
  let findings = out.findings;
  let contributorIds: Map<string, string[]> | undefined;
  if (profile || tasks.some((task) => task.chunk.work?.kind && task.chunk.work.kind !== "ordinary")) {
    if (options.captureAttribution) {
      const deduped = await dedupeFindingsWithAttribution(
        input,
        out.findings,
        profile,
        runnableTasks.map((task) => ({ ...task, security_lens: task.identity.security_lens })),
        findingTasks,
        options.repoKey,
      );
      findings = deduped.findings;
      contributorIds = deduped.contributorIds;
    } else
      findings = await dedupeFindings(
        input,
        out.findings,
        profile,
        runnableTasks.map((task) => ({ ...task, security_lens: task.identity.security_lens })),
        findingTasks,
        options.repoKey,
      );
  }
  const finalized = options.captureAttribution
    ? {
        ...accounted,
        findings,
        attribution: attributionFor(
          tasks,
          settled,
          out.findings,
          findings,
          skipped,
          contributorIds,
          reusedTaskIds,
        ),
      }
    : { ...accounted, findings };
  if (hasDeferredError) throw new ReviewRunError(deferredError, finalized);
  for (const reviewer of reviewers.filter((r) => r.required)) {
    const reviewerResults = settled.filter((item) => item.task.reviewer.source === reviewer.source);
    if (
      reviewerResults.length > 0 &&
      reviewerResults.every((item) => (item.result.failures?.length ?? 0) > 0)
    )
      throw new ReviewRunError(itemFailureMessage(reviewerResults[0]?.result, reviewer.source), finalized);
  }
  return finalized;
}
const correctnessLenses = [
  "contracts",
  "lifecycle",
  "error flow",
  "placeholders/drift",
  "persistence",
  "concurrency/ordering",
  "inputs and boundaries",
] as const;
const correctnessLensLine = new RegExp(
  `^(${[...correctnessLenses, "security"].join("|")}): checked, (none|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}(?: ?[,] ?[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12})*)$`,
);
export function parseFindings(
  text: string,
  source: ReviewerSource = "correctness",
  allowMissingFindingIds = false,
  securityLens = false,
): Finding[] {
  const parse = (value: string) =>
    z
      .array(
        findingBaseSchema.refine(
          (finding) =>
            finding.source === source &&
            (source !== "correctness" || securityLens || finding.kind !== "security") &&
            (source !== "maintainability" ||
              ((finding.severity === "medium" || finding.severity === "low") &&
                finding.kind === "bug" &&
                finding.rule_id === undefined)),
          "finding does not match reviewer mode",
        ),
      )
      .parse(allowMissingFindingIds ? supplyMissingFindingIds(value) : JSON.parse(value)) as Finding[];
  if (source !== "correctness") return parse(extractJson(text));
  try {
    const wrapped = stripCorrectnessLenses(text, securityLens);
    const findings = parse(extractJson(wrapped.text));
    const findingIds = new Set(findings.map((finding) => finding.id.toLowerCase()));
    if (wrapped.findingIds.some((id) => !findingIds.has(id.toLowerCase())))
      throw new Error("correctness lens id must match a finding id");
    return findings;
  } catch (error) {
    if (securityLens) throw error;
    const fenced = extractFencedJson(text);
    if (fenced === undefined) throw error;
    return parse(fenced);
  }
}
export function normalizeSecurityLensFindings(findings: Finding[], securityLens = false): Finding[] {
  return securityLens
    ? findings.map((finding) =>
        finding.source === "correctness" && finding.kind === "security"
          ? { ...finding, source: "security" }
          : finding,
      )
    : findings;
}

export function expectedSecurityLensSource(
  source: ReviewerSource,
  kind: Finding["kind"],
  securityLens = false,
): ReviewerSource {
  return source === "correctness" && securityLens && kind === "security" ? "security" : source;
}

function supplyMissingFindingIds(value: string): unknown {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) return parsed;
  return parsed.map((finding, index) => {
    if (!finding || typeof finding !== "object" || Object.hasOwn(finding, "id")) return finding;
    const digest = createHash("sha256")
      .update(JSON.stringify([finding, index]))
      .digest("hex");
    return {
      ...finding,
      id: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    };
  });
}
function stripCorrectnessLenses(text: string, securityLens = false): { text: string; findingIds: string[] } {
  const lenses = securityLens ? [...correctnessLenses, "security"] : correctnessLenses;
  const match = text.match(
    securityLens
      ? /^\s*<!-- lenses -->\r?\n((?:[^\r\n]*\r?\n){8})<!-- \/lenses -->[ \t\r\n]*/
      : /^\s*<!-- lenses -->\r?\n((?:[^\r\n]*\r?\n){7})<!-- \/lenses -->[ \t\r\n]*/,
  );
  if (!match) throw new Error("expected exactly one correctness lenses wrapper");
  const lines = match[1]?.trimEnd().split(/\r?\n/) ?? [];
  const parsed = lines.map((line) => correctnessLensLine.exec(line));
  if (
    lines.length !== lenses.length ||
    parsed.some((line) => !line) ||
    new Set(parsed.map((line) => line?.[1])).size !== lenses.length ||
    !lenses.every((lens) => parsed.some((line) => line?.[1] === lens))
  )
    throw new Error(`expected ${lenses.length} unique correctness lens lines`);
  return {
    text: text.slice(match[0].length),
    findingIds: parsed.flatMap((line) => (line?.[2] === "none" ? [] : (line?.[2]?.split(/ ?[,] ?/) ?? []))),
  };
}
async function runSingleReview(
  input: ReviewInput,
  rules: Map<string, MatchedRule[]>,
  runner: Runner,
  reviewer: ReviewConfig,
  context?: InputPackContext,
): Promise<ReviewStageResult> {
  if (input.hunks.length === 0) return emptyResult();
  return runReviewWithPack(
    input,
    runner,
    reviewer,
    await assembleInputPack(input, rules, { ...context, reviewer: reviewer.source }),
  );
}
async function runReviewWithPack(
  input: ReviewInput,
  runner: Runner,
  reviewer: ReviewConfig,
  pack: string,
  signal?: AbortSignal,
  telemetry?: RunTelemetry,
  onInitialTurn?: (currentTurns: number) => void,
  timeoutMs?: number,
  maxTurns?: number,
  toolBudget?: number,
  cacheKey?: string,
  onObserverError?: (error: unknown) => void,
  allowMissingFindingIds = false,
  securityLens = false,
  toolTargets?: ToolTargetSink,
  onOutput?: (text: string, candidateCount: number | null) => void,
  onOutputWarning?: () => void,
  onApplicationPrompt?: (attempt: number, prompt: string) => void,
  onApplicationPromptWarning?: () => void,
): Promise<ReviewStageResult> {
  const capturePrompt = (attempt: number, applicationPrompt: string) => {
    try {
      onApplicationPrompt?.(attempt, applicationPrompt);
    } catch {
      try {
        onApplicationPromptWarning?.();
      } catch {}
    }
  };
  const observe = (result: RunResult) => {
    let count: number | null = null;
    try {
      count = parseFindings(result.text, reviewer.source, allowMissingFindingIds, securityLens).length;
    } catch {}
    try {
      onOutput?.(result.text, count);
    } catch {
      // Diagnostic storage (and its warning sink) must not affect review/cache decisions.
      try {
        onOutputWarning?.();
      } catch {}
    }
  };
  let first: RunResult;
  let attempted = false;
  const prompt = await appendRoleInstructions(pack, reviewer.source, securityLens);
  const reviewTelemetry =
    (telemetry || onInitialTurn) &&
    ({
      ...telemetry,
      onRetry: (event: { agent: string; attempt: number; reason: string }) => {
        try {
          telemetry?.onRetry?.({ ...event, agent: reviewer.source });
        } catch (error) {
          onObserverError?.(error);
        }
      },
      onHeartbeat: (event: { agent: string; attempt: number; elapsed_ms: number }) => {
        try {
          telemetry?.onHeartbeat?.({ ...event, agent: reviewer.source });
        } catch (error) {
          onObserverError?.(error);
        }
      },
      onInitialTurn: (event) => {
        try {
          telemetry?.onInitialTurn?.({ ...event, agent: reviewer.source });
        } catch (error) {
          onObserverError?.(error);
        }
        try {
          onInitialTurn?.(event.turns);
        } catch (error) {
          onObserverError?.(error);
        }
      },
    } as RunTelemetry);
  throwIfAborted(signal);
  try {
    attempted = true;
    capturePrompt(1, prompt);
    first = await runWithTargets(
      runner,
      {
        agent: "reviewer",
        model: reviewer.model,
        variant: reviewer.variant,
        cwd: input.cwd,
        prompt,
        signal,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(maxTurns === undefined ? {} : { maxTurns }),
        ...(toolBudget === undefined ? {} : { toolBudget }),
        telemetry: reviewTelemetry,
        ...(cacheKey === undefined ? {} : { cacheKey }),
      },
      toolTargets,
    );
  } catch (error) {
    const failed = recordAttempted(failure(reviewer.source, error, attempted), attempted);
    if (reviewer.required || fatalRunCode(error)) throw new ReviewRunError(error, failed);
    return failed;
  }
  observe(first);
  try {
    return finish(
      first,
      reviewer.source,
      1,
      undefined,
      [attemptFromResult(first, "initial", 1, "success")],
      allowMissingFindingIds,
      securityLens,
    );
  } catch (error) {
    const initial = attemptFromResult(first, "initial", 1, "invalid_response");
    const correction = repairPrompt(
      prompt,
      bounded(message(error)),
      bounded(first.text),
      reviewer.source,
      securityLens,
    );
    reviewTelemetry?.onRetry?.({ agent: reviewer.source, attempt: 2, reason: bounded(message(error)) });
    let second: RunResult;
    let repairAttempted = false;
    try {
      throwIfAborted(signal);
      repairAttempted = true;
      capturePrompt(2, correction);
      second = await runWithTargets(
        runner,
        {
          agent: "reviewer",
          model: reviewer.model,
          variant: reviewer.variant,
          cwd: input.cwd,
          prompt: correction,
          signal,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(maxTurns === undefined ? {} : { maxTurns }),
          ...(toolBudget === undefined ? {} : { toolBudget }),
          telemetry: reviewTelemetry,
          ...(cacheKey === undefined ? {} : { cacheKey }),
        },
        toolTargets,
      );
    } catch (secondError) {
      const partial = repairAttempted ? partialRun(secondError) : undefined;
      const costReported = repairAttempted
        ? sumReported(first.cost_reported, partial?.cost_reported)
        : first.cost_reported;
      const failed = {
        attempts: repairAttempted ? 2 : 1,
        tokens_est: first.tokens_est,
        ...cacheStats(first, ...(repairAttempted ? [partial] : [])),
        usage: addUsage(first.usage, partial?.usage ?? zeroUsage()),
        steps: first.steps + (partial?.steps ?? 0),
        usageComplete: first.usageComplete === true && (!repairAttempted || partial?.usageComplete === true),
        usageDetailsComplete:
          first.usageDetailsComplete === false || partial?.usageDetailsComplete === false
            ? false
            : first.usageDetailsComplete,
        ...(first.timed_out || partial?.timed_out ? { timed_out: true } : {}),
        ...(first.finalized_after_cap || partial?.finalized_after_cap ? { finalized_after_cap: true } : {}),
        ...((partial?.effective_effort ?? first.effective_effort)
          ? { effective_effort: partial?.effective_effort ?? first.effective_effort }
          : {}),
        ...(first.variant_downgraded || partial?.variant_downgraded ? { variant_downgraded: true } : {}),
        ...(first.variant_ignored || partial?.variant_ignored ? { variant_ignored: true } : {}),
        ...((partial?.backend ?? first.backend) ? { backend: partial?.backend ?? first.backend } : {}),
        ...((partial?.endpoint ?? first.endpoint) ? { endpoint: partial?.endpoint ?? first.endpoint } : {}),
        ...((partial?.provider ?? first.provider) ? { provider: partial?.provider ?? first.provider } : {}),
        ...(first.billing && (!repairAttempted || first.billing === partial?.billing)
          ? { billing: first.billing }
          : {}),
        ...((partial?.fallback_from ?? first.fallback_from)
          ? { fallback_from: partial?.fallback_from ?? first.fallback_from }
          : {}),
        ...(costReported === undefined ? {} : { cost_reported: costReported }),
        provenance: {
          attempts: repairAttempted
            ? [initial, attemptFromFailure(secondError, "format_repair", 2)]
            : [initial],
        },
        task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
        failureClassification: taskRunFailure(secondError),
        complete: false,
      };
      if (reviewer.required || fatalRunCode(secondError))
        throw new ReviewRunError(secondError, { ...emptyResult(), ...failed });
      return { ...failure(reviewer.source, secondError), ...failed };
    }
    observe(second);
    try {
      return finish(
        second,
        reviewer.source,
        2,
        first,
        [initial, attemptFromResult(second, "format_repair", 2, "success")],
        allowMissingFindingIds,
        securityLens,
      );
    } catch (secondError) {
      const costReported = sumReported(first.cost_reported, second.cost_reported);
      const failed = {
        attempts: 2,
        tokens_est: first.tokens_est + second.tokens_est,
        ...cacheStats(first, second),
        usage: addUsage(first.usage, second.usage),
        steps: first.steps + second.steps,
        usageComplete: first.usageComplete === true && second.usageComplete === true,
        usageDetailsComplete:
          first.usageDetailsComplete === false || second.usageDetailsComplete === false
            ? false
            : (second.usageDetailsComplete ?? first.usageDetailsComplete),
        ...(first.timed_out || second.timed_out ? { timed_out: true } : {}),
        ...(first.finalized_after_cap || second.finalized_after_cap ? { finalized_after_cap: true } : {}),
        ...(second.effective_effort ? { effective_effort: second.effective_effort } : {}),
        ...(first.variant_downgraded || second.variant_downgraded ? { variant_downgraded: true } : {}),
        ...(first.variant_ignored || second.variant_ignored ? { variant_ignored: true } : {}),
        ...((second.backend ?? first.backend) ? { backend: second.backend ?? first.backend } : {}),
        ...((second.endpoint ?? first.endpoint) ? { endpoint: second.endpoint ?? first.endpoint } : {}),
        ...((second.provider ?? first.provider) ? { provider: second.provider ?? first.provider } : {}),
        ...(first.billing === second.billing && first.billing ? { billing: first.billing } : {}),
        ...(second.fallback_from ? { fallback_from: second.fallback_from } : {}),
        ...(costReported === undefined ? {} : { cost_reported: costReported }),
        provenance: {
          attempts: [initial, attemptFromResult(second, "format_repair", 2, "invalid_response")],
        },
        task_counts: { planned: 1, completed: 1, successful: 0, failed: 1 },
        complete: false,
      };
      if (reviewer.required || fatalRunCode(secondError))
        throw new ReviewRunError(secondError, { ...emptyResult(), ...failed });
      return { ...failure(reviewer.source, secondError), ...failed };
    }
  }
}
export async function appendRoleInstructions(
  pack: string,
  source: ReviewerSource,
  securityLens = false,
): Promise<string> {
  const role = rolePrompts[source] ?? "";
  return `${pack}\n\n## Role instructions: ${source}\n${role.trim()}${
    securityLens ? `\n\n## Security lens\n${securityLensPrompt.trim()}` : ""
  }`;
}

export function repairPrompt(
  prompt: string,
  error: string,
  previous: string,
  source?: ReviewerSource,
  securityLens = false,
): string {
  return [
    prompt,
    "",
    repairPromptBytes.replace(/\{(error|previous)\}/g, (_placeholder, name) =>
      name === "error" ? error : previous,
    ),
    ...(source === "correctness"
      ? [
          `Restore the required ${securityLens ? "eight-line wrapper and exact eighth line `security: checked, none|finding ids`" : "seven-line lenses wrapper"} before the JSON fence.`,
        ]
      : []),
  ].join("\n");
}
type CacheResult = {
  cached_input_tokens?: number;
  cacheReadComplete?: boolean;
  usageDetailsComplete?: boolean | undefined;
};

function cacheKnown(value: CacheResult | undefined): value is CacheResult & { cached_input_tokens: number } {
  return (
    value?.cached_input_tokens !== undefined &&
    (value.cacheReadComplete ?? value.usageDetailsComplete !== false)
  );
}

/** Missing cache evidence in any executed attempt taints only the aggregate cache count. */
function cacheStats(...values: (CacheResult | undefined)[]) {
  const known = values.every(cacheKnown);
  return {
    cacheReadComplete: known,
    ...(known
      ? { cached_input_tokens: values.reduce((sum, value) => sum + (value?.cached_input_tokens ?? 0), 0) }
      : {}),
  };
}
function finish(
  result: RunResult,
  source: ReviewerSource,
  attempts: number,
  previous?: RunResult,
  provenanceAttempts?: ReviewerAttemptProvenance[],
  allowMissingFindingIds = false,
  securityLens = false,
): ReviewStageResult {
  const findings = normalizeSecurityLensFindings(
    parseFindings(result.text, source, allowMissingFindingIds, securityLens),
    securityLens,
  );
  const costReported = previous
    ? sumReported(previous.cost_reported, result.cost_reported)
    : result.cost_reported;
  return {
    findings,
    attributions: new Map(),
    attempts,
    tokens_est: result.tokens_est + (previous?.tokens_est ?? 0),
    ...cacheStats(...(previous ? [previous] : []), result),
    steps: result.steps + (previous?.steps ?? 0),
    usage: addUsage(previous?.usage, result.usage),
    usageComplete:
      (previous === undefined || previous.usageComplete === true) && result.usageComplete === true,
    usageDetailsComplete:
      previous?.usageDetailsComplete === false || result.usageDetailsComplete === false
        ? false
        : (result.usageDetailsComplete ?? previous?.usageDetailsComplete),
    ...(result.sessionId ? { sessionId: result.sessionId } : {}),
    ...((result.backend ?? previous?.backend) ? { backend: result.backend ?? previous?.backend } : {}),
    ...((result.endpoint ?? previous?.endpoint) ? { endpoint: result.endpoint ?? previous?.endpoint } : {}),
    ...((result.provider ?? previous?.provider) ? { provider: result.provider ?? previous?.provider } : {}),
    ...(result.billing && (!previous || previous.billing === result.billing)
      ? { billing: result.billing }
      : {}),
    ...(result.fallback_from ? { fallback_from: result.fallback_from } : {}),
    ...(costReported === undefined ? {} : { cost_reported: costReported }),
    ...(provenanceAttempts?.length ? { provenance: { attempts: provenanceAttempts } } : {}),
    ...(result.timed_out || previous?.timed_out ? { timed_out: true } : {}),
    ...(result.finalized_after_cap || previous?.finalized_after_cap ? { finalized_after_cap: true } : {}),
    ...(result.effective_effort ? { effective_effort: result.effective_effort } : {}),
    ...(result.variant_downgraded ? { variant_downgraded: true } : {}),
    ...(result.variant_ignored || previous?.variant_ignored ? { variant_ignored: true } : {}),
    task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
    complete: true,
  };
}

/** Render only allowlisted classifications, never provider exception text. */
function reviewFailureMessage(error: unknown): string {
  const diagnostic = safeRunFailure(error);
  if (diagnostic.fatal_code === "auth") return CODEX_LOGIN_EXPIRED;
  const codes = [...new Set(Object.values(diagnostic))];
  return codes.length ? `review stopped (${codes.join(", ")})` : message(error);
}

function failure(source: ReviewerSource, error: unknown, attempted = false): ReviewStageResult {
  if (error instanceof ReviewRunError)
    return { ...emptyResult(), ...error.result, failures: [{ source, message: bounded(error.message) }] };
  const partial = partialRun(error);
  return {
    ...emptyResult(),
    attempts: attempted ? 1 : 0,
    steps: partial?.steps ?? 0,
    ...cacheStats(partial),
    usage: partial?.usage ?? zeroUsage(),
    usageComplete: false,
    ...(partial?.usageDetailsComplete === undefined
      ? {}
      : { usageDetailsComplete: partial.usageDetailsComplete }),
    ...(partial?.timed_out ? { timed_out: true } : {}),
    ...(partial?.finalized_after_cap ? { finalized_after_cap: true } : {}),
    ...(partial?.effective_effort ? { effective_effort: partial.effective_effort } : {}),
    ...(partial?.variant_downgraded ? { variant_downgraded: true } : {}),
    ...(partial?.variant_ignored ? { variant_ignored: true } : {}),
    ...(partial?.backend ? { backend: partial.backend } : {}),
    ...(partial?.endpoint ? { endpoint: partial.endpoint } : {}),
    ...(partial?.provider ? { provider: partial.provider } : {}),
    ...(partial?.billing ? { billing: partial.billing } : {}),
    ...(partial?.fallback_from ? { fallback_from: partial.fallback_from } : {}),
    ...(partial?.cost_reported === undefined ? {} : { cost_reported: partial.cost_reported }),
    failures: [
      {
        source,
        message: bounded(reviewFailureMessage(error)),
      },
    ],
    failureClassification: taskRunFailure(error),
    ...(attempted ? { provenance: { attempts: [attemptFromFailure(error, "initial", 1)] } } : {}),
    task_counts: { planned: 1, completed: attempted ? 1 : 0, successful: 0, failed: attempted ? 1 : 0 },
    complete: false,
  };
}

function taskCallerEvidence(task: {
  reviewer: ReviewConfig;
  chunk: ReturnType<typeof chunkReviewInput>[number];
  customAgent?: ResolvedCustomAgent;
}): ReturnType<typeof chunkReviewInput>[number]["caller_evidence"] {
  return task.reviewer.source === "guidelines" || task.customAgent ? undefined : task.chunk.caller_evidence;
}

function redundantCallerSearches(
  evidence: NonNullable<ReturnType<typeof taskCallerEvidence>>,
  attempts: ReviewerAttemptProvenance[] | undefined,
): number | undefined {
  if (!attempts?.length) return;
  const symbols = evidence.symbols.filter(
    (entry) => entry.sites.length && !entry.truncated && !entry.missing,
  );
  return attempts.reduce(
    (total, attempt) =>
      total +
      (attempt.tool_evidence ?? []).filter((event) => {
        const symbol = event.input?.symbol;
        if (!symbol) return false;
        return symbols.some(
          (entry) =>
            entry.symbol === symbol &&
            (!event.input?.path ||
              entry.file === event.input?.path ||
              entry.sites.some((site) => site.file === event.input?.path)),
        );
      }).length,
    0,
  );
}

const TOOL_TARGET_TASK_LIMIT = 1_024;

type ToolTargetSink = { targets: ToolTarget[]; capable: boolean; incomplete: boolean };

function emptyToolTargetSink(): ToolTargetSink {
  return { targets: [], capable: false, incomplete: false };
}

async function runWithTargets(runner: Runner, options: Parameters<Runner["run"]>[0], sink?: ToolTargetSink) {
  try {
    const result = await runner.run(options);
    collectToolTargets(sink, result);
    return result;
  } catch (error) {
    if (sink) sink.incomplete = true;
    collectToolTargets(sink, partialRun(error));
    throw error;
  }
}

function collectToolTargets(
  sink: ToolTargetSink | undefined,
  result: { tool_targets?: ToolTarget[]; tool_targets_truncated?: boolean } | undefined,
): void {
  if (!sink) return;
  if (result?.tool_targets === undefined) {
    sink.incomplete = true;
    return;
  }
  sink.capable = true;
  sink.incomplete ||= result.tool_targets_truncated === true;
  const available = TOOL_TARGET_TASK_LIMIT - sink.targets.length;
  if (result.tool_targets.length > available) sink.incomplete = true;
  sink.targets.push(...result.tool_targets.slice(0, Math.max(0, available)));
}

function readTargetStats(
  input: ReviewInput,
  task: { reviewer: ReviewConfig; chunk: ReturnType<typeof chunkReviewInput>[number] },
  sink: ToolTargetSink | undefined,
): { counts: NonNullable<ReviewerInstanceStats["read_targets"]>; incomplete: boolean } | undefined {
  if (!sink?.capable) return;
  const counts = { caller: 0, other_changed: 0, chunk: 0, unrelated: 0, unknown: 0 };
  const caller = task.chunk.caller_evidence;
  const callerFiles = new Set(caller?.symbols.flatMap((entry) => entry.sites.map((site) => site.file)) ?? []);
  const callerSymbols = new Set(caller?.symbols.map((entry) => entry.symbol) ?? []);
  const changed = new Set(input.changed_files);
  const chunk = new Set(task.chunk.chunk.files);
  const exports = new Set(
    task.chunk.work?.kind === "file-level"
      ? task.chunk.work.exports.map((entry) => entry.name)
      : task.chunk.work?.kind === "body"
        ? task.chunk.work.declarations.filter((entry) => entry.exported).map((entry) => entry.name)
        : [],
  );
  for (const target of sink.targets) {
    const path = target.path?.trim();
    const targetPath = path && isRepoRelativePath(path) ? path : undefined;
    const symbol = target.symbol?.trim() || undefined;
    const category =
      !targetPath && !symbol
        ? "unknown"
        : (targetPath && callerFiles.has(targetPath)) ||
            (symbol && callerSymbols.has(symbol)) ||
            (symbol && /(?:grep|search)/i.test(target.name) && exports.has(symbol))
          ? "caller"
          : targetPath && changed.has(targetPath) && !chunk.has(targetPath)
            ? "other_changed"
            : targetPath && chunk.has(targetPath)
              ? "chunk"
              : "unrelated";
    counts[category] += 1;
  }
  return { counts, incomplete: sink.incomplete };
}

function attemptFromResult(
  result: RunResult,
  purpose: ReviewerAttemptProvenance["purpose"],
  ordinal: number,
  outcome: ReviewerAttemptProvenance["outcome"],
): ReviewerAttemptProvenance {
  return {
    ordinal,
    purpose,
    outcome,
    usage: { ...result.usage },
    usage_complete: result.usageComplete ?? false,
    ...(result.usageDetailsComplete === undefined
      ? {}
      : { usage_detail_complete: result.usageDetailsComplete }),
    ...(result.sessionId ? { session_id: result.sessionId } : {}),
    ...(result.application_prompt ? { application_prompt: { ...result.application_prompt } } : {}),
    ...(result.first_step_usage ? { first_step_usage: { ...result.first_step_usage } } : {}),
    ...(result.tool_evidence
      ? {
          tool_evidence: result.tool_evidence.map((event) => ({
            ...event,
            ...(event.input ? { input: { ...event.input } } : {}),
          })),
        }
      : {}),
    ...(result.tool_evidence_truncated ? { tool_evidence_truncated: true } : {}),
    ...(result.backend ? { backend: result.backend } : {}),
    ...(result.endpoint ? { endpoint: result.endpoint } : {}),
    ...(result.provider ? { provider: result.provider } : {}),
    ...(result.billing ? { billing: result.billing } : {}),
    ...(result.fallback_from ? { fallback_from: result.fallback_from } : {}),
    ...(result.cost_reported === undefined ? {} : { cost_reported: result.cost_reported }),
    ...(result.effective_effort ? { effective_effort: result.effective_effort } : {}),
    ...(result.variant_downgraded === undefined ? {} : { variant_downgraded: result.variant_downgraded }),
    ...(result.variant_ignored ? { variant_ignored: true } : {}),
  };
}

function attemptFromFailure(
  error: unknown,
  purpose: ReviewerAttemptProvenance["purpose"],
  ordinal: number,
): ReviewerAttemptProvenance {
  const partial = partialRun(error);
  // Cancellation can race a genuine transport failure; its typed fatal code wins.
  const outcome = fatalRunCode(error)
    ? "error"
    : /timed out/i.test(message(error))
      ? "timeout"
      : /aborted|cancelled/i.test(message(error))
        ? "cancelled"
        : "error";
  if (!partial) return { ordinal, purpose, outcome, usage_complete: false };
  const result: RunResult = {
    text: "",
    tokens_est: 0,
    usage: partial.usage,
    steps: partial.steps,
    ...(partial.cached_input_tokens === undefined
      ? {}
      : { cached_input_tokens: partial.cached_input_tokens }),
    ...(partial.usageComplete === undefined ? {} : { usageComplete: partial.usageComplete }),
    ...(partial.usageDetailsComplete === undefined
      ? {}
      : { usageDetailsComplete: partial.usageDetailsComplete }),
    ...(partial.sessionId ? { sessionId: partial.sessionId } : {}),
    ...(partial.application_prompt ? { application_prompt: partial.application_prompt } : {}),
    ...(partial.first_step_usage ? { first_step_usage: partial.first_step_usage } : {}),
    ...(partial.tool_evidence ? { tool_evidence: partial.tool_evidence } : {}),
    ...(partial.tool_evidence_truncated ? { tool_evidence_truncated: true } : {}),
    ...(partial.backend ? { backend: partial.backend } : {}),
    ...(partial.endpoint ? { endpoint: partial.endpoint } : {}),
    ...(partial.provider ? { provider: partial.provider } : {}),
    ...(partial.billing ? { billing: partial.billing } : {}),
    ...(partial.fallback_from ? { fallback_from: partial.fallback_from } : {}),
    ...(partial.cost_reported === undefined ? {} : { cost_reported: partial.cost_reported }),
    ...(partial.effective_effort ? { effective_effort: partial.effective_effort } : {}),
    ...(partial.variant_downgraded === undefined ? {} : { variant_downgraded: partial.variant_downgraded }),
    ...(partial.variant_ignored ? { variant_ignored: true } : {}),
  };
  return attemptFromResult(result, purpose, ordinal, outcome);
}

function provenanceForTask(
  task: { chunk: ReturnType<typeof chunkReviewInput>[number] },
  attempts: ReviewerAttemptProvenance[] | undefined,
): { location?: ReviewerTaskLocation; attempts?: ReviewerAttemptProvenance[] } | undefined {
  const location = taskLocation(task.chunk);
  return location || attempts?.length
    ? { ...(location ? { location } : {}), ...(attempts?.length ? { attempts } : {}) }
    : undefined;
}

function taskLocation(chunk: ReturnType<typeof chunkReviewInput>[number]): ReviewerTaskLocation | undefined {
  const work = chunk.work;
  const files = [...new Set(chunk.hunks.map((hunk) => hunk.file))];
  const file =
    work?.kind === "body" || work?.kind === "file-level"
      ? work.file
      : files.length === 1
        ? files[0]
        : undefined;
  if (!file || !isRepoRelativePath(file)) return undefined;
  const rawRanges =
    work?.kind === "body"
      ? work.ranges
      : work?.kind === "file-level"
        ? [{ start: 1, end: work.file_end }]
        : chunk.hunks
            .filter((hunk) => hunk.file === file)
            .map((hunk) => ({ start: hunk.new_start, end: hunk.new_start + hunk.new_lines - 1 }));
  const ranges = normalizeRanges(rawRanges);
  const owned =
    work?.kind === "body"
      ? work.owned_added
      : chunk.hunks
          .filter((hunk) => hunk.file === file)
          .flatMap((hunk) => hunk.added_lines.map((line) => ({ start: line, end: line })));
  const ownedAdded = normalizeOwnedRanges(owned);
  return {
    file,
    ranges: ranges.ranges,
    owned_added: ownedAdded.ranges,
    ...(ranges.truncated ? { ranges_truncated: true } : {}),
    ...(ownedAdded.truncated ? { owned_added_truncated: true } : {}),
  };
}

function normalizedRanges(
  ranges: readonly { start: number; end: number }[],
): { start: number; end: number }[] {
  return ranges
    .filter(
      (range) =>
        Number.isSafeInteger(range.start) &&
        Number.isSafeInteger(range.end) &&
        range.start > 0 &&
        range.end >= range.start,
    )
    .map((range) => ({ start: range.start, end: range.end }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
}

function normalizeRanges(ranges: readonly { start: number; end: number }[]) {
  const merged = normalizedRanges(ranges).reduce<{ start: number; end: number }[]>((out, range) => {
    const previous = out.at(-1);
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else out.push(range);
    return out;
  }, []);
  return {
    ranges: merged.slice(0, MAX_PROVENANCE_LOCATION_RANGES),
    truncated: merged.length > MAX_PROVENANCE_LOCATION_RANGES,
  };
}

function normalizeOwnedRanges(ranges: readonly { start: number; end: number }[]) {
  const merged = normalizedRanges(ranges).reduce<{ start: number; end: number }[]>((out, range) => {
    const previous = out.at(-1);
    if (previous && range.start <= previous.end + 1) previous.end = Math.max(previous.end, range.end);
    else out.push(range);
    return out;
  }, []);
  return {
    ranges: merged.slice(0, MAX_PROVENANCE_LOCATION_RANGES),
    truncated: merged.length > MAX_PROVENANCE_LOCATION_RANGES,
  };
}
function emptyResult(): ReviewStageResult {
  return {
    findings: [],
    attributions: new Map(),
    attempts: 0,
    tokens_est: 0,
    steps: 0,
    usage: zeroUsage(),
    usageComplete: true,
    failures: [],
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    complete: true,
  };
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

function sumReported(a: number | undefined, b: number | undefined): number | undefined {
  return typeof a === "number" &&
    Number.isFinite(a) &&
    a >= 0 &&
    typeof b === "number" &&
    Number.isFinite(b) &&
    b >= 0
    ? a + b
    : undefined;
}

export function prefixCacheMeasurement(instances: readonly ReviewerInstanceStats[]): {
  hits: number;
  measured: number;
} {
  const measurements = new Map<string, number>();
  for (const instance of instances) {
    const value = instance.usage?.first_turn_cache_read;
    if (value === undefined) continue;
    const key = [instance.reviewer, instance.model ?? "", instance.chunk, instance.sample].join("\u0000");
    measurements.set(key, value);
  }
  const values = [...measurements.values()];
  return { hits: values.filter((value) => value > 0).length, measured: values.length };
}

function addSkipped(
  a: Partial<Record<ReviewerSource, number>> | undefined,
  b: Partial<Record<ReviewerSource, number>> | undefined,
): Partial<Record<ReviewerSource, number>> | undefined {
  const out = { ...(a ?? {}) };
  for (const [source, count] of Object.entries(b ?? {}) as [ReviewerSource, number][]) {
    out[source] = (out[source] ?? 0) + count;
  }
  return Object.keys(out).length ? out : undefined;
}

function skipGuidelineTasks<
  T extends { reviewer: ReviewConfig; chunk: ReturnType<typeof chunkReviewInput>[number] },
>(
  tasks: T[],
  rules: Map<string, MatchedRule[]>,
  learnings: Learning[] | undefined,
): { runnable: T[]; skipped: Partial<Record<ReviewerSource, number>> } {
  const skipped: Partial<Record<ReviewerSource, number>> = {};
  const runnable = tasks.filter((task) => {
    if (task.reviewer.source !== "guidelines" || hasGuidelineContext(task.chunk, rules, learnings))
      return true;
    skipped.guidelines = (skipped.guidelines ?? 0) + 1;
    return false;
  });
  return { runnable, skipped };
}

function hasGuidelineContext(
  input: ReturnType<typeof chunkReviewInput>[number],
  rules: Map<string, MatchedRule[]>,
  learnings: Learning[] | undefined,
  documentationByChunk?: DocumentationByChunk,
): boolean {
  const ruleIds = new Set(
    input.changed_files.flatMap((file) => (rules.get(file) ?? []).map((rule) => rule.rule_id)),
  );
  return (
    ruleIds.size > 0 ||
    relevantLearnings(input, learnings, ruleIds) ||
    !!documentationByChunk?.get(input.chunk.id)?.projection.claims.length
  );
}

function gateTaskDocumentationFindings(
  task: { documentation?: ChunkDocumentation; customAgent?: ResolvedCustomAgent },
  findings: Finding[],
): Finding[] {
  if (task.customAgent) return findings;
  return findings.flatMap((finding) => {
    if (!finding.rule_id?.startsWith("docs:")) return [finding];
    const gated = task.documentation && gateChunkDocumentationFinding(finding, task.documentation, "raw");
    return gated ? [gated] : [];
  });
}

function relevantLearnings(
  input: Pick<ReviewInput, "changed_files">,
  learnings: Learning[] | undefined,
  ruleIds: Set<string>,
): boolean {
  return (learnings ?? []).some((learning) => {
    if (learning.rule_id && !ruleIds.has(learning.rule_id)) return false;
    return input.changed_files.some((file) => picomatch.isMatch(file, learning.pattern, { dot: true }));
  });
}
function samplesFor(profile: ReviewFanoutOptions["profile"], source: ReviewerSource): number {
  return Math.max(1, Math.trunc(profile?.samples[source] ?? 1));
}

type SecondSampleCandidate = { rule: 5 | 6; baseline: number };

function secondSampleCandidate(
  profile: ReviewFanoutOptions["profile"],
  reviewer: Pick<ReviewConfig, "source">,
  chunk: ReturnType<typeof chunkReviewInput>[number],
  routing: Pick<
    ReviewRouting,
    "largePr" | "singleSampleCorrectness" | "secondSample" | "risk" | "securityPaths"
  >,
): SecondSampleCandidate | undefined {
  if (
    chunk.work?.kind === "file-level" ||
    chunk.chunk.gate_treatment === "light" ||
    profile?.samples_explicit
  )
    return undefined;
  if (
    profile?.name !== "standard" ||
    reviewer.source !== "correctness" ||
    !(chunk.chunk.classification === "source" || chunk.chunk.classification_mix?.includes("source"))
  )
    return undefined;
  if (routing.singleSampleCorrectness && (routing.largePr || (chunk.work?.kind ?? "ordinary") === "ordinary"))
    return undefined;
  const files = new Set(chunk.chunk.files);
  if (chunk.chunk.files.some((file) => routing.securityPaths?.has(file))) return undefined;
  if (routing.risk?.status !== "ok") return { rule: 5, baseline: 2 };
  if (routing.secondSample !== "risk") return undefined;
  const baseline =
    routing.risk.entries.some((entry) => files.has(entry.file) && entry.priority !== "low") ||
    chunk.chunk.files.some((file) => routing.securityPaths?.has(file))
      ? 2
      : 1;
  return baseline === 1 ? { rule: 6, baseline } : undefined;
}

export function secondSampleDecisionKey(chunk: ReturnType<typeof chunkReviewInput>[number]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        chunk.work?.semantic_id ?? chunk.chunk.id,
        chunk.chunk.files,
        chunk.hunks.map(({ file, text }) => [file, text]),
      ]),
    )
    .digest("hex");
}

export function secondSampleDecisionState(
  chunk: ReturnType<typeof chunkReviewInput>[number],
  rules: Map<string, MatchedRule[]>,
  candidate: SecondSampleCandidate,
): Record<string, unknown> {
  return {
    path: [...chunk.chunk.files].sort()[0] ?? "",
    classification: chunk.chunk.classification ?? "source",
    rule: candidate.rule,
    baseline_samples: candidate.baseline,
    changed_lines: chunk.hunks.flatMap((hunk) =>
      hunk.text.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++")),
    ),
    hunk_headers: chunk.hunks.map((hunk) => hunk.text.split("\n")[0] ?? ""),
    rule_ids: chunk.chunk.files.flatMap((file) => (rules.get(file) ?? []).map((rule) => rule.rule_id)),
  };
}

export async function prefetchSecondSampleDecisions(
  coordinator:
    | {
        ask: (
          question: "second_sample",
          subject: string,
          state: Record<string, unknown>,
          signal?: AbortSignal,
        ) => Promise<SecondSampleDecision>;
      }
    | undefined,
  input: Pick<
    ReviewTaskRoutingInput,
    | "chunks"
    | "reviewers"
    | "rules"
    | "profile"
    | "largePr"
    | "singleSampleCorrectness"
    | "secondSample"
    | "risk"
    | "securityPaths"
  >,
  signal?: AbortSignal,
  answers = new Map<string, SecondSampleDecision>(),
): Promise<Map<string, SecondSampleDecision>> {
  if (!coordinator) return answers;
  const correctness = input.reviewers.find((reviewer) => reviewer.source === "correctness");
  if (!correctness) return answers;
  await Promise.all(
    input.chunks.map(async (chunk) => {
      const candidate = secondSampleCandidate(input.profile, correctness, chunk, input);
      if (!candidate) return;
      const key = secondSampleDecisionKey(chunk);
      if (answers.has(key)) return;
      answers.set(
        key,
        await coordinator.ask(
          "second_sample",
          key,
          secondSampleDecisionState(chunk, input.rules, candidate),
          signal,
        ),
      );
    }),
  );
  return answers;
}

export function secondSampleTeacherLabel(
  attribution: ReviewAttribution | undefined,
  findings: readonly Finding[],
  dispositions: Record<string, VerifyDisposition> | undefined,
  chunkId: string,
): "true" | "false" | undefined {
  if (!attribution || !dispositions) return undefined;
  const groups = attribution.groups.filter(
    (group) => group.reviewer === "correctness" && group.chunk_id === chunkId,
  );
  const group = groups.length === 1 ? groups[0] : undefined;
  if (group?.expected_samples !== 2 || !group.complete || !group.successful) return undefined;
  const observations = attribution.observations.filter(
    (item) => item.identity.reviewer === "correctness" && item.identity.chunk_id === chunkId,
  );
  const samples = new Map(observations.map((item) => [item.identity.sample_index, item]));
  if (observations.length !== 2 || samples.size !== 2 || !samples.has(0) || !samples.has(1)) return undefined;
  if ([...samples.values()].some((item) => !item.attempted || item.skipped || !item.successful))
    return undefined;
  const rawToFinal = new Map<string, string>();
  for (const [finalId, contributors] of Object.entries(attribution.contributors))
    for (const contributor of contributors) {
      const prior = rawToFinal.get(contributor.raw_id);
      if (prior && prior !== finalId) return undefined;
      rawToFinal.set(contributor.raw_id, finalId);
    }
  const finalById = new Map(findings.map((finding) => [finding.id, finding]));
  const verified = (sample: 0 | 1) => {
    const identities = new Set<string>();
    for (const raw of samples.get(sample)?.findings ?? []) {
      const finalId = rawToFinal.get(raw.id);
      const finding = finalId ? finalById.get(finalId) : undefined;
      if (!finalId || !finding?.fingerprint || dispositions[finalId]?.kind !== "real") return undefined;
      identities.add(finding.fingerprint);
    }
    return identities;
  };
  const first = verified(0);
  const second = verified(1);
  if (!first || !second) return undefined;
  if ([...second].some((identity) => !first.has(identity))) return "true";
  return first.size === second.size ? "false" : undefined;
}

export function reviewTaskSampleCount(
  profile: ReviewFanoutOptions["profile"],
  reviewer: Pick<ReviewConfig, "source">,
  chunk: ReturnType<typeof chunkReviewInput>[number],
  routing: Pick<
    ReviewRouting,
    | "largePr"
    | "singleSampleCorrectness"
    | "secondSample"
    | "risk"
    | "securityPaths"
    | "secondSampleDecisions"
    | "secondSampleThreshold"
    | "onSecondSampleUsed"
  >,
): number {
  if (chunk.work?.kind === "file-level") return 1;
  if (profile?.samples_explicit) return samplesFor(profile, reviewer.source);
  if (chunk.chunk.gate_treatment === "light" && reviewer.source === "correctness") return 1;
  if (
    profile?.name !== "standard" ||
    reviewer.source !== "correctness" ||
    !(chunk.chunk.classification === "source" || chunk.chunk.classification_mix?.includes("source"))
  )
    return samplesFor(profile, reviewer.source);
  if (routing.singleSampleCorrectness && (routing.largePr || (chunk.work?.kind ?? "ordinary") === "ordinary"))
    return 1;
  const candidate = secondSampleCandidate(profile, reviewer, chunk, routing);
  if (!candidate) return 2;
  const decision = routing.secondSampleDecisions?.get(secondSampleDecisionKey(chunk));
  const answer = decision?.mode === "active" ? decision.answer : null;
  const pTrue =
    answer &&
    "p_true" in answer &&
    typeof answer.p_true === "number" &&
    Number.isFinite(answer.p_true) &&
    answer.p_true >= 0 &&
    answer.p_true <= 1
      ? answer.p_true
      : undefined;
  const high = pTrue !== undefined && pTrue >= (routing.secondSampleThreshold ?? 0);
  const count =
    candidate.rule === 5
      ? pTrue === undefined || high
        ? candidate.baseline
        : 1
      : high
        ? 2
        : candidate.baseline;
  if (pTrue !== undefined && count !== candidate.baseline)
    routing.onSecondSampleUsed?.(decision?.rowId ?? null);
  return count;
}
function itemFailureMessage(result: ReviewStageResult | undefined, source: ReviewerSource): string {
  return result?.failures?.[0]?.message ?? `${source} failed`;
}
function sampleMap(profile: ReviewFanoutOptions["profile"], reviewers: ReviewConfig[]): ReviewerSamples {
  return {
    correctness: samplesFor(profile, "correctness"),
    guidelines: samplesFor(profile, "guidelines"),
    security: samplesFor(profile, "security"),
    ...(reviewers.some(({ source }) => source === "maintainability")
      ? { maintainability: samplesFor(profile, "maintainability") }
      : {}),
  };
}

function reviewTasks<T extends Pick<ReviewInput, "changed_files">>(
  chunks: T[],
  reviewers: ReviewConfig[],
  sampleCount: (reviewer: ReviewConfig, chunk: T) => number,
  include = (_reviewer: ReviewConfig, _chunk: T) => true,
) {
  let index = 0;
  return orderedReviewers(reviewers).flatMap((reviewer) =>
    chunks.flatMap((chunk, chunkIndex) => {
      const work = (chunk as unknown as ReturnType<typeof chunkReviewInput>[number]).work;
      if (work?.kind === "file-level" && reviewer.source !== "correctness") return [];
      if (!include(reviewer, chunk)) return [];
      const count = sampleCount(reviewer, chunk);
      return Array.from({ length: count }, (_item, sampleIndex) => ({
        reviewer,
        chunk,
        chunkIndex,
        sampleIndex,
        index: index++,
      }));
    }),
  );
}

function selectReviewTasks(
  tasks: Array<{
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    chunkIndex: number;
    sampleIndex: number;
    index: number;
  }>,
  rules: Map<string, MatchedRule[]>,
  learnings: Learning[] | undefined,
  selectTask?: ReviewFanoutOptions["selectTask"],
) {
  const { runnable, skipped } = skipGuidelineTasks(tasks, rules, learnings);
  const reusedTaskIds = new Set(
    runnable.filter((task) => selectTask?.(reviewTaskIdentity(task)) === "reuse").map((task) => task.index),
  );
  return { runnable, skipped, reusedTaskIds };
}

export function canonicalFindingKey(
  input: ReviewInput,
  finding: Finding,
  repoKey = input.repo,
): Promise<string | undefined> {
  return canonicalKey(input, finding, repoKey);
}

export function relevantFindingTotal(
  tasks: {
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    customAgent?: Pick<ResolvedCustomAgent, "identity">;
  }[],
  profile: ReviewFanoutOptions["profile"],
  finding: Finding,
  lane: string,
): number {
  return relevantTotal(tasks, profile, finding, lane);
}
function orderedReviewers(reviewers: readonly ReviewConfig[]): ReviewConfig[] {
  return [
    ...reviewers.filter((reviewer) => reviewer.required),
    ...reviewers.filter((reviewer) => !reviewer.required),
  ];
}

function customAgentOptions(options?: CustomAgentReviewOptions): CustomAgentReviewOptions | undefined {
  if (options && options.reviewer.source !== "guidelines")
    throw new Error("custom agent reviewer must be guidelines");
  return options;
}

function reviewTaskIdentity(
  task: {
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    chunkIndex: number;
    sampleIndex: number;
    index: number;
  },
  documentation?: ChunkDocumentation,
  customAgent?: ResolvedCustomAgent,
  securityLens = false,
): ReviewTaskIdentity {
  const kind = task.chunk.work?.kind ?? "ordinary";
  const variant = task.reviewer.variant;
  const legacyId = createHash("sha256")
    .update(
      [
        kind,
        task.chunk.work?.semantic_id ?? task.chunk.chunk.id,
        task.reviewer.source,
        task.reviewer.model,
        variant,
        task.sampleIndex,
      ].join("\0"),
    )
    .digest("hex");
  const projection =
    task.reviewer.source === "guidelines" && documentation?.projection.claims.length
      ? documentation.projection
      : undefined;
  const task_id = customAgent
    ? createHash("sha256")
        .update(["custom-agent-task-v1", legacyId, customAgent.identity].join("\0"))
        .digest("hex")
    : projection
      ? createHash("sha256")
          .update(
            [
              "docs-drift-task-v1",
              legacyId,
              projection.selector_version,
              projection.base_sha,
              projection.digest,
            ].join("\0"),
          )
          .digest("hex")
      : securityLens
        ? createHash("sha256").update(["security-lens-task-v1", legacyId].join("\0")).digest("hex")
        : legacyId;
  return {
    reviewer: task.reviewer.source,
    model: task.reviewer.model,
    variant,
    chunk_id: task.chunk.chunk.id,
    kind,
    task_id,
    classification: task.chunk.chunk.classification,
    classification_mix: task.chunk.chunk.classification_mix,
    chunk_index: task.chunkIndex,
    sample_index: task.sampleIndex,
    task_index: task.index,
    ...(customAgent
      ? { custom_agent_identity: customAgent.identity, custom_agent_name: customAgent.name }
      : {}),
    ...(securityLens ? { security_lens: true } : {}),
  };
}

function policySkipReason(
  reviewer: ReviewerSource,
  classification: NonNullable<ReviewTaskIdentity["classification"]>,
  reviewTests: ReviewTaskRoutingInput["reviewTests"],
): ReviewTaskSkipReason | undefined {
  if (reviewer === "maintainability" && classification !== "source" && classification !== "mixed")
    return classification === "test" ? "policy:test" : "policy:docs-config";
  if (classification === "source" || classification === "mixed" || reviewTests === "full") return undefined;
  if (classification === "test")
    return reviewTests === "skip" && reviewer !== "guidelines" ? "policy:test" : undefined;
  return reviewer === "guidelines" ? undefined : "policy:docs-config";
}

function skipReasonForTask(
  input: ReviewTaskRoutingInput,
  reviewer: ReviewConfig,
  chunk: ReturnType<typeof chunkReviewInput>[number],
): ReviewTaskSkipReason | undefined {
  const classification = chunk.chunk.classification ?? "source";
  if (
    chunk.chunk.gate_treatment === "skip" &&
    (reviewer.source === "correctness" ||
      reviewer.source === "security" ||
      reviewer.source === "maintainability")
  )
    return "gate:skip";
  return (
    policySkipReason(reviewer.source, classification, input.reviewTests) ??
    (reviewer.source === "guidelines" &&
    !hasGuidelineContext(chunk, input.rules, input.learnings, input.documentationByChunk)
      ? "guidelines:no-context"
      : undefined)
  );
}

function reviewTaskModel(
  input: ReviewTaskRoutingInput,
  reviewer: ReviewConfig,
  chunk: ReturnType<typeof chunkReviewInput>[number],
): string {
  const classification = chunk.chunk.classification ?? "source";
  return reviewer.source === "correctness" &&
    ((classification === "test" && input.reviewTests === "cheap") || chunk.chunk.gate_treatment === "light")
    ? input.correctnessTestsModel
    : reviewer.model;
}

function hasSecurityLens(
  input: ReviewTaskRoutingInput,
  chunk: ReturnType<typeof chunkReviewInput>[number],
): boolean {
  const correctness = input.reviewers.find((reviewer) => reviewer.source === "correctness");
  return (
    input.securityMode === "lens" &&
    input.profile?.name === "deep" &&
    input.reviewers.some((reviewer) => reviewer.source === "security") &&
    correctness !== undefined &&
    chunk.work?.kind !== "file-level" &&
    reviewTaskModel(input, correctness, chunk) === correctness.model
  );
}

export function planReviewTaskRouting(input: ReviewTaskRoutingInput): ReviewTaskRoutingPlan {
  const customAgents = customAgentOptions(input.customAgents);
  const logical = reviewTasks(
    input.chunks,
    input.reviewers,
    (reviewer, chunk) =>
      skipReasonForTask(input, reviewer, chunk)
        ? 1
        : reviewTaskSampleCount(input.profile, reviewer, chunk, input),
    (reviewer, chunk) =>
      reviewer.source !== "security" ||
      !hasSecurityLens(input, chunk) ||
      chunk.chunk.files.some((file) => input.securityPaths?.has(file)),
  );
  const builtIn = logical.map((task): PlannedReviewTask => {
    const classification = task.chunk.chunk.classification ?? "source";
    const skip_reason = skipReasonForTask(input, task.reviewer, task.chunk);
    const model = reviewTaskModel(input, task.reviewer, task.chunk);
    return {
      ...reviewTaskIdentity(
        { ...task, reviewer: { ...task.reviewer, model } },
        input.documentationByChunk?.get(task.chunk.chunk.id),
        undefined,
        task.reviewer.source === "correctness" && hasSecurityLens(input, task.chunk),
      ),
      classification,
      classification_mix:
        task.chunk.chunk.classification_mix ?? (classification === "mixed" ? [] : [classification]),
      runnable: !skip_reason,
      ...(skip_reason ? { skip_reason } : {}),
    };
  });
  const customTasks = customAgents
    ? planCustomAgentTasks(input.chunks, customAgents.agents).map(({ chunk, chunkIndex, agent }, index) => {
        const classification = chunk.chunk.classification ?? "source";
        return {
          ...reviewTaskIdentity(
            {
              reviewer: customAgents.reviewer,
              chunk,
              chunkIndex,
              sampleIndex: 0,
              index: builtIn.length + index,
            },
            undefined,
            agent,
          ),
          classification,
          classification_mix:
            chunk.chunk.classification_mix ?? (classification === "mixed" ? [] : [classification]),
          runnable: true,
        };
      })
    : [];
  const tasks = [...builtIn, ...customTasks];
  const runnable = tasks.filter((task) => task.runnable);
  const skipped = tasks.filter((task) => !task.runnable);
  const skippedByReviewer = skipped.reduce<Partial<Record<ReviewerSource, number>>>((counts, task) => {
    counts[task.reviewer] = (counts[task.reviewer] ?? 0) + 1;
    return counts;
  }, {});
  return {
    tasks,
    runnable,
    skipped,
    logicalRuns: tasks.length,
    runnableRuns: runnable.length,
    skippedByReviewer,
  };
}

export function planReviewTasks(
  chunks: ReturnType<typeof chunkReviewInput>,
  reviewers: ReviewConfig[],
  rules: Map<string, MatchedRule[]>,
  learnings: Learning[] | undefined,
  profile: ReviewFanoutOptions["profile"],
  routing: ReviewRouting,
  customAgents?: CustomAgentReviewOptions,
): ReviewTaskPlan {
  const plan = planReviewTaskRouting({
    chunks,
    reviewers,
    rules,
    learnings,
    profile,
    ...(customAgents ? { customAgents } : {}),
    ...routing,
  });
  return {
    tasks: plan.tasks.map(({ runnable: _runnable, skip_reason: _skipReason, ...task }) => task),
    runnable: plan.runnable.map(({ runnable: _runnable, skip_reason: _skipReason, ...task }) => task),
    skipped: plan.skippedByReviewer,
    skippedTaskIds: plan.skipped.map((task) => task.task_index),
  };
}

function chunkAttribution(chunk: ReturnType<typeof chunkReviewInput>[number]): { chunk_id: string } {
  return { chunk_id: chunk.chunk.id };
}

function routingPlanFor(
  chunks: ReturnType<typeof chunkReviewInput>,
  reviewers: ReviewConfig[],
  rules: Map<string, MatchedRule[]>,
  learnings: Learning[] | undefined,
  documentationByChunk: DocumentationByChunk | undefined,
  profile: ReviewFanoutOptions["profile"],
  options: RoutedReviewFanoutOptions,
): ReviewTaskRoutingPlan {
  const customAgents = customAgentOptions(options.customAgents);
  if (options.routingPlan) {
    if (options.routingPlan.tasks.some((task) => task.custom_agent_identity) && !customAgents)
      throw new Error("invalid review routing plan");
    return options.routingPlan;
  }
  if (!options.routing) throw new Error("review routing inputs are required");
  return planReviewTaskRouting({
    chunks,
    reviewers,
    rules,
    learnings,
    ...(documentationByChunk ? { documentationByChunk } : {}),
    profile,
    ...(customAgents ? { customAgents } : {}),
    ...options.routing,
  });
}

function materializeRoutedTasks(
  routing: ReviewTaskRoutingPlan,
  chunks: ReturnType<typeof chunkReviewInput>,
  reviewers: ReviewConfig[],
  documentationByChunk?: DocumentationByChunk,
  customAgents?: CustomAgentReviewOptions,
) {
  const custom = customAgentOptions(customAgents);
  return routing.tasks.map((planned) => {
    const { runnable: _runnable, skip_reason: _skipReason, ...identity } = planned;
    const chunk = chunks[planned.chunk_index];
    const customAgent = planned.custom_agent_identity
      ? custom?.agents.find(
          (agent) =>
            agent.identity === planned.custom_agent_identity && agent.name === planned.custom_agent_name,
        )
      : undefined;
    const reviewer = customAgent
      ? custom?.reviewer
      : reviewers.find((candidate) => candidate.source === planned.reviewer);
    const selected = documentationByChunk?.get(planned.chunk_id);
    const documentation =
      !planned.custom_agent_identity &&
      planned.reviewer === "guidelines" &&
      selected?.projection.claims.length
        ? selected
        : undefined;
    if (
      !chunk ||
      chunk.chunk.id !== planned.chunk_id ||
      !reviewer ||
      (planned.custom_agent_identity &&
        (!customAgent ||
          planned.reviewer !== "guidelines" ||
          planned.model !== reviewer.model ||
          planned.variant !== reviewer.variant ||
          planned.sample_index !== 0)) ||
      (selected && selected.projection.base_sha !== chunk.base_sha)
    )
      throw new Error("invalid review routing plan");
    return {
      reviewer: { ...reviewer, model: planned.model, variant: planned.variant },
      chunk,
      chunkIndex: planned.chunk_index,
      sampleIndex: planned.sample_index,
      index: planned.task_index,
      identity,
      ...(customAgent ? { customAgent } : {}),
      ...(documentation ? { documentation } : {}),
      runnable: planned.runnable,
      skipReason: planned.skip_reason,
    };
  });
}
function createLimiter(limit: number, signal?: AbortSignal) {
  let active = 0;
  let cancelled: unknown;
  const queue: (() => void)[] = [];
  const release = () => {
    active -= 1;
    queue.shift()?.();
  };
  const abort = () => {
    for (const resume of queue.splice(0)) resume();
  };
  signal?.addEventListener("abort", abort, { once: true });
  return {
    cancel: (error: unknown) => {
      cancelled ??= error;
      abort();
    },
    limit: async function limited<R>(run: () => Promise<R>): Promise<R> {
      if (cancelled !== undefined) throw cancelled;
      throwIfAborted(signal);
      if (active >= limit) await new Promise<void>((resolve) => queue.push(resolve));
      if (cancelled !== undefined) throw cancelled;
      throwIfAborted(signal);
      active += 1;
      try {
        return await run();
      } finally {
        release();
      }
    },
    dispose: () => signal?.removeEventListener("abort", abort),
  };
}
async function dedupeFindings(
  input: ReviewInput,
  findings: Finding[],
  profile: ReviewFanoutOptions["profile"],
  tasks: {
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    customAgent?: ResolvedCustomAgent;
  }[],
  findingTasks: ReadonlyMap<
    string,
    {
      reviewer: ReviewConfig;
      chunk: ReturnType<typeof chunkReviewInput>[number];
      chunkIndex: number;
      sampleIndex: number;
      customAgent?: ResolvedCustomAgent;
    }
  >,
  repoKey = input.repo,
): Promise<Finding[]> {
  return (await dedupeFindingsWithAttribution(input, findings, profile, tasks, findingTasks, repoKey))
    .findings;
}

async function dedupeFindingsWithAttribution(
  input: ReviewInput,
  findings: Finding[],
  profile: ReviewFanoutOptions["profile"],
  tasks: {
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    customAgent?: ResolvedCustomAgent;
  }[],
  findingTasks: ReadonlyMap<
    string,
    {
      reviewer: ReviewConfig;
      chunk: ReturnType<typeof chunkReviewInput>[number];
      chunkIndex: number;
      sampleIndex: number;
      customAgent?: ResolvedCustomAgent;
    }
  >,
  repoKey = input.repo,
): Promise<{ findings: Finding[]; contributorIds: Map<string, string[]> }> {
  const partitionScoped = !profile;
  const counts = new Map<string, number>();
  const first = new Map<string, Finding>();
  const canonicalByKey = new Map<string, string>();
  const lanes = new Map<string, string>();
  const contributors = new Map<string, Finding[]>();
  const contributorKeys = new Map<string, Set<string>>();
  for (const finding of findings) {
    const canonical = (await canonicalKey(input, finding, repoKey)) ?? tupleKey(finding);
    const task = findingTasks.get(finding.id);
    const lane = attributionLane(task);
    const scoped = task?.chunk.work?.kind === "body" || task?.chunk.work?.kind === "file-level";
    const entryKey = partitionScoped && !scoped ? [canonical, finding.id].join("\0") : canonical;
    const key = [entryKey, lane].join("\0");
    canonicalByKey.set(key, canonical);
    lanes.set(key, lane);
    const seenKey = [
      key,
      finding.source,
      task?.reviewer.model ?? "",
      task?.sampleIndex ?? 0,
      task?.chunk.work?.kind === "ordinary" ? task.chunkIndex : "",
      task?.customAgent?.identity ?? "built-in",
    ].join("\0");
    const contributorKey = [
      task?.reviewer.source,
      task?.reviewer.model,
      task?.chunkIndex,
      task?.sampleIndex,
      task?.customAgent?.identity ?? "built-in",
    ].join("\0");
    const relevantChunks = new Set(
      tasks
        .filter((candidate) => taskRelevant(candidate, finding))
        .map((candidate) => candidate.chunk.chunk.id),
    );
    if (task?.chunk.work?.kind !== "ordinary" || relevantChunks.has(task.chunk.chunk.id))
      counts.set(seenKey, 1);
    if (
      !first.has(key) ||
      (task?.chunk.work?.kind === "body" &&
        findingTasks.get(first.get(key)?.id ?? "")?.chunk.work?.kind !== "body")
    )
      first.set(key, finding);
    const keys = contributorKeys.get(key) ?? new Set<string>();
    if (!keys.has(contributorKey)) contributors.set(key, [...(contributors.get(key) ?? []), finding]);
    keys.add(contributorKey);
    contributorKeys.set(key, keys);
  }
  const deduped = [...first.entries()].map(([key, finding]) => {
    const task = findingTasks.get(finding.id);
    const scoped = task?.chunk.work?.kind === "body" || task?.chunk.work?.kind === "file-level";
    if (partitionScoped && !scoped) return finding;
    const count = [...counts.keys()].filter((seenKey) =>
      seenKey.startsWith([key, finding.source, ""].join("\0")),
    ).length;
    const canonical = canonicalByKey.get(key);
    return {
      ...finding,
      ...(canonical?.length === 40 ? { fingerprint: canonical } : {}),
      seen_in: {
        count: count || 1,
        total: Math.max(1, relevantTotal(tasks, profile, finding, lanes.get(key) ?? "built-in")),
      },
    };
  });
  return {
    findings: deduped,
    contributorIds: new Map(
      [...first.entries()].map(([key, finding]) => [
        finding.id,
        (contributors.get(key) ?? []).map((item) => item.id),
      ]),
    ),
  };
}
function relevantTotal(
  tasks: {
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    sampleIndex?: number;
    security_lens?: true;
    customAgent?: Pick<ResolvedCustomAgent, "identity">;
  }[],
  profile: ReviewFanoutOptions["profile"],
  finding: Finding,
  lane: string,
): number {
  const sourceMatches = (task: (typeof tasks)[number]) =>
    expectedSecurityLensSource(task.reviewer.source, finding.kind, task.security_lens === true) ===
    finding.source;
  const matching = tasks.filter(
    (task) => sourceMatches(task) && attributionLane(task) === lane && taskRelevant(task, finding),
  );
  if (matching.some((task) => task.chunk.work && task.chunk.work.kind !== "ordinary")) {
    const sampleKeys = new Set<string>();
    for (const task of matching)
      sampleKeys.add(
        [task.reviewer.source, task.reviewer.model, task.sampleIndex ?? 0, attributionLane(task)].join("\0"),
      );
    return sampleKeys.size || 1;
  }
  const fallback = tasks.find((task) => sourceMatches(task) && attributionLane(task) === lane);
  return (
    matching.length || samplesFor(profile, fallback?.reviewer.source ?? (finding.source as ReviewerSource))
  );
}

function attributionLane(task: { customAgent?: Pick<ResolvedCustomAgent, "identity"> } | undefined): string {
  return task?.customAgent?.identity ?? "built-in";
}

function attributionGroupKey(identity: ReviewTaskIdentity): string {
  return [
    identity.reviewer,
    identity.model,
    identity.variant,
    identity.chunk_id,
    identity.custom_agent_identity ?? "built-in",
  ].join("\0");
}

function taskRelevant(
  task: { chunk: ReturnType<typeof chunkReviewInput>[number] },
  finding: Finding,
): boolean {
  const work = task.chunk.work;
  if (work?.kind !== "ordinary") return taskOwnsFinding(task, finding);
  if (!task.chunk.chunk.files.includes(finding.file)) return false;
  const end = finding.end_line ?? finding.line;
  const hunks = task.chunk.hunks.filter((hunk) => hunk.file === finding.file);
  const eligibleLines = new Set(hunks.flatMap((hunk) => hunk.added_lines));
  const eligible = [...eligibleLines].map((line) => ({ start: line, end: line }));
  const rows = projectOwnedRows(hunks, eligible, eligible);
  if (isReportableSpan(rows, finding.line, end)) return true;
  const span = end - finding.line + 1;
  if (span <= 0 || span > eligibleLines.size) return false;
  return Array.from({ length: span }, (_, index) => finding.line + index).every((line) =>
    eligible.some((range) => line >= range.start && line <= range.end),
  );
}

function taskOwnsFinding(
  task: { chunk: ReturnType<typeof chunkReviewInput>[number] },
  finding: Finding,
): boolean {
  const work = task.chunk.work;
  if (!work || work.kind === "ordinary") return true;
  if (finding.file !== work.file) return false;
  const end = finding.end_line ?? finding.line;
  const hunks = task.chunk.hunks.filter((hunk) => hunk.file === work.file);
  const eligible = hunks.flatMap((hunk) => hunk.added_lines).sort((a, b) => a - b);
  const ranges = work.kind === "body" ? work.ranges : [{ start: 1, end: work.file_end }];
  const owned =
    work.kind === "body" ? work.owned_added : eligible.map((line) => ({ start: line, end: line }));
  const rows = projectOwnedRows(hunks, ranges, owned, work.file_end);
  return isReportableSpan(rows, finding.line, end);
}
async function canonicalKey(
  input: ReviewInput,
  finding: Finding,
  repoKey: string,
): Promise<string | undefined> {
  try {
    const lineText = await sourceLine(input.cwd, finding.file, finding.line);
    if (lineText === undefined) return undefined;
    return findingFingerprint({
      repo: repoKey,
      file: finding.file,
      ...(finding.rule_id ? { rule_id: finding.rule_id } : {}),
      kind: finding.kind,
      lineText,
    });
  } catch {
    return undefined;
  }
}
async function sourceLine(cwd: string, path: string, line: number): Promise<string | undefined> {
  try {
    const value = (await Bun.file(join(cwd, path)).text()).split(/\r?\n/)[line - 1];
    return value?.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}
function tupleKey(finding: Finding): string {
  return [finding.source, finding.kind, finding.rule_id ?? "", finding.file, finding.line].join("\0");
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

function attributionFor(
  tasks: Array<{
    reviewer: ReviewConfig;
    chunk: ReturnType<typeof chunkReviewInput>[number];
    chunkIndex: number;
    sampleIndex: number;
    index: number;
    identity: ReviewTaskIdentity;
    skipReason?: ReviewTaskSkipReason | undefined;
  }>,
  settled: Array<{
    task: {
      reviewer: ReviewConfig;
      chunk: ReturnType<typeof chunkReviewInput>[number];
      chunkIndex: number;
      sampleIndex: number;
      index: number;
      identity: ReviewTaskIdentity;
      skipReason?: ReviewTaskSkipReason | undefined;
    };
    result: ReviewStageResult;
  }>,
  raw: Finding[],
  final: Finding[],
  skipped: Partial<Record<ReviewerSource, number>>,
  contributorIds?: ReadonlyMap<string, string[]>,
  reusedTaskIds: ReadonlySet<number> = new Set(),
): ReviewAttribution {
  let offset = 0;
  const identities = (task: (typeof tasks)[number]) => task.identity;
  const observations: ReviewTaskObservation[] = settled.map(({ task, result }) => {
    const end = offset + result.findings.length;
    const findings = raw.slice(offset, end);
    offset = end;
    return {
      identity: identities(task),
      attempted: attemptedResults.has(result) || result.attempts > 0,
      skipped: false,
      successful: (result.failures?.length ?? 0) === 0,
      findings,
    };
  });
  for (const task of tasks) {
    if (reusedTaskIds.has(task.index) || observations.some((item) => item.identity.task_index === task.index))
      continue;
    if (!task.skipReason) continue;
    observations.push({
      identity: identities(task),
      attempted: false,
      skipped: true,
      successful: true,
      skip_reason: task.skipReason,
      findings: [],
    });
  }
  observations.sort((a, b) => a.identity.task_index - b.identity.task_index);
  const groups = [
    ...new Map(
      tasks.map((task) => {
        const id = identities(task);
        const key = attributionGroupKey(id);
        return [key, { ...id }];
      }),
    ).entries(),
  ].map(([key, group]) => {
    const members = observations.filter((item) => attributionGroupKey(item.identity) === key);
    const expected_samples = tasks.filter((task) => {
      const id = identities(task);
      return attributionGroupKey(id) === key;
    }).length;
    const successful_samples = members.filter((item) => item.successful).length;
    return {
      reviewer: group.reviewer,
      model: group.model,
      variant: group.variant,
      chunk_id: group.chunk_id,
      chunk_index: group.chunk_index,
      ...(group.custom_agent_identity ? { custom_agent_identity: group.custom_agent_identity } : {}),
      expected_samples,
      terminal_samples: members.length,
      completed_samples: members.filter((item) => !item.skipped).length,
      successful_samples,
      complete: members.length === expected_samples,
      successful: members.length === expected_samples && successful_samples === expected_samples,
    };
  });
  const contributors: ReviewAttribution["contributors"] = {};
  for (const finding of final) {
    const ids = contributorIds?.get(finding.id);
    contributors[finding.id] = observations.flatMap((item) =>
      item.findings
        .filter((rawFinding) => (ids ? ids.includes(rawFinding.id) : rawFinding.id === finding.id))
        .map((rawFinding) => ({ raw_id: rawFinding.id, identity: item.identity })),
    );
  }
  return { observations, groups, contributors };
}
