import { hasControl, hasUnsafeTextControl } from "../control.ts";
import {
  type CostComponents,
  type Prices,
  type StageCostRecord,
  aggregateRunCosts,
  validateCostComponents,
  validateStageCosts,
} from "../cost.ts";
import type { ChunkRerunReference, ChunkRerunUnavailableReason } from "../input/chunk.ts";
import {
  isSafeEndpointAlias,
  isSafeNonNegativeInteger,
  validateReviewerTaskProvenance,
} from "../provenance.ts";
import { isCodexRejectedEventLabel } from "../runner/codex-capabilities.ts";
import { isCodexProtocolOrigin } from "../runner/codex-raw-response.ts";
import type { RunFailureDiagnostic } from "../runner/runner.ts";
import {
  DOCUMENTATION_VALIDATION_REASONS,
  FATAL_RUN_CODES,
  TASK_FAILURE_REASONS,
  TRANSPORT_FAILURE_CODES,
} from "../runner/runner.ts";
import type { ApprovalResult } from "../stages/approval.ts";
import type {
  CacheSummary,
  EffectiveProfile,
  Finding,
  ReviewInput,
  Reviewer,
  ReviewerInstanceStats,
  ReviewerSamples,
  ReviewerSkippedStats,
  RunStats,
  StaticCheckStat,
  TaskCounts,
} from "../types.ts";
import { isCacheFailure } from "../types.ts";
import { type DocumentationOutput, validateDocumentationOutput } from "./documentation.ts";

export const OUTPUT_FORMATS = ["text", "json", "stream-json"] as const;
export type OutputFormat = (typeof OUTPUT_FORMATS)[number];

const EVENT_TYPES = [
  "run.started",
  "stage.started",
  "stage.completed",
  "task.completed",
  "task.started",
  "task.failed",
  "task.skipped",
  "task.reused",
  "finding.added",
  "retry",
  "heartbeat",
  "run.skipped",
  "run.completed",
  "run.failed",
  "documentation.updated",
  "ask.completed",
] as const;

export const MAX_OUTPUT_EVENT_BYTES = 262_144;

export interface OutputPlan {
  chunks: number;
  reviewers: Reviewer[];
  samples: ReviewerSamples;
  review_runs: number;
}

export interface OutputRerun {
  chunks: OutputRerunChunk[];
}

/** Compact v3 and unavailable references remain schema-supported until producers migrate. */
export type OutputRerunChunk = ChunkRerunReference | { unavailable: ChunkRerunUnavailableReason };

export interface OutputProfile {
  name: EffectiveProfile["name"];
  reason: string;
}

export interface OutputRun {
  id: string;
  mode: ReviewInput["mode"] | "commit" | "changes";
  repo: string;
  pr?: number;
  base_sha?: string;
  head_sha?: string;
}

export interface OutputFailure {
  stage?: string;
  message: string;
}

export interface OutputUsage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  turns: number;
  first_turn_cache_read?: number;
}

export interface OutputStats extends Pick<RunStats, "cached_input_tokens" | "chunks_reused" | "findings_n"> {
  tokens_est?: number;
  cached_input_tokens?: number;
  findings_n: number;
  usage?: OutputUsage;
  tokens_input?: number;
  tokens_cache_read?: number;
  tokens_cache_write?: number;
  tokens_output?: number;
  tokens_reasoning?: number;
  cost_usd?: number | null;
  cost_complete?: boolean;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
  unpriced_models?: string[];
  attempts?: number;
  steps?: number;
  duration_ms?: number;
  failures?: OutputFailure[];
  refusal?: { planned: number; max: number; reason?: "cost" | "size" };
  models?: RunStats["models"];
  skipped_reason?: string;
  excluded?: Array<{ file: string; source: string }>;
  selection_diagnostics?: string[];
  verifier_reused?: number;
  unsure_downgraded?: number;
  duplicate_check?: import("../cli/finding-equivalence.ts").DuplicateCheckStats;
  invalid_verifier_locations?: { line_beyond_eof: number; end_line_beyond_eof: number };
  fix_checks?: number;
  dropped_low?: number;
  inline_overflow?: number;
  chunks_reused: number;
  cache?: CacheSummary | null;
  tasks_reused?: number;
  tasks_total?: number;
  task_counts?: TaskCounts;
  prefix_cache_hits?: number;
  prefix_cache_measured?: number;
  timed_out?: number;
  finalized_after_cap?: number;
  instances?: ReviewerInstanceStats[];
  bench_recall?: number | null;
  bench_precision?: number | null;
  bench_coverage?: number | null;
  /** Absent on legacy output. */
  static_checks?: StaticCheckStat[];
  bench_golden_digest?: string | null;
  bench_status?: "ok" | "unscorable" | null;
  approval?: ApprovalResult;
}

/** Projects persistence-shaped statistics onto the public protocol contract. */
export function toOutputStats(stats: Partial<OutputStats>): OutputStats {
  const output = {
    tokens_est: stats.tokens_est,
    cached_input_tokens: stats.cached_input_tokens,
    findings_n: stats.findings_n ?? 0,
    usage: stats.usage,
    tokens_input: stats.tokens_input,
    tokens_cache_read: stats.tokens_cache_read,
    tokens_cache_write: stats.tokens_cache_write,
    tokens_output: stats.tokens_output,
    tokens_reasoning: stats.tokens_reasoning,
    cost_usd: stats.cost_usd,
    cost_complete: stats.cost_complete,
    cost_components: stats.cost_components,
    stage_attempts: stats.stage_attempts,
    unpriced_models: stats.unpriced_models,
    attempts: stats.attempts,
    steps: stats.steps,
    duration_ms: stats.duration_ms,
    failures: stats.failures,
    refusal: stats.refusal,
    models: stats.models,
    skipped_reason: stats.skipped_reason,
    excluded: stats.excluded,
    selection_diagnostics: stats.selection_diagnostics,
    verifier_reused: stats.verifier_reused,
    unsure_downgraded: stats.unsure_downgraded,
    duplicate_check: stats.duplicate_check,
    invalid_verifier_locations: stats.invalid_verifier_locations,
    fix_checks: stats.fix_checks,
    dropped_low: stats.dropped_low,
    inline_overflow: stats.inline_overflow,
    chunks_reused: stats.chunks_reused ?? 0,
    cache: stats.cache,
    tasks_reused: stats.tasks_reused,
    tasks_total: stats.tasks_total,
    task_counts: stats.task_counts,
    prefix_cache_hits: stats.prefix_cache_hits,
    prefix_cache_measured: stats.prefix_cache_measured,
    timed_out: stats.timed_out,
    finalized_after_cap: stats.finalized_after_cap,
    instances: stats.instances,
    bench_recall: stats.bench_recall,
    bench_precision: stats.bench_precision,
    bench_coverage: stats.bench_coverage,
    bench_golden_digest: stats.bench_golden_digest,
    bench_status: stats.bench_status,
    approval: stats.approval,
    static_checks: stats.static_checks?.map((check) => ({ ...check })),
  };
  return Object.fromEntries(
    Object.entries(output).filter(([, value]) => value !== undefined),
  ) as unknown as OutputStats;
}

/** Price progress with the same actual-attempt accounting used for terminal totals. */
export function toOutputStageCost(
  stage: Parameters<typeof aggregateRunCosts>[3][number],
  prices: Prices,
): Pick<OutputStats, "cost_usd" | "cost_complete" | "cost_components" | "stage_attempts"> {
  const totals = aggregateRunCosts([], {}, prices, [stage]);
  return {
    cost_usd: totals.unpriced_models.length ? null : totals.cost_usd,
    cost_complete: totals.cost_complete,
    ...(totals.cost_components === undefined ? {} : { cost_components: totals.cost_components }),
    ...(totals.stage_attempts === undefined ? {} : { stage_attempts: totals.stage_attempts }),
  };
}

export interface FinalJsonOutput {
  run: OutputRun;
  profile: OutputProfile;
  plan: OutputPlan;
  findings: Finding[];
  skipped: ReviewerSkippedStats;
  stats: OutputStats;
  documentation?: DocumentationOutput;
  exit_code: number;
  reviewed_files?: number;
  nothing_reviewed?: boolean;
  /** Absent means completed for legacy consumers. */
  status?: "completed" | "partial";
}

interface BaseEvent {
  type: string;
  ts: string;
  run_id: string;
}

export interface OutputTaskFailure extends RunFailureDiagnostic {
  stage: "gate" | "review" | "documentation" | "verify";
  task_id: string;
  model: string;
}

export type OutputEvent =
  | (BaseEvent & {
      type: "run.started";
      mode: OutputRun["mode"];
      repo: string;
      profile: string;
      reason: string;
      plan: OutputPlan;
      base_sha?: string;
      head_sha?: string;
      scope?: "full" | "incremental";
      scope_reason?: string | undefined;
      rerun?: OutputRerun;
    })
  | (BaseEvent & {
      type: "stage.started" | "stage.completed";
      stage: string;
      duration_ms?: number;
      counts?: Record<string, number>;
    })
  | (BaseEvent & {
      type: "task.completed";
      /** Completion is accounting, not success; absent on legacy events. */
      failed?: boolean;
      failure?: OutputTaskFailure;
      reviewer: Reviewer | "verifier";
      chunk: number;
      sample: number;
      /** Semantic task identity; absent on legacy events. */
      kind?: "ordinary" | "body" | "file-level";
      chunk_id?: string;
      task_id?: string;
      /** Configured reviewer effort; absent on legacy and verifier events. */
      variant?: "low" | "medium" | "high";
      duration_ms: number;
      findings_n: number;
      completed: number;
      total: number;
      usage?: OutputUsage;
      usage_detail_complete?: boolean;
      cost_usd?: number | null;
      cost_complete?: boolean;
      cost_components?: CostComponents;
      stage_attempts?: StageCostRecord[];
      tokens_est?: number;
      cached_input_tokens?: number;
      remaining_est_ms: number;
      reused?: boolean;
      model?: string;
      classification?: string;
      effective_effort?: "low" | "medium" | "high";
      variant_ignored?: boolean;
      variant_downgraded?: boolean;
      provenance?: ReviewerInstanceStats["provenance"];
      timed_out?: boolean;
      finalized_after_cap?: boolean;
    })
  | (BaseEvent & {
      type: "task.started" | "task.failed" | "task.skipped" | "task.reused";
      reviewer: Reviewer | "verifier";
      chunk: number;
      sample: number;
      kind?: "ordinary" | "body" | "file-level";
      chunk_id?: string;
      task_id?: string;
      /** Configured reviewer effort; absent on legacy and verifier events. */
      variant?: "low" | "medium" | "high";
      completed?: number;
      total?: number;
      reason?: string;
    })
  | (BaseEvent & {
      type: "finding.added";
      finding: Finding;
      rule_text?: string;
      chunk_id?: string;
      manifest_digest?: string;
      cache_run_id?: string;
    })
  | (BaseEvent & { type: "retry"; reviewer: Reviewer | "verifier"; attempt: number; reason: string })
  | (BaseEvent & {
      type: "heartbeat";
      stage?: string;
      reviewer?: Reviewer | "verifier";
      elapsed_ms?: number;
      turns?: number;
      max_turns?: number;
      task_id?: string;
    })
  | (BaseEvent & { type: "documentation.updated"; documentation: DocumentationOutput })
  | (BaseEvent & { type: "run.skipped"; reason: string })
  | (BaseEvent & {
      type: "run.completed";
      reviewed_files?: number;
      nothing_reviewed?: boolean;
      stats: OutputStats;
      exit_code: number;
      status?: "completed" | "partial";
    })
  | (BaseEvent & {
      type: "run.failed";
      error: string;
      stats: OutputStats;
      status?: "failed" | "aborted";
      failure?: OutputTaskFailure;
    })
  | (BaseEvent & {
      type: "ask.completed";
      status: "completed" | "refused" | "aborted" | "failed";
      repo?: string;
      pr?: number;
      model?: string;
      base_sha?: string;
      head_sha?: string;
      answer: string;
      citations: { path: string; line: number; end_line?: number; quote?: string }[];
      dropped_citations: number;
      uncited: boolean;
      answer_truncated: boolean;
      limitations: string[];
      usage: OutputUsage;
      usage_detail_complete?: boolean;
      cost_usd: number;
      cost_complete: boolean;
      message?: string;
      exit_code: 0 | 1 | 2 | 130;
    });
type OutputEventInput = OutputEvent extends infer Event
  ? Event extends OutputEvent
    ? Omit<Event, "ts" | "run_id"> & { ts?: string; run_id?: string }
    : never
  : never;

export function parseOutputFormat(value: string | undefined, jsonAlias = false): OutputFormat {
  if (value !== undefined && !(OUTPUT_FORMATS as readonly string[]).includes(value))
    throw new Error(`invalid output format: ${value}`);
  if (jsonAlias && value !== undefined && value !== "json")
    throw new Error("--json conflicts with --output-format");
  if (jsonAlias) return "json";
  return (value as OutputFormat | undefined) ?? "text";
}

export function finalJson(input: FinalJsonOutput): FinalJsonOutput {
  validateCompletedStats(input.stats);
  validateStatus(input.status);
  validateReviewCoverage(input);
  if (input.documentation !== undefined) validateDocumentationOutput(input.documentation);
  return input;
}

export function serializeFinalJson(input: FinalJsonOutput): string {
  return JSON.stringify(finalJson(input));
}

export function outputEventSize(event: OutputEvent): number {
  return Buffer.byteLength(JSON.stringify(event));
}

export interface EventSinkOptions {
  runId: string;
  now?: () => string;
  write: (line: string) => void;
  persist?: (event: OutputEvent) => void;
  warn?: (message: string) => void;
}

function validateEffort(value: {
  effective_effort?: string;
  variant_ignored?: boolean;
  variant_downgraded?: boolean;
}): void {
  if (value.effective_effort !== undefined && !["low", "medium", "high"].includes(value.effective_effort))
    throw new Error("invalid effective effort");
  for (const flag of [value.variant_ignored, value.variant_downgraded])
    if (flag !== undefined && typeof flag !== "boolean") throw new Error("invalid variant disposition");
}

function validUsage(value: unknown): value is OutputUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const usage = value as OutputUsage;
  return (
    isSafeNonNegativeInteger(usage.input) &&
    isSafeNonNegativeInteger(usage.cache_read) &&
    isSafeNonNegativeInteger(usage.cache_write) &&
    isSafeNonNegativeInteger(usage.output) &&
    isSafeNonNegativeInteger(usage.reasoning) &&
    isSafeNonNegativeInteger(usage.turns) &&
    (usage.first_turn_cache_read === undefined || isSafeNonNegativeInteger(usage.first_turn_cache_read))
  );
}

function validateTaskCounts(value: unknown): void {
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid task counts");
  const counts = value as TaskCounts;
  const keys = ["planned", "completed", "successful", "failed"] as const;
  if (
    Object.keys(counts).length !== keys.length ||
    keys.some((key) => !isSafeNonNegativeInteger(counts[key]))
  )
    throw new Error("invalid task counts");
  if (counts.successful + counts.failed > counts.completed || counts.completed > counts.planned)
    throw new Error("invalid task counts");
}

function validateStatus(status: FinalJsonOutput["status"]): void {
  if (status !== undefined && status !== "completed" && status !== "partial")
    throw new Error("invalid run status");
}
function validateReviewCoverage(value: Pick<FinalJsonOutput, "reviewed_files" | "nothing_reviewed">): void {
  if (value.reviewed_files !== undefined && !isSafeNonNegativeInteger(value.reviewed_files))
    throw new Error("invalid reviewed_files");
  if (value.nothing_reviewed !== undefined && typeof value.nothing_reviewed !== "boolean")
    throw new Error("invalid nothing_reviewed");
}

function validateStaticChecks(value: unknown): void {
  if (value === undefined) return;
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    Buffer.byteLength(JSON.stringify(value), "utf8") > 65_536
  )
    throw new Error("invalid static checks");
  for (const check of value) {
    if (!check || typeof check !== "object" || Array.isArray(check)) throw new Error("invalid static checks");
    const stat = check as StaticCheckStat;
    if (
      Object.keys(stat).some(
        (key) => key !== "tool" && key !== "status" && key !== "detail" && key !== "findings_n",
      ) ||
      typeof stat.tool !== "string" ||
      stat.tool.length < 1 ||
      stat.tool.length > 100 ||
      (stat.status !== "ok" &&
        stat.status !== "skipped" &&
        stat.status !== "pending" &&
        stat.status !== "failed") ||
      (stat.detail !== undefined && (typeof stat.detail !== "string" || stat.detail.length > 500)) ||
      !isSafeNonNegativeInteger(stat.findings_n)
    )
      throw new Error("invalid static checks");
  }
}

function validateApproval(value: unknown): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid approval");
  const approval = value as ApprovalResult;
  if (
    (approval.mode !== "shadow" && approval.mode !== "live") ||
    (approval.decision !== "would_approve" &&
      approval.decision !== "not_eligible" &&
      approval.decision !== "live_blocked") ||
    ![
      "no_blocking_findings",
      "blocking_findings",
      "run_partial",
      "run_refused",
      "run_aborted",
      "run_failed",
      "live_unsupported",
    ].includes(approval.reason) ||
    !isSafeNonNegativeInteger(approval.blocking)
  )
    throw new Error("invalid approval");
  if (
    (approval.decision === "would_approve" &&
      (approval.mode !== "shadow" ||
        approval.reason !== "no_blocking_findings" ||
        approval.blocking !== 0)) ||
    (approval.decision === "live_blocked" &&
      (approval.mode !== "live" || approval.reason !== "live_unsupported")) ||
    (approval.decision === "not_eligible" &&
      (approval.mode !== "shadow" ||
        !["blocking_findings", "run_partial", "run_refused", "run_aborted", "run_failed"].includes(
          approval.reason,
        ) ||
        (approval.reason === "blocking_findings" && approval.blocking === 0)))
  )
    throw new Error("invalid approval");
}

function validateCompletedStats(stats: OutputStats): void {
  validateCostComponents(stats.cost_components);
  validateStageCosts(stats.stage_attempts);
  const { cache, tasks_reused, tasks_total, prefix_cache_hits, prefix_cache_measured } = stats;
  validateTaskCounts(stats.task_counts);
  validateStaticChecks(stats.static_checks);
  if (stats.approval !== undefined) validateApproval(stats.approval);
  if (
    stats.refusal !== undefined &&
    (!isSafeNonNegativeInteger(stats.refusal.planned) ||
      !isSafeNonNegativeInteger(stats.refusal.max) ||
      (stats.refusal.reason !== undefined &&
        stats.refusal.reason !== "cost" &&
        stats.refusal.reason !== "size"))
  )
    throw new Error("invalid refusal");
  if (cache != null) {
    const validMap = (value: unknown) =>
      value === undefined ||
      (!!value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.entries(value).length <= 64 &&
        Object.entries(value).every(
          ([key, count]) => key.length > 0 && key.length <= 200 && isSafeNonNegativeInteger(count),
        ));
    if (
      !["off", "active", "write_skipped", "written", "partial", "skipped"].includes(cache.status) ||
      (cache.failure !== undefined && !isCacheFailure(cache.failure)) ||
      (cache.reason !== null && typeof cache.reason !== "string") ||
      !isSafeNonNegativeInteger(cache.reused) ||
      !isSafeNonNegativeInteger(cache.total) ||
      cache.reused > cache.total ||
      (cache.written !== undefined && !isSafeNonNegativeInteger(cache.written)) ||
      (cache.rejected !== undefined && !isSafeNonNegativeInteger(cache.rejected)) ||
      !validMap(cache.miss_components) ||
      !validMap(cache.rejections)
    )
      throw new Error("invalid cache");
  }
  if (tasks_reused !== undefined || tasks_total !== undefined) {
    if (
      !isSafeNonNegativeInteger(tasks_reused) ||
      !isSafeNonNegativeInteger(tasks_total) ||
      tasks_reused > tasks_total
    )
      throw new Error("invalid task cache counts");
  }
  if (prefix_cache_hits !== undefined || prefix_cache_measured !== undefined) {
    if (
      !isSafeNonNegativeInteger(prefix_cache_hits) ||
      !isSafeNonNegativeInteger(prefix_cache_measured) ||
      prefix_cache_hits > prefix_cache_measured
    )
      throw new Error("invalid prefix cache counts");
  }
  if (
    stats.invalid_verifier_locations !== undefined &&
    (!isSafeNonNegativeInteger(stats.invalid_verifier_locations.line_beyond_eof) ||
      !isSafeNonNegativeInteger(stats.invalid_verifier_locations.end_line_beyond_eof))
  )
    throw new Error("invalid verifier locations");
  if (stats.duplicate_check !== undefined) {
    const d = stats.duplicate_check;
    if (
      typeof d.enabled !== "boolean" ||
      !["disabled", "not-needed", "complete", "incomplete"].includes(d.status) ||
      [d.selected_pairs, d.omitted_pairs, d.requests, d.same, d.different, d.unsure, d.merged].some(
        (n) => !isSafeNonNegativeInteger(n),
      ) ||
      (d.candidate_pairs !== undefined && !isSafeNonNegativeInteger(d.candidate_pairs)) ||
      (d.reasons !== undefined &&
        (!Array.isArray(d.reasons) ||
          d.reasons.length > 4 ||
          d.reasons.some((r) => typeof r !== "string" || r.length > 200))) ||
      d.selected_pairs > 20 ||
      d.requests > 4
    )
      throw new Error("invalid duplicate check");
  }
  if (stats.unsure_downgraded !== undefined && !isSafeNonNegativeInteger(stats.unsure_downgraded))
    throw new Error("invalid unsure downgraded count");
  for (const count of [stats.timed_out, stats.finalized_after_cap])
    if (count !== undefined && !isSafeNonNegativeInteger(count)) throw new Error("invalid cap stats");
  for (const instance of stats.instances ?? []) {
    validateEffort(instance);
    validateReviewerTaskProvenance(instance.provenance);
    if (
      (instance.billing !== undefined && !["api", "subscription"].includes(instance.billing)) ||
      (instance.fallback_from !== undefined && !isSafeEndpointAlias(instance.fallback_from))
    )
      throw new Error("invalid billing metadata");
    for (const value of [instance.timed_out, instance.finalized_after_cap])
      if (value !== undefined && typeof value !== "boolean") throw new Error("invalid cap stats");
  }
  if (stats.usage !== undefined && !validUsage(stats.usage)) throw new Error("invalid usage");
}

function validateAskCompleted(event: Extract<OutputEvent, { type: "ask.completed" }>): void {
  if (!["completed", "refused", "aborted", "failed"].includes(event.status))
    throw new Error("invalid ask status");
  if (event.pr !== undefined && (!Number.isInteger(event.pr) || event.pr < 1))
    throw new Error("invalid ask pr");
  if (!isSafeNonNegativeInteger(event.dropped_citations)) throw new Error("invalid ask citations");
  if (
    typeof event.answer !== "string" ||
    [...event.answer].length > 4_000 ||
    hasUnsafeTextControl(event.answer)
  )
    throw new Error("invalid ask answer");
  if (!Array.isArray(event.citations) || !Array.isArray(event.limitations) || !validUsage(event.usage))
    throw new Error("invalid ask output");
  if (
    typeof event.uncited !== "boolean" ||
    typeof event.answer_truncated !== "boolean" ||
    typeof event.cost_complete !== "boolean" ||
    (event.usage_detail_complete !== undefined && typeof event.usage_detail_complete !== "boolean") ||
    !Number.isFinite(event.cost_usd) ||
    event.cost_usd < 0 ||
    ![0, 1, 2, 130].includes(event.exit_code)
  )
    throw new Error("invalid ask output");
  for (const value of [event.repo, event.model, event.base_sha, event.head_sha, event.message])
    if (value !== undefined && (typeof value !== "string" || hasUnsafeTextControl(value)))
      throw new Error("invalid ask output");
  for (const limitation of event.limitations)
    if (typeof limitation !== "string" || hasUnsafeTextControl(limitation))
      throw new Error("invalid ask output");
  for (const citation of event.citations) {
    if (
      !citation ||
      typeof citation.path !== "string" ||
      !citation.path ||
      hasControl(citation.path) ||
      !Number.isInteger(citation.line) ||
      citation.line < 1 ||
      (citation.end_line !== undefined &&
        (!Number.isInteger(citation.end_line) || citation.end_line < citation.line)) ||
      (citation.quote !== undefined &&
        (typeof citation.quote !== "string" || hasUnsafeTextControl(citation.quote)))
    )
      throw new Error("invalid ask citation");
  }
}

function validateGateFailure(value: OutputTaskFailure | undefined): void {
  if (value === undefined) return;
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        ![
          "stage",
          "task_id",
          "model",
          "fatal_code",
          "transport_code",
          "http_status",
          "protocol_origin",
          "protocol_event",
          "reason_code",
          "validation_code",
          "validation_phase",
        ].includes(key),
    ) ||
    !["gate", "review", "documentation", "verify"].includes(value.stage) ||
    typeof value.task_id !== "string" ||
    !(value.stage === "gate" ? /^gate:[0-9a-f]{64}$/ : /^[0-9a-f]{64}$/).test(value.task_id) ||
    typeof value.model !== "string" ||
    !value.model ||
    value.model.length > 255 ||
    hasUnsafeTextControl(value.model) ||
    (value.fatal_code !== undefined && !FATAL_RUN_CODES.includes(value.fatal_code)) ||
    (value.reason_code !== undefined && !Object.hasOwn(TASK_FAILURE_REASONS, value.reason_code)) ||
    ((value.validation_code !== undefined || value.validation_phase !== undefined) &&
      (value.stage !== "documentation" ||
        value.reason_code !== "invalid_response" ||
        !Object.hasOwn(DOCUMENTATION_VALIDATION_REASONS, value.validation_code ?? "") ||
        !["initial", "repair"].includes(value.validation_phase ?? ""))) ||
    (value.transport_code !== undefined && !TRANSPORT_FAILURE_CODES.includes(value.transport_code)) ||
    (value.protocol_origin !== undefined &&
      (value.transport_code !== "protocol" || !isCodexProtocolOrigin(value.protocol_origin))) ||
    (value.protocol_event !== undefined &&
      (value.protocol_origin !== "sse-event-type" || !isCodexRejectedEventLabel(value.protocol_event))) ||
    (value.http_status !== undefined &&
      (!Number.isInteger(value.http_status) ||
        value.http_status < 100 ||
        value.http_status > 599 ||
        value.transport_code === undefined))
  )
    throw new Error("invalid gate failure");
}

export function validateOutputEvent(event: OutputEvent): void {
  const type = event.type;
  if (!(EVENT_TYPES as readonly string[]).includes(type))
    throw new Error(`invalid output event type: ${type}`);
  if (
    type === "run.started" &&
    event.scope !== undefined &&
    event.scope !== "full" &&
    event.scope !== "incremental"
  )
    throw new Error("invalid scope");
  if (type === "run.started" && event.scope_reason !== undefined && typeof event.scope_reason !== "string")
    throw new Error("invalid scope reason");
  if (type === "documentation.updated") validateDocumentationOutput(event.documentation);
  if (type === "task.completed" && event.reused !== undefined && typeof event.reused !== "boolean")
    throw new Error("invalid reused");
  if (type === "task.completed" || type === "run.failed") validateGateFailure(event.failure);
  if (type === "task.completed") {
    if (event.failed !== undefined && typeof event.failed !== "boolean")
      throw new Error("invalid task failure");
    if (
      event.failure &&
      (event.failed !== true ||
        event.task_id !== event.failure.task_id ||
        event.model !== event.failure.model ||
        (event.failure.stage === "gate" && event.classification !== "gate") ||
        (event.failure.stage === "verify" && event.reviewer !== "verifier"))
    )
      throw new Error("inconsistent gate failure");
    validateReviewerTaskProvenance(event.provenance);
    validateCostComponents(event.cost_components);
    validateStageCosts(event.stage_attempts);
    if (event.cost_complete !== undefined && typeof event.cost_complete !== "boolean")
      throw new Error("invalid cost completeness");
    if (event.usage_detail_complete !== undefined && typeof event.usage_detail_complete !== "boolean")
      throw new Error("invalid usage detail completeness");
  }
  if (type === "task.completed") validateEffort(event);
  if (type === "task.completed" && event.usage !== undefined && !validUsage(event.usage))
    throw new Error("invalid usage");
  if (type === "task.completed" && event.timed_out !== undefined && typeof event.timed_out !== "boolean")
    throw new Error("invalid timed_out");
  if (
    type === "task.completed" &&
    event.finalized_after_cap !== undefined &&
    typeof event.finalized_after_cap !== "boolean"
  )
    throw new Error("invalid finalized_after_cap");
  if (type === "heartbeat" && event.turns !== undefined && !isSafeNonNegativeInteger(event.turns))
    throw new Error("invalid heartbeat turns");
  if (
    type === "heartbeat" &&
    event.max_turns !== undefined &&
    (!isSafeNonNegativeInteger(event.max_turns) || event.max_turns === 0)
  )
    throw new Error("invalid heartbeat max_turns");
  if (type === "heartbeat" && event.task_id !== undefined) {
    if (
      typeof event.task_id !== "string" ||
      !event.task_id ||
      event.task_id.length > 255 ||
      [...event.task_id].some((char) => {
        const code = char.charCodeAt(0);
        return code < 32 || code === 127;
      })
    )
      throw new Error("invalid heartbeat task_id");
  }
  if ("variant" in event && event.variant !== undefined && !["low", "medium", "high"].includes(event.variant))
    throw new Error("invalid configured variant");
  if (type === "finding.added" && event.cache_run_id !== undefined) {
    if (
      typeof event.cache_run_id !== "string" ||
      !event.cache_run_id ||
      event.cache_run_id.length > 255 ||
      [...event.cache_run_id].some((char) => {
        const code = char.charCodeAt(0);
        return code < 32 || code === 127;
      })
    )
      throw new Error("invalid cache_run_id");
  }
  if (type === "run.completed" || type === "run.failed") validateCompletedStats(event.stats);
  if (type === "ask.completed") validateAskCompleted(event);
  if (type === "run.completed") {
    validateStatus(event.status);
    validateReviewCoverage(event);
  }
  if (
    type === "run.failed" &&
    event.status !== undefined &&
    event.status !== "failed" &&
    event.status !== "aborted"
  )
    throw new Error("invalid run status");
  if (type === "run.failed" && event.status === "aborted" && event.stats.task_counts === undefined)
    throw new Error("aborted run requires task counts");
}

export class JsonEventSink {
  private started = false;
  private terminal = false;
  private persistenceWarned = false;
  private persistenceDisabled = false;
  private oversizedPersistenceWarned = false;
  private persist: ((event: OutputEvent) => void) | undefined;
  private pending: OutputEvent[] = [];

  constructor(private readonly opts: EventSinkOptions) {
    this.persist = opts.persist;
  }

  setPersistence(persist: (event: OutputEvent) => void): void {
    if (this.persistenceDisabled) return;
    this.persist = persist;
    for (const event of this.pending) if (!this.persistEvent(event)) return;
    this.pending = [];
  }

  private persistEvent(event: OutputEvent): boolean {
    if (outputEventSize(event) > MAX_OUTPUT_EVENT_BYTES) {
      if (!this.oversizedPersistenceWarned) {
        this.oversizedPersistenceWarned = true;
        this.opts.warn?.("warning: event persistence skipped: output event too large");
      }
      return true;
    }
    try {
      this.persist?.(event);
      return true;
    } catch (error) {
      this.persistenceDisabled = true;
      this.persist = undefined;
      this.pending = [];
      if (!this.persistenceWarned) {
        this.persistenceWarned = true;
        this.opts.warn?.(`warning: event persistence unavailable: ${String(error).slice(0, 200)}`);
      }
      return false;
    }
  }

  emit(event: OutputEventInput): boolean {
    const type = event.type;
    validateOutputEvent(event as OutputEvent);
    if (this.terminal) throw new Error(`event after terminal: ${type}`);
    if (type === "ask.completed") this.terminal = true;
    else if (type === "run.started") {
      if (this.started) throw new Error("duplicate run.started");
      this.started = true;
    } else if (!this.started) throw new Error(`event before run.started: ${type}`);
    else if (type === "run.completed" || type === "run.failed") this.terminal = true;
    const envelope = {
      ...event,
      ts: event.ts ?? this.opts.now?.() ?? new Date().toISOString(),
      run_id: event.run_id ?? this.opts.runId,
    } as OutputEvent;
    this.opts.write(JSON.stringify(envelope));
    if (this.persist) this.persistEvent(envelope);
    else if (!this.persistenceDisabled) this.pending.push(envelope);
    return true;
  }
}
