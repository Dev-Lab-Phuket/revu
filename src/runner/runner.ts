// DESIGN §6. The only thing in the codebase that knows which model engine runs.

import { type CodexRejectedEventLabel, isCodexRejectedEventLabel } from "./codex-capabilities.ts";
import {
  type CodexFailureCode,
  type CodexProtocolOrigin,
  CodexTransportError,
  isCodexProtocolOrigin,
} from "./codex-raw-response.ts";
import {
  TransportAbortError,
  TransportHttpError,
  TransportNetworkError,
  TransportProtocolError,
  TransportRedirectError,
} from "./transport.ts";

export const MAX_FIX_FILE_BYTES = 1_048_576;

export interface WriteScopeEntry {
  readonly path: string;
  readonly mode: "100644" | "100755";
  readonly permissions: number;
}

/** Host-minted, immutable authority for one prepared fixer worktree. */
export interface WriteScope {
  readonly root: string;
  readonly files: readonly WriteScopeEntry[];
  readonly maxFileBytes: typeof MAX_FIX_FILE_BYTES;
}
export interface RunTelemetry {
  onRetry?: (event: { agent: string; attempt: number; reason: string }) => void;
  onHeartbeat?: (event: { agent: string; attempt: number; elapsed_ms: number }) => void;
  onInitialTurn?: (event: { agent: string; attempt: number; turns: number }) => void;
}
export interface RunOptions {
  /** Registered agent name (e.g. "reviewer"). */
  agent: string;
  /** Full user message: the assembled input pack. */
  prompt: string;
  /** Repo worktree the agent may read. */
  cwd: string;
  /** Override the agent's default model, e.g. "openai/gpt-5.5". */
  model?: string;
  /** Optional provider-specific execution variant. */
  variant?: string;
  /** Optional provider cache-affinity key; runner callers derive it. */
  cacheKey?: string;
  /** Unsupported legacy option; use maxTurns instead. */
  maxSteps?: number;
  timeoutMs?: number;
  maxTurns?: number;
  toolBudget?: number;
  /** When false, cap/timeout throws RunFailure with partial telemetry instead of starting a finalizer. */
  finalizeOnLimit?: boolean;
  /** When false, dispatch each inference request once, without transport or reactive-auth retries. Default true. */
  transportRetries?: boolean;
  signal?: AbortSignal | undefined;
  telemetry?: RunTelemetry | undefined;
  /** Immutable write authority minted only by the host fix command. */
  writeScope?: WriteScope;
}

export interface RunUsage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  reasoning: number;
  turns: number;
  /** Cache-read tokens reported by the first completed engine turn; diagnostic only. */
  first_turn_cache_read?: number;
}

export interface RunInputDigest {
  bytes: number;
  sha256: string;
}

export interface ToolEvidence {
  name: string;
  status: "completed" | "error";
  input_bytes: number;
  input_sha256: string;
  input?: Record<string, string>;
  input_omitted?: boolean;
  input_truncated?: boolean;
}

/** Ephemeral normalized tool target; never persisted or emitted. */
export interface ToolTarget {
  name: string;
  path?: string;
  symbol?: string;
}

export interface PartialRunResult {
  /** Stage-owned accounting projection, never native provider state. */
  attempt_costs?: import("../cost.ts").StageAttemptCost[];
  usage: RunUsage;
  steps: number;
  cached_input_tokens?: number;
  sessionId?: string;
  usageComplete?: boolean;
  /** False when optional cache/reasoning breakdowns are unavailable; totals may still be complete. */
  usageDetailsComplete?: boolean;
  /** Ephemeral cache-read availability, independent of reasoning details. */
  cacheReadComplete?: boolean;
  /** Ephemeral allowlisted wire-field names; only doctor may display these. */
  usage_fields?: string[];
  usage_fields_other?: number;
  application_prompt?: RunInputDigest;
  first_step_usage?: RunUsage;
  tool_evidence?: ToolEvidence[];
  tool_evidence_truncated?: boolean;
  /** Ephemeral only; never persisted or emitted. */
  tool_targets?: ToolTarget[];
  tool_targets_truncated?: boolean;
  timed_out?: boolean;
  finalized_after_cap?: boolean;
  backend?: string;
  endpoint?: string;
  provider?: string;
  /** Actual host-selected route; subscription amounts are notional, never invoices. */
  billing?: "api" | "subscription";
  /** Trusted endpoint alias, never a credential path. */
  fallback_from?: string;
  cost_reported?: number;
  variant_ignored?: boolean;
  effective_effort?: "low" | "medium" | "high";
  variant_downgraded?: boolean;
}

/** Safe host-owned terminal classifications; never derive these from model text. */
export type FatalRunCode = "auth" | "exhausted" | "quota_uncertain" | "policy";

export class RunFailure extends Error {
  constructor(
    message: string,
    readonly partial: PartialRunResult,
    cause?: Error,
    readonly fatalCode?: FatalRunCode,
  ) {
    super(message, cause ? { cause } : undefined);
  }
}

/** Host admission refused a model dispatch before any provider call; no usage was
 * incurred. Remains a policy RunFailure so every existing consumer is unchanged. */
export class AdmissionRefusedError extends RunFailure {}

export function admissionRefusal(error: unknown): AdmissionRefusedError | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof AdmissionRefusedError) return current;
    current = current.cause;
  }
  return undefined;
}

/** Stage wrappers retain causes and accounting. Walk only Error causes, with a
 * cycle guard, so terminality survives wrapping without copying unsafe diagnostics. */
export function fatalRunCode(error: unknown): FatalRunCode | undefined {
  const seen = new Set<Error>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof RunFailure && current.fatalCode) return current.fatalCode;
    current = current.cause;
  }
  return undefined;
}

/** Public diagnostics contain classifications only, never exception text or native state. */
export const TASK_FAILURE_REASONS = {
  invalid_response:
    "Output validation failed after available format-repair attempts; retry the review or inspect retained reviewer output when available.",
  invalid_assessment:
    "Verifier returned a missing or invalid assessment/location; retry verification against the reviewed snapshot.",
  runner_error:
    "Runner execution failed; check endpoint availability, authentication and configured task limits before retrying.",
  timeout:
    "Runner exceeded its task deadline; check endpoint latency and configured task limits before retrying.",
  aborted: "Task was interrupted; check the run termination before retrying.",
  incomplete_usage:
    "Runner returned incomplete execution/usage evidence; check endpoint health before retrying.",
} as const;
export type TaskFailureReason = keyof typeof TASK_FAILURE_REASONS;

export const DOCUMENTATION_VALIDATION_REASONS = {
  invalid_json: "Inventory output was not valid JSON; the model must return the required JSON array.",
  invalid_shape_or_count:
    "Inventory was not an array with exactly one entry per requested candidate; check complete batch coverage.",
  invalid_candidate_ids:
    "Inventory contained missing, duplicate or unrequested candidate identities; return each requested candidate exactly once.",
  invalid_candidate_schema:
    "Inventory candidate classification or claims shape was invalid; follow the inventory schema.",
  unexpected_claims:
    "A repository-only or unknown candidate included claims; those classifications require an empty claims array.",
  invalid_claim_schema:
    "An inventory claim had invalid fields or source-span correspondence; return exact supported claim spans.",
  duplicate_claim: "Inventory repeated a claim; return each claim once.",
} as const;
export type DocumentationValidationCode = keyof typeof DOCUMENTATION_VALIDATION_REASONS;
export interface RunFailureDiagnostic {
  /** Fixed host-owned category, never model output or exception text. */
  reason_code?: TaskFailureReason;
  /** Documentation-only host classification of the retained parse result. */
  validation_code?: DocumentationValidationCode;
  validation_phase?: "initial" | "repair";
  fatal_code?: FatalRunCode;
  transport_code?: CodexFailureCode;
  protocol_origin?: CodexProtocolOrigin;
  protocol_event?: CodexRejectedEventLabel;
  http_status?: number;
}

export const FATAL_RUN_CODES: readonly string[] = ["auth", "exhausted", "quota_uncertain", "policy"];
export const TRANSPORT_FAILURE_CODES: readonly string[] = [
  "auth",
  "rate_limit",
  "provider_transient",
  "exhausted",
  "quota_uncertain",
  "network",
  "redirect",
  "size",
  "protocol",
  "policy",
  "abort",
  "http",
];

/** Only genuine typed errors confer classification authority. Bounds apply even to
 * host wrappers; arbitrary provider messages, lookalikes and cause objects do not. */
export function safeRunFailure(error: unknown): RunFailureDiagnostic {
  const diagnostic: RunFailureDiagnostic = {};
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (current instanceof RunFailure && current.fatalCode && FATAL_RUN_CODES.includes(current.fatalCode))
      diagnostic.fatal_code ??= current.fatalCode;
    if (
      current instanceof CodexTransportError &&
      TRANSPORT_FAILURE_CODES.includes(current.code) &&
      diagnostic.transport_code === undefined
    ) {
      diagnostic.transport_code = current.code;
      if (current.code === "protocol" && isCodexProtocolOrigin(current.protocolOrigin))
        diagnostic.protocol_origin = current.protocolOrigin;
      if (
        current.code === "protocol" &&
        diagnostic.protocol_origin === "sse-event-type" &&
        isCodexRejectedEventLabel(current.protocolEvent)
      )
        diagnostic.protocol_event = current.protocolEvent;
      if (
        typeof current.status === "number" &&
        Number.isInteger(current.status) &&
        current.status >= 100 &&
        current.status <= 599
      )
        diagnostic.http_status = current.status;
    }
    current = current.cause;
  }
  return diagnostic;
}

export function partialRun(error: unknown): PartialRunResult | undefined {
  return error instanceof RunFailure ? error.partial : undefined;
}

/** Preserve typed transport classifications without retaining arbitrary error text. */
export function taskRunFailure(error: unknown, aborted = false): RunFailureDiagnostic {
  const diagnostic = safeRunFailure(error);
  const seen = new Set<Error>();
  let current = error;
  for (let depth = 0; depth < 16 && current instanceof Error && !seen.has(current); depth++) {
    seen.add(current);
    if (diagnostic.transport_code === undefined) {
      if (
        current instanceof TransportHttpError &&
        Number.isInteger(current.status) &&
        current.status >= 100 &&
        current.status <= 599
      ) {
        diagnostic.transport_code = "http";
        diagnostic.http_status = current.status;
      } else if (current instanceof TransportNetworkError) diagnostic.transport_code = "network";
      else if (current instanceof TransportAbortError) diagnostic.transport_code = "abort";
      else if (current instanceof TransportRedirectError) diagnostic.transport_code = "redirect";
      else if (current instanceof TransportProtocolError) diagnostic.transport_code = "protocol";
    }
    current = current.cause;
  }
  return {
    ...diagnostic,
    reason_code: aborted ? "aborted" : partialRun(error)?.timed_out ? "timeout" : "runner_error",
  };
}

export interface RunResult {
  text: string;
  /** Best-effort estimate/fallback when engine usage is unavailable. */
  tokens_est: number;
  /** Engine-reported token usage; all fields are zero when unavailable. */
  usage: RunUsage;
  /** Backward-compatible alias of usage.cache_read for one release. */
  cached_input_tokens?: number;
  /** Exact application prompt passed to the runner, never a provider-rendered prompt. */
  application_prompt?: RunInputDigest;
  /** First completed provider turn usage in execution order; cumulative usage remains usage. */
  first_step_usage?: RunUsage;
  /** Bounded completed/error tool input evidence; tool outputs are never retained. */
  tool_evidence?: ToolEvidence[];
  /** True when tool evidence/detail was omitted by the configured bounds. */
  tool_evidence_truncated?: boolean;
  /** Ephemeral only; never persisted or emitted. */
  tool_targets?: ToolTarget[];
  tool_targets_truncated?: boolean;
  /** Runner session ID. */
  sessionId?: string;
  steps: number;
  /** False when execution failed before all engine usage could be measured. */
  usageComplete?: boolean;
  /** Optional breakdown availability, separate from measured billable totals. */
  usageDetailsComplete?: boolean;
  /** Ephemeral cache-read availability, independent of reasoning details. */
  cacheReadComplete?: boolean;
  /** Ephemeral allowlisted wire-field names; only doctor may display these. */
  usage_fields?: string[];
  usage_fields_other?: number;
  timed_out?: boolean;
  finalized_after_cap?: boolean;
  backend?: string;
  endpoint?: string;
  provider?: string;
  /** Actual host-selected route; subscription amounts are notional, never invoices. */
  billing?: "api" | "subscription";
  /** Trusted endpoint alias, never a credential path. */
  fallback_from?: string;
  cost_reported?: number;
  variant_ignored?: boolean;
  effective_effort?: "low" | "medium" | "high";
  variant_downgraded?: boolean;
}

export interface Runner {
  readonly name: string;
  run(opts: RunOptions): Promise<RunResult>;
  /** Host-selected effective route billing, including frozen fallback targets. */
  billingForModel?(model: string): "api" | "subscription" | undefined;
  /** New-review admission only, before any signature or dispatch. Labels are mandatory. */
  freezeRoutes?(
    models: readonly string[],
    announce: (message: string) => void,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Stable backend identity for cache and gate keys. */
  signature?(model?: string, agent?: string): Promise<string | null>;
  /** Actual execution identity, or planned identity when no work dispatched. */
  executionSignature?(model: string, agent: string): Promise<string | null>;
  /** Used by `revu doctor`. */
  check(): Promise<{ ok: boolean; detail: string }>;
}
