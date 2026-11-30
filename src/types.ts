// Core contracts. See docs/DESIGN.md §5 (Finding) and §3 stage 8 (Learning).
// Field names are stable: fingerprints, rule ids and stored state depend on them.
import type { RunResult } from "./runner/runner.ts";

export type Severity = "critical" | "high" | "medium" | "low";
export type Reviewer = "correctness" | "guidelines" | "security" | "maintainability";
export type ReviewerSamples = Record<Exclude<Reviewer, "maintainability">, number> &
  Partial<Record<"maintainability", number>>;
export type FindingSource = "static" | "risk" | Reviewer;
export type FindingKind = "bug" | "rule-violation" | "test-gap" | "security" | "lint";
export type Verdict = "real" | "false" | "unsure" | "n/a";
export type Outcome = "open" | "accepted" | "fixed" | "rejected" | "instruction" | "question";
export type RunMode = ReviewInput["mode"] | "commit" | "ask";

export type TaskCounts = {
  planned: number;
  completed: number;
  successful: number;
  failed: number;
};

export interface EffectiveProfile {
  name: string;
  source: "cli" | "security" | "risk" | "repo" | "global" | "poll";
  reason: string;
  reviewers: Reviewer[];
  samples: ReviewerSamples;
  samples_explicit?: boolean;
  chunk_max_files: number;
  chunk_max_lines: number;
  max_tool_reads: number;
  max_tool_reads_explicit?: boolean;
  verifier_effort: "low" | "medium";
  correctness_model: "correctness" | "correctness_tests";
  verify: boolean;
  review_tests?: "full" | "cheap" | "skip";
  max_parallel: number;
  task_timeout_ms?: ReviewerSamples;
  max_turns?: Partial<Record<Reviewer, number>>;
}

export interface ReviewerTaskLocation {
  file: string;
  ranges: { start: number; end: number }[];
  ranges_truncated?: boolean;
  owned_added: { start: number; end: number }[];
  owned_added_truncated?: boolean;
}

export interface ReviewerAttemptProvenance {
  ordinal: number;
  purpose: "initial" | "format_repair";
  outcome: "success" | "invalid_response" | "timeout" | "cancelled" | "error";
  usage?: RunResult["usage"];
  usage_complete?: boolean;
  usage_detail_complete?: boolean;
  session_id?: string | null;
  application_prompt?: NonNullable<RunResult["application_prompt"]>;
  first_step_usage?: NonNullable<RunResult["first_step_usage"]>;
  tool_evidence?: NonNullable<RunResult["tool_evidence"]>;
  tool_evidence_truncated?: boolean;
  backend?: RunResult["backend"];
  endpoint?: RunResult["endpoint"];
  provider?: RunResult["provider"];
  billing?: RunResult["billing"];
  fallback_from?: RunResult["fallback_from"];
  cost_reported?: RunResult["cost_reported"];
  variant_ignored?: boolean;
  effective_effort?: "low" | "medium" | "high";
  variant_downgraded?: boolean;
}

export interface ReviewerTaskProvenance {
  location?: ReviewerTaskLocation;
  attempts?: ReviewerAttemptProvenance[];
}

export interface ReviewerEvidenceStats {
  status: "ok" | "partial" | "unavailable";
  symbols: number;
  sites: number;
  bytes: number;
  truncated: number;
  missing: number;
}

export type ReviewerReadTarget = "caller" | "other_changed" | "chunk" | "unrelated" | "unknown";

export interface ReviewerInstanceStats {
  reviewer: Reviewer;
  chunk: number;
  sample: number;
  /** Semantic task identity; absent on historical rows. */
  kind?: "ordinary" | "body" | "file-level";
  chunk_id?: string;
  task_id?: string;
  tokens_est: number;
  cached_input_tokens?: number;
  usage?: RunResult["usage"];
  usage_complete?: boolean;
  usage_detail_complete?: boolean;
  /** Independent cache-read evidence; absent on historical instances. */
  cache_read_complete?: boolean;
  session_id?: string;
  /** Actual planned model; absent on historical instances. */
  model?: string;
  /** Configured reviewer effort; does not claim provider reasoning effort. */
  variant?: "low" | "medium" | "high";
  classification?: string;
  classification_mix?: string[];
  provenance?: ReviewerTaskProvenance;
  evidence?: ReviewerEvidenceStats;
  redundant_searches?: number;
  read_targets?: Record<ReviewerReadTarget, number>;
  read_targets_incomplete?: boolean;
  timed_out?: boolean;
  finalized_after_cap?: boolean;
  variant_ignored?: boolean;
  effective_effort?: "low" | "medium" | "high";
  variant_downgraded?: boolean;
  backend?: RunResult["backend"];
  endpoint?: RunResult["endpoint"];
  provider?: RunResult["provider"];
  billing?: RunResult["billing"];
  fallback_from?: RunResult["fallback_from"];
  cost_reported?: RunResult["cost_reported"];
}

export type ReviewerSkippedStats = Partial<Record<Reviewer, number>>;
export interface StaticCheckStat {
  tool: string;
  status: "ok" | "skipped" | "pending" | "failed";
  detail?: string;
  findings_n: number;
}
export type ModelStage = Reviewer | "correctness_tests" | "verifier" | "classifier" | "gate" | "ask";
export type ModelStats = Partial<Record<ModelStage, string | undefined>>;

export interface Finding {
  id: string;
  source: FindingSource;
  kind: FindingKind;
  severity: Severity;
  file: string;
  line: number;
  end_line?: number;
  /** `coderabbit:<glob>#<slug>` for yaml rules; `static:<tool>:<code>`; `risk:test-gap`. */
  rule_id?: string;
  title: string;
  /** Markdown body posted as the comment. */
  body: string;
  /** Complete replacement for [line, end_line ?? line]; untrusted until host validation (§46). */
  suggestion?: string;
  /** Exact original-text assertion for that range; optional single LF delimiter per §46. */
  suggestion_base?: string;
  confidence: number;
  /** sha1(repo, file, rule_id|kind, normalized_line_text). Set by filter stage. */
  fingerprint?: string;
  /** Untrusted custom-agent display text; presentation-only, excluded from fingerprint and marker identity. */
  custom_agent_name?: string;
  verdict: Verdict;
  seen_in?: { count: number; total: number };
  verifier_reason?: string;
}

export type LearningKind = "exception" | "rule" | "preference";
export type LearningScope = "file" | "path" | "rule" | "repo";

export interface Learning {
  id: string;
  kind: LearningKind;
  scope: LearningScope;
  /** Glob relative to repo root. `**` for repo scope. */
  pattern: string;
  rule_id?: string;
  /** Explicit former rule ids retained during migrations. */
  aliases?: string[];
  statement: string;
  source: { pr: number; thread: string; author: string; origin?: "tui" | "cli" };
  hits: number;
  last_hit: string | null;
  created: string;
}

export interface RiskEntry {
  file: string;
  symbol: string;
  /** -1 means fan-in is unknown, not zero. */
  fan_in: number;
  flows: string[];
  has_test: "yes" | "no" | "unknown";
  priority: "high" | "medium" | "low";
}

export interface RiskReport {
  entries: RiskEntry[];
  summary: string;
  status: "ok" | "partial" | "unavailable";
  notes?: string[];
}

export interface DiffHunk {
  file: string;
  /** Unified diff text for this hunk only. */
  text: string;
  new_start: number;
  new_lines: number;
  /** Absolute new-side line numbers that are additions. */
  added_lines: number[];
}

export interface RecordedInputEntry {
  path: string;
  mode?: string;
  oid?: string;
  deleted: boolean;
}

export interface RecordedInputSnapshot {
  version: 1;
  patch: string;
  entries: RecordedInputEntry[];
  digest: string;
}

export interface ReviewInput {
  repo: string;
  /** Absolute path of the throwaway worktree (or cwd for staged mode). */
  cwd: string;
  mode: "pr" | "branch" | "staged" | "scan";
  pr?: number;
  base_sha: string;
  head_sha: string;
  /** Hunks in scope for LLM stages (incremental subset). */
  hunks: DiffHunk[];
  /** All changed files, for stages 0-1. */
  changed_files: string[];
  /** Transient one-run author instructions; never persisted as learning. */
  author_instructions?: string;
  /** Immutable tracked-file snapshot for replaying mutable staged/changes input. */
  source_snapshot?: RecordedInputSnapshot;
}

export interface MatchedRule {
  rule_id: string;
  path: string;
  instructions: string;
  /** Absolute path of the .coderabbit.yaml this came from. */
  source: string;
  /** Docs referenced in the instructions, inlined and capped. */
  docs: { path: string; text: string }[];
}

export const CACHE_FAILURE_PHASES = [
  "signature",
  "group",
  "pack",
  "key",
  "lookup",
  "rebase",
  "write",
] as const;
export const CACHE_FAILURE_CAUSES = [
  "busy",
  "locked",
  "constraint",
  "corrupt",
  "readonly",
  "io",
  "permission",
  "unavailable",
  "unknown",
] as const;
export interface CacheFailure {
  phase: (typeof CACHE_FAILURE_PHASES)[number];
  cause: (typeof CACHE_FAILURE_CAUSES)[number];
}

/** Only fixed literals may cross the persistent/output diagnostic boundary. */
export function isCacheFailure(value: unknown): value is CacheFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const fields = Object.keys(value);
  const failure = value as CacheFailure;
  return (
    fields.length === 2 &&
    fields.includes("phase") &&
    fields.includes("cause") &&
    (CACHE_FAILURE_PHASES as readonly unknown[]).includes(failure.phase) &&
    (CACHE_FAILURE_CAUSES as readonly unknown[]).includes(failure.cause)
  );
}
export interface CacheSummary {
  /** Historical states remain readable; new writes use written, partial, or skipped. */
  status: "off" | "active" | "write_skipped" | "written" | "partial" | "skipped";
  reason: string | null;
  reused: number;
  total: number;
  miss_components?: Record<string, number>;
  rejections?: Record<string, number>;
  written?: number;
  rejected?: number;
  failure?: CacheFailure;
}

export interface CacheAccounting {
  cache: CacheSummary;
  tasks_reused: number;
  tasks_total: number;
}

export interface RunStats {
  id: string;
  repo: string;
  pr?: number;
  mode: ReviewInput["mode"];
  started_at: string;
  finished_at?: string;
  tokens_est: number;
  cached_input_tokens?: number;
  findings_n: number;
  profile?: string;
  chunks?: number;
  chunks_reused: number;
  cache?: CacheSummary;
  tasks_reused?: number;
  tasks_total?: number;
  prefix_cache_hits?: number;
  prefix_cache_measured?: number;
  samples?: number;
  instances?: ReviewerInstanceStats[];
  skipped?: ReviewerSkippedStats | undefined;
  models?: ModelStats | undefined;
  verifier_reused?: number;
  fix_checks?: number;
  dropped_low?: number;
  inline_overflow?: number;
  timed_out?: number;
  finalized_after_cap?: number;
  /** Absent on legacy output. */
  static_checks?: StaticCheckStat[];
}

export function notImplemented(what: string): never {
  throw new Error(`not implemented: ${what} (see docs/DESIGN.md)`);
}
