import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { constants, rmSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import YAML from "yaml";
import {
  MAX_SNAPSHOT_BYTES,
  type PredictionSnapshot,
  digestSnapshot,
  parseGolden,
  parseSnapshot,
  serializeSnapshot,
} from "../bench/index.ts";
import {
  type CostComponents,
  type Prices,
  type StageCostRecord,
  aggregateInstanceCosts,
  calculateCost,
  realSpendCost,
  validateCostComponents,
  validateStageCosts,
} from "../cost.ts";
import {
  COMMANDS,
  COMMAND_QUESTION_BYTE_LIMIT,
  COMMAND_QUESTION_MAX,
  type QuestionError,
} from "../feedback/commands.ts";
import {
  type RecordedRunInput,
  isRecordedRunInput,
  recordedRunInputDigest,
  serializeRecordedRunInput,
} from "../input/chunk.ts";
import {
  type CachedGroup,
  type ChunkCacheKeyComponents,
  keyComponentsBucket,
  parseCachedGroup,
} from "../input/chunk-cache.ts";
import { type LearningMutationLock, assertLearningMutationLock } from "../memory/learnings.ts";
import {
  MAX_OUTPUT_EVENT_BYTES,
  type OutputEvent,
  outputEventSize,
  validateOutputEvent,
} from "../output/protocol.ts";
import type { StoredOutputEvent } from "../output/stored-event.ts";
import { MAX_PROVENANCE_BYTES, isSafeEndpointAlias, validateReviewerTaskProvenance } from "../provenance.ts";
import type { RunUsage } from "../runner/runner.ts";
import { redact } from "../runner/transport.ts";
import type {
  CacheSummary,
  Finding,
  ModelStats,
  Outcome,
  ReviewInput,
  ReviewerInstanceStats,
  ReviewerSkippedStats,
  RunMode,
  Severity,
} from "../types.ts";
import { isCacheFailure } from "../types.ts";
import {
  COMMAND_START_FAILURE,
  type DeliveryEffect,
  type EffectDispatchIdentity,
  type QueueEvent,
  type ReactionListingEvidence,
  type SpendCandidate,
  assertEyesCleanupSettled,
  assertReactionIdentityTransition,
  assertReactionReconciliation,
  commandDispatchExpired,
  commandExecutionAllowed,
  committedSpendBlocker,
  compositePhase,
  dispatchAttemptHead,
  effectRetryIntent,
  fixRecoveryPolicy,
  isLiveWork,
  isSilentRetirement,
  isSpendCandidate,
  isTerminalReceipt,
  liveWorkSql,
  matchesWebhookClaim,
  ownsWebhookReceipt,
  participatingWebhook,
  pollClaimAllowed,
  pollDispatchDeferral,
  pollDispatchPolicy,
  prepareEffectDispatch,
  receiptDeliveryStart,
  receiptTransition,
  recordsReviewAttempt,
  retryDelay,
  selectCommandWebhook,
  spendWinner,
  successfulReview,
  transitionDelivery,
  webhookDeferredReason,
  withdrawReceipt,
} from "../webhook/lifecycle.ts";
import {
  WEBHOOK_FINISHED_STATUSES,
  WEBHOOK_LEASE_STALE_MS,
  WEBHOOK_NONTERMINAL_STATUSES,
  WEBHOOK_RETENTION_MS,
  WEBHOOK_STATUSES,
  type WebhookAdmissionOptions,
  type WebhookAdmissionResult,
  type WebhookDelivery,
  type WebhookDeliveryInput,
  type WebhookDeliveryStatus,
} from "../webhook/types.ts";
import type { RetentionPolicy } from "./retention.ts";
import {
  assertArtifactAvailable,
  compactDatabase,
  createRetentionTables,
  pruneArtifacts,
} from "./retention.ts";

const VERSION = 32;
const HEX = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const CHUNK_KEY = /^[0-9a-f]{64}$/;
const CHUNK_RESULTS_TABLE_SQL =
  "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL CHECK (verified IN (0, 1)), key_components_json TEXT)";
const SEVERITIES = new Set(["critical", "high", "medium", "low"]);
const MODES = new Set(["pr", "branch", "commit", "staged", "scan", "ask"]);
const RUN_STATUSES = new Set(["running", "completed", "failed", "partial", "aborted", "refused"]);
export type RunStatus = "running" | "completed" | "failed" | "partial" | "aborted" | "refused";
const INSTANCE_STATS_MAX_CHARS = 128 * 1024; // 128 Ki chars holds roughly 500 full usage/session instances.
const RUN_INPUT_MAX_BYTES = 8_000_000;
const CHUNK_USAGE_VERSION = 1;
export const CHUNK_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BENCH_STATUSES = new Set(["ok", "unscorable"]);

export const REVIEWED_BLOBS_MAX_ENTRIES = 10_000;
const SCAN_FIXED_OPEN_ISSUES_MAX = 100;
export const REVIEWED_BLOBS_MAX_BYTES = 2 * 1024 * 1024;

export function serializeReviewedBlobs(blobs: Record<string, string>): string {
  const entries = Object.entries(blobs).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entries.length > REVIEWED_BLOBS_MAX_ENTRIES) throw new Error("too many reviewed blobs");
  let width: number | undefined;
  for (const [path, oid] of entries) {
    if (!reviewedBlobPath(path) || !HEX.test(oid)) throw new Error("invalid reviewed blob");
    if (width !== undefined && width !== oid.length) throw new Error("mixed reviewed blob hash widths");
    width = oid.length;
  }
  const json = JSON.stringify({ version: 1, blobs: Object.fromEntries(entries) });
  if (Buffer.byteLength(json) > REVIEWED_BLOBS_MAX_BYTES) throw new Error("reviewed blobs too large");
  return json;
}

export function parseReviewedBlobs(json: string | null | undefined): Record<string, string> | null {
  if (!json || Buffer.byteLength(json) > REVIEWED_BLOBS_MAX_BYTES) return null;
  try {
    const value = JSON.parse(json) as { version?: unknown; blobs?: unknown };
    if (
      value.version !== 1 ||
      !value.blobs ||
      typeof value.blobs !== "object" ||
      Array.isArray(value.blobs) ||
      Object.keys(value).length !== 2 ||
      !Object.hasOwn(value, "version") ||
      !Object.hasOwn(value, "blobs")
    )
      return null;
    return serializeReviewedBlobs(value.blobs as Record<string, string>) === json
      ? (value.blobs as Record<string, string>)
      : null;
  } catch {
    return null;
  }
}

function reviewedBlobPath(path: string): boolean {
  return (
    Boolean(path) &&
    !isAbsolute(path) &&
    ![...path].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) &&
    !path.split("/").some((part) => !part || part === "." || part === "..")
  );
}

function reviewedPostContinuity(input: ReviewedPostContinuity | undefined): ReviewedPostContinuity {
  const continuity = input ?? { base_sha: null, tree_sha: null, blobs_json: null };
  const blobs = continuity.blobs_json === null ? null : parseReviewedBlobs(continuity.blobs_json);
  if (continuity.blobs_json !== null && !blobs) throw new Error("invalid reviewed blobs");
  let width: number | undefined;
  for (const oid of [continuity.base_sha, continuity.tree_sha, ...Object.values(blobs ?? {})]) {
    if (oid === null) continue;
    if (!HEX.test(oid)) throw new Error("invalid reviewed continuity oid");
    if (width !== undefined && width !== oid.length) throw new Error("mixed reviewed continuity hash widths");
    width = oid.length;
  }
  return continuity;
}

export interface PrCommandKey {
  repo: string;
  pr: number;
  comment_id: string;
}
export interface PrCommandReactionKey extends PrCommandKey {
  /** Runtime effects supply their independent G/L/S lease owner. */
  owner?: string;
  content: "eyes" | "+1" | "confused";
}
export interface PrCommandReaction extends PrCommandReactionKey {
  reaction_id: string | null;
  /** Confirmed DELETE/404 for this id, not proof that discovery/POST settlement is complete. */
  deleted_reaction_id: string | null;
  intent_at: string;
  added_at: string | null;
  removed_at: string | null;
  last_error: string | null;
}
export interface PrCommandReceipt extends PrCommandKey {
  /** Public bounded input only; local Ask accounting rows remain text-free. */
  question: string | null;
  question_error: QuestionError | null;
  execution_lane: "poll" | "webhook" | null;
  webhook_delivery_id: string | null;
  webhook_claim_generation: number | null;
  command: string;
  actor: string;
  target_head: string;
  body_digest: string;
  created_at: string;
  updated_at: string;
  status: "pending" | "claimed" | "completed" | "refused" | "failed";
  retirement_reason: "unconfigured" | null;
  claim_token: string | null;
  claimed_at: string | null;
  dispatched_at: string | null;
  spend_blocked_by: string | null;
  run_id: string | null;
  result: string | null;
  reply: string | null;
  acked_at: string | null;
  reply_posted_at: string | null;
  reply_kind: "text" | "review" | null;
  reply_attempted_at: string | null;
  reply_comment_id: string | null;
  delivery_attempts: number;
  delivery_started_at: string | null;
  delivery_owner: string | null;
  delivery_claimed_at: string | null;
  next_delivery_at: string | null;
  delivery_error: string | null;
  stuck_at: string | null;
}

export interface ChunkResult {
  chunk_key: string;
  repo: string;
  run_id: string;
  created_at: string;
  group: CachedGroup;
  usage: RunUsage;
}

export interface VerifiedChunkResultInput {
  chunk_key: string;
  repo: string;
  run_id: string;
  created_at?: string;
  group: CachedGroup;
  usage: RunUsage;
  key_components?: ChunkCacheKeyComponents;
}

export interface BenchmarkMetrics {
  bench_recall: number | null;
  bench_precision: number | null;
  bench_coverage: number | null;
  bench_golden_digest: string | null;
  bench_status: "ok" | "unscorable" | null;
}

export interface StoredBenchmarkSnapshot {
  snapshot: PredictionSnapshot;
  digest: string;
}

export interface InFlightRun {
  id: string;
  repo: string;
  pr: number | null;
  mode: ReviewInput["mode"];
  started_at: string;
  updated_at: string;
  planned: number;
  completed: number;
  pid: number | null;
  age_ms: number;
  updated_age_ms: number;
  mean_task_ms: number | null;
  stalled: boolean;
}

export interface PrState {
  repo: string;
  number: number;
  last_reviewed_sha: string | null;
  summary_comment_id: string | null;
  last_polled_sha: string | null;
  last_attempted_sha: string | null;
  last_polled_nothing_reviewed_sha: string | null;
  updated_at: string;
  static_pending: boolean;
  summary_markdown: string | null;
  last_reviewed_tree: string | null;
  last_reviewed_profile: string | null;
  last_reviewed_base_sha: string | null;
  reviewed_blobs_json: string | null;
  ignored_at: string | null;
  commands_since: string | null;
  commands_since_id: string | null;
  commands_after_id: string | null;
}
export interface DbDiagnostics {
  userVersion: number;
  foreignKeys: number;
  busyTimeout: number;
  journalMode: string;
}
export interface PostedFinding {
  finding: Finding & { fingerprint: string };
  comment_id: string;
  thread_id?: string;
  last_seen_comment_id?: string;
  current_sha?: string;
  current_blob?: string;
}

export interface ReviewedPostContinuity {
  base_sha: string | null;
  tree_sha: string | null;
  blobs_json: string | null;
}

export type ScanFindingStatus = "open" | "fixed";
export type ScanOwnerSource = "codeowners" | "blame" | "fallback" | "none";

export interface ScanFindingInput {
  repo: string;
  fingerprint: string;
  run_id: string;
  head_sha: string;
  original_path: string;
  original_blob: string;
  original_line: number;
  original_end_line?: number | null;
  current_path: string;
  current_blob: string;
  current_line: number;
  current_end_line?: number | null;
  rule_id?: string | null;
  source: Finding["source"];
  kind: Finding["kind"];
  severity: Severity;
  title: string;
  body: string;
  suggestion?: string | null;
  confidence: number;
  verdict: Finding["verdict"];
  owner?: string | null;
  owner_source: ScanOwnerSource;
  now?: string;
}

export interface ScanWritePlan {
  repo: string;
  run_id: string;
  head_sha: string;
  now: string;
  owner: string;
  fixed: readonly string[];
  upserts: readonly ScanFindingInput[];
}

export interface ScanFindingRow extends Omit<Required<ScanFindingInput>, "run_id" | "head_sha" | "now"> {
  id: string;
  first_run_id: string;
  last_run_id: string;
  first_seen_head: string;
  last_seen_head: string;
  status: ScanFindingStatus;
  created_at: string;
  updated_at: string;
  fixed_at: string | null;
  issue_number: number | null;
  issue_url: string | null;
  issue_state: string | null;
}
export type FindingOutcome = Outcome;
export interface FeedbackState {
  fingerprint: string;
  comment_id: string;
  thread_id: string | null;
  last_seen_comment_id: string | null;
  last_seen_at: string | null;
  outcome: FindingOutcome | null;
  outcome_at: string | null;
  learning_id: string | null;
  file: string;
  line: number;
  rule_id: string | null;
  severity: Severity;
  current_line: number | null;
  current_path: string | null;
  current_sha: string | null;
  current_blob: string | null;
  fix_notified: boolean;
  fix_pending_effect: string | null;
}
export interface RunAccounting {
  since: string;
  count: number;
  completed: number;
  tokens: number;
  cached_input_tokens: number;
  findings: number;
  byMode: Partial<
    Record<
      RunMode,
      { count: number; completed: number; tokens: number; cached_input_tokens: number; findings: number }
    >
  >;
  byProfile?: Record<
    string,
    { count: number; completed: number; tokens: number; cached_input_tokens: number; findings: number }
  >;
  skipped?: ReviewerSkippedStats;
  verifier_reused?: number;
  fix_checks?: number;
  cost_usd?: number;
  cost_complete?: boolean;
  tasks_reused?: number;
  tasks_total?: number;
  timed_out?: number;
  finalized_after_cap?: number;
  cache?: Record<CacheSummary["status"] | "unknown", number> & { reused: number; total: number };
}
export type VerifierVerdict = "real" | "false" | "unsure";
export interface VerdictMemoKey {
  repo: string;
  fingerprint: string;
  head_line_text_hash: string;
  model: string;
}
export interface VerdictMemoEntry extends VerdictMemoKey {
  verdict: VerifierVerdict;
  reason: string;
  verified_at: string;
  candidate_digest?: string | null;
  group_id?: string | null;
  documentation_policy_digest?: string | null;
  inventory_prompt_digest?: string | null;
  verifier_prompt_digest?: string | null;
  final_receipt_digest?: string | null;
}
export interface VerdictMemoAccounting {
  count: number;
  byVerdict: Record<VerifierVerdict, number>;
}
export interface GateVerdictMemoKey {
  repo: string;
  path: string;
  blob_id: string;
  model: string;
  prompt_hash: string;
  diff_hash: string;
}
export interface GateVerdictMemoEntry extends GateVerdictMemoKey {
  treatment: "full" | "light" | "skip";
  reason: string;
  decided_at: string;
}
export interface GateRunDecision {
  path: string;
  blob: string | null;
  treatment: "full" | "light" | "skip";
  reason: string;
  source: "floor" | "memo" | "model" | "unavailable" | "decision";
}

export type DecisionQuestionId = "gate" | "second_sample" | "verify_prefilter" | "reply";
export type DecisionMode = "shadow" | "active";
export type FindingOutcomeSource = "reply_explicit" | "reply_decision" | "reply_llm" | "line_touched";
export interface DecisionInput {
  run_id?: string | null;
  repo: string;
  question: DecisionQuestionId;
  subject_key: string;
  state_digest: string;
  state_json: string;
  probs_json?: string | null;
  model: string;
  mode: DecisionMode;
  used?: boolean;
  latency_ms?: number | null;
  input_tokens?: number | null;
  truncated?: boolean | null;
  created_at: string;
}
export interface DecisionRow
  extends Required<
    Omit<DecisionInput, "run_id" | "probs_json" | "latency_ms" | "used" | "input_tokens" | "truncated">
  > {
  id: string;
  run_id: string | null;
  probs_json: string | null;
  used: boolean;
  latency_ms: number | null;
  input_tokens: number | null;
  truncated: boolean | null;
  label: string | null;
  label_source: string | null;
}
export interface ResolvedDecisionExport {
  state: string;
  label: string;
  label_source: "golden" | "human" | "teacher";
  created_at: string;
  id: string;
}
export interface DecisionAccounting {
  question: DecisionQuestionId;
  calls: number;
  used: number;
  used_fraction: number | null;
  median_latency_ms: number | null;
}
export interface RunAccountingInput {
  now?: string;
  days?: number;
}

export interface RunSummary {
  id: string;
  started_at: string;
  repo: string;
  pr: number | null;
  mode: RunMode;
  profile: string;
  planned: number;
  completed?: number;
  successful?: number;
  failed?: number;
  timed_out?: number | null;
  finalized_after_cap?: number | null;
  chunks_reused: number;
  cache?: CacheSummary | null;
  tasks_reused?: number;
  tasks_total?: number;
  findings_n: number;
  tokens_input: number;
  tokens_cache_read: number;
  tokens_output: number;
  cost_usd: number | null;
  cost_complete: boolean;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
  prefix_cache_hits?: number | null;
  prefix_cache_measured?: number | null;
  status: RunStatus;
  bench_recall?: number | null;
  bench_precision?: number | null;
  bench_coverage?: number | null;
  bench_golden_digest?: string | null;
  bench_status?: "ok" | "unscorable" | null;
}

export interface RunDetail {
  id: string;
  repo: string;
  pr: number | null;
  mode: RunMode;
  started_at: string;
  finished_at: string | null;
  tokens_est: number;
  cached_input_tokens: number;
  tokens_input: number;
  tokens_cache_read: number;
  tokens_cache_write: number;
  tokens_output: number;
  tokens_reasoning: number;
  cost_usd: number | null;
  cost_complete: number;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
  prefix_cache_hits: number | null;
  prefix_cache_measured: number | null;
  findings_n: number;
  profile: string;
  chunks: number;
  chunks_reused: number;
  cache: CacheSummary | null;
  tasks_reused: number;
  tasks_total: number;
  samples: number;
  planned: number;
  completed: number;
  successful: number;
  failed: number;
  timed_out: number | null;
  finalized_after_cap: number | null;
  updated_at: string;
  pid: number | null;
  status: RunStatus;
  instances: ReviewerInstanceStats[];
  skipped: ReviewerSkippedStats;
  models: ModelStats;
  verifier_reused: number;
  fix_checks: number;
  dropped_low: number;
  inline_overflow: number;
  bench_recall: number | null;
  bench_precision: number | null;
  bench_coverage: number | null;
  bench_golden_digest: string | null;
  bench_status: "ok" | "unscorable" | null;
}

interface FinishRunInput {
  finished_at?: string;
  tokens_est?: number;
  cached_input_tokens?: number;
  tokens_input?: number;
  tokens_cache_read?: number;
  tokens_cache_write?: number;
  tokens_output?: number;
  tokens_reasoning?: number;
  cost_usd?: number | null;
  cost_complete?: boolean;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
  findings_n?: number;
  profile?: string;
  chunks?: number;
  chunks_reused?: number;
  cache?: CacheSummary;
  tasks_reused?: number;
  tasks_total?: number;
  samples?: number;
  instances?: ReviewerInstanceStats[];
  skipped?: ReviewerSkippedStats;
  status?: Exclude<RunStatus, "running">;
  models?: ModelStats;
  verifier_reused?: number;
  fix_checks?: number;
  dropped_low?: number;
  inline_overflow?: number;
  prefix_cache_hits?: number;
  prefix_cache_measured?: number;
  successful?: number;
  failed?: number;
  planned?: number;
  completed?: number;
  timed_out?: number;
  finalized_after_cap?: number;
}

export type TuiActionPhase = "prepared" | "committed" | "undoing" | "undone" | "aborted";
export type TuiActionStatus = "committed" | "pending" | "conflict" | "failed";
export interface TuiActionRequest {
  requestId: string;
  sessionId: string;
  runId: string;
  findingId: string;
  author: string;
  outcome: "accepted" | "rejected" | "question";
  expectedRevision: number;
  learningStorePath: string;
  origin?: "tui" | "cli";
  request?: unknown;
}
export interface TuiActionReceipt {
  status: TuiActionStatus;
  actionId?: string;
  revision?: number;
  error?: string;
  request?: TuiActionRequest;
  runId?: string;
  repo?: string;
  pr?: number;
  fingerprint?: string;
  findingId?: string;
  claimToken?: string;
  outcome?: FindingOutcome | null;
  priorOutcome?: FindingOutcome | null;
  restoredOutcome?: FindingOutcome | null;
}
export interface FindingOutcomeUpdate {
  status: "updated" | "conflict";
  revision?: number;
}
export interface PendingTuiAction {
  id: string;
  repo: string;
  pr: number;
  fingerprint: string;
  phase: TuiActionPhase;
  request_json: string;
  before_json: string;
  learning_json: string | null;
  apply_synced: number;
  undo_synced: number;
  cleanup_pending: number;
  cleanup_conflict: number;
  retention_version: number;
}
export interface TuiFindingState {
  repo: string;
  pr: number;
  fingerprint: string;
  outcome: FindingOutcome | null;
  outcome_at: string | null;
  learning_id: string | null;
  outcome_revision: number;
  outcome_action_id: string | null;
}

export { classifyWebhookResume } from "../webhook/lifecycle.ts";

// biome-ignore format: StateDb maintains compact SQL transaction statements.
export class StateDb {
  private constructor(private readonly db: Database, private readonly previewDirectory?: string) {}

  static async open(path = defaultStatePath()): Promise<StateDb> {
    if (path !== ":memory:") await mkdir(dirname(path), { recursive: true });
    const db = new Database(path);
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    try {
      db.exec("PRAGMA journal_mode = WAL");
    } catch (error) {
      if (!String(error).includes("database is locked")) throw error;
    }
    const state = new StateDb(db);
    state.migrate();
    state.verifySchema();
    return state;
  }

  /** Detach stable main/WAL bytes without opening SQLite on the source or writing its sidecars. */
  static async openReadOnly(path = defaultStatePath()): Promise<StateDb> {
    const limit = 8n * 1024n * 1024n * 1024n;
    const paths = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`] as const;
    /** Inspect source entries without following links; reject unsafe types, sizes and active journals. */
    const inspect = async () => Promise.all(paths.map(async (file, index) => {
      try {
        const info = await lstat(file, { bigint: true });
        if (!info.isFile())
          throw new Error(index === 0 ? "state database must be a regular file" : "state database has unsafe sidecars");
        if (index === 0 && info.size > limit) throw new Error("state database main file exceeds 8 GiB preview limit");
        if (index === 0 && info.size < 100n) throw new Error("invalid state database");
        if (index === 3 && info.size !== 0n) throw new Error("state database has an active rollback journal");
        if (index === 2 && info.size > limit) throw new Error("state database has oversized unsafe sidecars");
        return info;
      } catch (error) {
        if (index > 0 && (error as { code?: string }).code === "ENOENT") return null;
        throw error;
      }
    }));
    class PreviewChanged extends Error {
      /** Mark a capture race eligible for the bounded retry loop, unlike validation or I/O failures. */
      constructor() { super("state database changed during preview"); }
    }
    /** Stream stable main/WAL files to private paths and report whether WAL recovery is required. */
    const capture = async (copy: string): Promise<boolean> => {
      const before = await inspect();
      if ((before[0]?.size ?? 0n) + (before[1]?.size ?? 0n) > limit)
        throw new Error("state database combined main/WAL snapshot exceeds 8 GiB preview limit");
      /** Compare full source identities, including absence and nanosecond modification/change times. */
      const same = (a: typeof before[number], b: typeof before[number]) =>
        a === null || b === null ? a === b : ["dev", "ino", "size", "mtimeNs", "ctimeNs"].every(
          key => a[key as keyof typeof a] === b[key as keyof typeof b]);
      // A single fixed buffer bounds JS memory independently of database size.
      const bytes = Buffer.alloc(1024 * 1024);
      for (const index of [0, 1] as const) {
        const info = before[index];
        if (!info) continue;
        const handle = await open(paths[index], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
          // This source existed at inspection; disappearance before open is a capture race.
          if ((error as { code?: string }).code === "ENOENT") throw new PreviewChanged();
          throw error;
        });
        try {
          if (!same(info, await handle.stat({ bigint: true }))) throw new PreviewChanged();
          const destination = await open(index === 0 ? copy : `${copy}-wal`,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          try {
            let position = 0;
            while (position < Number(info.size)) {
              const { bytesRead } = await handle.read(bytes, 0, Math.min(bytes.length, Number(info.size) - position), position);
              if (!bytesRead) throw new PreviewChanged();
              let written = 0;
              while (written < bytesRead) {
                const { bytesWritten } = await destination.write(bytes, written, bytesRead - written, position + written);
                if (!bytesWritten) throw new Error("could not write state database preview");
                written += bytesWritten;
              }
              position += bytesRead;
            }
          } finally { await destination.close(); }
          if (!same(info, await handle.stat({ bigint: true }))) throw new PreviewChanged();
        } finally { await handle.close(); }
      }
      const after = await inspect();
      // SHM contains only a transient WAL index/read marks, never snapshot bytes.
      // Readers may update its identity/timestamps; presence, type and size still matter.
      if (before.some((info, index) => index === 2
        ? (info === null || after[index] === null ? info !== after[index] : info.size !== after[index]?.size)
        : !same(info, after[index] ?? null))) throw new PreviewChanged();
      return (before[1]?.size ?? 0n) > 0n;
    };
    for (let attempt = 1; ; attempt++) {
      const dir = await mkdtemp(join(tmpdir(), "revu-state-preview-"));
      let db: Database | undefined;
      try {
        const copy = join(dir, "state.db");
        const hasWal = await capture(copy);
        const headerFile = await open(copy, constants.O_RDWR | constants.O_NOFOLLOW);
        try {
          const header = Buffer.alloc(100);
          const { bytesRead } = await headerFile.read(header, 0, header.length, 0);
          if (bytesRead !== 100 || header.subarray(0, 16).toString() !== "SQLite format 3\0")
            throw new Error("invalid state database");
          if (!hasWal) {
            // Only the private header changes; a WAL-format main without frames needs no recovery.
            const { bytesWritten } = await headerFile.write(Buffer.from([1, 1]), 0, 2, 18);
            if (bytesWritten !== 2) throw new Error("could not normalize private state database header");
          }
        } finally { await headerFile.close(); }
        if (hasWal) {
          // SQLite selects committed frames on the private copy. Check the logical size
          // read-only BEFORE any writable connection can checkpoint or grow the main file.
          db = new Database(copy, { readonly: true });
          db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
          const { page_count } = db.query("PRAGMA page_count").get() as { page_count: number };
          const { page_size } = db.query("PRAGMA page_size").get() as { page_size: number };
          if (!Number.isSafeInteger(page_count) || !Number.isSafeInteger(page_size) || page_size <= 0 ||
            page_count * page_size > Number(limit)) throw new Error("recovered state database exceeds 8 GiB preview limit");
          db.close();
          db = undefined;
          const recovery = new Database(copy);
          try {
            recovery.exec("PRAGMA trusted_schema = OFF");
            recovery.exec(`PRAGMA max_page_count = ${Math.floor(Number(limit) / page_size)}`);
            const result = recovery.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
            if (result.busy) throw new Error("could not recover private state database preview");
            recovery.exec("PRAGMA journal_mode = DELETE");
          } finally { recovery.close(); }
          if ((await lstat(copy, { bigint: true })).size > limit)
            throw new Error("recovered state database exceeds 8 GiB preview limit");
        }
        db = new Database(copy, { readonly: true });
        db.exec("PRAGMA trusted_schema = OFF; PRAGMA query_only = ON");
        const state = new StateDb(db, dir);
        if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version !== VERSION ||
          db.query("SELECT 1 FROM sqlite_schema WHERE type IN ('view', 'trigger') LIMIT 1").get())
          throw new Error("unsupported state database schema for preview");
        state.verifySchema();
        return state;
      } catch (error) {
        try { db?.close(); }
        finally { await rm(dir, { recursive: true, force: true }); }
        if (!(error instanceof PreviewChanged) || attempt === 3) throw error;
      }
    }
  }

  close(): void {
    try { this.db.close(); }
    finally { if (this.previewDirectory) rmSync(this.previewDirectory, { recursive: true, force: true }); }
  }

  /** Due work is deterministic across restarts, including equal received timestamps. */
  nextWebhookDelivery(lane: import("../webhook/types.ts").WebhookLane, at: string): WebhookDelivery | null {
    return this.db.query<WebhookDelivery, [string]>(`SELECT * FROM webhook_deliveries
      WHERE (next_attempt_at IS NULL OR next_attempt_at <= ?)
      AND ${lane === "ack"
        ? "(status = 'pending_ack' OR (status = 'deferred' AND (retry_phase = 'authorization' OR retry_phase IS NULL)))"
        : "(acknowledged_at IS NOT NULL AND (status = 'queued' OR (status = 'deferred' AND retry_phase IN ('execution','metadata','cleanup'))))"}
      ORDER BY ${lane === "ack" ? "received_at, delivery_id" : "created_at, length(ltrim(comment_id, '0')), ltrim(comment_id, '0'), delivery_id"} LIMIT 1`).get(commandTime(at));
  }

  /** Started spend wins; otherwise use comment order independently of webhook arrival. */
  firstWebhookSpend(input: { repo: string; pr: number }): { comment_id: string; created_at: string; started: number; dispatched: number } | null {
    const candidates = this.db.query<SpendCandidate, [string, number, string, number]>(`SELECT comment_id, created_at,
        (status = 'running' OR EXISTS (SELECT 1 FROM pr_commands c
          WHERE c.repo = webhook_deliveries.repo AND c.pr = webhook_deliveries.pr
          AND c.comment_id = webhook_deliveries.comment_id AND ${liveWorkSql("receipt", "c")}
          AND c.spend_blocked_by IS NULL)) AS running, (dispatched_at IS NOT NULL) AS dispatched,
        spend_blocked_by, spend_blocked_committed AS committed
        FROM webhook_deliveries WHERE repo = ? AND pr = ?
        AND command IN ('review','ultrareview') AND ${liveWorkSql("webhook")}
        AND acknowledged_at IS NOT NULL AND retry_phase != 'cleanup'
        AND NOT EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = webhook_deliveries.repo
          AND c.pr = webhook_deliveries.pr AND c.comment_id = webhook_deliveries.comment_id
          AND (NOT ${liveWorkSql("receipt", "c")} OR NOT (
            COALESCE(c.claim_token = webhook_deliveries.command_claim_token, 0)
            OR (webhook_deliveries.command_claim_token IS NOT NULL AND COALESCE(c.dispatched_at = webhook_deliveries.dispatched_at, 0)))))
      UNION ALL SELECT comment_id, created_at, 1 AS running, (dispatched_at IS NOT NULL) AS dispatched,
        spend_blocked_by, 0 AS committed FROM pr_commands c WHERE repo = ? AND pr = ?
        AND command IN ('review','ultrareview') AND ${liveWorkSql("receipt", "c")} AND spend_blocked_by IS NULL
        AND NOT EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.repo = c.repo AND w.pr = c.pr AND w.comment_id = c.comment_id
          AND w.acknowledged_at IS NOT NULL AND ${liveWorkSql("webhook", "w")} AND w.retry_phase != 'cleanup'
          AND (COALESCE(w.command_claim_token = c.claim_token, 0) OR (w.command_claim_token IS NOT NULL AND COALESCE(w.dispatched_at = c.dispatched_at, 0))))`)
      .all(normRepo(input.repo), pr(input.pr), normRepo(input.repo), pr(input.pr));
    return spendWinner(candidates);
  }

  /** Provisional queue order expires with its receipt; dispatched winners are durable evidence. */
  commandSpendBlocker(input: PrCommandKey & { created_at?: string }): string | null {
    return this.db.transaction(() => {
    const claimed = this.getPrCommand(input);
    // Receipt blockers copied at claim time are provisional too. Only actual
    // dispatch commits a historical refusal after the winner leaves the queue.
    if (claimed?.spend_blocked_by) {
      const blockerKey = { ...input, comment_id: claimed.spend_blocked_by };
      const blockerReceipt = this.getPrCommand(blockerKey);
      const blockerCandidate = this.getCommandWebhook(blockerKey);
      const blockerWebhook = blockerReceipt ? participatingWebhook(blockerCandidate, blockerReceipt)
        : blockerCandidate && !WEBHOOK_FINISHED_STATUSES.includes(blockerCandidate.status) ? blockerCandidate : null;
      if (blockerReceipt?.dispatched_at || blockerWebhook?.dispatched_at)
        return claimed.spend_blocked_by;
    }
    const candidate = this.getCommandWebhook(input);
    const row = claimed ? participatingWebhook(candidate, claimed)
      : candidate && !WEBHOOK_FINISHED_STATUSES.includes(candidate.status) ? candidate : null;
    if (row?.spend_blocked_by) {
      const evidence = this.db.query<{ committed: number }, [string]>("SELECT spend_blocked_committed AS committed FROM webhook_deliveries WHERE delivery_id = ?").get(row.delivery_id);
      if (evidence && committedSpendBlocker({ ...evidence, spend_blocked_by: row.spend_blocked_by }))
        return row.spend_blocked_by;
    }
    // Drop a stale provisional blocker before election so the polling claim's
    // running state is visible even when it also has a queued W row.
    if (isLiveWork("receipt", claimed) && claimed?.spend_blocked_by) {
      const active = this.firstWebhookSpend(input);
      if (!active || active.comment_id === input.comment_id)
        this.db.run("UPDATE pr_commands SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed'", [normRepo(input.repo), pr(input.pr), input.comment_id]);
    }
    const first = this.firstWebhookSpend(input);
    const created = input.created_at ?? claimed?.created_at;
    const blocker = !first || first.comment_id === input.comment_id ||
      (!first.started && created &&
        (commandTime(created) < first.created_at ||
          (commandTime(created) === first.created_at && BigInt(input.comment_id) < BigInt(first.comment_id))))
      ? null : first.comment_id;
    if (isLiveWork("receipt", claimed))
      this.db.run("UPDATE pr_commands SET spend_blocked_by = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed'", [blocker, normRepo(input.repo), pr(input.pr), input.comment_id]);
    return blocker;
    }).immediate();
  }

  /** Poll-owned receipts may dispatch queued webhook work, never a worker-owned callback. */
  markPrCommandDispatched(input: PrCommandKey & { claim_token: string; now: string; effect?: import("../webhook/lifecycle.ts").DispatchEffect; prepared_head?: string }): boolean {
    return this.db.transaction(() => {
      const current = this.getPrCommand(input);
      // Withdrawal overrides even a previously crossed dispatch boundary.
      if (!commandExecutionAllowed(current, this.getCommandWebhook(input))) return false;
      if (current?.execution_lane === "webhook" && current.status === "claimed" && current.claim_token === input.claim_token)
        throw new Error("Poll dispatch cannot execute a webhook-owned command");
      if (current?.execution_lane !== "poll") return false;
      if (current.status === "claimed" && current.claim_token === input.claim_token && current.dispatched_at)
        return true;
      const row = this.pollCommandWebhook(input, input.now);
      if (row) {
        const receipt = this.getPrCommand(input);
        if (receipt?.status !== "claimed" || receipt.claim_token !== input.claim_token || receipt.spend_blocked_by)
          return false;
        // Resolve the shared lifecycle policy in the same transaction as the receipt CAS.
        const policy = pollDispatchPolicy(row, input.now);
        if (pollDispatchDeferral(policy) === "released") {
          // Never abandon an undispatched poll receipt as a dormant claimed C.
          // A bound webhook callback is a different owner, not a poll deferral.
          if (this.commandWebhooks(input).some((w) => participatingWebhook(w, receipt)))
            throw new Error("Poll dispatch cannot release a webhook-owned command");
          if (!this.releaseUndispatchedPrCommand(input))
            throw new Error("Undispatched poll claim release rejected");
          return false;
        }
        // Finished webhook history retains its cleanup evidence; dispatch only the poll C.
        if (policy === "receipt") return this.persistCommandDispatch(input);
        const next = transitionDelivery({ delivery: row, receiptStatus: receipt.status }, { type: "dispatch", lane: "poll", ...(input.effect ? { effect: input.effect } : {}) }, input.now);
        const changed = this.db.run(`UPDATE webhook_deliveries SET status = ?, next_attempt_at = NULL,
          dispatched_at = ?, command_claim_token = ?, updated_at = ?
          WHERE delivery_id = ? AND status = ? AND worker_owner IS NULL AND dispatched_at IS NULL
          AND claim_generation = ? AND claim_lane IS ?`,
          [next.status, next.dispatched_at, input.claim_token, commandTime(input.now), row.delivery_id, row.status, row.claim_generation, row.claim_lane]).changes === 1;
        if (!changed) return false;
        if (!this.persistCommandDispatch(input)) throw new Error("Command dispatch persistence rejected");
        return true;
      }
      return this.persistCommandDispatch(input);
    }).immediate();
  }

  /** Called only inside the poll or webhook dispatch transaction. */
  private persistCommandDispatch(input: PrCommandKey & { claim_token: string; now: string; prepared_head?: string }): boolean {
    const receipt = this.getPrCommand(input);
    if (!receipt || !commandExecutionAllowed(receipt, this.getCommandWebhook(input)) || receipt.claim_token !== input.claim_token || receipt.spend_blocked_by)
      return false;
    if (commandDispatchExpired(receipt, input.now)) throw new Error(COMMAND_START_FAILURE);
    if (receipt.command === "question" && (!input.prepared_head || !HEX40.test(input.prepared_head)))
      throw new Error("Question prepared head unavailable");
    const changed = this.db.run(`UPDATE pr_commands SET dispatched_at = COALESCE(dispatched_at, ?),
      target_head = CASE WHEN command = 'question' AND dispatched_at IS NULL THEN ? ELSE target_head END
      WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND claim_token = ?
      AND spend_blocked_by IS NULL`, [commandTime(input.now), input.prepared_head ?? null, normRepo(input.repo), pr(input.pr), input.comment_id, input.claim_token]).changes === 1;
    if (changed && isSpendCandidate(receipt.command)) this.commitCommandSpend(input);
    // Only the first successful dispatch writes the attempt, atomically with C/W
    // and spend evidence. A rejected CAS/deadline rolls back all of these writes.
    if (changed && !receipt.dispatched_at && recordsReviewAttempt(receipt.command) &&
      !this.claimReviewAttempt({ repo: input.repo, number: input.pr, head_sha: dispatchAttemptHead(receipt.command, input.prepared_head), exclusive: false }))
      throw new Error("Review attempt persistence rejected");
    return changed;
  }

  /** Dispatch commits every existing election, even while acknowledgement is in flight.
   * C blockers use the winner's durable dispatched_at directly; W retains a committed
   * bit because its provisional winner otherwise disappears from active election. */
  commitCommandSpend(input: PrCommandKey): void {
    const receipt = this.getPrCommand(input);
    if (receipt?.status !== "claimed" || !isSpendCandidate(receipt.command) || receipt.spend_blocked_by || !receipt.dispatched_at)
      throw new Error("Spend arbitration requires a dispatched spend candidate");
    this.db.run(`UPDATE webhook_deliveries SET spend_blocked_by = ?, spend_blocked_committed = 1
      WHERE repo = ? AND pr = ? AND command IN ('review','ultrareview')
      AND comment_id != ? AND spend_blocked_committed = 0
      AND (spend_blocked_by = ? OR (
        acknowledged_at IS NOT NULL AND ${liveWorkSql("webhook")}
        AND retry_phase != 'cleanup'
        AND NOT EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = webhook_deliveries.repo
          AND c.pr = webhook_deliveries.pr AND c.comment_id = webhook_deliveries.comment_id
          AND (c.status IN ('completed','refused','failed') OR c.retirement_reason IS NOT NULL))))`,
      [input.comment_id, normRepo(input.repo), pr(input.pr), input.comment_id, input.comment_id]);
  }

  /** Receipts, not webhook history: polling can create work on any PR. */
  listCommandPrs(): { repo: string; pr: number }[] {
    return this.db.query<{ repo: string; pr: number }, []>("SELECT DISTINCT repo, pr FROM pr_commands ORDER BY repo, pr").all();
  }

  /** Discover due delivery and stale claims separately from live PR metadata. */
  // Each unfinished successful-review cleanup has its own retry clock; neither
  // effect's backoff (or completion) can decide eligibility for its counterpart.
  // Durable cleanup also leaves one local acknowledgement write to recover.
  listCommandMaintenancePrs(input: { at: string; staleBefore: string }): { repo: string; pr: number }[] {
    return this.db.query<{ repo: string; pr: number }, [string, string, string, string, string, string]>(`SELECT DISTINCT repo, pr FROM pr_commands
      WHERE (${liveWorkSql("receipt")} AND (claimed_at IS NULL OR julianday(claimed_at) < julianday(?)))
      OR (retirement_reason IS NULL AND status IN ('completed','refused','failed') AND claim_token IS NULL
        AND stuck_at IS NULL AND (
          (reply_posted_at IS NULL AND (next_delivery_at IS NULL OR julianday(next_delivery_at) <= julianday(?)))
          OR (reply_posted_at IS NULL AND EXISTS (
            SELECT 1 FROM pr_command_reactions r WHERE r.repo = pr_commands.repo AND r.pr = pr_commands.pr
              AND r.comment_id = pr_commands.comment_id AND r.content = 'eyes'
              AND r.added_at IS NULL AND r.removed_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo = r.repo AND e.pr = r.pr AND e.comment_id = r.comment_id
                AND e.effect = 'eyes-add' AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))
          OR (reply_posted_at IS NOT NULL AND status = 'completed' AND command IN ('review','ultrareview')
            AND acked_at IS NULL
            AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM command_eyes_attempts a WHERE a.repo=pr_commands.repo AND a.pr=pr_commands.pr AND a.comment_id=pr_commands.comment_id AND a.settled_at IS NULL))
          OR (reply_posted_at IS NOT NULL AND status = 'completed' AND command IN ('review','ultrareview')
            AND EXISTS (SELECT 1 FROM (SELECT '+1' AS content UNION ALL SELECT 'eyes') cleanup
              WHERE ((cleanup.content = '+1' AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r
                WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL))
                OR (cleanup.content = 'eyes' AND EXISTS (SELECT 1 FROM pr_command_reactions r
                  WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL)))
              AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo=pr_commands.repo AND e.pr=pr_commands.pr AND e.comment_id=pr_commands.comment_id
                AND e.effect = CASE cleanup.content WHEN '+1' THEN 'review-success-delete' ELSE 'eyes-delete' END
                AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))
          OR (reply_posted_at IS NOT NULL AND NOT (status = 'completed' AND command IN ('review','ultrareview')) AND NOT EXISTS (
            SELECT 1 FROM command_effects e WHERE e.repo = pr_commands.repo AND e.pr = pr_commands.pr AND e.comment_id = pr_commands.comment_id
            AND e.effect = CASE WHEN EXISTS (SELECT 1 FROM pr_command_reactions r
              WHERE r.repo = pr_commands.repo AND r.pr = pr_commands.pr AND r.comment_id = pr_commands.comment_id
              AND r.content = CASE WHEN pr_commands.status = 'completed' THEN '+1' ELSE 'confused' END AND r.added_at IS NOT NULL)
              THEN 'eyes-delete' ELSE 'ack-add' END
            AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))
        AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR julianday(delivery_claimed_at) < julianday(?))
        AND (acked_at IS NULL OR ((reply IS NOT NULL OR reply_kind = 'review') AND reply_posted_at IS NULL) OR (status = 'completed' AND command IN ('review','ultrareview') AND reply_posted_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL) OR (status = 'completed' AND command IN ('review','ultrareview') AND reply_posted_at IS NOT NULL AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL)))))
      ORDER BY repo, pr`).all(commandTime(input.staleBefore), commandTime(input.at), commandTime(input.at), commandTime(input.at), commandTime(input.at), commandTime(input.staleBefore));
  }

  hasRunningWebhook(input: PrCommandKey): boolean {
    return this.db.query<{ found: number }, [string, number, string]>(`SELECT 1 AS found FROM webhook_deliveries WHERE repo = ? AND pr = ? AND comment_id = ? AND ${liveWorkSql("webhook")} AND status = 'running' LIMIT 1`).get(normRepo(input.repo), pr(input.pr), input.comment_id) !== null;
  }

  listStuckCommandEffects(): { repo: string; pr: number; comment_id: string; effect: string; error: string | null }[] {
    return this.db.query<{ repo: string; pr: number; comment_id: string; effect: string; error: string | null }, []>("SELECT repo,pr,comment_id,effect,error FROM command_effects WHERE stuck_at IS NOT NULL ORDER BY repo,pr,comment_id,effect").all();
  }

  listStuckPrCommands(): PrCommandReceipt[] {
    return this.db.query<PrCommandReceipt, []>("SELECT * FROM pr_commands WHERE stuck_at IS NOT NULL ORDER BY repo, pr, created_at").all();
  }

  ownsWebhookWorker(owner: string): boolean {
    return this.db.query<{ owner: string }, [string]>("SELECT owner FROM service_leases WHERE name = 'webhook-worker' AND owner = ?").get(owner) !== null;
  }

  /** Withdrawal is terminal policy, not a failed callback; no execution claim is acquired. */
  retireUnconfiguredWebhookRepositories(input: { owner: string; configuredRepos: readonly string[]; now: string }): void {
    this.db.transaction(() => {
      if (!this.ownsWebhookWorker(input.owner)) return;
      const configured = new Set(input.configuredRepos.map(normRepo));
      const rows = this.db.query<WebhookDelivery, []>("SELECT * FROM webhook_deliveries WHERE status != 'observed' AND retirement_reason IS NULL").all();
      for (const row of rows) {
        if (configured.has(row.repo)) continue;
        const eyes = this.getPrCommandReaction({ ...row, content: "eyes" });
        const next = transitionDelivery({ delivery: row, eyesPending: !!eyes && !eyes.removed_at }, { type: "unconfigure" }, input.now);
        if (!this.writeWebhookTransition(row, next, input.now)) throw new Error("Repository retirement CAS rejected");
        if (!row.dispatched_at && !this.getPrCommand(row)?.dispatched_at) {
          this.db.run("UPDATE pr_commands SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ?", [row.repo, row.pr, row.comment_id]);
          this.db.run("UPDATE webhook_deliveries SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ? AND spend_blocked_committed = 0", [row.repo, row.pr, row.comment_id]);
        }
      }
      // Receipt-only work also loses publication authority. Preserve all outcome,
      // dispatch and ambiguity evidence; explicit operator retry is required.
      for (const ref of this.listCommandPrs()) {
        if (configured.has(ref.repo)) continue;
        const receipts = this.db.query<PrCommandReceipt, [string, number]>(`SELECT * FROM pr_commands WHERE repo = ? AND pr = ? AND retirement_reason IS NULL
          AND (acked_at IS NULL OR (status = 'completed' AND command IN ('review','ultrareview') AND reply_posted_at IS NOT NULL
            AND (NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL)
              OR EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL))))`).all(ref.repo, ref.pr);
        for (const receipt of receipts) {
          const winner = receipt.spend_blocked_by ? this.getPrCommand({ ...receipt, comment_id: receipt.spend_blocked_by }) : null;
          const next = withdrawReceipt(receipt.status, winner?.dispatched_at ? receipt.spend_blocked_by : null);
          // Release provisional elections only. A dispatched winner's evidence
          // remains authoritative for every loser it already blocked.
          if (!receipt.dispatched_at) {
            this.db.run("UPDATE pr_commands SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ?", [ref.repo, ref.pr, receipt.comment_id]);
            this.db.run("UPDATE webhook_deliveries SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ? AND spend_blocked_committed = 0", [ref.repo, ref.pr, receipt.comment_id]);
          }
          const changed = this.db.run(`UPDATE pr_commands SET status = ?, retirement_reason = ?,
            stuck_at = COALESCE(stuck_at, ?), next_delivery_at = NULL, updated_at = ?,
            claim_token = NULL, delivery_owner = NULL, delivery_claimed_at = NULL,
            delivery_error = ? WHERE repo = ? AND pr = ? AND comment_id = ?
            AND status = ? AND claim_token IS ? AND retirement_reason IS NULL`,
            [next.status, next.retirement_reason, commandTime(input.now), commandTime(input.now),
              "Repository unconfigured; execution retired and replies dropped. Restore policy and explicitly retry eyes cleanup.",
              ref.repo, ref.pr, receipt.comment_id, receipt.status, receipt.claim_token]).changes;
          if (changed !== 1) throw new Error("Receipt withdrawal CAS rejected");
        }
      }
    }).immediate();
  }

  claimWebhookDelivery(input: import("../webhook/types.ts").WebhookClaimInput): WebhookDelivery | null {
    return this.db.transaction(() => {
      if (!this.ownsWebhookWorker(input.owner)) return null;
      if (input.configuredRepos) this.retireUnconfiguredWebhookRepositories({ ...input, configuredRepos: input.configuredRepos });
      const due = this.nextWebhookDelivery(input.lane, input.now);
      if (!due || due.delivery_id !== input.delivery_id) return null;
      // Choose before marking this delivery running so an unstarted claim cannot overtake queued work.
      const first = due.command === "review" || due.command === "ultrareview"
        ? this.firstWebhookSpend({ repo: due.repo, pr: due.pr }) : null;
      const blocker = input.lane === "execution" && (due.command === "review" || due.command === "ultrareview")
        ? this.commandSpendBlocker(due) : null;
      const next = transitionDelivery({ delivery: due, receiptStatus: this.getPrCommand(due)?.status }, { type: "claim", lane: input.lane }, input.now);
      const changed = this.db.run(`UPDATE webhook_deliveries SET status = 'running', worker_owner = ?,
        retry_phase = ?, attempts = ?, claim_generation = ?, claim_lane = ?, updated_at = ?
        WHERE delivery_id = ? AND status = ? AND claim_generation = ?`, [providerId(input.owner, "worker owner"),
        next.phase, next.attempts, next.claim_generation, next.claim_lane, commandTime(input.now), input.delivery_id, due.status, due.claim_generation]).changes;
      if (changed === 1 && input.lane === "execution" && (due.command === "review" || due.command === "ultrareview")) {
        if (this.db.run("UPDATE webhook_deliveries SET spend_blocked_by = ? WHERE delivery_id = ? AND status = 'running' AND worker_owner = ?", [blocker, due.delivery_id, input.owner]).changes !== 1)
          throw new Error("Spend claim arbitration rejected");
      }
      if (changed === 1 && input.lane === "ack" && (due.command === "review" || due.command === "ultrareview")) {
        // §48.9: acknowledgement retries cannot replace a committed election,
        // even when another running candidate now wins the provisional election.
        if (first && first.comment_id !== due.comment_id && (first.started || first.created_at < due.created_at || (first.created_at === due.created_at && BigInt(first.comment_id) < BigInt(due.comment_id))))
          this.db.run("UPDATE webhook_deliveries SET spend_blocked_by = ?, spend_blocked_committed = ? WHERE delivery_id = ? AND spend_blocked_committed = 0", [first.comment_id, first.dispatched ? 1 : 0, due.delivery_id]);
      }
      if (changed === 1 && input.lane === "execution" && (due.command === "review" || due.command === "ultrareview")) {
        // Preserve refusals before the winning command can finish and disappear from eligibility.
        if (first) this.db.run(`UPDATE webhook_deliveries SET spend_blocked_by = ?
          WHERE repo = ? AND pr = ? AND command IN ('review','ultrareview')
          AND ${liveWorkSql("webhook")} AND acknowledged_at IS NOT NULL
          AND retry_phase != 'cleanup' AND spend_blocked_by IS NULL AND comment_id != ?
          AND (? OR (created_at, length(ltrim(comment_id, '0')), ltrim(comment_id, '0')) > (?, ?, ?))`,
          [first.comment_id, due.repo, due.pr, first.comment_id, first.started, first.created_at, first.comment_id.replace(/^0+/, "").length, first.comment_id.replace(/^0+/, "")]);
      }
      return changed === 1 ? this.getWebhookDelivery(input.delivery_id) : null;
    }).immediate();
  }

  transitionWebhookDelivery(input: import("../webhook/types.ts").WebhookTransitionInput): boolean {
    return this.db.transaction(() => {
      const row = this.getWebhookDelivery(input.delivery_id);
      if (row?.status !== "running" || row.worker_owner !== input.owner || !matchesWebhookClaim(row, input) || !this.ownsWebhookWorker(input.owner)) return false;
      const key = { repo: row.repo, pr: row.pr, comment_id: row.comment_id };
      // Resolve receipt precedence under the same owner-fenced transaction as the queue write.
      const receiptStatus = this.getPrCommand(key)?.status;
      const event: QueueEvent = input.status === "queued" ? { type: "authorized" }
        : input.status === "done" ? { type: "finished" }
        : input.status === "superseded" ? { type: "duplicate" }
        : input.status === "deferred" ? { type: "defer", ...(input.phase ? { phase: input.phase } : {}), ...(input.permissionAttempt ? { permissionAttempt: input.permissionAttempt } : {}) }
        : { type: "retire", status: input.status as "cancelled" | "expired" | "untrusted" };
      let next: ReturnType<typeof transitionDelivery>;
      try {
        next = transitionDelivery({ delivery: row, receiptStatus,
          eyesPending: !!this.getPrCommandReaction({ ...key, content: "eyes" }) }, event, commandTime(input.now));
      } catch { return false; }
      return this.writeWebhookTransition(row, next, input.now, input.error);
    }).immediate();
  }

  recordWebhookPermissionFailure(input: import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string; now: string }): number {
    return this.db.transaction(() => {
      const row = this.getWebhookDelivery(input.delivery_id);
      if (row?.status !== "running" || row.worker_owner !== input.owner || !matchesWebhookClaim(row, input) || row.claim_lane !== "ack" || !this.ownsWebhookWorker(input.owner)) throw new Error("Authorization retry ownership rejected");
      const prior = this.db.query<{ attempts: number }, [string]>("SELECT attempts FROM webhook_phase_retries WHERE delivery_id = ? AND policy = 'A'").get(input.delivery_id);
      const attempts = (prior?.attempts ?? 0) + 1;
      this.db.run("INSERT INTO webhook_phase_retries(delivery_id,policy,attempts,next_at) VALUES (?,'A',?,?) ON CONFLICT(delivery_id,policy) DO UPDATE SET attempts = excluded.attempts,next_at = excluded.next_at", [input.delivery_id, attempts, new Date(Date.parse(input.now) + retryDelay("A", attempts)).toISOString()]);
      return attempts;
    }).immediate();
  }

  private writeWebhookTransition(row: WebhookDelivery, next: ReturnType<typeof transitionDelivery>, at: string, error?: string): boolean {
    return this.db.run(`UPDATE webhook_deliveries SET status = ?, retry_phase = ?, attempts = ?,
      next_attempt_at = ?, acknowledged_at = ?, dispatched_at = ?, worker_owner = NULL, last_error = ?, retirement_reason = ?, updated_at = ?
      WHERE delivery_id = ? AND status = ? AND worker_owner IS ? AND claim_generation = ? AND claim_lane IS ?`, [next.status, next.phase, next.attempts,
      next.next_attempt_at, next.acknowledged_at, next.dispatched_at, (next.error ?? error)?.slice(0, 2000) ?? null,
      next.retirement_reason ?? null, commandTime(at), row.delivery_id, row.status, row.worker_owner, row.claim_generation, row.claim_lane]).changes === 1;
  }

  /** Silent cancellation cleanup is delivery-backed: no command receipt or reply is needed. */
  listWebhookEyesCleanup(at: string): WebhookDelivery[] {
    return this.db.query<WebhookDelivery, [string]>(`SELECT d.* FROM webhook_deliveries d
      WHERE d.status IN ('cancelled','untrusted','expired')
      AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= ?)
      AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo = d.repo AND r.pr = d.pr
        AND r.comment_id = d.comment_id AND r.content = 'eyes' AND r.removed_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = d.repo AND c.pr = d.pr AND c.comment_id = d.comment_id)
      ORDER BY d.updated_at, d.delivery_id`).all(commandTime(at))
      .filter((row) => this.getCommandWebhook(row)?.delivery_id === row.delivery_id);
  }

  /** Receipt creation and its fenced delivery binding must commit or roll back together. */
  claimWebhookPrCommand(input: Parameters<StateDb["claimPrCommand"]>[0] & import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string }): boolean {
    return this.db.transaction(() => {
      const row = this.getWebhookDelivery(input.delivery_id);
      if (!this.ownsWebhookWorker(input.owner) || row?.status !== "running" || row.worker_owner !== input.owner
        || !matchesWebhookClaim(row, input) || row.claim_lane !== "execution"
        || row.repo !== normRepo(input.repo) || row.pr !== pr(input.pr) || row.comment_id !== input.comment_id
        || row.command !== input.command || row.actor.toLowerCase() !== input.actor.toLowerCase()) return false;
      if (!this.insertPrCommand(input, "webhook")) return false;
      if (!this.bindWebhookCommandClaim({ ...input, token: input.claim_token }))
        throw new Error("Webhook claim ownership lost");
      return true;
    }).immediate();
  }

  bindWebhookCommandClaim(input: import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string; token: string }): boolean {
    return this.db.transaction(() => {
      const row = this.getWebhookDelivery(input.delivery_id);
      if (row?.status !== "running" || row.worker_owner !== input.owner || row.claim_lane !== "execution"
        || !matchesWebhookClaim(row, input) || !this.ownsWebhookWorker(input.owner)) return false;
      const bound = this.db.run(`UPDATE pr_commands SET webhook_delivery_id = ?, webhook_claim_generation = ?
        WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND claim_token = ?
        AND execution_lane = 'webhook' AND (webhook_delivery_id IS NULL OR
          (webhook_delivery_id = ? AND webhook_claim_generation = ?))`,
        [row.delivery_id, row.claim_generation, row.repo, row.pr, row.comment_id, input.token, row.delivery_id, row.claim_generation]).changes === 1;
      if (!bound) return false;
      if (this.db.run("UPDATE webhook_deliveries SET command_claim_token = ? WHERE delivery_id = ? AND worker_owner = ? AND status = 'running' AND claim_generation = ? AND claim_lane = 'execution'", [input.token, input.delivery_id, input.owner, input.claim_generation]).changes !== 1)
        throw new Error("Webhook receipt binding rejected");
      return true;
    }).immediate();
  }

  recordWebhookHead(input: import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string; head: string }): boolean {
    if (!HEX40.test(input.head)) throw new Error("invalid webhook head");
    return this.db.run("UPDATE webhook_deliveries SET acknowledged_head = ? WHERE delivery_id = ? AND worker_owner = ? AND status = 'running' AND claim_generation = ? AND claim_lane = ? AND EXISTS (SELECT 1 FROM service_leases WHERE name = 'webhook-worker' AND owner = ?)", [input.head, input.delivery_id, input.owner, input.claim_generation, input.claim_lane, input.owner]).changes === 1;
  }

  markWebhookDispatched(input: import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string; now: string; effect?: import("../webhook/lifecycle.ts").DispatchEffect; prepared_head?: string }): boolean {
    return this.db.transaction(() => {
      const row = this.getWebhookDelivery(input.delivery_id);
      if (!row || row.worker_owner !== input.owner || !matchesWebhookClaim(row, input) || !this.ownsWebhookWorker(input.owner)) return false;
      const receipt = this.getPrCommand(row);
      if (!receipt?.claim_token || !ownsWebhookReceipt(row, receipt)) return false;
      const next = transitionDelivery({ delivery: row, receiptStatus: receipt.status }, { type: "dispatch", ...(input.effect ? { effect: input.effect } : {}) }, input.now);
      const changed = this.db.run(`UPDATE webhook_deliveries SET dispatched_at = ?, updated_at = ?
        WHERE delivery_id = ? AND status = 'running' AND worker_owner = ? AND acknowledged_at IS NOT NULL
        AND retry_phase IN ('execution','metadata') AND command_claim_token = ? AND claim_generation = ? AND claim_lane = ?
        AND EXISTS (SELECT 1 FROM service_leases WHERE name = 'webhook-worker' AND owner = ?)
        AND EXISTS (SELECT 1 FROM pr_commands c WHERE c.repo = webhook_deliveries.repo AND c.pr = webhook_deliveries.pr
          AND c.comment_id = webhook_deliveries.comment_id AND ${liveWorkSql("receipt", "c")} AND c.claim_token = ?)`,
        [next.dispatched_at, commandTime(input.now), input.delivery_id, input.owner, receipt.claim_token, input.claim_generation, input.claim_lane, input.owner, receipt.claim_token]).changes === 1;
      if (changed) {
        if (!this.persistCommandDispatch({ ...row, claim_token: receipt.claim_token, now: input.now, ...(input.prepared_head ? { prepared_head: input.prepared_head } : {}) }))
          throw new Error("Command dispatch persistence rejected");
      }
      return changed;
    }).immediate();
  }

  /** Queue policy chooses claim settlement; SQL/token fencing stays in this transaction. */
  private settleBoundWebhookClaim(row: WebhookDelivery, at: string): ReturnType<typeof transitionDelivery> {
    const key = { repo: row.repo, pr: row.pr, comment_id: row.comment_id };
    const receipt = this.getPrCommand(key);
    const next = transitionDelivery({ delivery: row, receipt, receiptStatus: receipt?.status }, { type: "settle" }, at);
    if (next.claim !== "none" && receipt?.claim_token) {
      const settled = next.claim === "fail"
        ? this.finishPrCommand({ ...key, at, claim_token: receipt.claim_token, status: "failed", result: "Interrupted by shutdown; comment `@revu review` again.", reply: "Interrupted by shutdown; comment `@revu review` again." })
        : this.releaseUndispatchedPrCommand({ ...key, claim_token: receipt.claim_token });
      if (!settled) throw new Error("Webhook command settlement rejected; retry bound claim");
    }
    return next;
  }

  /** Returned/failed callback retains tracking until the checked queue write succeeds. */
  settleWebhookCallback(input: import("../webhook/types.ts").WebhookClaimFence & { delivery_id: string; owner: string; now: string }): void {
    this.db.transaction(() => {
      if (!this.ownsWebhookWorker(input.owner)) throw new Error("Webhook settlement service ownership lost");
      const row = this.getWebhookDelivery(input.delivery_id);
      // Already transitioned/replaced callbacks are settled no-ops, not retryable conflicts.
      if (row?.status !== "running" || !matchesWebhookClaim(row, input)) return;
      if (row.worker_owner !== input.owner) throw new Error("Webhook callback owned by another worker");
      const next = this.settleBoundWebhookClaim(row, input.now);
      if (!this.transitionWebhookDelivery({ ...input, status: "deferred", phase: next.phase ?? "authorization" }))
        throw new Error("Webhook settlement transition rejected");
    }).immediate();
  }

  /** Exact webhook execution binding permits local settlement after service lease loss. */
  settleWebhookShutdown(input: { owner: string; now: string }): void {
    this.db.transaction(() => {
      const rows = this.db.query<WebhookDelivery, [string]>("SELECT * FROM webhook_deliveries WHERE status = 'running' AND worker_owner = ?").all(input.owner);
      for (const row of rows) {
        const next = this.settleBoundWebhookClaim(row, input.now);
        if (!this.writeWebhookTransition(row, next, input.now, "Interrupted callback; retrying")) throw new Error("Webhook shutdown transition rejected");
      }
    }).immediate();
  }

  /** Only the new singleton lease winner recovers dead-owner callbacks. */
  recoverWebhookDeliveries(input: { owner: string; now: string }): number {
    return this.db.transaction(() => {
      if (!this.ownsWebhookWorker(input.owner)) return 0;
      const rows = this.db.query<WebhookDelivery, [string]>("SELECT * FROM webhook_deliveries WHERE status = 'running' AND (worker_owner IS NULL OR worker_owner != ?)").all(input.owner);
      for (const row of rows) {
        const next = this.settleBoundWebhookClaim(row, input.now);
        if (!this.writeWebhookTransition(row, next, input.now, "Recovered interrupted callback; retrying")) throw new Error("Webhook recovery transition rejected");
      }
      return rows.length;
    }).immediate();
  }

  /** Earliest persisted wake-up; excludes running/observed/finished work. */
  nextWebhookAttemptAt(lane: import("../webhook/types.ts").WebhookLane): string | null {
    const predicate = lane === "ack"
      ? "(status = 'pending_ack' OR (status = 'deferred' AND (retry_phase IS NULL OR retry_phase = 'authorization')))"
      : "acknowledged_at IS NOT NULL AND (status = 'queued' OR (status = 'deferred' AND retry_phase IN ('execution','metadata','cleanup')))";
    return this.db.query<{ at: string | null }, []>(`SELECT MIN(COALESCE(next_attempt_at, received_at)) AS at FROM webhook_deliveries WHERE ${predicate}`).get()?.at ?? null;
  }

  getWebhookDelivery(deliveryId: string): WebhookDelivery | null {
    return this.db.query<WebhookDelivery, [string]>("SELECT * FROM webhook_deliveries WHERE delivery_id = ?").get(deliveryId);
  }

  /** BEGIN IMMEDIATE serializes duplicate recognition, capacity checks and insert across connections. */
  admitWebhookDelivery(input: WebhookDeliveryInput, options: WebhookAdmissionOptions = {}): WebhookAdmissionResult {
    return this.db.transaction((): WebhookAdmissionResult => {
      const duplicate = this.getWebhookDelivery(input.delivery_id);
      if (duplicate) return { status: "duplicate", delivery: duplicate };
      const maxQueue = options.max_queue ?? 100;
      const maxPerPr = options.max_queue_per_pr ?? 10;
      for (const cap of [maxQueue, maxPerPr])
        if (!Number.isSafeInteger(cap) || cap < 1) throw new Error("invalid webhook queue cap");
      const repo = normRepo(input.repo);
      const number = pr(input.pr);
      if (this.countNonterminalWebhookDeliveries(undefined, options.configuredRepos) >= maxQueue) return { status: "full", scope: "global" };
      if (this.countNonterminalWebhookDeliveries({ repo, pr: number }) >= maxPerPr) return { status: "full", scope: "pr" };
      if (!/^[a-f0-9]{64}$/.test(input.body_digest)) throw new Error("invalid webhook body digest");
      if (!COMMANDS.some((command) => command === input.command)) throw new Error("invalid webhook command");
      const status = options.status ?? "observed";
      if (status !== "observed" && status !== "pending_ack") throw new Error("invalid webhook admission status");
      const received = commandTime(input.received_at);
      this.db.run(`INSERT INTO webhook_deliveries
        (delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [
        providerId(input.delivery_id, "webhook delivery id"), providerId(input.event, "webhook event"), repo, number,
        providerId(input.comment_id, "comment id"), providerId(input.actor, "webhook actor"), input.body_digest,
        input.command, commandTime(input.created_at), received, status, received,
      ]);
      const delivery = this.getWebhookDelivery(input.delivery_id);
      if (!delivery) throw new Error("webhook insert did not persist");
      return { status: "inserted", delivery };
    }).immediate();
  }

  countNonterminalWebhookDeliveries(scope?: { repo: string; pr: number }, configuredRepos?: readonly string[]): number {
    const statuses = WEBHOOK_NONTERMINAL_STATUSES.map((s) => `'${s}'`).join(",");
    const row = this.db.query<{ count: number }, (string | number)[]>(
      `SELECT COUNT(*) AS count FROM webhook_deliveries WHERE status IN (${statuses})${scope ? " AND repo = ? AND pr = ?" : ""}${configuredRepos ? ` AND repo IN (${configuredRepos.map(() => "?").join(",")})` : ""}`,
    ).get(...(scope ? [normRepo(scope.repo), pr(scope.pr)] : []), ...(configuredRepos?.map(normRepo) ?? []));
    return row?.count ?? 0;
  }

  webhookDeliveryCounts(): Record<WebhookDeliveryStatus, number> {
    const counts = Object.fromEntries(WEBHOOK_STATUSES.map((s) => [s, 0])) as Record<WebhookDeliveryStatus, number>;
    for (const row of this.db.query<{ status: WebhookDeliveryStatus; count: number }, []>(
      "SELECT status, COUNT(*) AS count FROM webhook_deliveries GROUP BY status",
    ).all()) counts[row.status] = row.count;
    return counts;
  }

  listWebhookDeliveries(input: { status?: WebhookDeliveryStatus; limit?: number } = {}): WebhookDelivery[] {
    const limit = input.limit ?? 20;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error("invalid webhook list limit");
    return this.db.query<WebhookDelivery, (string | number)[]>(
      `SELECT * FROM webhook_deliveries ${input.status ? "WHERE status = ?" : ""} ORDER BY received_at DESC, delivery_id LIMIT ?`,
    ).all(...(input.status ? [input.status, limit] : [limit]));
  }

  /** Public retry ownership is derived from the phase persisted by the fenced queue CAS. */
  listDeferredWebhookDeliveries() {
    return this.listWebhookDeliveries({ status: "deferred", limit: 1000 }).map((row) => ({
      repo: row.repo,
      pr: row.pr,
      comment_id: row.comment_id,
      next_attempt_at: row.next_attempt_at,
      reason: webhookDeferredReason(row),
    }));
  }

  /** Only queued work can be cancelled, scoped to the exact repository/PR/comment. */
  cancelQueuedWebhookDeliveries(input: { repo: string; pr: number; comment_id: string; now?: string }): number {
    return this.db.transaction(() => {
      const rows = this.db.query<WebhookDelivery, [string, number, string]>("SELECT * FROM webhook_deliveries WHERE repo = ? AND pr = ? AND comment_id = ? AND status IN ('pending_ack','queued','deferred') AND dispatched_at IS NULL").all(normRepo(input.repo), pr(input.pr), input.comment_id);
      let changed = 0;
      for (const row of rows) {
        if (this.getPrCommand(row)) continue;
        const next = transitionDelivery({ delivery: row, eyesPending: !!this.getPrCommandReaction({ ...row, content: "eyes" }) }, { type: "retire", status: "cancelled" }, input.now ?? now());
        if (!this.writeWebhookTransition(row, next, input.now ?? now())) throw new Error("Webhook cancellation rejected");
        changed++;
      }
      return changed;
    }).immediate();
  }

  /** Integration calls at startup; no independent timer. Retention starts at the last lifecycle update. */
  pruneWebhookDeliveries(nowValue = now()): number {
    const before = new Date(Date.parse(commandTime(nowValue)) - WEBHOOK_RETENTION_MS).toISOString();
    return this.db.run(`DELETE FROM webhook_deliveries WHERE status IN (${WEBHOOK_FINISHED_STATUSES.map((s) => `'${s}'`).join(",")}) AND updated_at < ?
      AND NOT (EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo = webhook_deliveries.repo
          AND r.pr = webhook_deliveries.pr AND r.comment_id = webhook_deliveries.comment_id
          AND r.content = 'eyes' AND r.removed_at IS NULL))`, [before]).changes;
  }

  acquireServiceLease(input: { name: string; owner: string; now?: string }): boolean {
    const timestamp = commandTime(input.now ?? now());
    const staleBefore = new Date(Date.parse(timestamp) - WEBHOOK_LEASE_STALE_MS).toISOString();
    return this.db.run("INSERT INTO service_leases(name, owner, renewed_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, renewed_at = excluded.renewed_at WHERE service_leases.renewed_at <= ?", [
      providerId(input.name, "service lease name"), providerId(input.owner, "service lease owner"), timestamp, staleBefore,
    ]).changes === 1;
  }

  renewServiceLease(input: { name: string; owner: string; now?: string }): boolean {
    return this.db.run("UPDATE service_leases SET renewed_at = ? WHERE name = ? AND owner = ?", [commandTime(input.now ?? now()), input.name, input.owner]).changes === 1;
  }

  releaseServiceLease(input: { name: string; owner: string }): boolean {
    return this.db.run("DELETE FROM service_leases WHERE name = ? AND owner = ?", [input.name, input.owner]).changes === 1;
  }

  diagnostics(): DbDiagnostics {
    return {
      userVersion: (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version,
      foreignKeys: (this.db.query("PRAGMA foreign_keys").get() as { foreign_keys: number }).foreign_keys,
      busyTimeout: (this.db.query("PRAGMA busy_timeout").get() as { timeout: number }).timeout,
      journalMode: String(
        (this.db.query("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode,
      ).toLowerCase(),
    };
  }

  getChunkResult(repoValue: string, chunkKey: string, nowMs = Date.now()): ChunkResult | null {
    if (!CHUNK_KEY.test(chunkKey)) return null;
    const repo = normRepo(repoValue);
    const nowValue = cacheNow(nowMs);
    const lower = new Date(nowValue - CHUNK_CACHE_TTL_MS).toISOString();
    const upper = new Date(nowValue).toISOString();
    const row = this.db
      .query("SELECT chunk_key, repo, run_id, created_at, findings_json, usage_json FROM chunk_results WHERE repo = ? AND chunk_key = ? AND verified = 1 AND created_at BETWEEN ? AND ?")
      .get(repo, chunkKey, lower, upper) as { chunk_key: string; repo: string; run_id: string; created_at: string; findings_json: string; usage_json: string } | null;
    if (!row || !CHUNK_KEY.test(row.chunk_key) || row.repo !== repo || cacheTimestamp(row.created_at) === null) return null;
    const group = parseJson(row.findings_json, parseCachedGroup);
    const usage = parseJson(row.usage_json, parseCachedUsage);
    return group && usage ? { chunk_key: row.chunk_key, repo, run_id: row.run_id, created_at: row.created_at, group, usage } : null;
  }

  latestKeyComponentsByBucket(repoValue: string, nowMs = Date.now()): Map<string, ChunkCacheKeyComponents> {
    const nowValue = cacheNow(nowMs);
    const rows = this.db.query("SELECT key_components_json FROM chunk_results WHERE repo = ? AND verified = 1 AND key_components_json IS NOT NULL AND created_at BETWEEN ? AND ? ORDER BY created_at DESC").all(normRepo(repoValue), new Date(nowValue - CHUNK_CACHE_TTL_MS).toISOString(), new Date(nowValue).toISOString()) as { key_components_json: string }[];
    const result = new Map<string, ChunkCacheKeyComponents>();
    for (const row of rows) {
      const components = parseChunkCacheKeyComponents(row.key_components_json);
      if (components && !result.has(keyComponentsBucket(components))) result.set(keyComponentsBucket(components), components);
    }
    return result;
  }

  putVerifiedChunkResult(input: VerifiedChunkResultInput): void {
    const chunkKey = chunkKeyValue(input.chunk_key);
    const repo = normRepo(input.repo);
    const runId = providerId(input.run_id, "run id");
    const createdAt = cacheTimestamp(input.created_at ?? now());
    const group = parseCachedGroup(input.group);
    const usage = parseCachedUsage({ version: CHUNK_USAGE_VERSION, usage: cachedUsage(input.usage) });
    if (!createdAt || !group || !usage) throw new Error("invalid verified chunk result");
    this.db.run(
      "INSERT INTO chunk_results(chunk_key, repo, run_id, created_at, findings_json, usage_json, verified, key_components_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT(chunk_key) DO UPDATE SET repo = excluded.repo, run_id = excluded.run_id, created_at = excluded.created_at, findings_json = excluded.findings_json, usage_json = excluded.usage_json, verified = 1, key_components_json = excluded.key_components_json",
      [
        chunkKey,
        repo,
        runId,
        createdAt,
        JSON.stringify(group),
        JSON.stringify({ version: CHUNK_USAGE_VERSION, usage }),
        input.key_components === undefined ? null : JSON.stringify(input.key_components),
      ],
    );
  }

  pruneChunkResults(before = new Date(Date.now() - CHUNK_CACHE_TTL_MS).toISOString()): number {
    return this.db.run("DELETE FROM chunk_results WHERE created_at < ?", [
      cacheTimestamp(before) ?? invalidCacheTimestamp(before),
    ]).changes;
  }

  pruneArtifacts(input: Parameters<typeof pruneArtifacts>[1] = {}) {
    return pruneArtifacts(this.db, input);
  }

  compactDatabase(confirmed = false): void {
    compactDatabase(this.db, confirmed);
  }

  automaticMaintenance(policy: RetentionPolicy, warn: (message: string) => void = console.error): void {
    try {
      const report = this.pruneArtifacts({ policy, automatic: true });
      if (report.status === "pruned") {
        if (report.deleted.rows || report.remaining)
          warn(`database retention: pruned ${report.deleted.rows} artifact rows; sampled ${report.scanned_rows} rows (not whole-backlog totals), ${report.remaining} sampled eligible rows remain (${report.oversized.rows} oversized require operator inspection, ${report.deferred_rows} deferred); ${report.tombstoned_remaining.rows} sampled logically expired physical remnants; ${report.protected_runs} sampled runs protected`);
      }
    } catch {
      try { warn("warning: database maintenance unavailable; review continues"); } catch { /* Diagnostics are nonfatal too. */ }
    }
  }

  clearChunkResults(repoValue?: string): number {
    return repoValue === undefined
      ? this.db.run("DELETE FROM chunk_results").changes
      : this.db.run("DELETE FROM chunk_results WHERE repo = ?", [normRepo(repoValue)]).changes;
  }

  getRun(idValue: string): RunDetail | null {
    const row = this.db
      .query(
        "SELECT id, repo, pr, mode, started_at, finished_at, tokens_est, cached_input_tokens, tokens_input, tokens_cache_read, tokens_cache_write, tokens_output, tokens_reasoning, cost_usd, cost_complete, stage_attempts_json, cost_components_json, findings_n, profile, chunks, chunks_reused, cache_status, tasks_reused, tasks_total, samples, planned, completed, successful, failed, timed_out, finalized_after_cap, updated_at, pid, status, instance_stats_json, skipped_json, model_stats_json, verifier_reused, fix_checks, dropped_low, inline_overflow, prefix_cache_hits, prefix_cache_measured, bench_recall, bench_precision, bench_coverage, bench_golden_digest, bench_status FROM runs WHERE id = ?",
      )
      .get(providerId(idValue, "run id")) as
      | (Omit<RunDetail, "instances" | "skipped" | "models" | "cache" | "cost_components"> & {
          stage_attempts_json: string | null; cost_components_json: string | null;
          instance_stats_json: string;
          skipped_json: string;
          model_stats_json: string;
          cache_status: string | null;
        })
      | null;
    return row
      ? {
          ...row,
          status: row.status ?? "completed",
          instances: instanceStats(row.instance_stats_json),
          skipped: skippedStats(row.skipped_json),
          models: modelStats(row.model_stats_json),
          cache: cacheSummary(row.cache_status),
          ...parseCostComponents(row.cost_components_json),
          ...parseStageCosts(row.stage_attempts_json),
        }
      : null;
  }

  /** Read-only preflight, not a reservation or a guarantee of a later disk write. */
  assertRunInputRecordable(runIdValue: string, input: RecordedRunInput): void {
    assertArtifactAvailable(this.db, runIdValue, "run_inputs");
    const runId = providerId(runIdValue, "run id");
    runInput(input);
    if (this.db.query("SELECT 1 FROM run_inputs WHERE run_id = ?").get(runId))
      throw new Error("run input conflict");
  }
  putRunInput(runIdValue: string, input: RecordedRunInput): { digest: string } {
    assertArtifactAvailable(this.db, runIdValue, "run_inputs");
    const runId = providerId(runIdValue, "run id");
    const { repo, payload, digest } = runInput(input);
    const existing = this.db
      .query("SELECT repo, digest, payload_json FROM run_inputs WHERE run_id = ?")
      .get(runId) as { repo: string; digest: string; payload_json: string } | null;
    if (existing) {
      if (existing.repo === repo && existing.digest === digest && existing.payload_json === payload)
        return { digest };
      throw new Error("run input conflict");
    }
    this.db.run(
      "INSERT INTO run_inputs(run_id, repo, digest, payload_json, created_at) VALUES (?, ?, ?, ?, ?)",
      [runId, repo, digest, payload, now()],
    );
    return { digest };
  }

  getRunInput(runIdValue: string, repoValue: string, digestValue: string): RecordedRunInput | null {
    assertArtifactAvailable(this.db, runIdValue, "run_inputs");
    const repo = normRepo(repoValue);
    const digest = runInputDigest(digestValue);
    const row = this.db
      .query("SELECT payload_json FROM run_inputs WHERE run_id = ? AND repo = ? AND digest = ?")
      .get(providerId(runIdValue, "run id"), repo, digest) as { payload_json: string } | null;
    if (!row) return null;
    if (Buffer.byteLength(row.payload_json) > RUN_INPUT_MAX_BYTES) throw new Error("corrupt run input");
    let value: unknown;
    try {
      value = JSON.parse(row.payload_json);
    } catch {
      throw new Error("corrupt run input");
    }
    let input: { repo: string; payload: string; digest: string };
    try {
      input = runInput(value);
    } catch {
      throw new Error("corrupt run input");
    }
    if (input.repo !== repo || input.digest !== digest || input.payload !== row.payload_json)
      throw new Error("corrupt run input");
    return value as RecordedRunInput;
  }

  deleteRunInput(runIdValue: string): void {
    this.db.run("DELETE FROM run_inputs WHERE run_id = ?", [providerId(runIdValue, "run id")]);
  }

  putBenchmarkSnapshot(snapshot: PredictionSnapshot): { digest: string } {
    const value = benchmarkSnapshot(snapshot);
    this.writeBenchmarkSnapshot(value);
    return { digest: value.digest };
  }

  insertBenchmarkSnapshot(snapshot: PredictionSnapshot): { digest: string } {
    return this.putBenchmarkSnapshot(snapshot);
  }

  recordBenchmarkSnapshot(input: {
    snapshot: PredictionSnapshot;
    metrics?: BenchmarkMetrics;
  }): { digest: string } {
    const value = benchmarkSnapshot(input.snapshot);
    const metrics = input.metrics === undefined ? undefined : benchmarkMetrics(input.metrics);
    this.db
      .transaction(() => {
        this.writeBenchmarkSnapshot(value);
        if (metrics) {
          const result = this.db.run(
            "UPDATE runs SET bench_recall = ?, bench_precision = ?, bench_coverage = ?, bench_golden_digest = ?, bench_status = ? WHERE id = ?",
            [
              metrics.bench_recall,
              metrics.bench_precision,
              metrics.bench_coverage,
              metrics.bench_golden_digest,
              metrics.bench_status,
              value.snapshot.run_id,
            ],
          );
          if (result.changes === 0) throw new Error(`run not found: ${value.snapshot.run_id}`);
        }
      })
      .immediate();
    return { digest: value.digest };
  }

  getBenchmarkSnapshot(runIdValue: string): StoredBenchmarkSnapshot | null {
    const row = this.db
      .query("SELECT payload_json, digest FROM benchmark_snapshots WHERE run_id = ?")
      .get(providerId(runIdValue, "run id")) as { payload_json: string; digest: string } | null;
    return row ? storedBenchmarkSnapshot(row) : null;
  }

  getBenchmarkSnapshotForRun(runIdValue: string): StoredBenchmarkSnapshot | null {
    return this.getBenchmarkSnapshot(runIdValue);
  }

  findBenchmarkSnapshot(input: {
    repo: string;
    pr: number;
    head_sha: string;
    target_base_sha?: string;
    /** @deprecated target_base_sha replaces the diff base selector. */
    base_sha?: string;
  }): StoredBenchmarkSnapshot | null {
    const targetBase = sha(input.target_base_sha ?? input.base_sha ?? "");
    const row = this.db
      .query(
        "SELECT snapshots.payload_json, snapshots.digest FROM benchmark_snapshots AS snapshots JOIN runs AS runs ON runs.id = snapshots.run_id WHERE snapshots.repo = ? AND snapshots.pr = ? AND snapshots.head_sha = ? AND snapshots.target_base_sha = ? AND snapshots.scope = 'full' AND snapshots.complete = 1 AND runs.status = 'completed' AND runs.mode = 'pr' ORDER BY snapshots.captured_at DESC, snapshots.run_id DESC LIMIT 1",
      )
      .get(normRepo(input.repo), pr(input.pr), sha(input.head_sha), targetBase) as {
      payload_json: string;
      digest: string;
    } | null;
    return row ? storedBenchmarkSnapshot(row) : null;
  }

  appendOutputEvent(event: OutputEvent): void {
    validateOutputEvent(event);
    const runId = providerId(event.run_id, "run id");
    const payload = JSON.stringify(event);
    if (outputEventSize(event) > MAX_OUTPUT_EVENT_BYTES) throw new Error("output event too large");
    this.db.run(
      "INSERT INTO run_events(run_id, sequence, event_json) VALUES (?, COALESCE((SELECT MAX(sequence) + 1 FROM run_events WHERE run_id = ?), 1), ?)",
      [runId, runId, payload],
    );
  }

  listOutputEvents(runId: string, input: { after?: number; limit?: number } = {}): StoredOutputEvent[] {
    const after = input.after ?? 0;
    const limit = input.limit ?? 100;
    if (!Number.isInteger(after) || after < 0) throw new Error("invalid event sequence");
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error("invalid event limit");
    return (
      this.db
        .query(
          "SELECT sequence, event_json FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence LIMIT ?",
        )
        .all(providerId(runId, "run id"), after, limit) as { sequence: number; event_json: string }[]
    ).map(({ sequence, event_json }) => ({ sequence, event: JSON.parse(event_json) as OutputEvent }));
  }
  runAccounting(input: RunAccountingInput = {}): RunAccounting {
    const days = input.days ?? 7;
    if (!Number.isInteger(days) || days <= 0) throw new Error(`invalid accounting days: ${days}`);
    const since = new Date(Date.parse(stamp(input.now ?? now())) - days * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.db
      .query(
        "SELECT mode, finished_at, tokens_est, cached_input_tokens, findings_n, profile, skipped_json, verifier_reused, fix_checks, cost_usd, cost_complete, cache_status, tasks_reused, tasks_total, timed_out, finalized_after_cap FROM runs WHERE started_at >= ?",
      )
      .all(since) as {
      mode: string;
      finished_at: string | null;
      tokens_est: number;
      cached_input_tokens: number;
      findings_n: number;
      profile: string;
      skipped_json: string;
      verifier_reused: number;
      fix_checks: number;
      cost_usd: number | null;
      cost_complete: number;
      cache_status: string | null;
      tasks_reused: number;
      tasks_total: number;
      timed_out: number | null;
      finalized_after_cap: number | null;
    }[];
    const byMode = Object.fromEntries(
      [...MODES].map((mode) => [
        mode,
        { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 },
      ]),
    ) as RunAccounting["byMode"];
    const total: RunAccounting = {
      since,
      count: 0,
      completed: 0,
      tokens: 0,
      cached_input_tokens: 0,
      findings: 0,
      byMode,
      byProfile: {},
      skipped: {},
      tasks_reused: 0,
      tasks_total: 0,
      timed_out: 0,
      finalized_after_cap: 0,
      cache: { active: 0, off: 0, write_skipped: 0, written: 0, partial: 0, skipped: 0, unknown: 0, reused: 0, total: 0 },
    };
    for (const row of rows) {
      let modeBucket = total.byMode[row.mode as RunMode];
      if (!modeBucket) {
        modeBucket = { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 };
        total.byMode[row.mode as RunMode] = modeBucket;
      }
      const byProfile = total.byProfile ?? {};
      let profileBucket = byProfile[row.profile];
      if (!profileBucket) {
        profileBucket = { count: 0, completed: 0, tokens: 0, cached_input_tokens: 0, findings: 0 };
        byProfile[row.profile] = profileBucket;
      }
      for (const bucket of [total, modeBucket, profileBucket]) {
        bucket.count++;
        if (row.finished_at) bucket.completed++;
        bucket.tokens += row.tokens_est;
        bucket.cached_input_tokens += nat(row.cached_input_tokens);
        bucket.findings += row.findings_n;
      }
      total.skipped ??= {};
      addSkippedStats(total.skipped, skippedStats(row.skipped_json));
      total.verifier_reused = (total.verifier_reused ?? 0) + nat(row.verifier_reused);
      total.fix_checks = (total.fix_checks ?? 0) + nat(row.fix_checks);
      total.cost_usd = (total.cost_usd ?? 0) + (row.cost_usd ?? 0);
      total.cost_complete = (total.cost_complete ?? true) && row.cost_complete !== 0;
      total.tasks_reused = (total.tasks_reused ?? 0) + nat(row.tasks_reused);
      total.tasks_total = (total.tasks_total ?? 0) + nat(row.tasks_total);
      total.timed_out = (total.timed_out ?? 0) + nat(row.timed_out ?? 0);
      total.finalized_after_cap = (total.finalized_after_cap ?? 0) + nat(row.finalized_after_cap ?? 0);
      total.cache ??= { active: 0, off: 0, write_skipped: 0, written: 0, partial: 0, skipped: 0, unknown: 0, reused: 0, total: 0 };
      const cache = cacheSummary(row.cache_status);
      if (cache) {
        total.cache[cache.status]++;
        total.cache.reused += cache.reused;
        total.cache.total += cache.total;
      } else total.cache.unknown++;
    }
    return total;
  }

  listRuns(input: { repo?: string; sinceDays?: number; now?: string } = {}): RunSummary[] {
    const days = input.sinceDays ?? 7;
    if (!Number.isInteger(days) || days <= 0) throw new Error(`invalid run days: ${days}`);
    const since = new Date(Date.parse(stamp(input.now ?? now())) - days * 24 * 60 * 60 * 1000).toISOString();
    const sql = `SELECT id, started_at, repo, pr, mode, profile, planned, completed, successful, failed, timed_out, finalized_after_cap, chunks_reused, cache_status, tasks_reused, tasks_total, findings_n, tokens_input, tokens_cache_read, tokens_output, cost_usd, cost_complete, stage_attempts_json, cost_components_json, status, prefix_cache_hits, prefix_cache_measured, bench_recall, bench_precision, bench_coverage, bench_golden_digest, bench_status FROM runs WHERE started_at >= ?${input.repo ? " AND repo = ?" : ""} ORDER BY started_at DESC`;
    return (
      this.db.query(sql).all(...(input.repo ? [since, normRepo(input.repo)] : [since])) as Array<
        Omit<RunSummary, "cost_complete"> & { cost_complete: number; cache_status: string | null; stage_attempts_json: string | null; cost_components_json: string | null }
      >
    ).map((run) => ({
      ...run,
      status: run.status ?? "completed",
      cost_complete: run.cost_complete !== 0,
      cache: cacheSummary(run.cache_status),
      ...parseCostComponents(run.cost_components_json),
          ...parseStageCosts(run.stage_attempts_json),
    }));
  }

  findRunsByPrefix(prefix: string, repo?: string): RunSummary[] {
    const escaped = prefix.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
    const sql = `SELECT id, started_at, repo, pr, mode, profile, planned, completed, successful, failed, timed_out, finalized_after_cap, chunks_reused, cache_status, tasks_reused, tasks_total, findings_n, tokens_input, tokens_cache_read, tokens_output, cost_usd, cost_complete, stage_attempts_json, cost_components_json, status, prefix_cache_hits, prefix_cache_measured, bench_recall, bench_precision, bench_coverage, bench_golden_digest, bench_status FROM runs WHERE id LIKE ? ESCAPE '\\'${repo ? " AND repo = ?" : ""} ORDER BY started_at DESC LIMIT 2`;
    return (
      this.db.query(sql).all(...(repo ? [`${escaped}%`, normRepo(repo)] : [`${escaped}%`])) as Array<
        Omit<RunSummary, "cost_complete"> & { cost_complete: number; cache_status: string | null; stage_attempts_json: string | null; cost_components_json: string | null }
      >
    ).map((run) => ({
      ...run,
      status: run.status ?? "completed",
      cost_complete: run.cost_complete !== 0,
      cache: cacheSummary(run.cache_status),
      ...parseCostComponents(run.cost_components_json),
          ...parseStageCosts(run.stage_attempts_json),
    }));
  }

  dailyRunCost(input: { repo: string; now?: string }): number {
    return this.dailyRunCostAccounting(input).cost_usd;
  }

  /** Known daily lower bound; any unavailable/incomplete run makes the snapshot incomplete. */
  dailyRunCostAccounting(input: { repo: string; now?: string; excludeRunId?: string }): { cost_usd: number; cost_complete: boolean } {
    const start = `${stamp(input.now ?? now()).slice(0, 10)}T00:00:00.000Z`;
    // Run status, zero tokens and empty instances cannot prove that no inference occurred.
    // Commands have an amount-only contract: include recorded spend, not pending receipts.
    const rows = this.db.query(
      "SELECT cost_usd, cost_complete, cost_components_json FROM runs WHERE repo = ? AND started_at >= ? AND (? IS NULL OR id != ? OR cost_usd IS NOT NULL)",
    ).all(normRepo(input.repo), start, input.excludeRunId ?? null, input.excludeRunId ?? null) as Array<{ cost_usd: number | null; cost_complete: number; cost_components_json: string | null }>;
    const total = { cost_usd: 0, cost_complete: true };
    for (const row of rows) {
      const components = parseCostComponents(row.cost_components_json);
      const complete = row.cost_usd !== null && row.cost_complete === 1;
      const spend = realSpendCost({
        cost_usd: row.cost_usd ?? 0,
        cost_complete: complete,
        ...components,
      });
      // Older rows can have complete component flags despite aggregate uncertainty.
      // Only uncertainty explicitly attributed to subscription accounting is excludable.
      if (!complete && (components.cost_components?.api || components.cost_components?.unknown) &&
        components.cost_components?.subscription?.cost_complete !== false)
        spend.cost_complete = false;
      total.cost_usd += spend.cost_usd;
      total.cost_complete &&= spend.cost_complete;
    }
    const commands = this.db.query(
      "SELECT COALESCE(SUM(cost_usd), 0) AS cost_usd FROM pr_commands WHERE repo = ? AND cost_at >= ?",
    ).get(normRepo(input.repo), start) as { cost_usd: number };
    total.cost_usd += commands.cost_usd;
    return total;
  }

  medianTaskCost(input: { reviewer: keyof ModelStats; model: string; prices: Prices; repo?: string }):
    | number
    | null {
    const sql = `SELECT json_each.value AS instance FROM runs, json_each(runs.instance_stats_json) WHERE status = 'completed' AND json_extract(json_each.value, '$.reviewer') = ? AND json_extract(json_each.value, '$.model') = ?${input.repo ? " AND repo = ?" : ""} ORDER BY finished_at DESC LIMIT 20`;
    const rows = this.db
      .query(sql)
      .all(
        ...(input.repo ? [input.reviewer, input.model, normRepo(input.repo)] : [input.reviewer, input.model]),
      ) as { instance: string }[];
    const values = rows
      .flatMap((row) => instanceStats(`[${row.instance}]`))
      .flatMap((instance) => {
        if (!instance.usage) return [];
        if (instance.usage_complete !== true) {
          // Codex cannot measure cache writes. Preserve that incompleteness, but
          // use its priced measured lower bound to protect subscription quota.
          const cost = aggregateInstanceCosts([instance], {}, input.prices);
          return cost.cost_components?.subscription && cost.cost_usd > 0 && !cost.unpriced_models.length
            ? [cost.cost_usd]
            : [];
        }
        const cost = calculateCost(instance.model ?? input.model, instance.usage, input.prices);
        return cost.priced ? [cost.cost_usd] : [];
      })
      .sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)] ?? null;
  }

  estimatedReviewCost(input: {
    reviewers: Array<{ reviewer: keyof ModelStats; model: string; instances: number }>;
    prices: Prices;
    repo?: string;
  }): number | null {
    let total = 0;
    for (const reviewer of input.reviewers) {
      const median = this.medianTaskCost({
        reviewer: reviewer.reviewer,
        model: reviewer.model,
        prices: input.prices,
        ...(input.repo ? { repo: input.repo } : {}),
      });
      if (median === null) return null;
      total += median * reviewer.instances;
    }
    return total;
  }
  estimatedAskCost(input: { repo: string; model: string }): number | null {
    const rows = this.db
      .query(
        "SELECT cost_usd FROM runs WHERE repo = ? AND mode = 'ask' AND status = 'completed' AND cost_complete = 1 AND json_extract(model_stats_json, '$.ask') = ? AND cost_usd IS NOT NULL ORDER BY cost_usd",
      )
      .all(normRepo(input.repo), input.model) as { cost_usd: number }[];
    return rows[Math.floor(rows.length / 2)]?.cost_usd ?? null;
  }

  inFlightRuns(input: { now?: string } = {}): InFlightRun[] {
    const nowMs = Date.parse(stamp(input.now ?? now()));
    const meanTaskMs = this.meanTaskMs();
    const rows = this.db
      .query(
        "SELECT id, repo, pr, mode, started_at, updated_at, planned, completed, pid FROM runs WHERE status = 'running' ORDER BY started_at, id",
      )
      .all() as Omit<InFlightRun, "age_ms" | "updated_age_ms" | "mean_task_ms" | "stalled">[];
    return rows.map((row) => {
      const updatedAge = Math.max(0, nowMs - Date.parse(row.updated_at));
      return {
        ...row,
        age_ms: Math.max(0, nowMs - Date.parse(row.started_at)),
        updated_age_ms: updatedAge,
        mean_task_ms: meanTaskMs,
        stalled: meanTaskMs != null && updatedAge > 3 * meanTaskMs,
      };
    });
  }

  private meanTaskMs(): number | null {
    const rows = this.db
      .query(
        "SELECT started_at, finished_at, planned FROM runs WHERE finished_at IS NOT NULL AND planned > 0",
      )
      .all() as { started_at: string; finished_at: string; planned: number }[];
    const durations = rows
      .map((row) => (Date.parse(row.finished_at) - Date.parse(row.started_at)) / row.planned)
      .filter((value) => Number.isFinite(value) && value > 0);
    if (durations.length === 0) return null;
    return durations.reduce((sum, value) => sum + value, 0) / durations.length;
  }

  private hasColumn(table: string, column: string): boolean {
    const rows = this.db.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    return rows.some((row) => row.name === column);
  }

  private hasTable(table: string): boolean {
    return (
      this.db.query("SELECT name FROM sqlite_master WHERE type = ? AND name = ?").all("table", table).length >
      0
    );
  }

  getPrState(repo: string, number: number): PrState | null {
    const row = this.db
      .query("SELECT * FROM prs WHERE repo = ? AND number = ?")
      .get(normRepo(repo), pr(number)) as
      | (Omit<PrState, "static_pending"> & { static_pending: number })
      | null;
    return row ? prState(row) : null;
  }

  getPendingStaticPrs(repo: string): PrState[] {
    return (
      this.db.query("SELECT * FROM prs WHERE repo = ? AND static_pending = 1").all(normRepo(repo)) as (Omit<
        PrState,
        "static_pending"
      > & { static_pending: number })[]
    ).map(prState);
  }

  updateStaticSummary(input: {
    repo: string;
    number: number;
    summary_markdown: string;
    clearPending: boolean;
  }): void {
    this.db.run(
      "UPDATE prs SET summary_markdown = ?, static_pending = ?, updated_at = ? WHERE repo = ? AND number = ?",
      [input.summary_markdown, input.clearPending ? 0 : 1, now(), normRepo(input.repo), pr(input.number)],
    );
  }

  claimReviewAttempt(input: { repo: string; number: number; head_sha: string; exclusive: boolean }): boolean {
    const repo = normRepo(input.repo);
    const number = pr(input.number);
    const head = sha(input.head_sha).toLowerCase();
    return this.db.transaction(() => {
      this.upsertPr(repo, number, null, null);
      return this.db.query(
        "UPDATE prs SET last_attempted_sha = ? WHERE repo = ? AND number = ? AND (? = 0 OR last_attempted_sha IS NULL OR lower(last_attempted_sha) != ?)",
      ).run(head, repo, number, input.exclusive ? 1 : 0, head).changes === 1;
    }).immediate();
  }

  releaseReviewAttempt(input: { repo: string; number: number; head_sha: string }): void {
    this.db.run(
      "UPDATE prs SET last_attempted_sha = NULL WHERE repo = ? AND number = ? AND lower(last_attempted_sha) = ?",
      [normRepo(input.repo), pr(input.number), sha(input.head_sha).toLowerCase()],
    );
  }

  markPolled(input: { repo: string; number: number; head_sha: string; nothingReviewed?: boolean }): void {
    this.upsertPr(
      normRepo(input.repo),
      pr(input.number),
      null,
      null,
      undefined,
      undefined,
      sha(input.head_sha),
    );
    this.db.run(
      "UPDATE prs SET last_polled_nothing_reviewed_sha = ? WHERE repo = ? AND number = ?",
      [input.nothingReviewed ? sha(input.head_sha) : null, normRepo(input.repo), pr(input.number)],
    );
  }

  upsertPrSummary(input: { repo: string; number: number; summary_comment_id: string }): void {
    this.upsertPr(
      normRepo(input.repo),
      pr(input.number),
      null,
      providerId(input.summary_comment_id, "summary_comment_id"),
    );
  }

  /** Establishes first-enable composite cursor and fixed comment-ID boundary. */
  initializeCommandCutoff(input: {
    repo: string;
    number: number;
    since: string;
    since_id: string;
    after_id: string;
  }): void {
    const since = commandTime(input.since);
    const sinceId = commandId(input.since_id);
    const afterId = commandId(input.after_id);
    const repo = normRepo(input.repo);
    const number = pr(input.number);
    this.db.run(
      "INSERT INTO prs(repo, number, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo, number) DO NOTHING",
      [repo, number, now()],
    );
    this.db.run(
      "UPDATE prs SET commands_since = COALESCE(commands_since, ?), commands_since_id = COALESCE(commands_since_id, ?), commands_after_id = COALESCE(commands_after_id, ?), updated_at = ? WHERE repo = ? AND number = ?",
      [since, sinceId, afterId, now(), repo, number],
    );
  }
  advanceCommandCursor(input: {
    repo: string;
    number: number;
    since: string;
    since_id: string;
    expected?: { since: string; since_id: string };
  }): boolean {
    const since = commandTime(input.since);
    const sinceId = commandId(input.since_id);
    const idLength = sinceId.length;
    const expected = input.expected;
    const changed = this.db.run(
      "UPDATE prs SET commands_since = ?, commands_since_id = ?, updated_at = ? WHERE repo = ? AND number = ? AND (commands_since IS NULL OR commands_since < ? OR (commands_since = ? AND (commands_since_id IS NULL OR length(commands_since_id) < ? OR (length(commands_since_id) = ? AND commands_since_id < ?))))" +
        (expected ? " AND commands_since = ? AND commands_since_id = ?" : ""),
      [
        since,
        sinceId,
        now(),
        normRepo(input.repo),
        pr(input.number),
        since,
        since,
        idLength,
        idLength,
        sinceId,
        ...(expected ? [commandTime(expected.since), commandId(expected.since_id)] : []),
      ],
    );
    return changed.changes === 1;
  }
  acquirePrReviewLease(input: { repo: string; pr: number; owner: string; staleBefore: string }): boolean {
    const repo = normRepo(input.repo);
    const number = pr(input.pr);
    const staleBefore = commandTime(input.staleBefore);
    if (!input.owner) throw new Error("invalid review lease owner");
    const claimedAt = now();
    const claimed = this.db.run(
      "INSERT INTO pr_review_leases(repo, pr, owner, claimed_at, renewed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo, pr) DO UPDATE SET owner = excluded.owner, claimed_at = excluded.claimed_at, renewed_at = excluded.renewed_at WHERE pr_review_leases.renewed_at < ?",
      [repo, number, input.owner, claimedAt, claimedAt, staleBefore],
    );
    return claimed.changes === 1;
  }
  renewPrReviewLease(input: { repo: string; pr: number; owner: string }): boolean {
    return (
      this.db.run("UPDATE pr_review_leases SET renewed_at = ? WHERE repo = ? AND pr = ? AND owner = ?", [
        now(),
        normRepo(input.repo),
        pr(input.pr),
        input.owner,
      ]).changes === 1
    );
  }
  releasePrReviewLease(input: { repo: string; pr: number; owner: string }): boolean {
    return (
      this.db.run("DELETE FROM pr_review_leases WHERE repo = ? AND pr = ? AND owner = ?", [
        normRepo(input.repo),
        pr(input.pr),
        input.owner,
      ]).changes === 1
    );
  }
  claimPrCommand(input: {
    question?: string | null;
    question_error?: QuestionError | null;
    repo: string;
    pr: number;
    comment_id: string;
    command: string;
    actor: string;
    target_head: string;
    body_digest: string;
    created_at: string;
    claim_token: string;
  }): boolean {
    return this.insertPrCommand(input, "poll");
  }

  private insertPrCommand(input: Parameters<StateDb["claimPrCommand"]>[0], lane: "poll" | "webhook"): boolean {
    if (
      !COMMANDS.some((command) => command === input.command) ||
      !HEX40.test(input.target_head) ||
      !CHUNK_KEY.test(input.body_digest) ||
      !Number.isFinite(Date.parse(input.created_at)) ||
      !input.claim_token
    )
      throw new Error("invalid command receipt");
    const question = input.question ?? null;
    const questionError = input.question_error ?? null;
    const validText = typeof question === "string" && question === question.trim() && question.length > 0 &&
      [...question].length <= COMMAND_QUESTION_MAX && new TextEncoder().encode(question).length <= COMMAND_QUESTION_BYTE_LIMIT;
    const validError = questionError === "empty" || questionError === "too-long";
    if (input.command === "question"
      ? !((validText && questionError === null) || (question === null && (validError || questionError === null)))
      : question !== null || questionError !== null)
      throw new Error("invalid command question");
    const repo = normRepo(input.repo);
    const number = pr(input.pr);
    const id = providerId(input.comment_id, "comment_id");
    return this.db.transaction(() => {
    const claimedAt = now();
    if (lane === "poll" && !pollClaimAllowed(this.pollCommandWebhook(input, claimedAt), claimedAt)) return false;
    this.db.run(
      "INSERT INTO prs(repo, number, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo, number) DO NOTHING",
      [repo, number, claimedAt],
    );
    const blocker = isSpendCandidate(input.command) ? this.commandSpendBlocker(input) : null;
    const claimed = this.db.run(
      "INSERT INTO pr_commands(repo, pr, comment_id, command, actor, target_head, body_digest, created_at, updated_at, status, claim_token, claimed_at, spend_blocked_by, execution_lane, question, question_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'claimed', ?, ?, ?, ?, ?, ?) ON CONFLICT(repo, pr, comment_id) DO NOTHING",
      [
        repo,
        number,
        id,
        input.command,
        providerId(input.actor, "actor"),
        input.target_head.toLowerCase(),
        input.body_digest,
        commandTime(input.created_at),
        claimedAt,
        input.claim_token,
        claimedAt,
        blocker,
        lane,
        question,
        questionError,
      ],
    );
    return claimed.changes === 1;
    }).immediate();
  }
  /** Token-fenced release checks dispatch on C and every participating W, never finished history. */
  releaseUndispatchedPrCommand(input: PrCommandKey & { claim_token: string }): boolean {
    return this.db.transaction(() => {
      const receipt = this.getPrCommand(input);
      if (this.commandWebhooks(input).some((w) => participatingWebhook(w, receipt)?.dispatched_at)) return false;
      return this.db.run(
        "DELETE FROM pr_commands WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND claim_token = ? AND dispatched_at IS NULL",
        [normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.claim_token],
      ).changes === 1;
    }).immediate();
  }

  /** Release only a model-free admission deferral owned by this claimant. */
  deferPrCommand(input: { repo: string; pr: number; comment_id: string; claim_token: string }): boolean {
    return this.db.run(
      "DELETE FROM pr_commands WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND claim_token = ? AND command IN ('review', 'ultrareview')",
      [normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.claim_token],
    ).changes === 1;
  }
  renewPrCommand(input: {
    repo: string;
    pr: number;
    comment_id: string;
    claim_token: string;
    /** Execution effects also fence the live PR owner in this receipt CAS. */
    review_owner?: string;
  }): boolean {
    return this.db.transaction(() => {
    // Continuations and retirement serialize even after W delegates to poll.
    const receipt = this.getPrCommand(input);
    if (!commandExecutionAllowed(receipt, this.getCommandWebhook(input))) return false;
    const renewed = this.db.run(
      "UPDATE pr_commands SET claimed_at = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND claim_token = ?" +
        (input.review_owner === undefined ? "" : " AND EXISTS (SELECT 1 FROM pr_review_leases l WHERE l.repo = pr_commands.repo AND l.pr = pr_commands.pr AND l.owner = ?)"),
      [
        now(),
        now(),
        normRepo(input.repo),
        pr(input.pr),
        providerId(input.comment_id, "comment_id"),
        input.claim_token,
        ...(input.review_owner === undefined ? [] : [input.review_owner]),
      ],
    );
    return renewed.changes === 1;
    }).immediate();
  }
  recordPrCommandFixPublication(input: {
    repo: string;
    pr: number;
    comment_id: string;
    claim_token: string;
    fix_branch: string;
    fix_commit: string;
  }): boolean {
    const repo = normRepo(input.repo);
    const number = pr(input.pr);
    const commentId = providerId(input.comment_id, "comment_id");
    const branch = providerId(input.fix_branch, "fix_branch");
    if (!HEX40.test(input.fix_commit)) throw new Error("invalid fix_commit");
    const recorded = this.db.run(
      "UPDATE pr_commands SET fix_branch = ?, fix_commit = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND command = 'fix' AND status = 'claimed' AND claim_token = ? AND fix_branch IS NULL AND fix_commit IS NULL",
      [branch, input.fix_commit.toLowerCase(), now(), repo, number, commentId, input.claim_token],
    );
    if (recorded.changes === 1) return true;
    const receipt = this.db
      .query(
        "SELECT fix_branch, fix_commit FROM pr_commands WHERE repo = ? AND pr = ? AND comment_id = ? AND command = 'fix' AND status = 'claimed' AND claim_token = ?",
      )
      .get(repo, number, commentId, input.claim_token) as {
      fix_branch: string | null;
      fix_commit: string | null;
    } | null;
    return receipt?.fix_branch === branch && receipt.fix_commit === input.fix_commit.toLowerCase();
  }
  recordPrCommandCost(input: { repo: string; pr: number; comment_id: string; cost_usd: number }): boolean {
    if (!Number.isFinite(input.cost_usd) || input.cost_usd < 0) throw new Error("invalid command cost");
    const recordedAt = now();
    const recorded = this.db.run(
      "UPDATE pr_commands SET cost_usd = ?, cost_at = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND command = 'fix' AND cost_usd IS NULL",
      [
        input.cost_usd,
        recordedAt,
        recordedAt,
        normRepo(input.repo),
        pr(input.pr),
        providerId(input.comment_id, "comment_id"),
      ],
    );
    return recorded.changes === 1;
  }
  getPrCommandFixPublication(input: {
    repo: string;
    pr: number;
    comment_id: string;
    claim_token: string;
  }): { branch: string; commit: string } | null {
    const receipt = this.db
      .query(
        "SELECT fix_branch, fix_commit FROM pr_commands WHERE repo = ? AND pr = ? AND comment_id = ? AND command = 'fix' AND status = 'claimed' AND claim_token = ?",
      )
      .get(normRepo(input.repo), pr(input.pr), commandId(input.comment_id), input.claim_token) as {
      fix_branch: string | null;
      fix_commit: string | null;
    } | null;
    if (!receipt || (receipt.fix_branch === null && receipt.fix_commit === null)) return null;
    if (
      typeof receipt.fix_branch !== "string" ||
      typeof receipt.fix_commit !== "string" ||
      !HEX40.test(receipt.fix_commit)
    )
      throw new Error("invalid fix publication receipt");
    return { branch: providerId(receipt.fix_branch, "fix_branch"), commit: receipt.fix_commit };
  }
  /** F: only the stored immutable publication may be retried, under the effect owner. */
  preparePrCommandFixRecovery(input: PrCommandKey & {
    owner: string; claim_token: string; branch: string; commit: string; at: string; staleBefore: string;
  }): boolean {
    return this.db.transaction(() => {
      const receipt = this.getPrCommand(input);
      if (receipt?.status !== "claimed" || receipt.claim_token !== input.claim_token ||
          (receipt.claimed_at && receipt.claimed_at >= input.staleBefore)) return false;
      const publication = this.getPrCommandFixPublication(input);
      const prior = this.getCommandEffect({ ...input, effect: "fix-ref" });
      const webhook = participatingWebhook(this.getCommandWebhook(input), receipt);
      // Publication/token/owner conflicts are rejected, never permission to fail a successor.
      if (publication?.branch !== input.branch || publication?.commit !== input.commit ||
          !this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(normRepo(input.repo), pr(input.pr), input.comment_id, input.owner)) return false;
      const policy = fixRecoveryPolicy({
        phase: compositePhase(webhook, receipt),
        fixPublication: true,
        due: prior?.next_at ?? null, stuck: !!prior?.stuck_at,
      }, input.at);
      if (policy === "fail") {
        if (!this.finishPrCommand({ ...input, recovery_owner: input.owner, status: "failed",
          reply: "Fix publication recovery is unavailable in this lifecycle phase; inspect the recorded branch/commit and retry with a new command." })) throw new Error("Fix recovery failure settlement rejected");
        return false;
      }
      if (policy === "wait") return false;
      return this.prepareCommandEffect({ ...input, effect: "fix-ref" });
    }).immediate();
  }
  finishPrCommand(input: {
    repo: string;
    pr: number;
    comment_id: string;
    status: "completed" | "refused" | "failed";
    claim_token: string | null;
    run_id?: string;
    result?: string;
    reply?: string;
    reply_kind?: "text" | "review";
    recovery_owner?: string;
    at?: string;
  }): boolean {
    if (input.result && Buffer.byteLength(input.result) > 60_000) throw new Error("command result too large");
    if (input.reply && Buffer.byteLength(input.reply) > 60_000) throw new Error("command reply too large");
    return this.db.transaction(() => {
    if (input.recovery_owner && !this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(normRepo(input.repo), pr(input.pr), input.comment_id, input.recovery_owner)) return false;
    const at = commandTime(input.at ?? now());
    const started = receiptDeliveryStart(this.getPrCommand(input)?.delivery_started_at ?? null, at);
    const finished = this.db.run(
      "UPDATE pr_commands SET status = ?, run_id = COALESCE(?, run_id), result = COALESCE(?, result), reply = COALESCE(?, reply), reply_kind = COALESCE(?, reply_kind), delivery_started_at = ?, claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND status = 'claimed' AND (claim_token = ? OR (claim_token IS NULL AND ? IS NULL))",
      [
        input.status,
        input.run_id ? providerId(input.run_id, "run_id") : null,
        input.result ?? null,
        input.reply ?? null,
        input.reply_kind ?? (input.reply !== undefined ? "text" : null),
        started,
        at,
        normRepo(input.repo),
        pr(input.pr),
        providerId(input.comment_id, "comment_id"),
        input.claim_token,
        input.claim_token,
      ],
    );
    return finished.changes === 1;
    }).immediate();
  }
  acquireCommandEffects(input: PrCommandKey & { owner: string; at: string }): boolean {
    return this.db.run(`INSERT INTO command_effect_leases(repo,pr,comment_id,owner,renewed_at) VALUES (?,?,?,?,?)
      ON CONFLICT(repo,pr,comment_id) DO UPDATE SET owner = excluded.owner, renewed_at = excluded.renewed_at
      WHERE command_effect_leases.owner = excluded.owner OR julianday(command_effect_leases.renewed_at) < julianday(excluded.renewed_at) - 10.0/1440`,
      [normRepo(input.repo), pr(input.pr), input.comment_id, input.owner, commandTime(input.at)]).changes === 1;
  }
  /** Renewal never acquires an absent lease: a displaced callback cannot resurrect. */
  renewCommandEffects(input: PrCommandKey & { owner: string; at: string }): boolean {
    return this.db.run("UPDATE command_effect_leases SET renewed_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?", [commandTime(input.at), normRepo(input.repo), pr(input.pr), input.comment_id, input.owner]).changes === 1;
  }
  releaseCommandEffects(input: PrCommandKey & { owner: string }): void {
    this.db.run("DELETE FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?", [normRepo(input.repo), pr(input.pr), input.comment_id, input.owner]);
  }
  getCommandEffect(input: PrCommandKey & { effect: string }): { started_at: string; attempted_at: string | null; attempts: number; next_at: string | null; stuck_at: string | null; error: string | null } | null {
    return this.db.query("SELECT * FROM command_effects WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = ?").get(normRepo(input.repo), pr(input.pr), input.comment_id, input.effect) as ReturnType<StateDb["getCommandEffect"]>;
  }
  prepareCommandEffect(input: PrCommandKey & { effect: string; owner: string; at: string }): boolean {
    return this.db.transaction(() => {
      const key = [normRepo(input.repo), pr(input.pr), input.comment_id];
      if (!this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(...key, input.owner)) return false;
      const prior = this.getCommandEffect(input);
      if (prior?.stuck_at || (prior?.next_at && prior.next_at > input.at)) return false;
      const receipt = this.getPrCommand(input);
      const webhook = participatingWebhook(this.getCommandWebhook(input), receipt);
      const eyes = this.getPrCommandReaction({ ...input, content: "eyes" });
      const started = prior?.started_at ?? ((input.effect === "review-success-delete" || (input.effect === "eyes-delete" && successfulReview(receipt))) && receipt?.acked_at ? (this.getCommandEffect({ ...input, effect: "review-success-delete" })?.started_at ?? input.at) : input.effect === "fix-ref" ? input.at : input.effect === "eyes-add" ? eyes?.intent_at
        : receipt?.delivery_started_at ?? (webhook && isSilentRetirement(webhook.status) ? webhook.updated_at : null)) ?? input.at;
      const intent = effectRetryIntent({ attempts: prior?.attempts ?? 0, started_at: started }, input.at);
      const expired = !!intent.stuck_at;
      const attempts = intent.attempts;
      const due = intent.next_at;
      this.db.run(`INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,attempts,next_at,stuck_at,error) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(repo,pr,comment_id,effect) DO UPDATE SET attempts = excluded.attempts, next_at = excluded.next_at, stuck_at = excluded.stuck_at, error = excluded.error`,
        [...key, input.effect, started, attempts, due, expired ? input.at : null, expired ? "Effect unresolved after 24h; check App access and repair/retry delivery" : prior?.error ?? null]);
      if (expired) this.surfaceCommandEffect({ ...input, error: "Effect unresolved after 24h; check App access and repair/retry delivery", stuck: true });
      return !expired;
    }).immediate();
  }
  /** Convert this callback's prepared retry into a write intent at send time.
   * Later writes in one reconciliation batch each advance D under the same owner/generation. */
  refreshCommandEffect(input: PrCommandKey & { effect: string; owner: string; at: string; attempts: number; advance?: boolean }): boolean {
    return this.db.transaction(() => {
      const key = [normRepo(input.repo), pr(input.pr), input.comment_id];
      if (!this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(...key, input.owner)) return false;
      const prior = this.getCommandEffect(input);
      if (!prior || prior.stuck_at || prior.attempts !== input.attempts) return false;
      const intent = effectRetryIntent({ ...prior, attempts: prior.attempts - (input.advance ? 0 : 1) }, input.at);
      const changed = this.db.run("UPDATE command_effects SET attempts = ?, next_at = ?, stuck_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = ? AND attempts = ?", [intent.attempts, intent.next_at, intent.stuck_at, ...key, input.effect, input.attempts]).changes === 1;
      if (intent.stuck_at) this.surfaceCommandEffect({ ...input, error: "Effect unresolved after 24h; check App access and repair/retry delivery", stuck: true });
      return changed && !intent.stuck_at;
    }).immediate();
  }
  /** Transport-only CAS: no await separates this transaction from spawn. */
  prepareEffectDispatch(input: PrCommandKey & { kind: DeliveryEffect; identity: EffectDispatchIdentity; owner: string; at: string; owns: () => boolean }): boolean {
    return this.db.transaction(() => {
      if (!input.owns()) return false;
      const at = commandTime(input.at);
      const key = [normRepo(input.repo), pr(input.pr), input.comment_id];
      const c = this.getPrCommand(input);
      const reply = input.kind === "reply";
      if (reply ? c?.delivery_owner !== input.owner : !this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(...key, input.owner)) return false;
      const effectKey = { ...input, effect: input.kind };
      const e = this.getCommandEffect(effectKey);
      const prior = reply && c ? { attempts: c.delivery_attempts, started_at: c.delivery_started_at ?? c.updated_at } : e;
      if (!prior || prior.attempts !== input.identity.attempts) return false;
      const w = participatingWebhook(this.getCommandWebhook(input), c);
      const reactionKey = { repo: input.repo, pr: input.pr, comment_id: input.comment_id };
      const r = this.getPrCommandReaction({ ...reactionKey, content: "eyes" });
      const ack = c && this.getPrCommandReaction({ ...reactionKey, content: c.status === "completed" ? "+1" : "confused" });
      const attempt = input.identity.eyesAttempt;
      const ownAttempt = attempt && this.db.query("SELECT 1 FROM command_eyes_attempts WHERE id = ? AND repo = ? AND pr = ? AND comment_id = ? AND settled_at IS NULL").get(attempt, ...key);
      const unresolved = !!this.db.query("SELECT 1 FROM command_eyes_attempts WHERE repo = ? AND pr = ? AND comment_id = ? AND settled_at IS NULL AND id IS NOT ?").get(...key, attempt ?? null);
      const publication = input.kind === "fix-ref" && c?.claim_token
        ? this.getPrCommandFixPublication({ ...input, claim_token: c.claim_token }) : null;
      const fixValid = input.kind !== "fix-ref" || (c?.status === "claimed" && c.claim_token === input.identity.claim_token &&
        (!c.claimed_at || c.claimed_at < (input.identity.staleBefore ?? "")) && publication && publication.branch === input.identity.branch && publication.commit === input.identity.commit);
      const deleting = input.kind === "eyes-delete" || input.kind === "review-success-delete";
      const deletingReaction = input.kind === "review-success-delete" ? ack : r;
      const deletionValid = !deleting || (!!input.identity.reaction_id && deletingReaction?.reaction_id === input.identity.reaction_id);
      const intent = prepareEffectDispatch(input.kind, {
        phase: compositePhase(w, c), observed: w?.status === "observed",
        trustedIntent: !!r, replyConfirmed: !!c?.reply_posted_at, ackAdded: !!ack?.added_at, successfulReview: successfulReview(c),
        stuck: (w?.retirement_reason !== "unconfigured" && c?.retirement_reason !== "unconfigured" && !!c?.stuck_at) || !!e?.stuck_at || !fixValid || !deletionValid ||
          ((reply || input.kind === "ack-add") && (!c || !isTerminalReceipt(c.status) || !!c.claim_token || (reply && !c.reply))) || (deleting && !!c && (!isTerminalReceipt(c.status) || !!c.claim_token)) || (input.kind === "eyes-add" && !ownAttempt),
        acknowledged: w?.retirement_reason !== "unconfigured" && c?.retirement_reason !== "unconfigured" && !!c?.acked_at && !(successfulReview(c) && deleting), unresolved,
        completed: input.kind === "eyes-add" ? !!r?.added_at || !!r?.removed_at
          : deleting ? !!deletingReaction?.removed_at : input.kind === "ack-add" ? !!ack?.added_at : !!c?.reply_posted_at,
        fixPublication: !!publication,
      }, prior, input.identity, at);
      if (!intent.allowed) {
        // This exact, definitely unsent eyes intent cannot remain ambiguous and
        // block silent cleanup. Other/prior remote attempts remain untouched.
        if (ownAttempt) this.settleEyesAttempt({ id: attempt as string, at, outcome: "no-write" });
        if (reply) {
          this.db.run("UPDATE pr_commands SET delivery_attempts = delivery_attempts - 1, reply_attempted_at = ?, next_delivery_at = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ? AND delivery_attempts = ?", [input.identity.previousReplyAttempt ?? null, ...key, input.owner, prior.attempts]);
        } else {
          this.db.run("UPDATE command_effects SET attempts = attempts - 1, next_at = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = ? AND attempts = ?", [...key, input.kind, prior.attempts]);
        }
        if (intent.stuck_at) {
          if (reply) this.recordPrCommandDeliveryError({ ...input, stuck: true, error: "Delivery window expired before dispatch; repair access and retry delivery" });
          else this.failCommandEffect({ ...effectKey, stuck: true, error: "Effect window expired before dispatch; repair access and retry delivery" });
        }
        return false;
      }
      if (reply) {
        return this.db.run("UPDATE pr_commands SET reply_attempted_at = ?, next_delivery_at = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ? AND delivery_attempts = ?", [at, intent.next_at, at, ...key, input.owner, prior.attempts]).changes === 1;
      }
      if (ownAttempt) this.db.run("UPDATE command_eyes_attempts SET attempted_at = ? WHERE id = ? AND settled_at IS NULL", [at, attempt as string]);
      return this.db.run("UPDATE command_effects SET attempted_at = ?, next_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = ? AND attempts = ?", [at, intent.next_at, ...key, input.kind, prior.attempts]).changes === 1;
    }).immediate();
  }
  /** Definitive no-dispatch evidence survives lease loss, but only for the
   * captured attempt. Never clear successor intents or their retry schedule. */
  settleEffectNotDispatched(input: PrCommandKey & { kind: DeliveryEffect; identity: EffectDispatchIdentity; owner: string; at: string }): void {
    this.db.transaction(() => {
      const key = [normRepo(input.repo), pr(input.pr), input.comment_id];
      if (input.kind === "eyes-add" && input.identity.eyesAttempt) {
        this.db.run("UPDATE command_eyes_attempts SET settled_at = ?, outcome = 'no-write' WHERE id = ? AND repo = ? AND pr = ? AND comment_id = ? AND settled_at IS NULL", [commandTime(input.at), input.identity.eyesAttempt, ...key]);
      }
      if (input.kind === "reply") {
        // Undo only this unsent POST's ambiguity, retaining an older ambiguous
        // POST and D count/due. A replacement delivery owner is untouchable.
        this.db.run("UPDATE pr_commands SET reply_attempted_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ? AND delivery_attempts = ? AND reply_posted_at IS NULL", [input.identity.previousReplyAttempt ?? null, ...key, input.owner, input.identity.attempts]);
      }
      // Ack/delete/F have no separate ambiguity marker. Their prepared count,
      // due and identity remain the retry owner's durable intent, not success.
    }).immediate();
  }
  failCommandEffect(input: PrCommandKey & { owner?: string; effect: string; error: string; at: string; stuck?: boolean }): void {
    this.db.transaction(() => {
    const changed = this.db.run("UPDATE command_effects SET error = ?, stuck_at = ?, next_at = CASE WHEN ? THEN NULL ELSE next_at END WHERE repo = ? AND pr = ? AND comment_id = ? AND effect = ? AND EXISTS (SELECT 1 FROM command_effect_leases e WHERE e.repo = command_effects.repo AND e.pr = command_effects.pr AND e.comment_id = command_effects.comment_id AND e.owner = ?)", [input.error.slice(0, 2000), input.stuck ? input.at : null, input.stuck ? 1 : 0, normRepo(input.repo), pr(input.pr), input.comment_id, input.effect, input.owner ?? null]).changes;
    if (changed !== 1) throw new Error("Effect error persistence rejected");
    this.surfaceCommandEffect(input);
    }).immediate();
  }
  private surfaceCommandEffect(input: PrCommandKey & { owner?: string; error: string; stuck?: boolean; effect?: string }): void {
    const receipt = this.getPrCommand(input);
    if (receipt && receipt.status !== "claimed" && input.stuck && input.effect !== "eyes-add") {
      const { owner, ...error } = input;
      this.recordPrCommandDeliveryError({ ...error, ...(owner ? { effect_owner: owner } : {}), stuck: true });
    }
    const w = participatingWebhook(this.getCommandWebhook(input), receipt);
    if (w)
      this.db.run("UPDATE webhook_deliveries SET last_error = ? WHERE delivery_id = ?", [input.error.slice(0, 2000), w.delivery_id]);
  }
  beginEyesAttempt(input: PrCommandKey & { owner: string; at: string; attempts?: number }): string {
    return this.db.transaction(() => {
    if (input.attempts !== undefined && !this.refreshCommandEffect({ ...input, effect: "eyes-add", attempts: input.attempts }))
      throw new Error("Eyes retry preparation rejected");
    const id = randomUUID();
    const changed = this.db.run(`INSERT INTO command_eyes_attempts(id,repo,pr,comment_id,attempted_at)
      SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?)`, [id, normRepo(input.repo), pr(input.pr), input.comment_id, input.at, normRepo(input.repo), pr(input.pr), input.comment_id, input.owner]).changes;
    if (changed !== 1) throw new Error("Eyes attempt persistence rejected");
    return id;
    }).immediate();
  }
  settleEyesAttempt(input: { id: string; at: string; outcome: string }): void {
    // A definitive transport result settles this exact attempt even after handoff;
    // it does not authorize another remote effect or complete cleanup.
    if (this.db.run("UPDATE command_eyes_attempts SET settled_at = ?, outcome = ? WHERE id = ? AND settled_at IS NULL", [input.at, input.outcome, input.id]).changes !== 1) throw new Error("Eyes attempt settlement rejected");
  }
  hasUnresolvedEyes(input: PrCommandKey): boolean {
    return !!this.db.query("SELECT 1 FROM command_eyes_attempts WHERE repo = ? AND pr = ? AND comment_id = ? AND settled_at IS NULL LIMIT 1").get(normRepo(input.repo), pr(input.pr), input.comment_id);
  }
  stickUnconfiguredEyes(input: PrCommandKey & { at: string; owner: string }): void {
    this.db.transaction(() => {
      if (!this.ownsWebhookWorker(input.owner) || (this.getCommandWebhook(input)?.retirement_reason !== "unconfigured" && this.getPrCommand(input)?.retirement_reason !== "unconfigured")) return;
      if (!this.acquireCommandEffects(input)) return;
      try {
      const error = "Repository unconfigured and App installation unavailable; restore App access and explicitly repair eyes cleanup. No new posts authorized.";
      this.db.run(`INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,attempts,next_at,stuck_at,error)
        VALUES (?,?,?,'eyes-delete',?,0,NULL,?,?) ON CONFLICT(repo,pr,comment_id,effect)
        DO UPDATE SET next_at = NULL, stuck_at = excluded.stuck_at, error = excluded.error`,
        [normRepo(input.repo), pr(input.pr), input.comment_id, input.at, input.at, error]);
      } finally { this.releaseCommandEffects(input); }
    }).immediate();
  }

  listCommandEyesWork(at: string, scope?: { repo: string; pr: number }): PrCommandKey[] {
    const dueAt = commandTime(at);
    const rows = this.db.query(`SELECT r.repo,r.pr,r.comment_id,r.added_at FROM pr_command_reactions r
      LEFT JOIN pr_commands c ON c.repo=r.repo AND c.pr=r.pr AND c.comment_id=r.comment_id
      WHERE r.content='eyes' AND r.removed_at IS NULL AND (c.comment_id IS NULL OR ${liveWorkSql("receipt", "c")} OR (c.status = 'pending' AND c.retirement_reason IS NULL AND c.stuck_at IS NULL) OR c.retirement_reason = 'unconfigured' OR EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.repo=r.repo AND w.pr=r.pr AND w.comment_id=r.comment_id AND w.retirement_reason='unconfigured'))
      ${scope ? 'AND r.repo = ? AND r.pr = ?' : ''} ORDER BY r.repo,r.pr,r.comment_id`)
      .all(...(scope ? [normRepo(scope.repo), pr(scope.pr)] : [])) as (PrCommandKey & { added_at: string | null })[];
    return rows.filter((key) => {
      const c = this.getPrCommand(key);
      const w = participatingWebhook(this.getCommandWebhook(key), c);
      const withdrawn = w?.retirement_reason === 'unconfigured' || c?.retirement_reason === 'unconfigured';
      const retired = withdrawn || (w && isSilentRetirement(w.status));
      if (c?.stuck_at && !withdrawn) return false;
      if (w?.status === 'observed' || (key.added_at && !retired)) return false;
      const effect = this.getCommandEffect({ ...key, effect: retired ? 'eyes-delete' : 'eyes-add' });
      return !effect?.stuck_at && (!effect?.next_at || effect.next_at <= dueAt);
    }).map(({ repo, pr, comment_id }) => ({ repo, pr, comment_id }));
  }
  private commandWebhooks(input: PrCommandKey): WebhookDelivery[] {
    return this.db.query<WebhookDelivery, [string, number, string]>("SELECT * FROM webhook_deliveries WHERE repo = ? AND pr = ? AND comment_id = ? ORDER BY received_at, delivery_id").all(normRepo(input.repo), pr(input.pr), input.comment_id);
  }
  /** Admission inspects every raw live owner, independently of receipt binding. */
  private pollCommandWebhook(input: PrCommandKey, at: string): WebhookDelivery | null {
    return this.selectCommandWebhook(input, "admission", at);
  }

  /** All comment-key readers share lifecycle selection; C consumers then apply participation. */
  getCommandWebhook(input: PrCommandKey): WebhookDelivery | null {
    return this.selectCommandWebhook(input, "effects");
  }

  private selectCommandWebhook(input: PrCommandKey, reader: "effects" | "admission", at?: string): WebhookDelivery | null {
    // Selection is a read, not an effect write: callers may carry unrelated lane owners.
    const eyes = this.getPrCommandReaction({ repo: input.repo, pr: input.pr, comment_id: input.comment_id, content: "eyes" });
    return selectCommandWebhook(this.commandWebhooks(input), this.getPrCommand(input),
      !!eyes && !eyes.removed_at, reader, at);
  }

  recordPrCommandReactionIntent(input: PrCommandReactionKey): void {
    this.db.transaction(() => {
    this.db.run(
      "INSERT INTO pr_command_reactions(repo, pr, comment_id, content, intent_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo, pr, comment_id, content) DO NOTHING",
      [...this.reactionKey(input), now()],
    );
    }).immediate();
  }
  recordPrCommandReactionIdentity(input: PrCommandReactionKey & { reaction_id: string }): void {
    this.db.transaction(() => {
    const reaction = this.getPrCommandReaction(input);
    assertReactionIdentityTransition({
      storedId: reaction?.reaction_id ?? null,
      deletedId: reaction?.deleted_reaction_id ?? null,
      nextId: input.reaction_id,
    });
    const changed = this.db.run(
      "UPDATE pr_command_reactions SET reaction_id = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ?",
      [providerId(input.reaction_id, "reaction_id"), ...this.reactionKey(input)],
    ).changes;
    if (changed !== 1) throw new Error("recordPrCommandReactionIdentity persistence rejected; reread ownership and retry");
    }).immediate();
  }
  recordPrCommandReactionAdded(input: PrCommandReactionKey & {
    reaction_id?: string;
    reconciliation?: ReactionListingEvidence;
  }): void {
    this.db.transaction(() => {
    if (input.reconciliation) {
      assertReactionReconciliation(input.content === "eyes" ? "eyes-add" : "ack-add", input.reconciliation);
      if (!input.reconciliation.matched || !input.reaction_id)
        throw new Error("Reaction adoption requires a trusted matching id");
    }
    const changed = this.db.run(
      "UPDATE pr_command_reactions SET reaction_id = COALESCE(?, reaction_id), added_at = COALESCE(added_at, ?), last_error = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ? AND removed_at IS NULL",
      [input.reaction_id === undefined ? null : providerId(input.reaction_id, "reaction_id"), now(), ...this.reactionKey(input)],
    ).changes;
    if (changed !== 1) throw new Error("recordPrCommandReactionAdded persistence rejected; reread ownership and retry");
    }).immediate();
  }
  /** Per-id completion is durable even while complete-listing reconciliation remains pending. */
  recordPrCommandReactionDeleted(input: PrCommandReactionKey & { reaction_id: string }): void {
    this.db.transaction(() => {
      const changed = this.db.run(
        "UPDATE pr_command_reactions SET deleted_reaction_id = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ? AND reaction_id = ? AND removed_at IS NULL",
        [providerId(input.reaction_id, "reaction_id"), ...this.reactionKey(input), input.reaction_id],
      ).changes;
      if (changed !== 1) throw new Error("Reaction deletion persistence rejected; reread identity/ownership and retry");
    }).immediate();
  }
  recordPrCommandReactionRemoved(input: PrCommandReactionKey & {
    cleanup?: { unresolvedBefore: boolean; listed: boolean; listingRequired?: boolean; deletedIds: string[]; reconciliation?: ReactionListingEvidence };
  }): void {
    this.db.transaction(() => {
    if (input.cleanup?.reconciliation)
      assertReactionReconciliation("eyes-delete", input.cleanup.reconciliation);
    if (input.owner) {
      const eyes = this.getPrCommandReaction(input);
      assertEyesCleanupSettled({
        unresolvedBefore: input.cleanup?.unresolvedBefore ?? true,
        unresolvedAfter: input.content === "eyes" ? this.hasUnresolvedEyes(input) :
          !!this.getCommandEffect({ ...input, effect: "ack-add" })?.attempted_at && !eyes?.added_at,
        listed: !!input.cleanup?.listed,
        listingRequired: !!input.cleanup?.listingRequired,
        storedIdDeleted: !!eyes?.reaction_id && !!input.cleanup?.deletedIds.includes(eyes.reaction_id),
      });
    }
    const changed = this.db.run(
      "UPDATE pr_command_reactions SET removed_at = COALESCE(removed_at, ?), last_error = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ?",
      [now(), ...this.reactionKey(input)],
    ).changes;
    if (changed !== 1) throw new Error("recordPrCommandReactionRemoved persistence rejected; reread ownership and retry");
    }).immediate();
  }
  recordPrCommandReactionError(input: PrCommandReactionKey & { error: string }): void {
    this.db.transaction(() => {
    const changed = this.db.run(
      "UPDATE pr_command_reactions SET last_error = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ?",
      [input.error.slice(0, 2_000), ...this.reactionKey(input)],
    ).changes;
    if (changed !== 1) throw new Error("recordPrCommandReactionError persistence rejected; reread ownership and retry");
    }).immediate();
  }
  getPrCommandReaction(input: PrCommandReactionKey): PrCommandReaction | null {
    return this.db.query("SELECT * FROM pr_command_reactions WHERE repo = ? AND pr = ? AND comment_id = ? AND content = ?")
      .get(...this.reactionKey(input)) as PrCommandReaction | null;
  }
  listPrCommandReactions(input: PrCommandKey): PrCommandReaction[] {
    return this.db.query("SELECT * FROM pr_command_reactions WHERE repo = ? AND pr = ? AND comment_id = ? ORDER BY content")
      .all(normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id")) as PrCommandReaction[];
  }
  private reactionKey(input: PrCommandReactionKey): [string, number, string, string] {
    if (input.owner && !this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND owner = ?").get(normRepo(input.repo), pr(input.pr), input.comment_id, input.owner)) throw new Error("Reaction persistence ownership rejected");
    if (!["eyes", "+1", "confused"].includes(input.content)) throw new Error("invalid command reaction");
    return [normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.content];
  }
  acquirePrCommandDelivery(input: PrCommandKey & { owner: string; staleBefore: string }): boolean {
    if (!Number.isFinite(Date.parse(input.staleBefore))) throw new Error("invalid delivery lease cutoff");
    return this.db.run(
      "UPDATE pr_commands SET delivery_owner = ?, delivery_claimed_at = ?, delivery_started_at = COALESCE(delivery_started_at, reply_attempted_at, updated_at) WHERE repo = ? AND pr = ? AND comment_id = ? AND status IN ('completed','refused','failed') AND retirement_reason IS NULL AND claim_token IS NULL AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR delivery_claimed_at < ?)",
      [providerId(input.owner, "delivery_owner"), now(), normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.staleBefore],
    ).changes === 1;
  }
  renewPrCommandDelivery(input: PrCommandKey & { owner: string }): boolean {
    return this.db.run(
      "UPDATE pr_commands SET delivery_claimed_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ?",
      [now(), normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner],
    ).changes === 1;
  }
  releasePrCommandDelivery(input: PrCommandKey & { owner: string }): void {
    this.db.run(
      "UPDATE pr_commands SET delivery_owner = NULL, delivery_claimed_at = NULL WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ?",
      [normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner],
    );
  }
  normalizePrCommandReply(input: PrCommandKey & { owner: string; reply: string }): boolean {
    if (Buffer.byteLength(input.reply) > 60_000) throw new Error("command reply too large");
    return this.db.run(
      "UPDATE pr_commands SET reply = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner = ? AND reply_posted_at IS NULL",
      [input.reply, normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner],
    ).changes === 1;
  }
  recordPrCommandReplyAttempt(input: PrCommandKey & { reply_kind?: "text" | "review"; owner?: string; at?: string }): void {
    this.db.transaction(() => {
      const at = commandTime(input.at ?? now());
      const receipt = this.getPrCommand(input);
      if (!receipt) throw new Error("Reply attempt receipt missing");
      // Historical review-attempt records are explicit evidence, never a text POST.
      if (input.reply_kind !== 'review') receiptTransition(receipt, "reply-attempt");
      const started = receipt.delivery_started_at ?? receipt.reply_attempted_at ?? receipt.updated_at;
      const intent = effectRetryIntent({ attempts: receipt.delivery_attempts, started_at: started }, at);
      if (intent.stuck_at) throw new Error("Reply attempt delivery window expired");
      const changed = this.db.run(
        "UPDATE pr_commands SET reply_kind = COALESCE(?, reply_kind, 'text'), reply_attempted_at = ?, delivery_started_at = COALESCE(delivery_started_at, ?), delivery_attempts = ?, next_delivery_at = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND reply_posted_at IS NULL AND status IN ('completed','refused','failed') AND claim_token IS NULL AND stuck_at IS NULL AND delivery_owner IS ? AND delivery_attempts = ? AND (next_delivery_at IS NULL OR julianday(next_delivery_at) <= julianday(?))",
        [input.reply_kind ?? null, at, started, intent.attempts, intent.next_at, at, normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner ?? null, receipt.delivery_attempts, at],
      ).changes;
      if (changed !== 1) throw new Error("recordPrCommandReplyAttempt persistence rejected; reread ownership and retry");
    }).immediate();
  }
  markPrCommandReplyPosted(input: PrCommandKey & { owner?: string; reply_kind?: "text" | "review"; reply_comment_id?: string; at?: string }): void {
    const receipt = this.getPrCommand(input);
    if (!receipt) throw new Error("Reply confirmation receipt missing");
    receiptTransition({ ...receipt, reply_kind: input.reply_kind ?? receipt.reply_kind }, "reply-confirmed");
    const at = commandTime(input.at ?? now());
    const changed = this.db.run(
      "UPDATE pr_commands SET reply_kind = COALESCE(?, reply_kind, 'text'), reply_comment_id = COALESCE(?, reply_comment_id), reply_posted_at = COALESCE(reply_posted_at, ?), next_delivery_at = NULL, delivery_error = NULL, stuck_at = NULL, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND delivery_owner IS ? AND (reply IS NOT NULL OR COALESCE(?, reply_kind) = 'review')",
      [input.reply_kind ?? null, input.reply_comment_id === undefined ? null : providerId(input.reply_comment_id, "reply_comment_id"), at, at, normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner ?? null, input.reply_kind ?? null],
    ).changes;
    if (changed !== 1) throw new Error("markPrCommandReplyPosted persistence rejected; reread ownership and retry");
  }
  recordPrCommandDeliveryError(input: PrCommandKey & { owner?: string; effect_owner?: string; error: string; next_delivery_at?: string; stuck?: boolean; reconciliation?: boolean }): void {
    if (input.next_delivery_at && !Number.isFinite(Date.parse(input.next_delivery_at))) throw new Error("invalid next delivery time");
    const changed = this.db.run(
      "UPDATE pr_commands SET delivery_error = ?, delivery_attempts = CASE WHEN ? THEN delivery_attempts + 1 WHEN reply_posted_at IS NULL THEN delivery_attempts WHEN delivery_error IS NULL THEN 1 ELSE delivery_attempts + 1 END, next_delivery_at = CASE WHEN stuck_at IS NOT NULL THEN NULL ELSE ? END, stuck_at = COALESCE(stuck_at, ?), updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND ((delivery_owner IS ? AND ? IS NULL) OR EXISTS (SELECT 1 FROM command_effect_leases e WHERE e.repo = pr_commands.repo AND e.pr = pr_commands.pr AND e.comment_id = pr_commands.comment_id AND e.owner = ?))",
      [input.error.slice(0, 2_000), input.reconciliation ? 1 : 0, input.stuck ? null : input.next_delivery_at ?? null, input.stuck ? now() : null, now(), normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner ?? null, input.effect_owner ?? null, input.effect_owner ?? null],
    ).changes;
    if (changed !== 1) throw new Error("recordPrCommandDeliveryError persistence rejected; reread ownership and retry");
  }
  retryPrCommandDelivery(input: PrCommandKey): boolean {
    const at = Date.now();
    const staleBefore = new Date(at - 10 * 60_000).toISOString();
    const updatedAt = new Date(at).toISOString();
    return this.db.transaction(() => {
      if (this.db.query("SELECT 1 FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ? AND renewed_at >= ?").get(normRepo(input.repo), pr(input.pr), input.comment_id, staleBefore)) return false;
      const changed = this.db.run(
        `UPDATE pr_commands SET delivery_owner = NULL, delivery_claimed_at = NULL, next_delivery_at = NULL, stuck_at = NULL, delivery_error = NULL, delivery_attempts = 0, delivery_started_at = ?, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND status IN ('completed','refused','failed') AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR julianday(delivery_claimed_at) < julianday(?)) AND NOT EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.repo = pr_commands.repo AND w.pr = pr_commands.pr AND w.comment_id = pr_commands.comment_id AND ${liveWorkSql("webhook", "w")} AND w.status = 'running')`,
        [updatedAt, updatedAt, normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), staleBefore],
      ).changes;
      if (changed !== 1) return false;
      // Re-arming is an ownership handoff: revoke the expired effect lease in
      // this transaction so a suspended callback cannot renew or mutate new retries.
      this.db.run("DELETE FROM command_effect_leases WHERE repo = ? AND pr = ? AND comment_id = ?", [normRepo(input.repo), pr(input.pr), input.comment_id]);
      this.db.run("UPDATE command_effects SET started_at = ?, attempts = 0, next_at = NULL, stuck_at = NULL, error = NULL WHERE repo = ? AND pr = ? AND comment_id = ?", [updatedAt, normRepo(input.repo), pr(input.pr), input.comment_id]);
      return true;
    }).immediate();
  }
  getPrCommand(input: PrCommandKey): PrCommandReceipt | null {
    return this.db.query("SELECT * FROM pr_commands WHERE repo = ? AND pr = ? AND comment_id = ?")
      .get(normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id")) as PrCommandReceipt | null;
  }
  markPrCommandAcked(input: PrCommandKey & { owner?: string }): void {
    const receipt = this.getPrCommand(input);
    if (!receipt) throw new Error("Acknowledgement receipt missing");
    const eyes = this.getPrCommandReaction({ ...input, content: 'eyes' });
    receiptTransition(receipt, "acknowledged", { successRemoved: !!this.getPrCommandReaction({ ...input, content: "+1" })?.removed_at, ackAdded: !!this.getPrCommandReaction({ ...input, content: receipt.status === 'completed' ? '+1' : 'confused' })?.added_at, eyesRemoved: !eyes || !!eyes.removed_at, unresolvedEyes: this.hasUnresolvedEyes(input) });
    const changed = this.db.run(
      `UPDATE pr_commands SET acked_at = COALESCE(acked_at, ?), next_delivery_at = NULL, delivery_error = NULL, stuck_at = NULL, updated_at = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND reply_posted_at IS NOT NULL AND status != 'claimed'
        AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo = pr_commands.repo AND r.pr = pr_commands.pr AND r.comment_id = pr_commands.comment_id AND (CASE WHEN pr_commands.status = 'completed' AND pr_commands.command IN ('review','ultrareview') THEN r.content = '+1' AND r.removed_at IS NOT NULL ELSE r.content = CASE WHEN pr_commands.status = 'completed' THEN '+1' ELSE 'confused' END AND r.added_at IS NOT NULL END))
        AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo = pr_commands.repo AND r.pr = pr_commands.pr AND r.comment_id = pr_commands.comment_id AND r.content = 'eyes' AND r.removed_at IS NULL)
        AND ((? IS NULL AND delivery_owner IS NULL) OR EXISTS (SELECT 1 FROM command_effect_leases e WHERE e.repo = pr_commands.repo AND e.pr = pr_commands.pr AND e.comment_id = pr_commands.comment_id AND e.owner = ?))` ,
      [now(), now(), normRepo(input.repo), pr(input.pr), providerId(input.comment_id, "comment_id"), input.owner ?? null, input.owner ?? null],
    ).changes;
    if (changed !== 1) throw new Error("markPrCommandAcked persistence rejected; reread ownership and retry");
  }
  listPendingPrCommands(repo: string, number: number, at?: string): unknown[] {
    // Status callers can inspect pending evidence; workers select eligible work
    // BEFORE the batch limit so old stuck/not-due receipts cannot starve it.
    return this.db.query(`SELECT * FROM pr_commands WHERE repo = ? AND pr = ?
      AND status IN ('completed', 'refused', 'failed')
      AND (acked_at IS NULL OR ((reply IS NOT NULL OR reply_kind = 'review') AND reply_posted_at IS NULL)
        OR (status = 'completed' AND command IN ('review','ultrareview') AND reply_posted_at IS NOT NULL
          AND (NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL)
            OR EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL))))
      AND (? IS NULL OR (retirement_reason IS NULL AND claim_token IS NULL AND stuck_at IS NULL
        AND (delivery_owner IS NULL OR delivery_claimed_at IS NULL OR julianday(delivery_claimed_at) < julianday(?) - 10.0/1440)
        AND ((reply_posted_at IS NULL AND (next_delivery_at IS NULL OR julianday(next_delivery_at) <= julianday(?)))
          OR (reply_posted_at IS NULL AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.added_at IS NULL AND r.removed_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo=r.repo AND e.pr=r.pr AND e.comment_id=r.comment_id AND e.effect='eyes-add' AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))
          OR (reply_posted_at IS NOT NULL AND status = 'completed' AND command IN ('review','ultrareview')
            AND acked_at IS NULL
            AND EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL)
            AND NOT EXISTS (SELECT 1 FROM command_eyes_attempts a WHERE a.repo=pr_commands.repo AND a.pr=pr_commands.pr AND a.comment_id=pr_commands.comment_id AND a.settled_at IS NULL))
          OR (reply_posted_at IS NOT NULL AND status = 'completed' AND command IN ('review','ultrareview')
            AND EXISTS (SELECT 1 FROM (SELECT '+1' AS content UNION ALL SELECT 'eyes') cleanup
              WHERE ((cleanup.content = '+1' AND NOT EXISTS (SELECT 1 FROM pr_command_reactions r
                WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='+1' AND r.removed_at IS NOT NULL))
                OR (cleanup.content = 'eyes' AND EXISTS (SELECT 1 FROM pr_command_reactions r
                  WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content='eyes' AND r.removed_at IS NULL)))
              AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo=pr_commands.repo AND e.pr=pr_commands.pr AND e.comment_id=pr_commands.comment_id
                AND e.effect = CASE cleanup.content WHEN '+1' THEN 'review-success-delete' ELSE 'eyes-delete' END
                AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))
          OR (reply_posted_at IS NOT NULL AND NOT (status = 'completed' AND command IN ('review','ultrareview')) AND NOT EXISTS (SELECT 1 FROM command_effects e WHERE e.repo=pr_commands.repo AND e.pr=pr_commands.pr AND e.comment_id=pr_commands.comment_id
            AND e.effect=CASE WHEN EXISTS (SELECT 1 FROM pr_command_reactions r WHERE r.repo=pr_commands.repo AND r.pr=pr_commands.pr AND r.comment_id=pr_commands.comment_id AND r.content=CASE WHEN status='completed' THEN '+1' ELSE 'confused' END AND r.added_at IS NOT NULL) THEN 'eyes-delete' ELSE 'ack-add' END
            AND (e.stuck_at IS NOT NULL OR julianday(e.next_at) > julianday(?)))))))
      ORDER BY created_at, comment_id LIMIT 100`)
      .all(normRepo(repo), pr(number), at ?? null, at ?? null, at ?? null, at ?? null, at ?? null, at ?? null);
  }
  listClaimedPrCommands(repo: string, number: number, staleBefore: string): unknown[] {
    if (!Number.isFinite(Date.parse(staleBefore))) throw new Error("invalid command lease cutoff");
    return this.db
      .query(
        `SELECT * FROM pr_commands WHERE repo = ? AND pr = ? AND ${liveWorkSql("receipt")} AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY created_at, comment_id`,
      )
      .all(normRepo(repo), pr(number), staleBefore);
  }
  setPrIgnored(input: { repo: string; number: number; ignored: boolean }): void {
    const repo = normRepo(input.repo);
    const number = pr(input.number);
    this.db.run(
      "INSERT INTO prs(repo, number, ignored_at, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(repo, number) DO UPDATE SET ignored_at = excluded.ignored_at, updated_at = excluded.updated_at",
      [repo, number, input.ignored ? now() : null, now()],
    );
  }

  startRun(input: {
    id: string;
    repo: string;
    pr?: number;
    mode: RunMode;
    started_at?: string;
    tokens_est?: number;
    cached_input_tokens?: number;
    tokens_input?: number;
    tokens_cache_read?: number;
    tokens_cache_write?: number;
    tokens_output?: number;
    tokens_reasoning?: number;
    prefix_cache_hits?: number;
    prefix_cache_measured?: number;
    cost_usd?: number;
    cost_complete?: boolean;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
    findings_n?: number;
    profile?: string;
    chunks?: number;
    chunks_reused?: number;
    cache?: CacheSummary;
    tasks_reused?: number;
    tasks_total?: number;
    samples?: number;
    instances?: ReviewerInstanceStats[];
    skipped?: ReviewerSkippedStats;
    planned?: number;
    completed?: number;
    successful?: number;
    failed?: number;
    pid?: number;
    models?: ModelStats;
    verifier_reused?: number;
    fix_checks?: number;
  }): void {
    taskCounts(input);
    cacheFields(input);
    if (!MODES.has(input.mode)) throw new Error(`invalid mode: ${input.mode}`);
    const started = stamp(input.started_at ?? now());
    this.db.run(
      "INSERT INTO runs(id, repo, pr, mode, started_at, finished_at, tokens_est, cached_input_tokens, tokens_input, tokens_cache_read, tokens_cache_write, tokens_output, tokens_reasoning, cost_usd, cost_complete, stage_attempts_json, cost_components_json, findings_n, profile, chunks, chunks_reused, cache_status, tasks_reused, tasks_total, samples, instance_stats_json, skipped_json, planned, completed, successful, failed, updated_at, pid, status, model_stats_json, verifier_reused, fix_checks, prefix_cache_hits, prefix_cache_measured) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)",
      [
        providerId(input.id, "run id"),
        normRepo(input.repo),
        input.pr == null ? null : pr(input.pr),
        input.mode,
        started,
        nat(input.tokens_est ?? 0),
        nat(input.cached_input_tokens ?? 0),
        nat(input.tokens_input ?? 0),
        nat(input.tokens_cache_read ?? 0),
        nat(input.tokens_cache_write ?? 0),
        nat(input.tokens_output ?? 0),
        nat(input.tokens_reasoning ?? 0),
        input.cost_usd ?? null,
        input.cost_complete == null ? 0 : input.cost_complete ? 1 : 0,
        stageCostsJson(input.stage_attempts),
        costComponentsJson(input.cost_components),
        nat(input.findings_n ?? 0),
        profile(input.profile),
        nat(input.chunks ?? 1),
        nat(input.chunks_reused ?? 0),
        input.cache === undefined ? null : cacheSummaryJson(input.cache),
        nat(input.tasks_reused ?? 0),
        nat(input.tasks_total ?? 0),
        nat(input.samples ?? 1),
        instanceStatsJson(input.instances ?? []),
        skippedStatsJson(input.skipped ?? {}),
        nat(input.planned ?? 0),
        nat(input.completed ?? 0),
        nat(input.successful ?? 0),
        nat(input.failed ?? 0),
        started,
        input.pid == null ? null : nat(input.pid),
        modelStatsJson(input.models ?? {}),
        nat(input.verifier_reused ?? 0),
        nat(input.fix_checks ?? 0),
        ...prefixCacheCounts(input),
      ],
    );
    if (input.instances) this.replaceReviewerInstances(input.id, input.instances);
  }

  upsertScanFinding(input: ScanFindingInput): ScanFindingRow {
    const finding = scanFinding(input);
    this.db.run(
      "INSERT INTO scan_findings(id, repo, fingerprint, first_run_id, last_run_id, first_seen_head, last_seen_head, original_path, original_blob, original_line, original_end_line, current_path, current_blob, current_line, current_end_line, rule_id, source, kind, severity, title, body, suggestion, confidence, verdict, owner, owner_source, status, created_at, updated_at, fixed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, NULL) ON CONFLICT(repo, fingerprint) DO UPDATE SET last_run_id = excluded.last_run_id, last_seen_head = excluded.last_seen_head, current_path = excluded.current_path, current_blob = excluded.current_blob, current_line = excluded.current_line, current_end_line = excluded.current_end_line, rule_id = excluded.rule_id, source = excluded.source, kind = excluded.kind, severity = excluded.severity, title = excluded.title, body = excluded.body, suggestion = excluded.suggestion, confidence = excluded.confidence, verdict = excluded.verdict, owner = excluded.owner, owner_source = excluded.owner_source, status = 'open', updated_at = excluded.updated_at, fixed_at = NULL",
      [
        scanFindingId(finding.repo, finding.fingerprint),
        finding.repo,
        finding.fingerprint,
        finding.run_id,
        finding.run_id,
        finding.head_sha,
        finding.head_sha,
        finding.original_path,
        finding.original_blob,
        finding.original_line,
        finding.original_end_line,
        finding.current_path,
        finding.current_blob,
        finding.current_line,
        finding.current_end_line,
        finding.rule_id,
        finding.source,
        finding.kind,
        finding.severity,
        finding.title,
        finding.body,
        finding.suggestion,
        finding.confidence,
        finding.verdict,
        finding.owner,
        finding.owner_source,
        finding.now,
        finding.now,
      ],
    );
    return this.getScanFinding(finding.repo, finding.fingerprint) as ScanFindingRow;
  }

  applyScanWritePlan(plan: ScanWritePlan): { fixed: number; upserted: number } {
    const repo = normRepo(plan.repo);
    const owner = providerId(plan.owner, "scan lease owner");
    const runId = providerId(plan.run_id, "run id");
    const head = sha(plan.head_sha);
    const nowValue = stamp(plan.now);
    return this.db
      .transaction(() => {
        if (!this.hasScanLease(repo, owner)) throw new Error("scan lease lost; scan state not persisted");
        let fixed = 0;
        for (const fingerprint of plan.fixed) {
          if (this.markScanFindingFixed(repo, fingerprint, runId, head, nowValue).changed) fixed++;
        }
        for (const input of plan.upserts) {
          this.upsertScanFinding({ ...input, repo, run_id: runId, head_sha: head, now: nowValue });
        }
        return { fixed, upserted: plan.upserts.length };
      })
      .immediate();
  }

  listScanFindings(repoValue: string, status?: ScanFindingStatus): ScanFindingRow[] {
    const repo = normRepo(repoValue);
    if (status !== undefined) scanFindingStatus(status);
    return this.db
      .query(
        "SELECT * FROM scan_findings WHERE repo = ? AND (? IS NULL OR status = ?) ORDER BY current_path, current_line, fingerprint",
      )
      .all(repo, status ?? null, status ?? null) as ScanFindingRow[];
  }

  listOpenScanFindings(repo: string): ScanFindingRow[] {
    return this.listScanFindings(repo, "open");
  }

  listFixedScanFindingsWithOpenIssues(repoValue: string, limit: number): ScanFindingRow[] {
    const repo = normRepo(repoValue);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > SCAN_FIXED_OPEN_ISSUES_MAX)
      throw new Error("invalid scan fixed issue limit");
    return this.db
      .query(
        "SELECT * FROM scan_findings WHERE repo = ? AND status = 'fixed' AND issue_number IS NOT NULL AND issue_state = 'open' ORDER BY fingerprint LIMIT ?",
      )
      .all(repo, limit) as ScanFindingRow[];
  }

  markScanFindingFixed(
    repoValue: string,
    fingerprintValueInput: string,
    lastRunId: string,
    lastSeenHead: string,
    nowValue: string,
  ): { exists: boolean; changed: boolean } {
    const repo = normRepo(repoValue);
    const fingerprint = fingerprintValue(fingerprintValueInput);
    const current = this.getScanFinding(repo, fingerprint);
    if (!current) return { exists: false, changed: false };
    const updatedAt = stamp(nowValue);
    this.db.run(
      "UPDATE scan_findings SET last_run_id = ?, last_seen_head = ?, status = 'fixed', fixed_at = COALESCE(fixed_at, ?), updated_at = ? WHERE repo = ? AND fingerprint = ?",
      [providerId(lastRunId, "run id"), sha(lastSeenHead), updatedAt, updatedAt, repo, fingerprint],
    );
    return { exists: true, changed: current.status !== "fixed" };
  }

  updateScanFindingIssue(
    repoValue: string,
    fingerprintValueInput: string,
    issue: { number: number | null; url: string | null; state: string | null },
    nowValue: string,
  ): boolean {
    const result = this.db.run(
      "UPDATE scan_findings SET issue_number = ?, issue_url = ?, issue_state = ?, updated_at = ? WHERE repo = ? AND fingerprint = ?",
      [
        issue.number === null ? null : pr(issue.number),
        issue.url === null ? null : issueUrl(issue.url),
        issue.state === null ? null : boundedText(issue.state, "issue state", 64),
        stamp(nowValue),
        normRepo(repoValue),
        fingerprintValue(fingerprintValueInput),
      ],
    );
    return result.changes === 1;
  }

  acquireScanLease(
    repoValue: string,
    owner: string,
    headSha: string,
    nowValue: string,
    ttlMs: number,
  ): boolean {
    const repo = normRepo(repoValue);
    const claimedAt = stamp(nowValue);
    const staleBefore = new Date(Date.parse(claimedAt) - scanLeaseTtl(ttlMs)).toISOString();
    const result = this.db.run(
      "INSERT INTO scan_leases(repo, owner, head_sha, claimed_at, renewed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(repo) DO UPDATE SET owner = excluded.owner, head_sha = excluded.head_sha, claimed_at = CASE WHEN scan_leases.owner = excluded.owner THEN scan_leases.claimed_at ELSE excluded.claimed_at END, renewed_at = excluded.renewed_at WHERE scan_leases.owner = excluded.owner OR scan_leases.renewed_at <= ?",
      [repo, providerId(owner, "scan lease owner"), sha(headSha), claimedAt, claimedAt, staleBefore],
    );
    return result.changes === 1;
  }

  hasScanLease(repoValue: string, owner: string): boolean {
    return !!this.db
      .query("SELECT 1 FROM scan_leases WHERE repo = ? AND owner = ?")
      .get(normRepo(repoValue), providerId(owner, "scan lease owner"));
  }

  renewScanLease(repoValue: string, owner: string, nowValue: string): boolean {
    return (
      this.db.run("UPDATE scan_leases SET renewed_at = ? WHERE repo = ? AND owner = ?", [
        stamp(nowValue),
        normRepo(repoValue),
        providerId(owner, "scan lease owner"),
      ]).changes === 1
    );
  }

  releaseScanLease(repoValue: string, owner: string): boolean {
    return (
      this.db.run("DELETE FROM scan_leases WHERE repo = ? AND owner = ?", [
        normRepo(repoValue),
        providerId(owner, "scan lease owner"),
      ]).changes === 1
    );
  }

  private getScanFinding(repo: string, fingerprint: string): ScanFindingRow | null {
    return this.db
      .query("SELECT * FROM scan_findings WHERE repo = ? AND fingerprint = ?")
      .get(repo, fingerprint) as ScanFindingRow | null;
  }

  updateRunPlan(
    idValue: string,
    input: { planned: number; profile: string; chunks: number; samples: number; models: ModelStats },
  ): void {
    const current = this.getRun(idValue);
    if (!current) throw new Error(`run not found: ${idValue}`);
    taskCounts(input, current);
    this.db.run(
      "UPDATE runs SET planned = ?, profile = ?, chunks = ?, samples = ?, model_stats_json = ?, updated_at = ? WHERE id = ?",
      [
        nat(input.planned),
        profile(input.profile),
        nat(input.chunks),
        nat(input.samples),
        modelStatsJson(input.models),
        now(),
        providerId(idValue, "run id"),
      ],
    );
  }

  updateRunProgress(
    idValue: string,
    input: { completed?: number; increment?: number; updated_at?: string } = {},
  ): void {
    if (input.completed == null && input.increment == null)
      throw new Error("progress update needs completed or increment");
    const current = this.getRun(idValue);
    if (!current) throw new Error(`run not found: ${idValue}`);
    const completed = input.completed ?? current.completed + nat(input.increment ?? 0);
    taskCounts({ completed }, current);
    this.db.run("UPDATE runs SET completed = ?, updated_at = ? WHERE id = ?", [
      nat(completed),
      stamp(input.updated_at ?? now()),
      providerId(idValue, "run id"),
    ]);
  }

  finishRun(idValue: string, input: FinishRunInput = {}): void {
    const status = runStatus(input.status ?? "completed");
    if (status === "running") throw new Error("finishRun status cannot be running");
    const current = this.getRun(idValue);
    if (!current) throw new Error(`run not found: ${idValue}`);
    cacheFields(input, current);
    const counts = taskCounts(input, current);
    const finished = stamp(input.finished_at ?? now());
    const result = this.db.run(
      "UPDATE runs SET finished_at = ?, updated_at = ?, pid = NULL, status = ?, tokens_est = COALESCE(?, tokens_est), cached_input_tokens = COALESCE(?, cached_input_tokens), tokens_input = COALESCE(?, tokens_input), tokens_cache_read = COALESCE(?, tokens_cache_read), tokens_cache_write = COALESCE(?, tokens_cache_write), tokens_output = COALESCE(?, tokens_output), tokens_reasoning = COALESCE(?, tokens_reasoning), cost_usd = COALESCE(?, cost_usd), cost_complete = COALESCE(?, cost_complete), stage_attempts_json = COALESCE(?, stage_attempts_json), cost_components_json = COALESCE(?, cost_components_json), findings_n = COALESCE(?, findings_n), profile = COALESCE(?, profile), chunks = COALESCE(?, chunks), chunks_reused = COALESCE(?, chunks_reused), cache_status = COALESCE(?, cache_status), tasks_reused = COALESCE(?, tasks_reused), tasks_total = COALESCE(?, tasks_total), samples = COALESCE(?, samples), planned = ?, completed = ?, successful = ?, failed = ?, timed_out = COALESCE(?, timed_out), finalized_after_cap = COALESCE(?, finalized_after_cap), instance_stats_json = COALESCE(?, instance_stats_json), skipped_json = COALESCE(?, skipped_json), model_stats_json = COALESCE(?, model_stats_json), verifier_reused = COALESCE(?, verifier_reused), fix_checks = COALESCE(?, fix_checks), dropped_low = COALESCE(?, dropped_low), inline_overflow = COALESCE(?, inline_overflow), prefix_cache_hits = COALESCE(?, prefix_cache_hits), prefix_cache_measured = COALESCE(?, prefix_cache_measured) WHERE id = ?",
      [
        finished,
        finished,
        status,
        input.tokens_est == null ? null : nat(input.tokens_est),
        input.cached_input_tokens == null ? null : nat(input.cached_input_tokens),
        input.tokens_input == null ? null : nat(input.tokens_input),
        input.tokens_cache_read == null ? null : nat(input.tokens_cache_read),
        input.tokens_cache_write == null ? null : nat(input.tokens_cache_write),
        input.tokens_output == null ? null : nat(input.tokens_output),
        input.tokens_reasoning == null ? null : nat(input.tokens_reasoning),
        input.cost_usd === undefined ? null : input.cost_usd,
        input.cost_complete == null ? null : input.cost_complete ? 1 : 0,
        stageCostsJson(input.stage_attempts),
        costComponentsJson(input.cost_components),
        input.findings_n == null ? null : nat(input.findings_n),
        input.profile == null ? null : profile(input.profile),
        input.chunks == null ? null : nat(input.chunks),
        input.chunks_reused == null ? null : nat(input.chunks_reused),
        input.cache === undefined ? null : cacheSummaryJson(input.cache),
        input.tasks_reused == null ? null : nat(input.tasks_reused),
        input.tasks_total == null ? null : nat(input.tasks_total),
        input.samples == null ? null : nat(input.samples),
        counts.planned,
        counts.completed,
        counts.successful,
        counts.failed,
        input.timed_out == null ? null : nat(input.timed_out),
        input.finalized_after_cap == null ? null : nat(input.finalized_after_cap),
        input.instances == null ? null : instanceStatsJson(input.instances),
        input.skipped == null ? null : skippedStatsJson(input.skipped),
        input.models == null ? null : modelStatsJson(input.models),
        input.verifier_reused == null ? null : nat(input.verifier_reused),
        input.fix_checks == null ? null : nat(input.fix_checks),
        input.dropped_low == null ? null : nat(input.dropped_low),
        input.inline_overflow == null ? null : nat(input.inline_overflow),
        ...prefixCacheCounts(input, current),
        providerId(idValue, "run id"),
      ],
    );
    if (result.changes === 0) throw new Error(`run not found: ${idValue}`);
    if (input.instances) this.replaceReviewerInstances(idValue, input.instances);
  }

  abortRun(idValue: string, input: Omit<FinishRunInput, "status"> = {}): void {
    this.db
      .transaction(() => {
        const current = this.getRun(idValue);
        if (!current) throw new Error(`run not found: ${idValue}`);
        if (current.status === "running") this.finishRun(idValue, { ...input, status: "aborted" });
      })
      .immediate();
  }

  postedFingerprints(repo: string, prNumber: number): Set<string> {
    const rows = this.db
      .query("SELECT fingerprint FROM findings WHERE repo = ? AND pr = ? AND comment_id IS NOT NULL")
      .all(normRepo(repo), pr(prNumber)) as { fingerprint: string }[];
    return new Set(rows.map((row) => row.fingerprint));
  }
  lookupFeedbackState(input: { repo: string; pr: number; fingerprint: string }): FeedbackState | null {
    const row = this.db
      .query(
        "SELECT fingerprint, comment_id, thread_id, last_seen_comment_id, last_seen_at, CASE outcome WHEN 'resolved' THEN 'fixed' ELSE outcome END AS outcome, outcome_at, learning_id, file, line, rule_id, severity, current_line, current_path, current_sha, current_blob, fix_notified, fix_pending_effect FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL",
      )
      .get(
        normRepo(input.repo),
        pr(input.pr),
        fingerprintValue(input.fingerprint),
      ) as FeedbackStateRow | null;
    return row ? feedbackState(row) : null;
  }

  listOpenFindings(repo: string, prNumber: number): FeedbackState[] {
    const rows = this.db
      .query(
        "SELECT * FROM findings WHERE repo = ? AND pr = ? AND comment_id IS NOT NULL AND (outcome IS NULL OR outcome IN ('open', 'question'))",
      )
      .all(normRepo(repo), pr(prNumber)) as FeedbackStateRow[];
    return rows.map(feedbackState);
  }

  listPostedFindingOverlaps(input: {
    repo: string;
    pr: number;
    file: string;
    line: number;
    end_line?: number;
  }): Pick<FeedbackState, "fingerprint" | "file" | "line" | "current_path" | "current_line" | "outcome">[] {
    const first = line(input.line);
    const last = line(input.end_line ?? input.line);
    if (last < first) throw new Error("invalid line range");
    const file = path(input.file);
    return this.db
      .query(
        `SELECT fingerprint, file, line, current_path, current_line,
          CASE outcome WHEN 'resolved' THEN 'fixed' ELSE outcome END AS outcome
         FROM findings WHERE repo = ? AND pr = ? AND comment_id IS NOT NULL
          AND ((file = ? AND line BETWEEN ? AND ?)
            OR (current_path = ? AND current_line BETWEEN ? AND ?))
         ORDER BY fingerprint`,
      )
      .all(normRepo(input.repo), pr(input.pr), file, first - 3, last + 3, file, first - 3, last + 3) as Pick<
        FeedbackState, "fingerprint" | "file" | "line" | "current_path" | "current_line" | "outcome"
      >[];
  }

  updateFixCheckLocation(input: {
    repo: string;
    pr: number;
    fingerprint: string;
    current_line: number;
    current_path: string;
    current_sha: string;
    current_blob?: string;
  }): void {
    this.db.run(
      "UPDATE findings SET current_line = ?, current_path = ?, current_sha = ?, current_blob = COALESCE(?, current_blob) WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL",
      [
        line(input.current_line),
        path(input.current_path),
        sha(input.current_sha),
        input.current_blob === undefined ? null : sha(input.current_blob),
        normRepo(input.repo),
        pr(input.pr),
        fingerprintValue(input.fingerprint),
      ],
    );
  }

  setFixNotified(input: { repo: string; pr: number; fingerprint: string }): void {
    this.db.run(
      "UPDATE findings SET fix_notified = 1 WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL AND fix_notified = 0",
      [normRepo(input.repo), pr(input.pr), fingerprintValue(input.fingerprint)],
    );
  }

  setFixPendingEffect(input: { repo: string; pr: number; fingerprint: string; effect: string | null }): void {
    this.db.run(
      "UPDATE findings SET fix_pending_effect = ? WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL",
      [
        input.effect == null ? null : boundedText(input.effect, "fix_pending_effect", 2_000),
        normRepo(input.repo),
        pr(input.pr),
        fingerprintValue(input.fingerprint),
      ],
    );
  }

  updateFindingOutcomeIfEligible(input: {
    repo: string;
    pr: number;
    fingerprint: string;
    outcome: "fixed";
    from: ("open" | "question")[];
  }): boolean {
    const from = [...new Set(input.from)];
    if (from.length === 0 || from.some((value) => value !== "open" && value !== "question"))
      throw new Error("invalid eligible finding outcomes");
    const result = this.db.run(
      `UPDATE findings SET outcome = ?, outcome_source = NULL, outcome_at = ?, outcome_revision = outcome_revision + 1, outcome_action_id = NULL WHERE repo = ? AND pr = ? AND fingerprint = ? AND comment_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tui_actions WHERE repo = findings.repo AND pr = findings.pr AND fingerprint = findings.fingerprint AND phase IN ('prepared', 'undoing')) AND (outcome IS NULL OR outcome IN (${from.map(() => "?").join(", ")}))`,
      [outcome(input.outcome), now(), normRepo(input.repo), pr(input.pr), fingerprintValue(input.fingerprint), ...from],
    );
    return result.changes === 1;
  }

  rejectedFingerprints(repo: string): Set<string> {
    const rows = this.db
      .query("SELECT fingerprint FROM findings WHERE repo = ? AND outcome = 'rejected'")
      .all(normRepo(repo)) as { fingerprint: string }[];
    return new Set(rows.map((row) => row.fingerprint));
  }

  lookupVerdict(input: VerdictMemoKey): VerdictMemoEntry | null {
    return this.db
      .query(
        "SELECT repo, fingerprint, head_line_text_hash, verdict, reason, model, verified_at, candidate_digest, group_id, documentation_policy_digest, inventory_prompt_digest, verifier_prompt_digest, final_receipt_digest FROM verdicts WHERE repo = ? AND fingerprint = ? AND head_line_text_hash = ? AND model = ?",
      )
      .get(
        normRepo(input.repo),
        fingerprintValue(input.fingerprint),
        fingerprintValue(input.head_line_text_hash),
        modelId(input.model),
      ) as VerdictMemoEntry | null;
  }

  upsertVerdict(input: VerdictMemoEntry): void {
    this.db
      .transaction(() => {
        this.db.run(
          `INSERT INTO verdicts(
            repo, fingerprint, head_line_text_hash, verdict, reason, model, verified_at,
            candidate_digest, group_id, documentation_policy_digest, inventory_prompt_digest,
            verifier_prompt_digest, final_receipt_digest
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(repo, fingerprint, head_line_text_hash, model) DO UPDATE SET
            verdict = excluded.verdict, reason = excluded.reason, verified_at = excluded.verified_at,
            candidate_digest = excluded.candidate_digest, group_id = excluded.group_id,
            documentation_policy_digest = excluded.documentation_policy_digest,
            inventory_prompt_digest = excluded.inventory_prompt_digest,
            verifier_prompt_digest = excluded.verifier_prompt_digest,
            final_receipt_digest = excluded.final_receipt_digest`,
          [
            normRepo(input.repo),
            fingerprintValue(input.fingerprint),
            fingerprintValue(input.head_line_text_hash),
            verifierVerdict(input.verdict),
            boundedText(input.reason, "reason", 800),
            modelId(input.model),
            stamp(input.verified_at),
            input.candidate_digest ?? null,
            input.group_id ?? null,
            input.documentation_policy_digest ?? null,
            input.inventory_prompt_digest ?? null,
            input.verifier_prompt_digest ?? null,
            input.final_receipt_digest ?? null,
          ],
        );
      })
      .immediate();
  }

  verdictAccounting(repo: string): VerdictMemoAccounting {
    const rows = this.db
      .query("SELECT verdict, COUNT(*) AS count FROM verdicts WHERE repo = ? GROUP BY verdict")
      .all(normRepo(repo)) as { verdict: VerifierVerdict; count: number }[];
    const byVerdict: Record<VerifierVerdict, number> = { real: 0, false: 0, unsure: 0 };
    for (const row of rows) byVerdict[verifierVerdict(row.verdict)] = nat(row.count);
    return { count: rows.reduce((sum, row) => sum + nat(row.count), 0), byVerdict };
  }

  lookupGateVerdict(input: GateVerdictMemoKey): GateVerdictMemoEntry | null {
    return this.db
      .query(
        "SELECT repo, path, blob_id, model, prompt_hash, diff_hash, treatment, reason, decided_at FROM gate_verdicts WHERE repo = ? AND path = ? AND blob_id = ? AND model = ? AND prompt_hash = ? AND diff_hash = ?",
      )
      .get(
        normRepo(input.repo),
        path(input.path),
        sha(input.blob_id),
        modelId(input.model),
        fingerprintValue(input.prompt_hash),
        fingerprintValue(input.diff_hash),
      ) as GateVerdictMemoEntry | null;
  }

  upsertGateVerdict(input: GateVerdictMemoEntry): void {
    this.db.run(
      "INSERT INTO gate_verdicts(repo, path, blob_id, model, prompt_hash, diff_hash, treatment, reason, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(repo, path, blob_id, model, prompt_hash, diff_hash) DO UPDATE SET treatment = excluded.treatment, reason = excluded.reason, decided_at = excluded.decided_at",
      [
        normRepo(input.repo),
        path(input.path),
        sha(input.blob_id),
        modelId(input.model),
        fingerprintValue(input.prompt_hash),
        fingerprintValue(input.diff_hash),
        gateTreatment(input.treatment),
        boundedText(input.reason, "gate reason", 120),
        stamp(input.decided_at),
      ],
    );
  }

  replaceGateRunDecisions(runId: string, decisions: readonly GateRunDecision[]): void {
    const rows = [...decisions].sort((left, right) => left.path.localeCompare(right.path));
    if (new Set(rows.map((row) => row.path)).size !== rows.length)
      throw new Error("duplicate gate decision path");
    this.db
      .transaction(() => {
        this.db.run("DELETE FROM gate_decisions WHERE run_id = ?", [runId]);
        for (const decision of rows)
          this.db.run(
            "INSERT INTO gate_decisions(run_id, path, blob_id, treatment, reason, source) VALUES (?, ?, ?, ?, ?, ?)",
            [
              runId,
              path(decision.path),
              decision.blob === null ? null : sha(decision.blob),
              gateTreatment(decision.treatment),
              boundedText(decision.reason, "gate reason", 120),
              gateDecisionSource(decision.source),
            ],
          );
      })
      .immediate();
  }

  listGateRunDecisions(runId: string): GateRunDecision[] {
    return this.db
      .query(
        "SELECT path, blob_id AS blob, treatment, reason, source FROM gate_decisions WHERE run_id = ? ORDER BY path",
      )
      .all(runId) as GateRunDecision[];
  }

  insertDecision(input: DecisionInput): string {
    const id = randomUUID();
    this.db.run(
      "INSERT INTO decisions(id, run_id, repo, question, subject_key, state_digest, state_json, probs_json, model, mode, used, latency_ms, input_tokens, truncated, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        id,
        input.run_id == null ? null : providerId(input.run_id, "run id"),
        normRepo(input.repo),
        decisionQuestion(input.question),
        boundedText(input.subject_key, "decision subject", 1024),
        decisionDigest(input.state_digest),
        decisionJson(input.state_json, "decision state"),
        input.probs_json == null ? null : decisionJson(input.probs_json, "decision probabilities"),
        modelId(input.model),
        decisionMode(input.mode),
        input.used ? 1 : 0,
        input.latency_ms == null ? null : Number.isFinite(input.latency_ms) ? Math.max(0, Math.round(input.latency_ms)) : null,
        input.input_tokens == null ? null : Number.isFinite(input.input_tokens) ? Math.max(0, Math.round(input.input_tokens)) : null,
        input.truncated == null ? null : input.truncated ? 1 : 0,
        stamp(input.created_at),
      ],
    );
    return id;
  }

  markDecisionUsed(id: string): boolean {
    return (
      this.db.run("UPDATE decisions SET used = 1 WHERE id = ?", [providerId(id, "decision id")]).changes > 0
    );
  }

  labelDecision(input: { id: string; label: string | null; label_source: string | null }): boolean {
    if ((input.label === null) !== (input.label_source === null))
      throw new Error("decision label source mismatch");
    return (
      this.db.run("UPDATE decisions SET label = ?, label_source = ? WHERE id = ?", [
        input.label === null ? null : boundedText(input.label, "decision label", 1024),
        input.label_source === null ? null : boundedText(input.label_source, "decision label source", 255),
        providerId(input.id, "decision id"),
      ]).changes > 0
    );
  }

  getDecision(id: string): DecisionRow | null {
    const row = this.db
      .query("SELECT * FROM decisions WHERE id = ?")
      .get(providerId(id, "decision id")) as DecisionRow | null;
    return row ? { ...row, used: Boolean(row.used), truncated: row.truncated == null ? null : Boolean(row.truncated) } : null;
  }

  listDecisionExport(input: { question?: DecisionQuestionId; since?: string } = {}): DecisionRow[] {
    const where = ["label IS NOT NULL"];
    const values: string[] = [];
    if (input.question) { where.push("question = ?"); values.push(decisionQuestion(input.question)); }
    if (input.since) { where.push("created_at >= ?"); values.push(stamp(input.since)); }
    return (this.db.query(`SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY created_at, id`).all(...values) as DecisionRow[])
      .map((row) => ({ ...row, used: Boolean(row.used), truncated: row.truncated == null ? null : Boolean(row.truncated) }));
  }

  listResolvedDecisionExport(input: { question?: DecisionQuestionId; since?: string } = {}): ResolvedDecisionExport[] {
    const where = ["used = 0", "(label_source IS NULL OR label_source != 'decision')"];
    const values: string[] = [];
    if (input.question) { where.push("question = ?"); values.push(decisionQuestion(input.question)); }
    if (input.since) { where.push("created_at >= ?"); values.push(stamp(input.since)); }
    const rows = this.db.query(`SELECT * FROM decisions WHERE ${where.join(" AND ")} ORDER BY created_at, id`).all(...values) as DecisionRow[];
    const selected = new Map<string, ResolvedDecisionExport>();
    for (const row of rows) {
      const resolved = this.resolveDecisionLabel(row);
      if (!resolved) continue;
      const key = JSON.stringify([row.repo, row.question, row.subject_key, row.state_digest]);
      const prior = selected.get(key);
      if (!prior || decisionLabelPriority(resolved.label_source) > decisionLabelPriority(prior.label_source) || (decisionLabelPriority(resolved.label_source) === decisionLabelPriority(prior.label_source) && (resolved.created_at > prior.created_at || (resolved.created_at === prior.created_at && resolved.id > prior.id)))) selected.set(key, resolved);
    }
    return [...selected.values()].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  private resolveDecisionLabel(row: DecisionRow): ResolvedDecisionExport | null {
    if (!decisionJsonSafe(row.state_json)) return null;
    if (row.question === "gate" && this.goldenGateLabel(row))
      return { state: row.state_json, label: "full", label_source: "golden", created_at: row.created_at, id: row.id };
    const human = this.humanDecisionLabel(row);
    if (human) return { state: row.state_json, label: human, label_source: "human", created_at: row.created_at, id: row.id };
    if (machineDecisionLabel(row.question, row.label_source) && decisionLabel(row.question, row.label))
      return { state: row.state_json, label: row.label, label_source: "teacher", created_at: row.created_at, id: row.id };
    return null;
  }

  private goldenGateLabel(row: DecisionRow): boolean {
    if (!row.run_id) return false;
    const snapshot = this.db.query("SELECT payload_json FROM benchmark_snapshots WHERE run_id = ?").get(row.run_id) as { payload_json: string } | null;
    if (!snapshot) return false;
    try {
      const value = parseSnapshot(JSON.parse(snapshot.payload_json));
      if (value.run_id !== row.run_id || !value.golden_bytes) return false;
      const golden = parseGolden(YAML.parse(value.golden_bytes));
      return golden.entries.some((entry) => entry.file === row.subject_key && entry.verdict === "real");
    } catch { return false; }
  }

  private humanDecisionLabel(row: DecisionRow): string | null {
    if (row.question === "second_sample") return null;
    if (row.question === "reply") {
      const [repo, rawPr, thread, fingerprint] = row.subject_key.split("#");
      if (!repo || !thread || !fingerprint || !/^\d+$/.test(rawPr ?? "")) return null;
      const repoName = normRepo(repo);
      if (repoName !== row.repo) return null;
      // biome-ignore format: reply provenance SQL stays compact.
      const outcome = this.db.query("SELECT f.outcome FROM findings f JOIN tui_actions a ON a.id = f.outcome_action_id WHERE f.repo = ? AND f.pr = ? AND f.fingerprint = ? AND (f.thread_id IS NULL OR f.thread_id = ?) AND a.phase = 'committed' AND f.outcome = a.outcome AND f.outcome_revision = a.applied_revision AND f.outcome_at >= ?").get(repoName, pr(Number(rawPr)), fingerprintValue(fingerprint), thread, row.created_at) as { outcome: string } | null;
      return outcome && decisionLabel("reply", outcome.outcome) ? outcome.outcome : null;
    }
    if (!row.run_id) return null;
    // biome-ignore format: provenance SQL stays compact.
    const outcome = this.db.query(`SELECT f.outcome FROM runs r JOIN findings f ON f.repo = r.repo AND f.pr = COALESCE(r.pr, 0) LEFT JOIN tui_actions a ON a.id = f.outcome_action_id WHERE r.id = ? AND r.repo = ? AND ${row.question === "gate" ? "f.file = ?" : "f.fingerprint = ?"} AND f.outcome_at >= ? AND ((a.phase = 'committed' AND a.run_id = r.id AND f.outcome = a.outcome AND f.outcome_revision = a.applied_revision) OR f.outcome_source IN ('reply_explicit', 'reply_llm')) AND f.outcome IN (${row.question === "gate" ? "'accepted', 'fixed'" : "'accepted', 'fixed', 'rejected'"}) ORDER BY f.outcome_at DESC LIMIT 1`).get(row.run_id, normRepo(row.repo), row.subject_key, row.created_at) as { outcome: string } | null;
    if (!outcome) return null;
    if (row.question === "gate") return "full";
    if (row.question === "verify_prefilter") return outcome.outcome === "rejected" ? "false" : "real";
    return null;
  }

  decisionAccounting(input: string | { repo?: string; since?: string } = {}): DecisionAccounting[] {
    const filters: string[] = [];
    const values: string[] = [];
    const query = typeof input === "string" ? { repo: input } : input;
    if (query.repo) { filters.push("repo = ?"); values.push(normRepo(query.repo)); }
    if (query.since) { filters.push("created_at >= ?"); values.push(stamp(query.since)); }
    return (["gate", "second_sample", "verify_prefilter", "reply"] as const).map((question) => {
      const where = ["question = ?", ...filters].join(" AND ");
      const row = this.db.query(`SELECT COUNT(*) AS calls, COALESCE(SUM(used), 0) AS used FROM decisions WHERE ${where}`).get(question, ...values) as { calls: number; used: number };
      const latencies = this.db.query(`SELECT latency_ms FROM decisions WHERE ${where} AND latency_ms IS NOT NULL ORDER BY latency_ms`).all(question, ...values) as Array<{ latency_ms: number }>;
      const middle = latencies.length >> 1;
      const median = latencies.length === 0 ? null : latencies.length & 1 ? latencies[middle]?.latency_ms ?? null : ((latencies[middle - 1]?.latency_ms ?? 0) + (latencies[middle]?.latency_ms ?? 0)) / 2;
      const calls = nat(row.calls);
      const used = nat(row.used);
      return { question, calls, used, used_fraction: calls === 0 ? null : used / calls, median_latency_ms: median };
    });
  }

  getRepoInstallation(repo: string): number | null {
    const row = this.db
      .query("SELECT installation_id FROM github_installations WHERE repo = ?")
      .get(normRepo(repo)) as { installation_id: number } | null;
    return row?.installation_id ?? null;
  }

  setRepoInstallation(repo: string, installationId: number): void {
    this.db.run(
      "INSERT INTO github_installations(repo, installation_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET installation_id = excluded.installation_id, updated_at = excluded.updated_at",
      [normRepo(repo), positiveInt(installationId, "installation ID"), now()],
    );
  }
  // outcome recall methods for file memory
  retainOutcome(repo: string, finding: Finding, outcomeValue: Outcome): void {
    const repoName = normRepo(repo);
    const prNumber = 0;
    const fp = fingerprintValue(finding.fingerprint ?? finding.id);
    severity(finding.severity);
    this.db.transaction(() => {
      const reserved = this.db.query("SELECT 1 FROM tui_actions WHERE repo = ? AND pr = ? AND fingerprint = ? AND phase IN ('prepared', 'undoing')").get(repoName, prNumber, fp);
      if (reserved) return;
      this.upsertPr(repoName, prNumber, null, null);
      this.db.run("INSERT INTO findings(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, posted_at, outcome, outcome_source, outcome_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?) ON CONFLICT(repo, pr, fingerprint) DO UPDATE SET outcome = excluded.outcome, outcome_source = NULL, outcome_at = excluded.outcome_at, outcome_revision = findings.outcome_revision + 1, outcome_action_id = NULL", [fp, repoName, prNumber, path(finding.file), line(finding.line), finding.rule_id ?? null, finding.severity, now(), outcome(outcomeValue), now()]);
    }).immediate();
  }
  recallOutcomes(repo: string, queries: string[], limit: number) {
    const q = queries.join(" ");
    const rows = this.db
      .query(
        "SELECT fingerprint, file, line, rule_id, severity, outcome FROM findings WHERE repo = ? AND outcome IS NOT NULL ORDER BY posted_at DESC, fingerprint ASC LIMIT ?",
      )
      .all(normRepo(repo), 100) as {
      fingerprint: string;
      file: string;
      line: number;
      rule_id: string | null;
      severity: Severity;
      outcome: Outcome;
    }[];
    return rows
      .filter((row) => q.includes(row.file) || (row.rule_id !== null && q.includes(row.rule_id)))
      .slice(0, limit)
      .map((row) => ({
        id: row.fingerprint,
        text: `Outcome: ${row.outcome}
File: ${row.file}:${row.line}
Rule: ${row.rule_id ?? ""}
Severity: ${row.severity}`,
        score: 1,
        tags: [`file:${row.file}`, `rule:${row.rule_id ?? ""}`, `outcome:${row.outcome}`],
        source: "review" as const,
      }));
  }

  // biome-ignore format: outcome CAS stays compact.
  updateFindingOutcome(input: {
    repo: string;
    pr: number;
    fingerprint: string;
    outcome: FindingOutcome;
    outcome_at?: string;
    learning_id?: string | null;
    outcome_source?: FindingOutcomeSource | null;
  }): FindingOutcomeUpdate {
    const repo = normRepo(input.repo);
    const prNumber = input.pr === 0 ? 0 : pr(input.pr);
    const fingerprint = fingerprintValue(input.fingerprint);
    const next = outcome(input.outcome);
    const source = input.outcome_source == null ? null : findingOutcomeSource(input.outcome_source);
    return this.db.transaction((): FindingOutcomeUpdate => {
      const row = this.db.query("SELECT outcome_revision FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?").get(repo, prNumber, fingerprint) as { outcome_revision: number } | null;
      if (!row) throw new Error(`finding not found: ${input.fingerprint}`);
      const busy = this.db.query("SELECT 1 FROM tui_actions WHERE repo = ? AND pr = ? AND fingerprint = ? AND phase IN ('prepared', 'undoing')").get(repo, prNumber, fingerprint);
      if (busy) return { status: "conflict", revision: row.outcome_revision };
      this.db.run("UPDATE findings SET outcome = CASE WHEN outcome IN ('accepted', 'fixed', 'rejected', 'instruction') AND ? IN ('open', 'question') THEN outcome ELSE ? END, outcome_source = CASE WHEN outcome IN ('accepted', 'fixed', 'rejected', 'instruction') AND ? IN ('open', 'question') THEN outcome_source ELSE ? END, outcome_at = CASE WHEN outcome IN ('accepted', 'fixed', 'rejected', 'instruction') AND ? IN ('open', 'question') THEN outcome_at ELSE ? END, learning_id = COALESCE(?, learning_id), outcome_revision = outcome_revision + 1, outcome_action_id = NULL WHERE repo = ? AND pr = ? AND fingerprint = ?", [next, next, next, source, next, stamp(input.outcome_at ?? now()), optProviderId(input.learning_id, "learning_id"), repo, prNumber, fingerprint]);
      return { status: "updated", revision: row.outcome_revision + 1 };
    }).immediate();
  }

  // biome-ignore format: event-backed journal lookup stays compact.

  getTuiFinding(input: { runId: string; findingId: string }): TuiFindingState | null {
    const runId = providerId(input.runId, "run id");
    const findingId = providerId(input.findingId, "finding id");
    return this.db.transaction(() => {
      const run = this.db.query("SELECT repo, pr FROM runs WHERE id = ?").get(runId) as { repo: string; pr: number | null } | null;
      if (!run) return null;
      const repo = normRepo(run.repo);
      const prNumber = run.pr ?? 0;
      const event = (this.db.query("SELECT event_json FROM run_events WHERE run_id = ? ORDER BY sequence").all(runId) as { event_json: string }[]).map(({ event_json }) => JSON.parse(event_json) as OutputEvent).find((value) => value.type === "finding.added" && value.finding.id === findingId);
      const fingerprint = event?.type === "finding.added" ? fingerprintValue(event.finding.fingerprint ?? event.finding.id) : findingId;
      const row = this.db.query("SELECT repo, pr, fingerprint, outcome, outcome_at, learning_id, outcome_revision, outcome_action_id FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?").get(repo, prNumber, fingerprint) as TuiFindingState | null;
      if (row || !event || event.type !== "finding.added") return row;
      const finding = event.finding;
      this.upsertPr(repo, prNumber, null, null);
      this.db.run("INSERT INTO findings(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, posted_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?) ON CONFLICT(repo, pr, fingerprint) DO NOTHING", [fingerprint, repo, prNumber, path(finding.file), line(finding.line), finding.rule_id ?? null, finding.severity, now()]);
      return this.db.query("SELECT repo, pr, fingerprint, outcome, outcome_at, learning_id, outcome_revision, outcome_action_id FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?").get(repo, prNumber, fingerprint) as TuiFindingState | null;
    }).immediate();
  }

  /** Exact saved membership, with virtual revision zero for local findings not yet triaged. No inserts. */
  readLocalFinding(input: { runId: string; findingId: string; repo: string }): { finding: Finding; state: TuiFindingState } {
    const run = this.getRun(input.runId);
    if (!run || run.repo !== input.repo || (run.pr ?? 0) !== 0 || !["branch", "staged", "commit", "changes"].includes(run.mode))
      throw new Error("not an authoritative saved local review");
    const rows = this.db.query("SELECT event_json FROM run_events WHERE run_id = ? AND json_extract(event_json, '$.type') IN ('run.started', 'finding.added') ORDER BY sequence").all(providerId(input.runId, "run id")) as { event_json: string }[];
    if (rows.length > 10000) throw new Error("saved finding event limit exceeded");
    const events = rows.map(({ event_json }) => {
      if (Buffer.byteLength(event_json) > MAX_OUTPUT_EVENT_BYTES) throw new Error("saved event too large");
      const event = JSON.parse(event_json) as OutputEvent;
      validateOutputEvent(event);
      if (event.run_id !== run.id) throw new Error("saved event run mismatch");
      return event;
    });
    const starts = events.filter(event => event.type === "run.started");
    if (!starts.length || starts.some(event => event.type !== "run.started" || event.repo !== run.repo || !["branch", "staged", "commit", "changes"].includes(event.mode)))
      throw new Error("saved local review provenance unavailable");
    const matches = events.filter(event => event.type === "finding.added" && event.finding.id === input.findingId);
    if (matches.length !== 1 || matches[0]?.type !== "finding.added") throw new Error("finding not found uniquely in run");
    const finding = matches[0].finding;
    const fingerprint = fingerprintValue(finding.fingerprint ?? "");
    const row = this.db.query("SELECT repo, pr, fingerprint, outcome, outcome_at, learning_id, outcome_revision, outcome_action_id, comment_id FROM findings WHERE repo = ? AND pr = 0 AND fingerprint = ?").get(normRepo(input.repo), fingerprint) as (TuiFindingState & { comment_id: string | null }) | null;
    if (row?.comment_id != null) throw new Error("posted finding is not local feedback");
    const state: TuiFindingState = row ?? { repo: run.repo, pr: 0, fingerprint, outcome: null, outcome_at: null, learning_id: null, outcome_revision: 0, outcome_action_id: null };
    if (!Number.isSafeInteger(state.outcome_revision) || state.outcome_revision < 0) throw new Error("invalid finding revision");
    return { finding, state };
  }

  readTriageRequest(requestId: string): { phase: TuiActionPhase; request_json: string; applied_revision: number | null } | null {
    return this.db.query("SELECT phase, request_json, applied_revision FROM tui_actions WHERE request_id = ?").get(providerId(requestId, "request id")) as { phase: TuiActionPhase; request_json: string; applied_revision: number | null } | null;
  }

  listTuiFindings(runId: string): TuiFindingState[] {
    const run = this.db.query("SELECT repo, pr FROM runs WHERE id = ?").get(providerId(runId, "run id")) as {
      repo: string;
      pr: number | null;
    } | null;
    if (!run) return [];
    return this.db
      .query(
        "SELECT repo, pr, fingerprint, outcome, outcome_at, learning_id, outcome_revision, outcome_action_id FROM findings WHERE repo = ? AND pr = ? ORDER BY fingerprint",
      )
      .all(normRepo(run.repo), run.pr ?? 0) as TuiFindingState[];
  }

  // biome-ignore format: all-outcomes query stays compact.
  listTuiFindingsForRepo(repo: string): TuiFindingState[] {
    return this.db.query("SELECT repo, pr, fingerprint, outcome, outcome_at, learning_id, outcome_revision, outcome_action_id FROM findings WHERE repo = ? AND outcome IS NOT NULL ORDER BY pr, fingerprint").all(normRepo(repo)) as TuiFindingState[];
  }
  // biome-ignore format: journal statements preserve compact audit views.
  prepareTuiAction(input: TuiActionRequest, locked: LearningMutationLock): TuiActionReceipt {
    assertLearningMutationLock(locked, input.learningStorePath);
    const requestId = providerId(input.requestId, "request id");
    const immutable = tuiRequest(input);
    const requestJson = canonicalJson(immutable);
    return this.db.transaction((): TuiActionReceipt => {
      const existing = this.db.query("SELECT id, phase, applied_revision, request_json FROM tui_actions WHERE request_id = ?").get(requestId) as { id: string; phase: TuiActionPhase; applied_revision: number | null; request_json: string } | null;
      if (existing) return existing.request_json === requestJson ? tuiReceipt(existing.id, existing.phase, existing.applied_revision, JSON.parse(existing.request_json) as TuiActionRequest) : { status: "conflict", actionId: existing.id, error: "request id reused with different request" };
      if (immutable.origin === "cli") {
        const run = this.getRun(input.runId);
        if (!run) throw new Error("run not found");
        const saved = this.readLocalFinding({ runId: input.runId, findingId: input.findingId, repo: run.repo });
        const request = input.request as { finding?: Finding; origin?: string; retention?: string };
        if (request?.origin !== "cli" || request.retention !== "local-only" || canonicalJson(request.finding) !== canonicalJson(saved.finding) || saved.finding.verdict === "unsure" || saved.state.outcome === "question")
          throw new Error("CLI finding authority mismatch or unresolved dispute");
      }
      const finding = this.getTuiFinding({ runId: input.runId, findingId: input.findingId });
      if (!finding) return { status: "failed", error: "finding not found for run" };
      if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) throw new Error("invalid expected outcome revision");
      if (finding.outcome_revision !== input.expectedRevision) return { status: "conflict", revision: finding.outcome_revision };
      const open = this.db.query("SELECT id FROM tui_actions WHERE repo = ? AND pr = ? AND fingerprint = ? AND phase IN ('prepared', 'undoing')").get(finding.repo, finding.pr, finding.fingerprint) as { id: string } | null;
      if (open) return { status: "conflict", actionId: open.id, revision: finding.outcome_revision, error: "target busy" };
      const id = randomUUID();
      const created = now();
      this.db.run("INSERT INTO tui_actions(id, request_id, session_id, repo, pr, fingerprint, run_id, finding_id, author, outcome, phase, expected_revision, before_json, request_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?)", [id, requestId, immutable.sessionId, finding.repo, finding.pr, finding.fingerprint, immutable.runId, immutable.findingId, immutable.author, immutable.outcome, immutable.expectedRevision, JSON.stringify({ outcome: finding.outcome, outcome_at: finding.outcome_at, learning_id: finding.learning_id }), requestJson, created, created]);
      return { status: "pending", actionId: id, revision: finding.outcome_revision, request: immutable };
    }).immediate();
  }

  recordTuiLearning(actionId: string, claimToken: string, intent: unknown): TuiActionReceipt {
    const id = providerId(actionId, "action id");
    const learning = canonicalJson(tuiLearningIntent(intent));
    const token = providerId(claimToken, "claim token");
    const row = this.db
      .query("SELECT learning_json FROM tui_actions WHERE id = ? AND phase = 'prepared' AND claim_token = ?")
      .get(id, token) as { learning_json: string | null } | null;
    if (!row) return staleTuiClaim(id);
    if (row.learning_json != null)
      return row.learning_json === learning
        ? { status: "pending", actionId: id }
        : { status: "conflict", actionId: id, error: "learning intent mismatch" };
    const result = this.db.run(
      "UPDATE tui_actions SET learning_json = ?, updated_at = ? WHERE id = ? AND phase = 'prepared' AND claim_token = ? AND learning_json IS NULL",
      [learning, now(), id, token],
    );
    return result.changes === 1 ? { status: "pending", actionId: id } : staleTuiClaim(id);
  }

  claimTuiAction(
    actionId: string,
    locked: LearningMutationLock,
    token = randomUUID(),
    nowValue = now(),
  ): string | undefined {
    const id = providerId(actionId, "action id");
    const action = this.db.query("SELECT request_json FROM tui_actions WHERE id = ?").get(id) as {
      request_json: string;
    } | null;
    if (!action) return undefined;
    assertLearningMutationLock(locked, tuiRequest(JSON.parse(action.request_json)).learningStorePath);
    const claimedAt = stamp(nowValue);
    const result = this.db.run(
      "UPDATE tui_actions SET claim_token = ?, claimed_at = ? WHERE id = ? AND (phase IN ('prepared', 'undoing') OR (phase = 'aborted' AND cleanup_pending = 1))",
      [providerId(token, "claim token"), claimedAt, id],
    );
    return result.changes === 1 ? token : undefined;
  }

  private assertTuiActionLock(actionId: string, locked: LearningMutationLock): string {
    const id = providerId(actionId, "action id");
    const action = this.db.query("SELECT request_json FROM tui_actions WHERE id = ?").get(id) as {
      request_json: string;
    } | null;
    if (action)
      assertLearningMutationLock(locked, tuiRequest(JSON.parse(action.request_json)).learningStorePath);
    return id;
  }

  releaseTuiAction(actionId: string, token: string, locked: LearningMutationLock): TuiActionReceipt {
    const id = this.assertTuiActionLock(actionId, locked);
    const result = this.db.run(
      "UPDATE tui_actions SET claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND (phase IN ('prepared', 'undoing') OR (phase = 'aborted' AND cleanup_pending = 1)) AND claim_token = ?",
      [now(), id, providerId(token, "claim token")],
    );
    return result.changes === 1 ? { status: "pending", actionId: id } : staleTuiClaim(id);
  }

  // biome-ignore format: journal claim query stays compact.
  hasTuiClaim(actionId: string, claimToken: string): boolean {
    return Boolean(
      this.db
        .query("SELECT 1 FROM tui_actions WHERE id = ? AND (phase IN ('prepared', 'undoing') OR (phase = 'aborted' AND cleanup_pending = 1)) AND claim_token = ?")
        .get(providerId(actionId, "action id"), providerId(claimToken, "claim token")),
    );
  }

  // biome-ignore format: journal ownership query stays compact.
  ownsTuiSync(actionId: string, kind: "apply" | "undo"): boolean {
    const phase = kind === "apply" ? "committed" : "undone";
    const owner = kind === "apply" ? "f.outcome_action_id = a.id" : "f.outcome_action_id IS NULL AND f.outcome_revision = a.applied_revision";
    return Boolean(
      this.db
        .query(`SELECT 1 FROM tui_actions a JOIN findings f ON f.repo = a.repo AND f.pr = a.pr AND f.fingerprint = a.fingerprint WHERE a.id = ? AND a.phase = ? AND ${owner}`)
        .get(providerId(actionId, "action id"), phase),
    );
  }

  hasCurrentTuiProjection(input: {
    repo: string;
    actionId: string;
    runId: string;
    targetFingerprint: string;
    outcome: FindingOutcome;
  }): boolean {
    return Boolean(
      this.db
        .query(
          "SELECT 1 FROM tui_actions a JOIN findings f ON f.repo = a.repo AND f.pr = a.pr AND f.fingerprint = a.fingerprint WHERE a.repo = ? AND a.id = ? AND a.run_id = ? AND a.fingerprint = ? AND a.phase = 'committed' AND a.outcome = ? AND f.outcome = a.outcome AND f.outcome_action_id = a.id AND f.outcome_revision = a.applied_revision",
        )
        .get(
          normRepo(input.repo),
          providerId(input.actionId, "action id"),
          providerId(input.runId, "run id"),
          fingerprintValue(input.targetFingerprint),
          outcome(input.outcome),
        ),
    );
  }

  // biome-ignore format: journal effect write stays compact.
  commitTuiAction(actionId: string, claimToken: string | undefined, locked: LearningMutationLock, learningSnapshot?: unknown): TuiActionReceipt {
    if (!claimToken) return staleTuiClaim(providerId(actionId, "action id"));
    const id = this.assertTuiActionLock(actionId, locked);
    const token = providerId(claimToken, "claim token");
    return this.db.transaction((): TuiActionReceipt => {
      const action = this.db.query("SELECT * FROM tui_actions WHERE id = ? AND phase = 'prepared' AND claim_token = ?").get(id, token) as TuiActionRow | null;
      if (!action) return staleTuiClaim(id);
      const learning = action.learning_json;
      if (action.outcome === "rejected" && learning == null) return { status: "failed", actionId: id, error: "learning snapshot required before rejected outcome" };
      const learningId = learning == null ? null : tuiLearningId(JSON.parse(learning));
      if (learningSnapshot !== undefined) return { status: "conflict", actionId: id, error: "learning intent must be recorded before commit" };
      const result = this.db.run("UPDATE findings SET outcome = ?, outcome_source = NULL, outcome_at = ?, learning_id = CASE WHEN ? IS NULL THEN learning_id ELSE ? END, outcome_revision = outcome_revision + 1, outcome_action_id = ? WHERE repo = ? AND pr = ? AND fingerprint = ? AND outcome_revision = ?", [action.outcome, now(), learning == null ? null : 1, learningId, id, action.repo, action.pr, action.fingerprint, action.expected_revision]);
      if (result.changes !== 1) {
        this.db.run("UPDATE tui_actions SET phase = 'aborted', claim_token = NULL, claimed_at = NULL, cleanup_pending = CASE WHEN learning_json IS NULL THEN 0 ELSE 1 END, last_error = ?, updated_at = ? WHERE id = ? AND phase = 'prepared' AND claim_token = ?", ["outcome conflict", now(), id, token]);
        return { status: "conflict", actionId: id };
      }
      const revision = action.expected_revision + 1;
      this.db.run("UPDATE tui_actions SET phase = 'committed', applied_revision = ?, learning_json = ?, claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND phase = 'prepared' AND claim_token = ?", [revision, learning, now(), id, token]);
      return { status: "committed", actionId: id, revision, runId: action.run_id, repo: action.repo, pr: action.pr, fingerprint: action.fingerprint, findingId: action.finding_id, outcome: action.outcome };
    }).immediate();
  }

  prepareLastTuiUndo(
    input: { repo: string; sessionId: string },
    locked: LearningMutationLock,
  ): TuiActionReceipt {
    const repo = normRepo(input.repo);
    const sessionId = providerId(input.sessionId, "session id");
    // biome-ignore format: atomic latest-action undo CAS stays compact.
    return this.db
      .transaction((): TuiActionReceipt => {
        const action = this.db
          .query("SELECT * FROM tui_actions WHERE repo = ? AND phase = 'committed' AND json_extract(request_json, '$.sessionId') = ? ORDER BY updated_at DESC, rowid DESC LIMIT 1")
          .get(repo, sessionId) as TuiActionRow | null;
        if (!action) return { status: "failed", error: "no committed action" };
        assertLearningMutationLock(locked, tuiRequest(JSON.parse(action.request_json)).learningStorePath);
        // biome-ignore format: latest-action CAS row type stays compact.
        const finding = this.db
          .query("SELECT outcome_revision, outcome_action_id, outcome FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?")
          .get(action.repo, action.pr, action.fingerprint) as {
            outcome_revision: number;
            outcome_action_id: string | null;
            outcome: FindingOutcome | null;
        } | null;
        if (
          !finding ||
          finding.outcome_revision !== action.applied_revision ||
          finding.outcome_action_id !== action.id
        )
          return { status: "conflict", actionId: action.id, ...(finding ? { revision: finding.outcome_revision } : {}) };
        const token = randomUUID();
        const claimed = this.db.run(
          "UPDATE tui_actions SET phase = 'undoing', session_id = ?, expected_revision = ?, claim_token = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND phase = 'committed'",
          [sessionId, finding.outcome_revision, token, now(), now(), action.id],
        );
        const before = JSON.parse(action.before_json) as { outcome: FindingOutcome | null };
        return claimed.changes === 1
          ? {
              ...tuiActionReceipt(action.id, "undoing", finding.outcome_revision, action),
              claimToken: token,
              priorOutcome: finding.outcome as FindingOutcome | null,
              restoredOutcome: before.outcome,
            }
          : staleTuiClaim(action.id);
      })
      .immediate();
  }

  // biome-ignore format: journal statements preserve compact audit views.
  prepareTuiUndo(actionId: string, sessionId: string, expectedRevision: number, locked: LearningMutationLock): TuiActionReceipt {
    const stored = this.db.query("SELECT request_json FROM tui_actions WHERE id = ?").get(providerId(actionId, "action id")) as { request_json: string } | null;
    if (!stored) return { status: "failed", error: "action not found" };
    assertLearningMutationLock(locked, tuiRequest(JSON.parse(stored.request_json)).learningStorePath);
    const id = providerId(actionId, "action id");
    if (!Number.isInteger(expectedRevision) || expectedRevision < 0) throw new Error("invalid expected outcome revision");
    return this.db.transaction((): TuiActionReceipt => {
      const action = this.db.query("SELECT * FROM tui_actions WHERE id = ?").get(id) as TuiActionRow | null;
      if (!action) return { status: "failed", error: "action not found" };
      if (action.phase === "undoing") return { status: "pending", actionId: id, ...(action.applied_revision == null ? {} : { revision: action.applied_revision }), error: "action busy" };
      if (action.phase !== "committed") return { status: "failed", actionId: id, error: `action is ${action.phase}` };
      const row = this.db.query("SELECT outcome_revision, outcome_action_id FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?").get(action.repo, action.pr, action.fingerprint) as { outcome_revision: number; outcome_action_id: string | null } | null;
      if (!row || row.outcome_revision !== expectedRevision || row.outcome_action_id !== id) return { status: "conflict", ...(row ? { revision: row.outcome_revision } : {}) };
      const token = randomUUID();
      const claimed = this.db.run("UPDATE tui_actions SET phase = 'undoing', session_id = ?, expected_revision = ?, claim_token = ?, claimed_at = ?, updated_at = ? WHERE id = ? AND phase = 'committed'", [providerId(sessionId, "session id"), expectedRevision, token, now(), now(), id]);
      return claimed.changes === 1 ? { status: "pending", actionId: id, revision: expectedRevision, claimToken: token } : staleTuiClaim(id);
    }).immediate();
  }

  // biome-ignore format: journal release query stays compact.
  releaseTuiUndo(actionId: string, claimToken: string, locked: LearningMutationLock, error: string): TuiActionReceipt {
    const id = this.assertTuiActionLock(actionId, locked);
    const result = this.db.run("UPDATE tui_actions SET phase = 'committed', claim_token = NULL, claimed_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND phase = 'undoing' AND claim_token = ?", [boundedText(error, "action error", 2_000), now(), id, providerId(claimToken, "claim token")]);
    return result.changes === 1 ? { status: "pending", actionId: id } : staleTuiClaim(id);
  }

  // biome-ignore format: journal statements preserve compact audit views.
  commitTuiUndo(actionId: string, claimToken: string | undefined, locked: LearningMutationLock): TuiActionReceipt {
    if (!claimToken) return staleTuiClaim(providerId(actionId, "action id"));
    const id = this.assertTuiActionLock(actionId, locked);
    const token = providerId(claimToken, "claim token");
    return this.db.transaction((): TuiActionReceipt => {
      const action = this.db.query("SELECT * FROM tui_actions WHERE id = ? AND phase = 'undoing' AND claim_token = ?").get(id, token) as TuiActionRow | null;
      if (!action) return staleTuiClaim(id);
      const before = JSON.parse(action.before_json) as { outcome: FindingOutcome | null; outcome_at: string | null; learning_id: string | null };
      const result = this.db.run("UPDATE findings SET outcome = ?, outcome_source = NULL, outcome_at = ?, learning_id = ?, outcome_revision = outcome_revision + 1, outcome_action_id = NULL WHERE repo = ? AND pr = ? AND fingerprint = ? AND outcome_revision = ? AND outcome_action_id = ?", [before.outcome, before.outcome_at, before.learning_id, action.repo, action.pr, action.fingerprint, action.expected_revision, id]);
      if (result.changes !== 1) {
        this.db.run("UPDATE tui_actions SET phase = 'committed', claim_token = NULL, claimed_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND phase = 'undoing' AND claim_token = ?", ["undo conflict", now(), id, token]);
        return { status: "conflict", actionId: id };
      }
      const revision = action.expected_revision + 1;
      this.db.run("UPDATE tui_actions SET phase = 'undone', applied_revision = ?, claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND phase = 'undoing' AND claim_token = ?", [revision, now(), id, token]);
      return { status: "committed", actionId: id, revision, runId: action.run_id, repo: action.repo, pr: action.pr, fingerprint: action.fingerprint, findingId: action.finding_id, outcome: before.outcome };
    }).immediate();
  }

  // biome-ignore format: journal abort query stays compact.
  abortTuiAction(actionId: string, claimToken: string | undefined, locked: LearningMutationLock, error = "released"): TuiActionReceipt {
    if (!claimToken) return staleTuiClaim(providerId(actionId, "action id"));
    const id = this.assertTuiActionLock(actionId, locked);
    const result = this.db.run("UPDATE tui_actions SET phase = 'aborted', claim_token = NULL, claimed_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND phase IN ('prepared', 'undoing') AND claim_token = ?", [boundedText(error, "action error", 2_000), now(), id, providerId(claimToken, "claim token")]);
    return result.changes === 1 ? { status: "failed", actionId: id, error } : staleTuiClaim(id);
  }

  // biome-ignore format: journal recovery query stays compact.
  listPendingTuiActions(repo: string): PendingTuiAction[] {
    return this.db.query("SELECT id, repo, pr, fingerprint, phase, before_json, request_json, learning_json, apply_synced, undo_synced, cleanup_pending, cleanup_conflict, retention_version FROM tui_actions WHERE repo = ? AND (phase IN ('prepared', 'undoing') OR cleanup_pending = 1 OR cleanup_conflict = 1 OR (phase IN ('committed', 'undone') AND ((phase = 'committed' AND apply_synced = 0) OR (phase = 'undone' AND undo_synced = 0) OR retention_version < 2))) ORDER BY created_at").all(normRepo(repo)) as PendingTuiAction[];
  }

  // Cleanup is terminal immediately; recovery can never reapply this action.
  markTuiCleanup(
    actionId: string,
    claimToken: string,
    locked: LearningMutationLock,
    snapshot: unknown,
    error: string,
  ): TuiActionReceipt {
    const id = this.assertTuiActionLock(actionId, locked);
    const learning = canonicalJson(tuiLearningIntent(snapshot));
    const token = providerId(claimToken, "claim token");
    const result = this.db.run(
      "UPDATE tui_actions SET phase = 'aborted', learning_json = COALESCE(learning_json, ?), cleanup_pending = 1, cleanup_conflict = 0, last_error = ?, updated_at = ? WHERE id = ? AND phase = 'prepared' AND claim_token = ?",
      [learning, boundedText(error, "action error", 2_000), now(), id, token],
    );
    return result.changes === 1 ? { status: "pending", actionId: id } : staleTuiClaim(id);
  }

  // biome-ignore format: journal cleanup query stays compact.
  resolveTuiCleanup(actionId: string, claimToken: string, locked: LearningMutationLock, conflict = false): TuiActionReceipt {
    const id = this.assertTuiActionLock(actionId, locked);
    const result = this.db.run("UPDATE tui_actions SET cleanup_pending = 0, cleanup_conflict = ?, claim_token = NULL, claimed_at = NULL, last_error = CASE WHEN ? THEN 'learning changed' ELSE last_error END, updated_at = ? WHERE id = ? AND phase = 'aborted' AND cleanup_pending = 1 AND claim_token = ?", [conflict ? 1 : 0, conflict ? 1 : 0, now(), id, providerId(claimToken, "claim token")]);
    return result.changes === 1 ? { status: conflict ? "conflict" : "failed", actionId: id } : staleTuiClaim(id);
  }

  // biome-ignore format: journal sync write stays compact.
  recordTuiSync(input: { actionId: string; kind: "apply" | "undo"; synced: boolean; error?: string | null }): TuiActionReceipt {
    const id = providerId(input.actionId, "action id");
    const column = input.kind === "apply" ? "apply_synced" : "undo_synced";
    const phase = input.kind === "apply" ? "committed" : "undone";
    const result = this.db.run(`UPDATE tui_actions SET ${column} = ?, retention_version = CASE WHEN ? THEN 2 ELSE retention_version END, last_error = ?, updated_at = ? WHERE id = ? AND phase = ? AND EXISTS (SELECT 1 FROM findings f WHERE f.repo = tui_actions.repo AND f.pr = tui_actions.pr AND f.fingerprint = tui_actions.fingerprint AND ${input.kind === "apply" ? "f.outcome_action_id = tui_actions.id" : "f.outcome_action_id IS NULL AND f.outcome_revision = tui_actions.applied_revision"})`, [input.synced ? 1 : 0, input.synced ? 1 : 0, input.error == null ? null : boundedText(input.error, "sync error", 2_000), now(), id, phase]);
    if (result.changes !== 1) return staleTuiClaim(id);
    const row = this.db.query("SELECT phase, applied_revision FROM tui_actions WHERE id = ?").get(id) as { phase: TuiActionPhase; applied_revision: number | null };
    return tuiReceipt(id, row.phase, row.applied_revision);
  }

  advanceFindingCursor(input: {
    repo: string;
    pr: number;
    fingerprint: string;
    expected_last_seen_comment_id?: string | null;
    expected_last_seen_at?: string | null;
    last_seen_comment_id: string;
    last_seen_at?: string;
  }): boolean {
    const repo = normRepo(input.repo);
    const prNumber = pr(input.pr);
    const fingerprint = fingerprintValue(input.fingerprint);
    const expectedAt = optStamp(input.expected_last_seen_at ?? null);
    const expectedId = optProviderId(input.expected_last_seen_comment_id, "expected_last_seen_comment_id");
    const seenAt = stamp(input.last_seen_at ?? now());
    const commentId = providerId(input.last_seen_comment_id, "last_seen_comment_id");
    const result = this.db.run(
      "UPDATE findings SET last_seen_comment_id = ?, last_seen_at = ? WHERE repo = ? AND pr = ? AND fingerprint = ? AND ((last_seen_at IS NULL AND ? IS NULL) OR last_seen_at = ?) AND ((last_seen_comment_id IS NULL AND ? IS NULL) OR last_seen_comment_id = ?)",
      [commentId, seenAt, repo, prNumber, fingerprint, expectedAt, expectedAt, expectedId, expectedId],
    );
    if (result.changes === 1) return true;
    const exists = this.db
      .query("SELECT 1 FROM findings WHERE repo = ? AND pr = ? AND fingerprint = ?")
      .get(repo, prNumber, fingerprint);
    if (!exists) throw new Error(`finding not found: ${input.fingerprint}`);
    return false;
  }

  claimFeedback(input: { repo: string; pr: number; owner: string; now?: string; leaseMs?: number }): boolean {
    const claimed = stamp(input.now ?? now());
    const expiresBefore = new Date(Date.parse(claimed) - (input.leaseMs ?? 5 * 60 * 1000)).toISOString();
    const result = this.db.run(
      `INSERT INTO feedback_claims(repo, pr, owner, claimed_at, renewed_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repo, pr) DO UPDATE SET owner = excluded.owner, claimed_at = excluded.claimed_at, renewed_at = excluded.renewed_at
      WHERE feedback_claims.renewed_at < ?`,
      [
        normRepo(input.repo),
        pr(input.pr),
        providerId(input.owner, "feedback owner"),
        claimed,
        claimed,
        expiresBefore,
      ],
    );
    return result.changes === 1;
  }

  renewFeedbackClaim(input: { repo: string; pr: number; owner: string; now?: string }): boolean {
    const result = this.db.run(
      "UPDATE feedback_claims SET renewed_at = ? WHERE repo = ? AND pr = ? AND owner = ?",
      [
        stamp(input.now ?? now()),
        normRepo(input.repo),
        pr(input.pr),
        providerId(input.owner, "feedback owner"),
      ],
    );
    return result.changes === 1;
  }

  releaseFeedbackClaim(input: { repo: string; pr: number; owner: string }): void {
    this.db.run("DELETE FROM feedback_claims WHERE repo = ? AND pr = ? AND owner = ?", [
      normRepo(input.repo),
      pr(input.pr),
      providerId(input.owner, "feedback owner"),
    ]);
  }

  // biome-ignore format: keep terminal persistence contract compact.
  recordSuccessfulPost(input: {
    repo: string;
    pr: number;
    head_sha: string;
    summary_comment_id: string;
    run_id: string;
    findings: PostedFinding[];
    findings_n?: number;
    finished_at?: string;
    tokens_est?: number;
    cached_input_tokens?: number;
    tokens_input?: number;
    tokens_cache_read?: number;
    tokens_cache_write?: number;
    tokens_output?: number;
    tokens_reasoning?: number;
    prefix_cache_hits?: number;
    prefix_cache_measured?: number;
    cost_usd?: number | null;
    cost_complete?: boolean;
  cost_components?: CostComponents;
  stage_attempts?: StageCostRecord[];
    static_pending?: boolean;
    profile?: string;
    chunks?: number;
    samples?: number;
    instances?: ReviewerInstanceStats[];
    skipped?: ReviewerSkippedStats;
    summary_markdown?: string;
    fix_checks?: number;
    dropped_low?: number;
    inline_overflow?: number;
    chunks_reused?: number;
    cache?: CacheSummary;
    tasks_reused?: number;
    tasks_total?: number;
    status?: "completed" | "partial" | "refused";
    planned?: number;
    completed?: number;
    successful?: number;
    failed?: number;
    timed_out?: number;
    finalized_after_cap?: number;
    continuity?: ReviewedPostContinuity;
  }): void {
    const status = input.status ?? "completed";
    const continuity = reviewedPostContinuity(input.continuity);
    const headSha = sha(input.head_sha);
    this.db
      .transaction(() => {
        const repo = normRepo(input.repo);
        const prNumber = pr(input.pr);
        this.upsertPr(
          repo,
          prNumber,
          status === "completed" ? headSha : null,
          providerId(input.summary_comment_id, "summary_comment_id"),
          input.static_pending ?? false,
          input.summary_markdown ?? null,
        );
        // A new posted attempt supersedes any prior no-op receipt, including partial posts.
        this.db.run(
          "UPDATE prs SET last_polled_nothing_reviewed_sha = NULL WHERE repo = ? AND number = ?",
          [repo, prNumber],
        );
        if (status === "completed")
          this.db.run(
            "UPDATE prs SET last_reviewed_base_sha = ?, last_reviewed_tree = ?, reviewed_blobs_json = ?, last_reviewed_profile = ? WHERE repo = ? AND number = ?",
            [continuity.base_sha, continuity.tree_sha, continuity.blobs_json, input.profile ?? null, repo, prNumber],
          );
        for (const item of input.findings) this.upsertFinding(repo, prNumber, item);
        this.finishPostedRun(input.run_id, repo, prNumber, {
          ...(input.finished_at ? { finished_at: input.finished_at } : {}),
          ...(input.tokens_est === undefined ? {} : { tokens_est: input.tokens_est }),
          ...(input.cached_input_tokens === undefined
            ? {}
            : { cached_input_tokens: input.cached_input_tokens }),
          ...(input.tokens_input === undefined ? {} : { tokens_input: input.tokens_input }),
          ...(input.tokens_cache_read === undefined ? {} : { tokens_cache_read: input.tokens_cache_read }),
          ...(input.tokens_cache_write === undefined ? {} : { tokens_cache_write: input.tokens_cache_write }),
          ...(input.tokens_output === undefined ? {} : { tokens_output: input.tokens_output }),
          ...(input.tokens_reasoning === undefined ? {} : { tokens_reasoning: input.tokens_reasoning }),
          ...(input.cost_usd === undefined ? {} : { cost_usd: input.cost_usd }),
          ...(input.cost_complete === undefined ? {} : { cost_complete: input.cost_complete }),
          ...(input.cost_components === undefined ? {} : { cost_components: input.cost_components }),
          ...(input.stage_attempts === undefined ? {} : { stage_attempts: input.stage_attempts }),
          findings_n: input.findings_n ?? input.findings.length,
          ...(input.status === undefined ? {} : { status: input.status }),
          ...(input.planned === undefined ? {} : { planned: input.planned }),
          ...(input.completed === undefined ? {} : { completed: input.completed }),
          ...(input.successful === undefined ? {} : { successful: input.successful }),
          ...(input.failed === undefined ? {} : { failed: input.failed }),
          ...(input.timed_out === undefined ? {} : { timed_out: input.timed_out }),
          ...(input.finalized_after_cap === undefined ? {} : { finalized_after_cap: input.finalized_after_cap }),
          ...(input.profile === undefined ? {} : { profile: input.profile }),
          ...(input.chunks === undefined ? {} : { chunks: input.chunks }),
          ...(input.chunks_reused === undefined ? {} : { chunks_reused: input.chunks_reused }),
          ...(input.cache === undefined ? {} : { cache: input.cache }),
          ...(input.tasks_reused === undefined ? {} : { tasks_reused: input.tasks_reused }),
          ...(input.tasks_total === undefined ? {} : { tasks_total: input.tasks_total }),
          ...(input.samples === undefined ? {} : { samples: input.samples }),
          ...(input.instances === undefined ? {} : { instances: input.instances }),
          ...(input.skipped === undefined ? {} : { skipped: input.skipped }),
          ...(input.fix_checks === undefined ? {} : { fix_checks: input.fix_checks }),
          ...(input.dropped_low === undefined ? {} : { dropped_low: input.dropped_low }),
          ...(input.inline_overflow === undefined ? {} : { inline_overflow: input.inline_overflow }),
          ...(input.prefix_cache_hits === undefined ? {} : { prefix_cache_hits: input.prefix_cache_hits }),
          ...(input.prefix_cache_measured === undefined ? {} : { prefix_cache_measured: input.prefix_cache_measured }),
        });
      })
      .immediate();
  }

  private upsertPr(
    repo: string,
    number: number,
    lastSha: string | null,
    summaryId: string | null,
    staticPending?: boolean,
    summaryMarkdown?: string | null,
    lastPolledSha?: string | null,
  ): void {
    this.db.run(
      `INSERT INTO prs(repo, number, last_reviewed_sha, summary_comment_id, last_polled_sha, updated_at, static_pending, summary_markdown) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 0), ?)
      ON CONFLICT(repo, number) DO UPDATE SET last_reviewed_sha = COALESCE(excluded.last_reviewed_sha, prs.last_reviewed_sha), summary_comment_id = COALESCE(excluded.summary_comment_id, prs.summary_comment_id), last_polled_sha = COALESCE(excluded.last_polled_sha, prs.last_polled_sha), updated_at = excluded.updated_at, static_pending = COALESCE(?, prs.static_pending), summary_markdown = COALESCE(excluded.summary_markdown, prs.summary_markdown)`,
      [
        repo,
        number,
        lastSha,
        summaryId,
        lastPolledSha ?? null,
        now(),
        staticPending == null ? null : staticPending ? 1 : 0,
        summaryMarkdown ?? null,
        staticPending == null ? null : staticPending ? 1 : 0,
      ],
    );
  }

  private upsertFinding(repo: string, prNumber: number, item: PostedFinding): void {
    const f = item.finding;
    const fp = fingerprintValue(f.fingerprint);
    severity(f.severity);
    this.db.run(
      `INSERT INTO findings(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, current_sha, current_blob)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      ON CONFLICT(repo, pr, fingerprint) DO UPDATE SET comment_id = excluded.comment_id, thread_id = COALESCE(excluded.thread_id, findings.thread_id), last_seen_comment_id = COALESCE(excluded.last_seen_comment_id, findings.last_seen_comment_id), posted_at = excluded.posted_at, current_sha = COALESCE(excluded.current_sha, findings.current_sha), current_blob = COALESCE(excluded.current_blob, findings.current_blob)`,
      [
        fp,
        repo,
        prNumber,
        path(f.file),
        line(f.line),
        f.rule_id ?? null,
        f.severity,
        providerId(item.comment_id, "comment_id"),
        optProviderId(item.thread_id, "thread_id"),
        optProviderId(item.last_seen_comment_id, "last_seen_comment_id"),
        now(),
        item.current_sha === undefined ? null : sha(item.current_sha),
        item.current_blob === undefined ? null : sha(item.current_blob),
      ],
    );
  }

  private finishPostedRun(
    idValue: string,
    repo: string,
    prNumber: number,
    input: Omit<FinishRunInput, "status" | "models" | "verifier_reused"> & {
      status?: "completed" | "partial" | "refused";
    },
  ): void {
    const current = this.getRun(idValue);
    if (!current) throw new Error(`run not found for posted PR: ${idValue}`);
    cacheFields(input, current);
    const counts = taskCounts(input, current);
    const finished = stamp(input.finished_at ?? now());
    const result = this.db.run(
      "UPDATE runs SET finished_at = ?, updated_at = ?, pid = NULL, status = ?, tokens_est = COALESCE(?, tokens_est), cached_input_tokens = COALESCE(?, cached_input_tokens), tokens_input = COALESCE(?, tokens_input), tokens_cache_read = COALESCE(?, tokens_cache_read), tokens_cache_write = COALESCE(?, tokens_cache_write), tokens_output = COALESCE(?, tokens_output), tokens_reasoning = COALESCE(?, tokens_reasoning), cost_usd = COALESCE(?, cost_usd), cost_complete = COALESCE(?, cost_complete), stage_attempts_json = COALESCE(?, stage_attempts_json), cost_components_json = COALESCE(?, cost_components_json), findings_n = COALESCE(?, findings_n), profile = COALESCE(?, profile), chunks = COALESCE(?, chunks), chunks_reused = COALESCE(?, chunks_reused), cache_status = COALESCE(?, cache_status), tasks_reused = COALESCE(?, tasks_reused), tasks_total = COALESCE(?, tasks_total), samples = COALESCE(?, samples), planned = ?, completed = ?, successful = ?, failed = ?, timed_out = COALESCE(?, timed_out), finalized_after_cap = COALESCE(?, finalized_after_cap), instance_stats_json = COALESCE(?, instance_stats_json), skipped_json = COALESCE(?, skipped_json), fix_checks = COALESCE(?, fix_checks), dropped_low = COALESCE(?, dropped_low), inline_overflow = COALESCE(?, inline_overflow), prefix_cache_hits = COALESCE(?, prefix_cache_hits), prefix_cache_measured = COALESCE(?, prefix_cache_measured) WHERE id = ? AND repo = ? AND pr = ?",
      [
        finished,
        finished,
        input.status ?? "completed",
        input.tokens_est == null ? null : nat(input.tokens_est),
        input.cached_input_tokens == null ? null : nat(input.cached_input_tokens),
        input.tokens_input == null ? null : nat(input.tokens_input),
        input.tokens_cache_read == null ? null : nat(input.tokens_cache_read),
        input.tokens_cache_write == null ? null : nat(input.tokens_cache_write),
        input.tokens_output == null ? null : nat(input.tokens_output),
        input.tokens_reasoning == null ? null : nat(input.tokens_reasoning),
        input.cost_usd === undefined ? null : input.cost_usd,
        input.cost_complete == null ? null : input.cost_complete ? 1 : 0,
        stageCostsJson(input.stage_attempts),
        costComponentsJson(input.cost_components),
        input.findings_n == null ? null : nat(input.findings_n),
        input.profile == null ? null : profile(input.profile),
        input.chunks == null ? null : nat(input.chunks),
        input.chunks_reused == null ? null : nat(input.chunks_reused),
        input.cache === undefined ? null : cacheSummaryJson(input.cache),
        input.tasks_reused == null ? null : nat(input.tasks_reused),
        input.tasks_total == null ? null : nat(input.tasks_total),
        input.samples == null ? null : nat(input.samples),
        counts.planned,
        counts.completed,
        counts.successful,
        counts.failed,
        input.timed_out == null ? null : nat(input.timed_out),
        input.finalized_after_cap == null ? null : nat(input.finalized_after_cap),
        input.instances == null ? null : instanceStatsJson(input.instances),
        input.skipped == null ? null : skippedStatsJson(input.skipped),
        input.fix_checks == null ? null : nat(input.fix_checks),
        input.dropped_low == null ? null : nat(input.dropped_low),
        input.inline_overflow == null ? null : nat(input.inline_overflow),
        ...prefixCacheCounts(input, current),
        providerId(idValue, "run id"),
        repo,
        prNumber,
      ],
    );
    if (result.changes === 0) throw new Error(`run not found for posted PR: ${idValue}`);
    if (input.instances) this.replaceReviewerInstances(idValue, input.instances);
  }

  private migrate(): void {
    const fast = this.diagnostics().userVersion;
    if (fast > VERSION) throw new Error(`unsupported state db version: ${fast}`);
    const rebuildFindings = this.findingsCommentIdIsNotNull();
    if (rebuildFindings) this.db.exec("PRAGMA foreign_keys = OFF");
    try {
      this.db.exec("BEGIN IMMEDIATE");
      const current = this.diagnostics().userVersion;
      if (current > VERSION) throw new Error(`unsupported state db version: ${current}`);
      this.applyMigrations(current);
      if (rebuildFindings) this.rebuildFindings();
      if (rebuildFindings && this.db.query("PRAGMA foreign_key_check").all().length > 0)
        throw new Error("findings rebuild foreign key check failed");
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Preserve original migration failure; rollback can fail after implicit abort.
      }
      throw error;
    } finally {
      if (rebuildFindings) {
        this.db.exec("PRAGMA foreign_keys = ON");
        // biome-ignore lint/correctness/noUnsafeFinally: foreign-key restoration must occur on both paths.
        if (this.diagnostics().foreignKeys !== 1) throw new Error("failed to restore foreign keys");
      }
    }
  }

  private findingsCommentIdIsNotNull(): boolean {
    return (this.db.query("PRAGMA table_info(findings)").all() as { name: string; notnull: number }[]).some(
      (column) => column.name === "comment_id" && column.notnull === 1,
    );
  }

  private rebuildFindings(): void {
    // Only pre-§14x rows reach this rebuild, so current_blob is necessarily absent.
    this.db.exec(`CREATE TABLE findings_new (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_source TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, current_line INTEGER, current_path TEXT, current_sha TEXT, current_blob TEXT, fix_notified INTEGER NOT NULL DEFAULT 0, fix_pending_effect TEXT, outcome_revision INTEGER NOT NULL DEFAULT 0, outcome_action_id TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
      INSERT INTO findings_new(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, outcome_source, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, current_blob, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id) SELECT fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, NULL, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, NULL, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id FROM findings;
      DROP TABLE findings;
      ALTER TABLE findings_new RENAME TO findings;
      CREATE INDEX findings_repo_outcome_idx ON findings(repo, outcome);`);
  }

  private applyMigrations(current: number): void {
    if (current === 0) {
      this.db.exec(`CREATE TABLE IF NOT EXISTS prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));
        CREATE TABLE IF NOT EXISTS findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_source TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, current_line INTEGER, current_path TEXT, current_sha TEXT, fix_notified INTEGER NOT NULL DEFAULT 0, fix_pending_effect TEXT, outcome_revision INTEGER NOT NULL DEFAULT 0, outcome_action_id TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, tokens_input INTEGER NOT NULL DEFAULT 0, tokens_cache_read INTEGER NOT NULL DEFAULT 0, tokens_cache_write INTEGER NOT NULL DEFAULT 0, tokens_output INTEGER NOT NULL DEFAULT 0, tokens_reasoning INTEGER NOT NULL DEFAULT 0, cost_usd REAL, cost_complete INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, chunks_reused INTEGER NOT NULL DEFAULT 0, cache_status TEXT, tasks_reused INTEGER NOT NULL DEFAULT 0, tasks_total INTEGER NOT NULL DEFAULT 0, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}', planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, successful INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, timed_out INTEGER, finalized_after_cap INTEGER, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, pid INTEGER, status TEXT NOT NULL DEFAULT 'running', model_stats_json TEXT NOT NULL DEFAULT '{}', verifier_reused INTEGER NOT NULL DEFAULT 0, fix_checks INTEGER NOT NULL DEFAULT 0, dropped_low INTEGER NOT NULL DEFAULT 0, inline_overflow INTEGER NOT NULL DEFAULT 0, bench_recall REAL, bench_precision REAL, bench_coverage REAL, bench_golden_digest TEXT, bench_status TEXT);`);
    }
    if (current < 2 && !this.hasColumn("findings", "last_seen_at"))
      this.db.exec("ALTER TABLE findings ADD COLUMN last_seen_at TEXT");
    if (current < 4) {
      if (!this.hasColumn("prs", "static_pending"))
        this.db.exec("ALTER TABLE prs ADD COLUMN static_pending INTEGER NOT NULL DEFAULT 0");
      if (!this.hasColumn("prs", "summary_markdown"))
        this.db.exec("ALTER TABLE prs ADD COLUMN summary_markdown TEXT");
    }
    if (current < 5 && !this.hasColumn("prs", "last_polled_sha"))
      this.db.exec("ALTER TABLE prs ADD COLUMN last_polled_sha TEXT");
    if (current < 6) {
      if (!this.hasColumn("runs", "profile"))
        this.db.exec("ALTER TABLE runs ADD COLUMN profile TEXT NOT NULL DEFAULT 'standard'");
      if (!this.hasColumn("runs", "chunks"))
        this.db.exec("ALTER TABLE runs ADD COLUMN chunks INTEGER NOT NULL DEFAULT 1");
      if (!this.hasColumn("runs", "samples"))
        this.db.exec("ALTER TABLE runs ADD COLUMN samples INTEGER NOT NULL DEFAULT 1");
      if (!this.hasColumn("runs", "instance_stats_json"))
        this.db.exec("ALTER TABLE runs ADD COLUMN instance_stats_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (current < 7)
      this.db.exec(
        "CREATE TABLE IF NOT EXISTS github_installations (repo TEXT PRIMARY KEY, installation_id INTEGER NOT NULL, updated_at TEXT NOT NULL)",
      );
    if (current < 8 && !this.hasColumn("runs", "skipped_json"))
      this.db.exec("ALTER TABLE runs ADD COLUMN skipped_json TEXT NOT NULL DEFAULT '{}'");
    if (current < 9) {
      if (!this.hasColumn("runs", "planned"))
        this.db.exec("ALTER TABLE runs ADD COLUMN planned INTEGER NOT NULL DEFAULT 0");
      if (!this.hasColumn("runs", "completed"))
        this.db.exec("ALTER TABLE runs ADD COLUMN completed INTEGER NOT NULL DEFAULT 0");
      if (!this.hasColumn("runs", "updated_at")) this.db.exec("ALTER TABLE runs ADD COLUMN updated_at TEXT");
      if (!this.hasColumn("runs", "pid")) this.db.exec("ALTER TABLE runs ADD COLUMN pid INTEGER");
      if (!this.hasColumn("runs", "status")) {
        this.db.exec("ALTER TABLE runs ADD COLUMN status TEXT NOT NULL DEFAULT 'running'");
        this.db.exec(
          "UPDATE runs SET status = CASE WHEN finished_at IS NULL THEN 'running' ELSE 'completed' END",
        );
      }
      this.db.exec(
        "UPDATE runs SET updated_at = COALESCE(updated_at, finished_at, started_at) WHERE updated_at IS NULL",
      );
    }
    if (current < 10 && !this.hasColumn("runs", "model_stats_json"))
      this.db.exec("ALTER TABLE runs ADD COLUMN model_stats_json TEXT NOT NULL DEFAULT '{}'");
    if (current < 11 && !this.hasColumn("runs", "verifier_reused"))
      this.db.exec("ALTER TABLE runs ADD COLUMN verifier_reused INTEGER NOT NULL DEFAULT 0");
    if (current < 12 && !this.hasColumn("runs", "cached_input_tokens"))
      this.db.exec("ALTER TABLE runs ADD COLUMN cached_input_tokens INTEGER NOT NULL DEFAULT 0");
    if (current < 14 && !this.hasColumn("findings", "current_line")) {
      this.db.exec("ALTER TABLE findings ADD COLUMN current_line INTEGER");
      this.db.exec("ALTER TABLE findings ADD COLUMN current_path TEXT");
      this.db.exec("ALTER TABLE findings ADD COLUMN current_sha TEXT");
      this.db.exec("ALTER TABLE findings ADD COLUMN fix_notified INTEGER NOT NULL DEFAULT 0");
      this.db.exec("ALTER TABLE findings ADD COLUMN fix_pending_effect TEXT");
    }
    if (current < 15 && !this.hasColumn("runs", "fix_checks"))
      this.db.exec("ALTER TABLE runs ADD COLUMN fix_checks INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "dropped_low"))
      this.db.exec("ALTER TABLE runs ADD COLUMN dropped_low INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "inline_overflow"))
      this.db.exec("ALTER TABLE runs ADD COLUMN inline_overflow INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "chunks_reused"))
      this.db.exec("ALTER TABLE runs ADD COLUMN chunks_reused INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "cache_status"))
      this.db.exec("ALTER TABLE runs ADD COLUMN cache_status TEXT");
    if (!this.hasColumn("runs", "tasks_reused"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tasks_reused INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "tasks_total"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tasks_total INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "successful"))
      this.db.exec("ALTER TABLE runs ADD COLUMN successful INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "failed"))
      this.db.exec("ALTER TABLE runs ADD COLUMN failed INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "timed_out")) this.db.exec("ALTER TABLE runs ADD COLUMN timed_out INTEGER");
    if (!this.hasColumn("runs", "finalized_after_cap"))
      this.db.exec("ALTER TABLE runs ADD COLUMN finalized_after_cap INTEGER");
    if (!this.hasColumn("runs", "prefix_cache_hits"))
      this.db.exec("ALTER TABLE runs ADD COLUMN prefix_cache_hits INTEGER");
    if (!this.hasColumn("runs", "prefix_cache_measured"))
      this.db.exec("ALTER TABLE runs ADD COLUMN prefix_cache_measured INTEGER");
    if (!this.hasColumn("runs", "tokens_input"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tokens_input INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "tokens_cache_read"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tokens_cache_read INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "tokens_cache_write"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tokens_cache_write INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "tokens_output"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tokens_output INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "tokens_reasoning"))
      this.db.exec("ALTER TABLE runs ADD COLUMN tokens_reasoning INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "cost_usd")) this.db.exec("ALTER TABLE runs ADD COLUMN cost_usd REAL");
    if (!this.hasColumn("runs", "cost_complete"))
      this.db.exec("ALTER TABLE runs ADD COLUMN cost_complete INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("runs", "stage_attempts_json"))
      this.db.exec("ALTER TABLE runs ADD COLUMN stage_attempts_json TEXT");
    if (!this.hasColumn("runs", "cost_components_json"))
      this.db.exec("ALTER TABLE runs ADD COLUMN cost_components_json TEXT");
    if (!this.hasColumn("runs", "bench_recall"))
      this.db.exec("ALTER TABLE runs ADD COLUMN bench_recall REAL");
    if (!this.hasColumn("runs", "bench_precision"))
      this.db.exec("ALTER TABLE runs ADD COLUMN bench_precision REAL");
    if (!this.hasColumn("runs", "bench_coverage"))
      this.db.exec("ALTER TABLE runs ADD COLUMN bench_coverage REAL");
    if (!this.hasColumn("runs", "bench_golden_digest"))
      this.db.exec("ALTER TABLE runs ADD COLUMN bench_golden_digest TEXT");
    if (!this.hasColumn("runs", "bench_status"))
      this.db.exec("ALTER TABLE runs ADD COLUMN bench_status TEXT");
    if (!this.hasColumn("findings", "outcome_revision"))
      this.db.exec("ALTER TABLE findings ADD COLUMN outcome_revision INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("findings", "outcome_action_id"))
      this.db.exec("ALTER TABLE findings ADD COLUMN outcome_action_id TEXT");
    if (!this.hasColumn("prs", "last_polled_nothing_reviewed_sha"))
      this.db.exec("ALTER TABLE prs ADD COLUMN last_polled_nothing_reviewed_sha TEXT");
    if (!this.hasColumn("prs", "last_attempted_sha")) {
      this.db.exec("ALTER TABLE prs ADD COLUMN last_attempted_sha TEXT");
      const latest = this.db.query(`SELECT p.repo, p.number, r.id, r.status, r.cost_usd,
        r.tokens_input, r.tokens_output, r.tokens_cache_read, r.tokens_cache_write
        FROM prs p JOIN runs r ON r.id = (SELECT id FROM runs
          WHERE repo = p.repo AND pr = p.number AND mode = 'pr'
          ORDER BY started_at DESC, id DESC LIMIT 1)`).all() as {
        repo: string; number: number; id: string; status: string; cost_usd: number | null;
        tokens_input: number; tokens_output: number; tokens_cache_read: number; tokens_cache_write: number;
      }[];
      for (const run of latest) {
        const spent = [run.cost_usd, run.tokens_input, run.tokens_output, run.tokens_cache_read, run.tokens_cache_write]
          .some((value) => typeof value === "number" && value > 0);
        if (!this.hasTable("run_events") || (run.status !== "partial" && !(spent && ["failed", "aborted", "running"].includes(run.status)))) continue;
        const events = this.db.query("SELECT event_json FROM run_events WHERE run_id = ? ORDER BY sequence").all(run.id) as { event_json: string }[];
        for (const row of events) {
          let event: { type?: unknown; head_sha?: unknown };
          try { event = JSON.parse(row.event_json); } catch { continue; }
          if (event?.type !== "run.started") continue;
          if (typeof event.head_sha === "string" && /^[0-9a-f]{40}$/i.test(event.head_sha))
            this.db.run("UPDATE prs SET last_attempted_sha = ? WHERE repo = ? AND number = ?", [event.head_sha.toLowerCase(), run.repo, run.number]);
          break;
        }
      }
    }
    if (!this.hasColumn("prs", "last_reviewed_profile"))
      this.db.exec("ALTER TABLE prs ADD COLUMN last_reviewed_profile TEXT");
    if (!this.hasColumn("prs", "last_reviewed_tree"))
      this.db.exec("ALTER TABLE prs ADD COLUMN last_reviewed_tree TEXT");
    if (!this.hasColumn("prs", "last_reviewed_base_sha"))
      this.db.exec("ALTER TABLE prs ADD COLUMN last_reviewed_base_sha TEXT");
    if (!this.hasColumn("prs", "reviewed_blobs_json"))
      this.db.exec("ALTER TABLE prs ADD COLUMN reviewed_blobs_json TEXT");
    if (!this.hasColumn("findings", "current_blob"))
      this.db.exec("ALTER TABLE findings ADD COLUMN current_blob TEXT");
    if (!this.hasColumn("findings", "outcome_source")) this.db.exec("ALTER TABLE findings ADD COLUMN outcome_source TEXT");
    if (!this.hasColumn("prs", "ignored_at")) this.db.exec("ALTER TABLE prs ADD COLUMN ignored_at TEXT");
    if (!this.hasColumn("prs", "commands_since"))
      this.db.exec("ALTER TABLE prs ADD COLUMN commands_since TEXT");
    if (!this.hasColumn("prs", "commands_since_id"))
      this.db.exec("ALTER TABLE prs ADD COLUMN commands_since_id TEXT");
    if (!this.hasColumn("prs", "commands_after_id"))
      this.db.exec("ALTER TABLE prs ADD COLUMN commands_after_id TEXT");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS pr_review_leases (repo TEXT NOT NULL, pr INTEGER NOT NULL, owner TEXT NOT NULL, claimed_at TEXT NOT NULL, renewed_at TEXT NOT NULL, PRIMARY KEY(repo, pr))",
    );
    // Run references deliberately lack FKs: run retention must not erase durable scan lifecycle records.
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS scan_findings (id TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, fingerprint TEXT NOT NULL, first_run_id TEXT NOT NULL, last_run_id TEXT NOT NULL, first_seen_head TEXT NOT NULL, last_seen_head TEXT NOT NULL, original_path TEXT NOT NULL, original_blob TEXT NOT NULL, original_line INTEGER NOT NULL, original_end_line INTEGER, current_path TEXT NOT NULL, current_blob TEXT NOT NULL, current_line INTEGER NOT NULL, current_end_line INTEGER, rule_id TEXT, source TEXT NOT NULL, kind TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, suggestion TEXT, confidence REAL NOT NULL, verdict TEXT NOT NULL, owner TEXT, owner_source TEXT NOT NULL CHECK(owner_source IN ('codeowners','blame','fallback','none')), status TEXT NOT NULL CHECK(status IN ('open','fixed')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, fixed_at TEXT, issue_number INTEGER, issue_url TEXT, issue_state TEXT, UNIQUE(repo, fingerprint))",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS scan_findings_repo_status_idx ON scan_findings(repo, status)");
    this.db.exec("CREATE INDEX IF NOT EXISTS scan_findings_last_run_idx ON scan_findings(last_run_id)");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS scan_findings_current_location_idx ON scan_findings(current_path, current_blob)",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS scan_leases (repo TEXT NOT NULL PRIMARY KEY, owner TEXT NOT NULL, head_sha TEXT NOT NULL, claimed_at TEXT NOT NULL, renewed_at TEXT NOT NULL)",
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS pr_commands (repo TEXT NOT NULL, pr INTEGER NOT NULL, comment_id TEXT NOT NULL, command TEXT NOT NULL, actor TEXT NOT NULL, target_head TEXT NOT NULL, body_digest TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','claimed','completed','refused','failed')), run_id TEXT, result TEXT, acked_at TEXT, claim_token TEXT, claimed_at TEXT, reply TEXT, reply_posted_at TEXT, fix_branch TEXT, fix_commit TEXT, cost_usd REAL, cost_at TEXT, PRIMARY KEY(repo, pr, comment_id), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number))",
    );
    if (!this.hasColumn("pr_commands", "question"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN question TEXT");
    if (!this.hasColumn("pr_commands", "question_error"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN question_error TEXT CHECK(question_error IN ('empty','too-long'))");
    if (!this.hasColumn("pr_commands", "claim_token"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN claim_token TEXT");
    if (!this.hasColumn("pr_commands", "claimed_at"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN claimed_at TEXT");
    if (!this.hasColumn("pr_commands", "reply"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN reply TEXT");
    if (!this.hasColumn("pr_commands", "reply_posted_at"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN reply_posted_at TEXT");
    if (!this.hasColumn("pr_commands", "fix_branch"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN fix_branch TEXT");
    if (!this.hasColumn("pr_commands", "fix_commit"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN fix_commit TEXT");
    if (!this.hasColumn("pr_commands", "cost_usd"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN cost_usd REAL");
    if (!this.hasColumn("pr_commands", "cost_at"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN cost_at TEXT");
    if (!this.hasColumn("pr_commands", "dispatched_at"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN dispatched_at TEXT");
    // Immutable publication evidence proves dispatch, including pre-tracking fixes.
    // Repeat on open to repair earlier upgrades without rewriting existing evidence.
    this.db.exec(
      "UPDATE pr_commands SET dispatched_at = COALESCE(claimed_at, updated_at, created_at) WHERE command = 'fix' AND dispatched_at IS NULL AND fix_branch IS NOT NULL AND fix_commit IS NOT NULL",
    );
    if (!this.hasColumn("pr_commands", "spend_blocked_by"))
      this.db.exec("ALTER TABLE pr_commands ADD COLUMN spend_blocked_by TEXT");
    for (const [column, type] of [
      ["reply_kind", "TEXT CHECK(reply_kind IN ('text','review'))"],
      ["reply_attempted_at", "TEXT"],
      ["reply_comment_id", "TEXT"],
      ["delivery_attempts", "INTEGER NOT NULL DEFAULT 0"],
      ["delivery_started_at", "TEXT"],
      ["delivery_owner", "TEXT"],
      ["delivery_claimed_at", "TEXT"],
      ["next_delivery_at", "TEXT"],
      ["delivery_error", "TEXT"],
      ["stuck_at", "TEXT"],
    ]) {
      if (column && type && !this.hasColumn("pr_commands", column))
        this.db.exec(`ALTER TABLE pr_commands ADD COLUMN ${column} ${type}`);
    }
    // Pre-M1 completed reviews had no reply evidence. A run ID alone does not
    // prove publication: recover their pending acknowledgement via a text reply,
    // with a fresh delivery window rather than expiring at the old completion time.
    this.db.run(
      "UPDATE pr_commands SET reply = ?, reply_kind = 'text', delivery_started_at = ? WHERE status = 'completed' AND command IN ('review','ultrareview') AND acked_at IS NULL AND reply IS NULL AND reply_posted_at IS NULL AND reply_kind IS NULL",
      ["Review command completed before delivery tracking was available.", now()],
    );
    // Legacy text replies also predate delivery tracking, regardless of whether
    // their reaction was acknowledged. Start their window once on upgrade;
    // reopening must not extend an existing window or reset attempted delivery.
    this.db.run(
      "UPDATE pr_commands SET reply_kind = 'text', delivery_started_at = ? WHERE status IN ('completed','refused','failed') AND reply IS NOT NULL AND reply_posted_at IS NULL AND reply_kind IS NULL AND reply_attempted_at IS NULL AND delivery_started_at IS NULL",
      [now()],
    );
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS pr_command_reactions (repo TEXT NOT NULL, pr INTEGER NOT NULL, comment_id TEXT NOT NULL, content TEXT NOT NULL CHECK(content IN ('eyes','+1','confused')), reaction_id TEXT, intent_at TEXT NOT NULL, added_at TEXT, removed_at TEXT, last_error TEXT, PRIMARY KEY(repo, pr, comment_id, content))",
    );
    if (!this.hasColumn("pr_command_reactions", "deleted_reaction_id"))
      this.db.exec("ALTER TABLE pr_command_reactions ADD COLUMN deleted_reaction_id TEXT");
    this.db.exec(`CREATE TABLE IF NOT EXISTS command_effects (
      repo TEXT NOT NULL, pr INTEGER NOT NULL, comment_id TEXT NOT NULL, effect TEXT NOT NULL,
      started_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT, stuck_at TEXT, error TEXT,
      PRIMARY KEY(repo,pr,comment_id,effect));
      CREATE TABLE IF NOT EXISTS webhook_phase_retries (
        delivery_id TEXT NOT NULL, policy TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT,
        PRIMARY KEY(delivery_id,policy));
      CREATE TABLE IF NOT EXISTS command_effect_leases (
        repo TEXT NOT NULL, pr INTEGER NOT NULL, comment_id TEXT NOT NULL, owner TEXT NOT NULL, renewed_at TEXT NOT NULL,
        PRIMARY KEY(repo,pr,comment_id));
      CREATE TABLE IF NOT EXISTS command_eyes_attempts (
        id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER NOT NULL, comment_id TEXT NOT NULL,
        attempted_at TEXT NOT NULL, settled_at TEXT, outcome TEXT);`);
    if (!this.hasColumn("command_effects", "attempted_at"))
      this.db.exec("ALTER TABLE command_effects ADD COLUMN attempted_at TEXT");
    this.createTuiActionsTable();
    if (!this.hasColumn("tui_actions", "cleanup_pending"))
      this.db.exec("ALTER TABLE tui_actions ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("tui_actions", "cleanup_conflict"))
      this.db.exec("ALTER TABLE tui_actions ADD COLUMN cleanup_conflict INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("tui_actions", "claim_token"))
      this.db.exec("ALTER TABLE tui_actions ADD COLUMN claim_token TEXT");
    if (!this.hasColumn("tui_actions", "claimed_at"))
      this.db.exec("ALTER TABLE tui_actions ADD COLUMN claimed_at TEXT");
    if (!this.hasColumn("tui_actions", "retention_version"))
      this.db.exec("ALTER TABLE tui_actions ADD COLUMN retention_version INTEGER NOT NULL DEFAULT 1");
    this.db.exec(
      "UPDATE tui_actions SET phase = 'aborted', claim_token = NULL, claimed_at = NULL WHERE phase = 'prepared' AND cleanup_pending = 1",
    );
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS tui_actions_open_target_idx ON tui_actions(repo, pr, fingerprint) WHERE phase IN ('prepared', 'undoing')",
    );
    if (current < 11) this.createVerdictsTable();
    for (const column of [
      "candidate_digest",
      "group_id",
      "documentation_policy_digest",
      "inventory_prompt_digest",
      "verifier_prompt_digest",
      "final_receipt_digest",
    ])
      if (!this.hasColumn("verdicts", column)) this.db.exec(`ALTER TABLE verdicts ADD COLUMN ${column} TEXT`);
    this.createFeedbackClaimsTable();
    this.createGateVerdictsTable();
    if (!this.hasColumn("gate_verdicts", "diff_hash")) {
      this.db.exec("ALTER TABLE gate_verdicts RENAME TO gate_verdicts_legacy");
      this.createGateVerdictsTable();
      this.db.exec(
        "INSERT INTO gate_verdicts(repo, path, blob_id, model, prompt_hash, diff_hash, treatment, reason, decided_at) SELECT repo, path, blob_id, model, prompt_hash, '', treatment, reason, decided_at FROM gate_verdicts_legacy",
      );
      this.db.exec("DROP TABLE gate_verdicts_legacy");
    }
    if (!this.hasTable("run_inputs")) this.createRunInputsTable();
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS run_events (run_id TEXT NOT NULL, sequence INTEGER NOT NULL, event_json TEXT NOT NULL, PRIMARY KEY(run_id, sequence))",
    );
    this.db.exec("CREATE INDEX IF NOT EXISTS run_events_run_sequence_idx ON run_events(run_id, sequence)");
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_started_at_idx ON runs(started_at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS runs_status_updated_idx ON runs(status, updated_at)");
    if (this.hasTable("chunk_results") && !this.hasColumn("chunk_results", "key_components_json"))
      this.db.exec("ALTER TABLE chunk_results ADD COLUMN key_components_json TEXT");
    this.createChunkResultsTable();
    this.createBenchmarkSnapshotsTable();
    this.createGateDecisionsTable();
    if (!this.gateDecisionsDdlAllowsDecision()) this.rebuildGateDecisions();
    this.createDecisionsTable();
    if (!this.hasColumn("decisions", "input_tokens"))
      this.db.exec("ALTER TABLE decisions ADD COLUMN input_tokens INTEGER");
    if (!this.hasColumn("decisions", "truncated"))
      this.db.exec("ALTER TABLE decisions ADD COLUMN truncated INTEGER CHECK(truncated IN (0, 1))");
    this.createReviewerInstancesTable();
    this.db.exec("CREATE TABLE IF NOT EXISTS reviewer_outputs (run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, task_id TEXT NOT NULL, text TEXT NOT NULL, candidate_count INTEGER, truncated INTEGER NOT NULL, PRIMARY KEY(run_id, task_id))");
    if (!this.hasColumn("reviewer_instances", "variant"))
      this.db.exec("ALTER TABLE reviewer_instances ADD COLUMN variant TEXT");
    if (!this.hasColumn("reviewer_instances", "provenance_json"))
      this.db.exec("ALTER TABLE reviewer_instances ADD COLUMN provenance_json TEXT");
    this.db.exec(`CREATE TABLE IF NOT EXISTS github_installations (repo TEXT PRIMARY KEY, installation_id INTEGER NOT NULL, updated_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS findings_repo_outcome_idx ON findings(repo, outcome);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS webhook_deliveries (
      delivery_id TEXT PRIMARY KEY NOT NULL, event TEXT NOT NULL, repo TEXT NOT NULL,
      pr INTEGER NOT NULL, comment_id TEXT NOT NULL, actor TEXT NOT NULL,
      body_digest TEXT NOT NULL, command TEXT NOT NULL, created_at TEXT NOT NULL,
      received_at TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN (${WEBHOOK_STATUSES.map((s) => `'${s}'`).join(",")})),
      attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at TEXT, last_error TEXT,
      worker_owner TEXT, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS webhook_deliveries_status_idx ON webhook_deliveries(status, received_at);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_pr_idx ON webhook_deliveries(repo, pr, status);
    CREATE INDEX IF NOT EXISTS webhook_deliveries_received_idx ON webhook_deliveries(received_at DESC, delivery_id);
    CREATE TABLE IF NOT EXISTS service_leases (name TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, renewed_at TEXT NOT NULL);`);
    for (const column of ["retry_phase", "acknowledged_at", "acknowledged_head", "dispatched_at", "command_claim_token", "spend_blocked_by", "retirement_reason"]) {
      if (!this.hasColumn("webhook_deliveries", column))
        this.db.exec(`ALTER TABLE webhook_deliveries ADD COLUMN ${column} TEXT`);
    }
    if (!this.hasColumn("webhook_deliveries", "claim_generation"))
      this.db.exec("ALTER TABLE webhook_deliveries ADD COLUMN claim_generation INTEGER NOT NULL DEFAULT 0");
    if (!this.hasColumn("webhook_deliveries", "claim_lane"))
      this.db.exec("ALTER TABLE webhook_deliveries ADD COLUMN claim_lane TEXT CHECK(claim_lane IN ('ack','execution'))");
    // Unknown legacy receipt ownership must use heartbeat-based stale receipt recovery.
    // A matching W token alone cannot establish the execution lane or generation.
    for (const [column, type] of [
      ["retirement_reason", "TEXT CHECK(retirement_reason = 'unconfigured')"],
      ["execution_lane", "TEXT CHECK(execution_lane IN ('poll','webhook'))"],
      ["webhook_delivery_id", "TEXT"],
      ["webhook_claim_generation", "INTEGER"],
    ] as const) {
      if (!this.hasColumn("pr_commands", column))
        this.db.exec(`ALTER TABLE pr_commands ADD COLUMN ${column} ${type}`);
    }
    createRetentionTables(this.db);
    if (!this.hasColumn("webhook_deliveries", "spend_blocked_committed"))
      this.db.exec("ALTER TABLE webhook_deliveries ADD COLUMN spend_blocked_committed INTEGER NOT NULL DEFAULT 0");
    this.db.exec("CREATE INDEX IF NOT EXISTS webhook_deliveries_due_idx ON webhook_deliveries(status, next_attempt_at, received_at, delivery_id)");
    // Poll receipts historically kept GitHub's raw timestamps. Canonicalize both
    // sources before text ordering/comparison so equal instants use numeric IDs.
    // Data-guarded rather than version-gated: existing databases may already have
    // the current schema, and reopening must leave lifecycle/lease fields intact.
    for (const table of ["pr_commands", "webhook_deliveries"] as const) {
      const rows = this.db.query<{ rowid: number; created_at: string }, []>(
        `SELECT rowid, created_at FROM ${table} WHERE created_at NOT GLOB '????-??-??T??:??:??.???Z'`,
      ).all();
      for (const row of rows)
        this.db.run(`UPDATE ${table} SET created_at = ? WHERE rowid = ?`, [commandTime(row.created_at), row.rowid]);
    }
    // Repair the old withdrawal shape on reopen, including after reconfiguration.
    // Exact persisted retirement evidence only; ordinary stuck outcomes are untouched.
    const withdrawn = this.db.query<PrCommandReceipt, []>(`SELECT * FROM pr_commands c
      WHERE c.retirement_reason IS NULL AND c.stuck_at IS NOT NULL AND c.claim_token IS NULL
      AND (c.delivery_error = 'Repository unconfigured; restore policy and explicitly retry delivery. No new posts are authorized.'
        OR EXISTS (SELECT 1 FROM webhook_deliveries w WHERE w.repo=c.repo AND w.pr=c.pr
          AND w.comment_id=c.comment_id AND w.retirement_reason='unconfigured'))`).all();
    for (const c of withdrawn) {
      const winner = c.spend_blocked_by ? this.getPrCommand({ ...c, comment_id: c.spend_blocked_by }) : null;
      const next = withdrawReceipt(c.status, winner?.dispatched_at ? c.spend_blocked_by : null);
      this.db.run("UPDATE pr_commands SET status = ?, retirement_reason = ? WHERE repo = ? AND pr = ? AND comment_id = ? AND status = ? AND claim_token IS NULL AND retirement_reason IS NULL", [next.status, next.retirement_reason, c.repo, c.pr, c.comment_id, c.status]);
      if (!c.dispatched_at) {
        this.db.run("UPDATE pr_commands SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ?", [c.repo, c.pr, c.comment_id]);
        this.db.run("UPDATE webhook_deliveries SET spend_blocked_by = NULL WHERE repo = ? AND pr = ? AND spend_blocked_by = ? AND spend_blocked_committed = 0", [c.repo, c.pr, c.comment_id]);
      }
    }
    this.db.exec(`PRAGMA user_version = ${VERSION};`);
  }

  private verifySchema(): void {
    const findingCols = this.db.query("PRAGMA table_info(findings)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    const pk = findingCols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    if (pk.join("/") !== "repo/pr/fingerprint") throw new Error("invalid findings primary key");
    const commentId = findingCols.find((col) => col.name === "comment_id");
    if (!commentId) throw new Error("missing findings comment_id column");
    if (commentId.notnull !== 0) throw new Error("findings.comment_id must be nullable, run migration");
    if (!findingCols.some((col) => col.name === "last_seen_at" && col.notnull === 0)) {
      throw new Error("missing findings last_seen_at column");
    }
    const expectedFindingCols = new Map<string, number>([
      ["current_line", 0],
      ["current_path", 0],
      ["current_sha", 0],
      ["fix_notified", 1],
      ["fix_pending_effect", 0],
      ["outcome_revision", 1],
      ["outcome_action_id", 0],
      ["current_blob", 0],
      ["outcome_source", 0],
    ]);
    for (const [col, notnull] of expectedFindingCols) {
      if (!findingCols.some((row) => row.name === col && row.notnull === notnull))
        throw new Error(`missing findings ${col} column`);
    }
    const continuityPrCols = this.db.query("PRAGMA table_info(prs)").all() as {
      name: string;
      notnull: number;
    }[];
    for (const col of ["last_reviewed_tree", "last_reviewed_profile", "last_reviewed_base_sha", "reviewed_blobs_json", "last_polled_nothing_reviewed_sha", "last_attempted_sha"]) {
      if (!continuityPrCols.some((row) => row.name === col && row.notnull === 0))
        throw new Error(`missing prs ${col} column`);
    }
    const indexes = this.db.query("PRAGMA index_list(findings)").all() as { name: string }[];
    if (!indexes.some((index) => index.name === "findings_repo_outcome_idx")) {
      throw new Error("missing findings repo/outcome index");
    }
    const runIndexes = this.db.query("PRAGMA index_list(runs)").all() as { name: string }[];
    if (!runIndexes.some((index) => index.name === "runs_started_at_idx")) {
      throw new Error("missing runs started_at index");
    }
    if (!runIndexes.some((index) => index.name === "runs_status_updated_idx")) {
      throw new Error("missing runs status/updated index");
    }
    const runCols = this.db.query("PRAGMA table_info(runs)").all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];
    const expectedRunCols = new Map<string, [number, string | null]>([
      ["profile", [1, "'standard'"]],
      ["chunks", [1, "1"]],
      ["cache_status", [0, null]],
      ["tasks_reused", [1, "0"]],
      ["tasks_total", [1, "0"]],
      ["samples", [1, "1"]],
      ["instance_stats_json", [1, "'[]'"]],
      ["skipped_json", [1, "'{}'"]],
      ["planned", [1, "0"]],
      ["completed", [1, "0"]],
      ["successful", [1, "0"]],
      ["failed", [1, "0"]],
      ["timed_out", [0, null]],
      ["finalized_after_cap", [0, null]],
      ["pid", [0, null]],
      ["status", [1, null]],
      ["model_stats_json", [1, "'{}'"]],
      ["verifier_reused", [1, "0"]],
      ["cached_input_tokens", [1, "0"]],
      ["fix_checks", [1, "0"]],
      ["dropped_low", [1, "0"]],
      ["inline_overflow", [1, "0"]],
      ["tokens_input", [1, "0"]],
      ["tokens_cache_read", [1, "0"]],
      ["tokens_cache_write", [1, "0"]],
      ["tokens_output", [1, "0"]],
      ["tokens_reasoning", [1, "0"]],
      ["cost_usd", [0, null]],
      ["cost_complete", [1, "0"]],
      ["cost_components_json", [0, null]],
      ["stage_attempts_json", [0, null]],
      ["prefix_cache_hits", [0, null]],
      ["prefix_cache_measured", [0, null]],
      ["bench_recall", [0, null]],
      ["bench_precision", [0, null]],
      ["bench_coverage", [0, null]],
      ["bench_golden_digest", [0, null]],
      ["bench_status", [0, null]],
    ]);
    for (const [col, [notnull, dflt]] of expectedRunCols) {
      const row = runCols.find((row) => row.name === col);
      if (!row) throw new Error(`missing runs ${col} column`);
      if (row.notnull !== notnull || (dflt !== null && row.dflt_value !== dflt))
        throw new Error(`invalid runs ${col} default`);
    }
    const decisionCols = this.db.query("PRAGMA table_info(decisions)").all() as { name: string; type: string; notnull: number }[];
    for (const name of ["input_tokens", "truncated"]) {
      const column = decisionCols.find((column) => column.name === name);
      if (column?.type !== "INTEGER" || column.notnull !== 0)
        throw new Error(`decisions.${name} must be nullable INTEGER`);
    }
    const instanceCols = this.db.query("PRAGMA table_info(reviewer_instances)").all() as {
      name: string;
      notnull: number;
    }[];
    if (!instanceCols.some((col) => col.name === "variant" && col.notnull === 0))
      throw new Error("reviewer_instances.variant must be nullable");
    if (!instanceCols.some((col) => col.name === "provenance_json" && col.notnull === 0))
      throw new Error("reviewer_instances.provenance_json must be nullable");
    const updatedAt = runCols.find((row) => row.name === "updated_at");
    if (!updatedAt) throw new Error("missing runs updated_at column");
    const prCols = this.db.query("PRAGMA table_info(prs)").all() as { name: string; notnull: number }[];
    if (!prCols.some((col) => col.name === "static_pending")) {
      throw new Error("missing prs static_pending column");
    }
    if (!prCols.some((col) => col.name === "summary_markdown")) {
      throw new Error("missing prs summary_markdown column");
    }
    if (!prCols.some((col) => col.name === "last_polled_sha")) {
      throw new Error("missing prs last_polled_sha column");
    }
    for (const name of ["ignored_at", "commands_since", "commands_since_id", "commands_after_id"]) {
      if (!prCols.some((col) => col.name === name && col.notnull === 0))
        throw new Error(`missing prs ${name} column`);
    }
    const reviewLeaseCols = this.db.query("PRAGMA table_info(pr_review_leases)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    if (
      reviewLeaseCols
        .filter((col) => col.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((col) => col.name)
        .join("/") !== "repo/pr"
    )
      throw new Error("invalid pr_review_leases primary key");
    for (const name of ["repo", "pr", "owner", "claimed_at", "renewed_at"])
      if (!reviewLeaseCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing pr_review_leases ${name} column`);
    const scanFindingCols = this.db.query("PRAGMA table_info(scan_findings)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    if (
      scanFindingCols
        .filter((col) => col.pk > 0)
        .map((col) => col.name)
        .join("/") !== "id"
    )
      throw new Error("invalid scan_findings primary key");
    for (const name of [
      "id",
      "repo",
      "fingerprint",
      "first_run_id",
      "last_run_id",
      "first_seen_head",
      "last_seen_head",
      "original_path",
      "original_blob",
      "original_line",
      "current_path",
      "current_blob",
      "current_line",
      "source",
      "kind",
      "severity",
      "title",
      "body",
      "confidence",
      "verdict",
      "owner_source",
      "status",
      "created_at",
      "updated_at",
    ])
      if (!scanFindingCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing scan_findings ${name} column`);
    for (const name of [
      "original_end_line",
      "current_end_line",
      "rule_id",
      "suggestion",
      "owner",
      "fixed_at",
      "issue_number",
      "issue_url",
      "issue_state",
    ])
      if (!scanFindingCols.some((col) => col.name === name && col.notnull === 0))
        throw new Error(`missing scan_findings ${name} column`);
    const scanFindingIndexes = this.db.query("PRAGMA index_list(scan_findings)").all() as { name: string }[];
    for (const name of [
      "scan_findings_repo_status_idx",
      "scan_findings_last_run_idx",
      "scan_findings_current_location_idx",
    ])
      if (!scanFindingIndexes.some((index) => index.name === name))
        throw new Error(`missing scan_findings ${name}`);
    const scanLeaseCols = this.db.query("PRAGMA table_info(scan_leases)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    if (
      scanLeaseCols
        .filter((col) => col.pk > 0)
        .map((col) => col.name)
        .join("/") !== "repo"
    )
      throw new Error("invalid scan_leases primary key");
    for (const name of ["repo", "owner", "head_sha", "claimed_at", "renewed_at"])
      if (!scanLeaseCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing scan_leases ${name} column`);
    const commandCols = this.db.query("PRAGMA table_info(pr_commands)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    const commandPk = commandCols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    if (commandPk.join("/") !== "repo/pr/comment_id") throw new Error("invalid pr_commands primary key");
    for (const name of [
      "repo",
      "pr",
      "comment_id",
      "command",
      "actor",
      "target_head",
      "body_digest",
      "created_at",
      "updated_at",
      "status",
    ]) {
      if (!commandCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing pr_commands ${name} column`);
    }
    for (const name of [
      "run_id",
      "result",
      "acked_at",
      "claim_token",
      "claimed_at",
      "execution_lane",
      "webhook_delivery_id",
      "webhook_claim_generation",
      "question",
      "question_error",
      "reply",
      "reply_posted_at",
      "reply_kind",
      "reply_attempted_at",
      "reply_comment_id",
      "delivery_started_at",
      "delivery_owner",
      "delivery_claimed_at",
      "next_delivery_at",
      "delivery_error",
      "stuck_at",
      "fix_branch",
      "fix_commit",
      "cost_usd",
      "cost_at",
    ]) {
      if (!commandCols.some((col) => col.name === name && col.notnull === 0))
        throw new Error(`missing pr_commands ${name} column`);
    }
    if (!commandCols.some((col) => col.name === "delivery_attempts" && col.notnull === 1))
      throw new Error("missing pr_commands delivery_attempts column");
    const reactionCols = this.db.query("PRAGMA table_info(pr_command_reactions)").all() as { name: string; pk: number; notnull: number }[];
    if (reactionCols.filter((col) => col.pk > 0).sort((a, b) => a.pk - b.pk).map((col) => col.name).join("/") !== "repo/pr/comment_id/content")
      throw new Error("invalid pr_command_reactions primary key");
    for (const name of ["repo", "pr", "comment_id", "content", "intent_at"])
      if (!reactionCols.some((col) => col.name === name && col.notnull === 1)) throw new Error(`missing pr_command_reactions ${name} column`);
    for (const name of ["reaction_id", "deleted_reaction_id", "added_at", "removed_at", "last_error"])
      if (!reactionCols.some((col) => col.name === name && col.notnull === 0)) throw new Error(`missing pr_command_reactions ${name} column`);
    const installCols = this.db.query("PRAGMA table_info(github_installations)").all() as { name: string }[];
    for (const name of ["repo", "installation_id", "updated_at"]) {
      if (!installCols.some((col) => col.name === name))
        throw new Error(`missing github_installations ${name} column`);
    }
    if (installCols.some((col) => /token|key/i.test(col.name)))
      throw new Error("github_installations contains secret column");
    const verdictCols = this.db.query("PRAGMA table_info(verdicts)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    const verdictPk = verdictCols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    if (verdictPk.join("/") !== "repo/fingerprint/head_line_text_hash/model")
      throw new Error("invalid verdicts primary key");
    for (const name of [
      "repo",
      "fingerprint",
      "head_line_text_hash",
      "verdict",
      "reason",
      "model",
      "verified_at",
    ]) {
      if (!verdictCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing verdicts ${name} column`);
    }
    const snapshotCols = this.db.query("PRAGMA table_info(benchmark_snapshots)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    if (
      snapshotCols
        .filter((col) => col.pk > 0)
        .map((col) => col.name)
        .join("/") !== "run_id"
    )
      throw new Error("invalid benchmark_snapshots primary key");
    for (const name of [
      "run_id",
      "repo",
      "pr",
      "head_sha",
      "base_sha",
      "target_base_sha",
      "scope",
      "captured_at",
      "complete",
      "payload_json",
      "digest",
    ]) {
      if (
        !snapshotCols.some(
          (col) =>
            col.name === name &&
            (["run_id", "pr", "head_sha", "base_sha", "target_base_sha"].includes(name) || col.notnull === 1),
        )
      )
        throw new Error(`missing benchmark_snapshots ${name} column`);
    }
    const snapshotIndexColumns = this.db.query("PRAGMA index_info(benchmark_snapshots_lookup_idx)").all() as {
      seqno: number;
      name: string;
    }[];
    if (
      snapshotIndexColumns
        .sort((a, b) => a.seqno - b.seqno)
        .map((column) => column.name)
        .join("/") !== "repo/pr/head_sha/target_base_sha/scope/complete/captured_at/run_id"
    )
      throw new Error("invalid benchmark_snapshots lookup index");
    const claimCols = this.db.query("PRAGMA table_info(feedback_claims)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    const claimPk = claimCols
      .filter((col) => col.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((col) => col.name);
    if (claimPk.join("/") !== "repo/pr") throw new Error("invalid feedback_claims primary key");
    for (const name of ["repo", "pr", "owner", "claimed_at", "renewed_at"]) {
      if (!claimCols.some((col) => col.name === name && col.notnull === 1))
        throw new Error(`missing feedback_claims ${name} column`);
    }
    const inputCols = this.db.query("PRAGMA table_info(run_inputs)").all() as {
      name: string;
      notnull: number;
      pk: number;
    }[];
    if (
      inputCols
        .filter((col) => col.pk > 0)
        .map((col) => col.name)
        .join("/") !== "run_id"
    )
      throw new Error("invalid run_inputs primary key");
    for (const name of ["run_id", "repo", "digest", "payload_json", "created_at"]) {
      if (!inputCols.some((col) => col.name === name && (name === "run_id" || col.notnull === 1)))
        throw new Error(`missing run_inputs ${name} column`);
    }
    const chunkCols = this.db.query("PRAGMA table_info(chunk_results)").all() as {
      name: string;
      type: string;
      notnull: number;
      pk: number;
    }[];
    const expectedChunkCols = new Map<string, [string, number, number]>([
      ["chunk_key", ["TEXT", 1, 1]],
      ["repo", ["TEXT", 1, 0]],
      ["run_id", ["TEXT", 1, 0]],
      ["created_at", ["TEXT", 1, 0]],
      ["findings_json", ["TEXT", 1, 0]],
      ["usage_json", ["TEXT", 1, 0]],
      ["verified", ["INTEGER", 1, 0]],
      ["key_components_json", ["TEXT", 0, 0]],
    ]);
    if (chunkCols.length !== expectedChunkCols.size) throw new Error("invalid chunk_results columns");
    for (const [name, [type, notnull, pk]] of expectedChunkCols) {
      const column = chunkCols.find((item) => item.name === name);
      if (!column || column.type !== type || column.notnull !== notnull || column.pk !== pk)
        throw new Error(`invalid chunk_results ${name} column`);
    }
    const chunkIndexes = this.db.query("PRAGMA index_list(chunk_results)").all() as {
      name: string;
      unique: number;
      partial: number;
    }[];
    const chunkIndex = chunkIndexes.find((index) => index.name === "chunk_results_repo_created_idx");
    if (!chunkIndex) throw new Error("missing chunk_results repo/created index");
    if (chunkIndex.unique !== 0 || chunkIndex.partial !== 0)
      throw new Error("invalid chunk_results repo/created index");
    const chunkIndexColumns = this.db.query("PRAGMA index_info(chunk_results_repo_created_idx)").all() as {
      seqno: number;
      name: string;
    }[];
    const chunkIndexKeys = this.db.query("PRAGMA index_xinfo(chunk_results_repo_created_idx)").all() as {
      seqno: number;
      name: string | null;
      key: number;
    }[];
    const columns = chunkIndexColumns
      .sort((a, b) => a.seqno - b.seqno)
      .map((column) => column.name)
      .join("/");
    const keys = chunkIndexKeys
      .filter((column) => column.key === 1)
      .sort((a, b) => a.seqno - b.seqno)
      .map((column) => column.name)
      .join("/");
    if (columns !== "repo/created_at" || keys !== "repo/created_at")
      throw new Error("invalid chunk_results repo/created index");
    if (!this.chunkResultsDdlIsCanonical()) throw new Error("invalid chunk_results DDL");
    if (!this.gateDecisionsDdlAllowsDecision()) throw new Error("invalid gate_decisions DDL");
  }

  private createVerdictsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS verdicts (repo TEXT NOT NULL, fingerprint TEXT NOT NULL, head_line_text_hash TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('real', 'false', 'unsure')), reason TEXT NOT NULL, model TEXT NOT NULL, verified_at TEXT NOT NULL, PRIMARY KEY(repo, fingerprint, head_line_text_hash, model))",
    );
  }

  private createGateVerdictsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS gate_verdicts (repo TEXT NOT NULL, path TEXT NOT NULL, blob_id TEXT NOT NULL, model TEXT NOT NULL, prompt_hash TEXT NOT NULL, diff_hash TEXT NOT NULL, treatment TEXT NOT NULL CHECK(treatment IN ('full', 'light', 'skip')), reason TEXT NOT NULL, decided_at TEXT NOT NULL, PRIMARY KEY(repo, path, blob_id, model, prompt_hash, diff_hash))",
    );
  }

  private createGateDecisionsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS gate_decisions (run_id TEXT NOT NULL, path TEXT NOT NULL, blob_id TEXT, treatment TEXT NOT NULL CHECK(treatment IN ('full', 'light', 'skip')), reason TEXT NOT NULL CHECK(length(CAST(reason AS BLOB)) <= 120), source TEXT NOT NULL CHECK(source IN ('floor', 'memo', 'model', 'unavailable', 'decision')), PRIMARY KEY(run_id, path), FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE)",
    );
  }

  private gateDecisionsDdlAllowsDecision(): boolean {
    const row = this.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gate_decisions'")
      .get() as { sql: string } | null;
    return row?.sql.includes("'decision'") ?? false;
  }

  private rebuildGateDecisions(): void {
    const indexes = this.db
      .query(
        "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'gate_decisions' AND sql IS NOT NULL",
      )
      .all() as { sql: string }[];
    this.db.exec("ALTER TABLE gate_decisions RENAME TO gate_decisions_legacy");
    this.createGateDecisionsTable();
    this.db.exec(
      "INSERT INTO gate_decisions(run_id, path, blob_id, treatment, reason, source) SELECT run_id, path, blob_id, treatment, reason, source FROM gate_decisions_legacy",
    );
    this.db.exec("DROP TABLE gate_decisions_legacy");
    for (const index of indexes) this.db.exec(index.sql);
  }

  private createDecisionsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS decisions (id TEXT PRIMARY KEY, run_id TEXT, repo TEXT NOT NULL, question TEXT NOT NULL CHECK(question IN ('gate', 'second_sample', 'verify_prefilter', 'reply')), subject_key TEXT NOT NULL, state_digest TEXT NOT NULL CHECK(length(state_digest) = 64), state_json TEXT NOT NULL CHECK(length(CAST(state_json AS BLOB)) <= 8192), probs_json TEXT, model TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('shadow', 'active')), used INTEGER NOT NULL DEFAULT 0 CHECK(used IN (0, 1)), latency_ms INTEGER, input_tokens INTEGER, truncated INTEGER CHECK(truncated IN (0, 1)), label TEXT, label_source TEXT, created_at TEXT NOT NULL)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS decisions_question_created_at_idx ON decisions(question, created_at)",
    );
  }

  private createRunInputsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS run_inputs (run_id TEXT PRIMARY KEY, repo TEXT NOT NULL, digest TEXT NOT NULL CHECK(length(digest) = 64), payload_json TEXT NOT NULL CHECK(length(CAST(payload_json AS BLOB)) <= 8000000), created_at TEXT NOT NULL)",
    );
  }

  private createBenchmarkSnapshotsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS benchmark_snapshots (run_id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, head_sha TEXT, base_sha TEXT, target_base_sha TEXT, scope TEXT NOT NULL, captured_at TEXT NOT NULL, complete INTEGER NOT NULL CHECK(complete IN (0, 1)), payload_json TEXT NOT NULL CHECK(length(CAST(payload_json AS BLOB)) <= 16777216), digest TEXT NOT NULL CHECK(length(digest) = 64), FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE)",
    );
    if (!this.hasColumn("benchmark_snapshots", "target_base_sha"))
      this.db.exec("ALTER TABLE benchmark_snapshots ADD COLUMN target_base_sha TEXT");
    this.db.exec("DROP INDEX IF EXISTS benchmark_snapshots_lookup_idx");
    this.db.exec(
      "CREATE INDEX benchmark_snapshots_lookup_idx ON benchmark_snapshots(repo, pr, head_sha, target_base_sha, scope, complete, captured_at DESC, run_id DESC)",
    );
  }

  private writeBenchmarkSnapshot(value: StoredBenchmarkSnapshot): void {
    const payload = serializeSnapshot(value.snapshot);
    const existing = this.db
      .query("SELECT payload_json, digest FROM benchmark_snapshots WHERE run_id = ?")
      .get(value.snapshot.run_id) as { payload_json: string; digest: string } | null;
    if (existing) {
      if (existing.payload_json === payload && existing.digest === value.digest) return;
      throw new Error("benchmark snapshot conflict");
    }
    const run = this.db.query("SELECT repo FROM runs WHERE id = ?").get(value.snapshot.run_id) as {
      repo: string;
    } | null;
    if (!run) throw new Error(`run not found: ${value.snapshot.run_id}`);
    if (run.repo !== value.snapshot.repo) throw new Error("benchmark snapshot repository mismatch");
    this.db.run(
      "INSERT INTO benchmark_snapshots(run_id, repo, pr, head_sha, base_sha, target_base_sha, scope, captured_at, complete, payload_json, digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        value.snapshot.run_id,
        value.snapshot.repo,
        value.snapshot.pr,
        value.snapshot.head_sha,
        value.snapshot.base_sha,
        value.snapshot.target_base_sha,
        value.snapshot.scope,
        value.snapshot.captured_at,
        value.snapshot.complete ? 1 : 0,
        payload,
        value.digest,
      ],
    );
  }

  private createChunkResultsTable(): void {
    this.db.exec(CHUNK_RESULTS_TABLE_SQL.replace("CREATE TABLE", "CREATE TABLE IF NOT EXISTS"));
    if (!this.chunkResultsDdlIsCanonical()) throw new Error("invalid chunk_results DDL");
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS chunk_results_repo_created_idx ON chunk_results(repo, created_at)",
    );
  }

  putReviewerOutput(runId: string, taskId: string, output: { text: string; candidate_count: number | null }): void {
    assertArtifactAvailable(this.db, runId, "reviewer_outputs");
    const redacted = redact(output.text, undefined);
    const bytes = Buffer.from(redacted);
    let text = bytes.subarray(0, 16384).toString("utf8");
    while (Buffer.byteLength(text) > 16384) text = text.slice(0, -1);
    this.db.run("INSERT INTO reviewer_outputs(run_id, task_id, text, candidate_count, truncated) VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, task_id) DO UPDATE SET text = excluded.text, candidate_count = excluded.candidate_count, truncated = excluded.truncated", [providerId(runId, "run id"), providerId(taskId, "task id"), text, output.candidate_count === null ? null : nat(output.candidate_count), bytes.length > 16384 ? 1 : 0]);
  }

  listReviewerOutputs(runId: string): { task_id: string; text: string; candidate_count: number | null; truncated: boolean }[] {
    assertArtifactAvailable(this.db, runId, "reviewer_outputs");
    const rows = this.db.query("SELECT task_id, substr(text, 1, 16384) AS text, candidate_count, CASE WHEN length(CAST(text AS BLOB)) > 16384 THEN 1 ELSE truncated END AS truncated FROM reviewer_outputs WHERE run_id = ? ORDER BY task_id LIMIT 1001").all(providerId(runId, "run id")) as { task_id: string; text: string; candidate_count: number | null; truncated: number }[];
    return rows.map((row) => {
      if (typeof row.task_id !== "string" || row.task_id.length > 512 || typeof row.text !== "string" || (row.candidate_count !== null && !safeNat(row.candidate_count)) || ![0, 1].includes(row.truncated)) throw new Error("corrupt reviewer output");
      const bytes = Buffer.from(redact(row.text, undefined));
      let end = Math.min(bytes.length, 16384);
      while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
      return { ...row, text: bytes.subarray(0, end).toString("utf8"), truncated: row.truncated === 1 || bytes.length > 16384 };
    });
  }
  private createReviewerInstancesTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS reviewer_instances (id INTEGER PRIMARY KEY, run_id TEXT NOT NULL, reviewer TEXT NOT NULL, chunk INTEGER NOT NULL, sample INTEGER NOT NULL, task_id TEXT, model TEXT, variant TEXT, provenance_json TEXT, FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE)",
    );
  }

  private replaceReviewerInstances(runId: string, instances: ReviewerInstanceStats[]): void {
    const rows = instances.map((item) => {
      validateReviewerTaskProvenance(item.provenance);
      const provenance = item.provenance === undefined ? null : JSON.stringify(item.provenance);
      if (provenance !== null && Buffer.byteLength(provenance) > MAX_PROVENANCE_BYTES)
        throw new Error("provenance too large");
      return { item, provenance };
    });
    this.db.run("DELETE FROM reviewer_instances WHERE run_id = ?", [providerId(runId, "run id")]);
    for (const { item, provenance } of rows)
      this.db.run(
        "INSERT INTO reviewer_instances(run_id, reviewer, chunk, sample, task_id, model, variant, provenance_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          providerId(runId, "run id"),
          item.reviewer,
          nat(item.chunk),
          nat(item.sample),
          item.task_id ?? null,
          item.model ?? null,
          item.variant ?? null,
          provenance,
        ],
      );
  }

  private chunkResultsDdlIsCanonical(): boolean {
    const row = this.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunk_results'")
      .get() as { sql: string } | null;
    return (
      row !== null && normalizeChunkResultsSql(row.sql) === normalizeChunkResultsSql(CHUNK_RESULTS_TABLE_SQL)
    );
  }
  private createFeedbackClaimsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS feedback_claims (repo TEXT NOT NULL, pr INTEGER NOT NULL, owner TEXT NOT NULL, claimed_at TEXT NOT NULL, renewed_at TEXT NOT NULL, PRIMARY KEY(repo, pr))",
    );
  }

  private createTuiActionsTable(): void {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS tui_actions (id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, session_id TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, fingerprint TEXT NOT NULL, run_id TEXT NOT NULL, finding_id TEXT NOT NULL, author TEXT NOT NULL, outcome TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('prepared', 'committed', 'undoing', 'undone', 'aborted')), expected_revision INTEGER NOT NULL, applied_revision INTEGER, before_json TEXT NOT NULL, request_json TEXT NOT NULL, learning_json TEXT, apply_synced INTEGER NOT NULL DEFAULT 0, undo_synced INTEGER NOT NULL DEFAULT 0, retention_version INTEGER NOT NULL DEFAULT 1, cleanup_pending INTEGER NOT NULL DEFAULT 0, cleanup_conflict INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
    );
  }
}

function prState(row: Omit<PrState, "static_pending"> & { static_pending: number }): PrState {
  return { ...row, static_pending: row.static_pending === 1 };
}

function stageCostsJson(value: StageCostRecord[] | undefined): string | null {
  validateStageCosts(value);
  return value === undefined ? null : JSON.stringify(value);
}
function parseStageCosts(json: string | null): { stage_attempts?: StageCostRecord[] } {
  if (json === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("invalid stage costs");
  }
  validateStageCosts(value);
  if (value === undefined) throw new Error("invalid stage costs");
  return { stage_attempts: value };
}

function costComponentsJson(value: CostComponents | undefined): string | null {
  validateCostComponents(value);
  return value === undefined ? null : JSON.stringify(value);
}

function parseCostComponents(json: string | null): { cost_components?: CostComponents } {
  if (json === null) return {};
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("invalid cost components");
  }
  validateCostComponents(value);
  if (value === undefined) throw new Error("invalid cost components");
  return { cost_components: value };
}

type FeedbackStateRow = Omit<FeedbackState, "fix_notified"> & { fix_notified: number };

function feedbackState(row: FeedbackStateRow): FeedbackState {
  return { ...row, fix_notified: row.fix_notified === 1 };
}

type TuiActionRow = {
  id: string;
  repo: string;
  pr: number;
  fingerprint: string;
  run_id: string;
  finding_id: string;
  outcome: "accepted" | "rejected" | "question";
  phase: TuiActionPhase;
  expected_revision: number;
  applied_revision: number | null;
  before_json: string;
  learning_json: string | null;
  claim_token: string | null;
  retention_version: number;
  request_json: string;
};

function tuiRequest(input: TuiActionRequest): TuiActionRequest {
  if (input.origin !== undefined && input.origin !== "tui" && input.origin !== "cli")
    throw new Error("invalid triage origin");
  return {
    ...(input.origin ? { origin: input.origin } : {}),
    requestId: providerId(input.requestId, "request id"),
    sessionId: providerId(input.sessionId, "session id"),
    runId: providerId(input.runId, "run id"),
    findingId: providerId(input.findingId, "finding id"),
    author: providerId(input.author, "action author"),
    outcome: input.outcome,
    expectedRevision: input.expectedRevision,
    learningStorePath: providerId(input.learningStorePath, "learning store path"),
    request: input.request ?? null,
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .flatMap((key) =>
      record[key] === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(record[key])}`],
    )
    .join(",")}}`;
}

function benchmarkSnapshot(input: PredictionSnapshot): StoredBenchmarkSnapshot {
  const snapshot = parseSnapshot(input);
  const payload = serializeSnapshot(snapshot);
  if (Buffer.byteLength(payload) > MAX_SNAPSHOT_BYTES) throw new Error("benchmark snapshot too large");
  return { snapshot, digest: digestSnapshot(snapshot) };
}

function storedBenchmarkSnapshot(row: { payload_json: string; digest: string }): StoredBenchmarkSnapshot {
  if (Buffer.byteLength(row.payload_json) > MAX_SNAPSHOT_BYTES) throw new Error("corrupt benchmark snapshot");
  try {
    const value = benchmarkSnapshot(JSON.parse(row.payload_json));
    if (serializeSnapshot(value.snapshot) !== row.payload_json || value.digest !== row.digest)
      throw new Error("corrupt benchmark snapshot");
    return value;
  } catch {
    throw new Error("corrupt benchmark snapshot");
  }
}

function benchmarkMetrics(input: BenchmarkMetrics): BenchmarkMetrics {
  const ratio = (value: number | null, name: string) => {
    if (value !== null && (!Number.isFinite(value) || value < 0 || value > 1))
      throw new Error(`invalid ${name}`);
    return value;
  };
  if (input.bench_golden_digest !== null && !/^[0-9a-f]{64}$/.test(input.bench_golden_digest))
    throw new Error("invalid bench_golden_digest");
  if (input.bench_status !== null && !BENCH_STATUSES.has(input.bench_status))
    throw new Error("invalid bench_status");
  return {
    bench_recall: ratio(input.bench_recall, "bench_recall"),
    bench_precision: ratio(input.bench_precision, "bench_precision"),
    bench_coverage: ratio(input.bench_coverage, "bench_coverage"),
    bench_golden_digest: input.bench_golden_digest,
    bench_status: input.bench_status,
  };
}

function tuiReceipt(
  id: string,
  phase: TuiActionPhase,
  revision: number | null,
  request?: TuiActionRequest,
): TuiActionReceipt {
  const status =
    phase === "prepared" || phase === "undoing" ? "pending" : phase === "aborted" ? "failed" : "committed";
  return {
    status,
    actionId: id,
    ...(revision == null ? {} : { revision }),
    ...(request ? { request } : {}),
  };
}

function staleTuiClaim(actionId: string): TuiActionReceipt {
  return { status: "conflict", actionId, error: "stale claim" };
}

function tuiActionReceipt(
  id: string,
  phase: TuiActionPhase,
  revision: number,
  action: TuiActionRow,
  outcome?: FindingOutcome | null,
): TuiActionReceipt {
  return {
    ...tuiReceipt(id, phase, revision),
    runId: action.run_id,
    repo: action.repo,
    pr: action.pr,
    fingerprint: action.fingerprint,
    findingId: action.finding_id,
    ...(outcome === undefined ? {} : { outcome }),
  };
}

function tuiLearningId(value: unknown): string | null {
  const record = value != null && typeof value === "object" && "record" in value ? value.record : value;
  if (record == null || typeof record !== "object" || !("id" in record) || typeof record.id !== "string")
    return null;
  return providerId(record.id, "learning id");
}

function tuiLearningIntent(value: unknown): { version: 1; record: unknown; hash: string } {
  if (value == null || typeof value !== "object") throw new Error("invalid learning intent");
  const intent = value as { version?: unknown; record?: unknown; hash?: unknown };
  if (intent.version === 1 && typeof intent.hash === "string" && "record" in intent)
    return { version: 1, record: intent.record, hash: providerId(intent.hash, "learning intent hash") };
  return { version: 1, record: value, hash: createHash("sha256").update(canonicalJson(value)).digest("hex") };
}

export function defaultStatePath(): string {
  const override = process.env.REVU_STATE_PATH;
  if (override !== undefined) {
    if (!isAbsolute(override)) throw new Error("REVU_STATE_PATH must be an absolute file path");
    return override;
  }
  return join(homedir(), ".local", "state", "revu", "state.db");
}
export function findingFingerprint(input: {
  repo: string;
  file: string;
  rule_id?: string;
  kind: string;
  lineText: string;
}): string {
  return createHash("sha1")
    .update(
      [
        normRepo(input.repo),
        path(input.file),
        input.rule_id || input.kind,
        normalizeLine(input.lineText),
      ].join("\0"),
    )
    .digest("hex");
}

function runInput(value: unknown): { repo: string; payload: string; digest: string } {
  if (!isRecordedRunInput(value)) throw new Error("invalid recorded run input");
  const repo = normRepo(value.repo);
  if (value.repo !== repo) throw new Error("invalid recorded run input repo");
  const payload = serializeRecordedRunInput(value);
  if (Buffer.byteLength(payload) > RUN_INPUT_MAX_BYTES) throw new Error("recorded run input too large");
  return { repo, payload, digest: recordedRunInputDigest(value) };
}

function runInputDigest(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid run input digest");
  return value;
}
function normalizeLine(value: string): string {
  return value
    .replace(/\r\n/g, "\n")
    .replace(/[\t ]+/g, " ")
    .trim();
}

function decisionLabelPriority(source: ResolvedDecisionExport["label_source"]): number {
  return source === "golden" ? 3 : source === "human" ? 2 : 1;
}

function decisionJsonSafe(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function decisionLabel(question: DecisionQuestionId, value: string | null): value is string {
  return (
    (question === "gate" && (value === "full" || value === "light" || value === "skip")) ||
    (question === "second_sample" && (value === "true" || value === "false")) ||
    (question === "verify_prefilter" && (value === "real" || value === "false")) ||
    (question === "reply" &&
      ["open", "accepted", "fixed", "rejected", "instruction", "question"].includes(value ?? ""))
  );
}

function machineDecisionLabel(question: DecisionQuestionId, source: string | null): boolean {
  return (
    (question === "gate" && (source === "teacher" || source === "model" || source === "memo")) ||
    (question === "second_sample" && (source === "teacher" || source === "verified_samples")) ||
    (question === "verify_prefilter" && (source === "teacher" || source === "verifier")) ||
    (question === "reply" && (source === "teacher" || source === "llm"))
  );
}
function normRepo(value: string): string {
  if (!/^[^/]+\/[^/]+$/.test(value)) throw new Error(`invalid repo: ${value}`);
  return value.toLowerCase();
}
function commandTime(value: string): string {
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) throw new Error("invalid command cursor");
  return time.toISOString();
}
function commandId(value: string): string {
  if (!/^\d+$/.test(value)) throw new Error("invalid command cursor ID");
  return BigInt(value).toString();
}
function sha(value: string): string {
  const v = value.toLowerCase();
  if (!HEX.test(v)) throw new Error(`invalid sha: ${value}`);
  return v;
}
function fingerprintValue(value: string): string {
  if (!HEX.test(value)) throw new Error(`invalid fingerprint: ${value}`);
  return value;
}
function pr(value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`invalid PR number: ${value}`);
  return value;
}
function line(value: number): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`invalid line: ${value}`);
  return value;
}
function providerId(value: string, name: string): string {
  if (!value || value.length > 255 || hasControl(value)) throw new Error(`invalid ${name}: ${value}`);
  return value;
}
function hasControl(value: string): boolean {
  return [...value].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  });
}
function optProviderId(value: string | undefined | null, name: string): string | null {
  return value == null ? null : providerId(value, name);
}
function path(value: string): string {
  const slash = value.replace(/\\/g, "/");
  const v = slash.startsWith("./") ? slash.slice(2) : slash;
  if (!v || v.startsWith("/") || v.split("/").includes("..")) throw new Error(`invalid path: ${value}`);
  return v;
}
function severity(value: Severity): void {
  if (!SEVERITIES.has(value)) throw new Error(`invalid severity: ${value}`);
}
function outcome(value: FindingOutcome): FindingOutcome {
  if (!["open", "accepted", "fixed", "rejected", "instruction", "question"].includes(value))
    throw new Error(`invalid outcome: ${value}`);
  return value;
}
function runStatus(value: RunStatus): RunStatus {
  if (!RUN_STATUSES.has(value)) throw new Error(`invalid run status: ${value}`);
  return value;
}
function verifierVerdict(value: string): VerifierVerdict {
  if (!["real", "false", "unsure"].includes(value)) throw new Error(`invalid verdict: ${value}`);
  return value as VerifierVerdict;
}
function gateTreatment(value: string): GateVerdictMemoEntry["treatment"] {
  if (!["full", "light", "skip"].includes(value)) throw new Error(`invalid gate treatment: ${value}`);
  return value as GateVerdictMemoEntry["treatment"];
}

function gateDecisionSource(value: string): GateRunDecision["source"] {
  if (["floor", "memo", "model", "unavailable", "decision"].includes(value))
    return value as GateRunDecision["source"];
  throw new Error(`invalid gate decision source: ${value}`);
}
function modelId(value: string): string {
  return boundedText(value, "model", 255);
}

function decisionQuestion(value: string): DecisionQuestionId {
  if (["gate", "second_sample", "verify_prefilter", "reply"].includes(value))
    return value as DecisionQuestionId;
  throw new Error(`invalid decision question: ${value}`);
}
function decisionMode(value: string): DecisionMode {
  if (value === "shadow" || value === "active") return value;
  throw new Error(`invalid decision mode: ${value}`);
}
function decisionDigest(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) throw new Error(`invalid decision digest: ${value}`);
  return value;
}
function decisionJson(value: string, name: string): string {
  if (Buffer.byteLength(value) > 8192) throw new Error(`${name} too large`);
  JSON.parse(value);
  return value;
}
function boundedText(value: string, name: string, max: number): string {
  if (!value || value.length > max || hasControl(value)) throw new Error(`invalid ${name}: ${value}`);
  return value;
}
function findingOutcomeSource(value: string): FindingOutcomeSource {
  if (["reply_explicit", "reply_decision", "reply_llm", "line_touched"].includes(value))
    return value as FindingOutcomeSource;
  throw new Error(`invalid finding outcome source: ${value}`);
}

function boundedBody(value: string): string {
  if (
    !value ||
    value.length > 100_000 ||
    [...value].some((char) => {
      const code = char.charCodeAt(0);
      return (code < 32 && code !== 9 && code !== 10 && code !== 13) || code === 127;
    })
  )
    throw new Error(`invalid finding body: ${value}`);
  return value;
}
function stamp(value: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) throw new Error(`invalid timestamp: ${value}`);
  return new Date(ms).toISOString();
}
function optStamp(value: string | null): string | null {
  return value == null ? null : stamp(value);
}

function scanFinding(input: ScanFindingInput): Omit<Required<ScanFindingInput>, "now"> & { now: string } {
  const ownerSource = scanOwnerSource(input.owner_source);
  const owner = input.owner == null ? null : boundedText(input.owner, "scan owner", 255);
  if ((ownerSource === "none") !== (owner === null)) throw new Error("invalid scan owner");
  const originalLine = line(input.original_line);
  const currentLine = line(input.current_line);
  const findingSeverity = input.severity;
  severity(findingSeverity);
  return {
    repo: normRepo(input.repo),
    fingerprint: fingerprintValue(input.fingerprint),
    run_id: providerId(input.run_id, "run id"),
    head_sha: sha(input.head_sha),
    original_path: path(input.original_path),
    original_blob: sha(input.original_blob),
    original_line: originalLine,
    original_end_line: scanEndLine(input.original_end_line, originalLine),
    current_path: path(input.current_path),
    current_blob: sha(input.current_blob),
    current_line: currentLine,
    current_end_line: scanEndLine(input.current_end_line, currentLine),
    rule_id: input.rule_id == null ? null : boundedText(input.rule_id, "rule id", 1024),
    source: scanFindingSource(input.source),
    kind: scanFindingKind(input.kind),
    severity: findingSeverity,
    title: boundedText(input.title, "finding title", 1024),
    body: boundedBody(input.body),
    suggestion: input.suggestion == null ? null : boundedBody(input.suggestion),
    confidence: scanConfidence(input.confidence),
    verdict: scanVerdict(input.verdict),
    owner,
    owner_source: ownerSource,
    now: stamp(input.now ?? now()),
  };
}

function scanFindingId(repo: string, fingerprint: string): string {
  return createHash("sha256").update(`${repo}\0${fingerprint}`).digest("hex");
}

function issueUrl(value: string): string {
  const url = boundedText(value, "issue URL", 2048);
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`invalid issue URL: ${value}`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password
  )
    throw new Error(`invalid issue URL: ${value}`);
  return url;
}

function scanEndLine(value: number | null | undefined, start: number): number | null {
  if (value == null) return null;
  const end = line(value);
  if (end < start) throw new Error("invalid finding line range");
  return end;
}

function scanFindingStatus(value: string): ScanFindingStatus {
  if (value !== "open" && value !== "fixed") throw new Error(`invalid scan finding status: ${value}`);
  return value;
}

function scanOwnerSource(value: string): ScanOwnerSource {
  if (!(["codeowners", "blame", "fallback", "none"] as string[]).includes(value))
    throw new Error(`invalid scan owner source: ${value}`);
  return value as ScanOwnerSource;
}

function scanFindingSource(value: string): Finding["source"] {
  if (
    !(["static", "risk", "correctness", "guidelines", "security", "maintainability"] as string[]).includes(
      value,
    )
  )
    throw new Error(`invalid finding source: ${value}`);
  return value as Finding["source"];
}

function scanFindingKind(value: string): Finding["kind"] {
  if (!(["bug", "rule-violation", "test-gap", "security", "lint"] as string[]).includes(value))
    throw new Error(`invalid finding kind: ${value}`);
  return value as Finding["kind"];
}

function scanVerdict(value: string): Finding["verdict"] {
  if (!(["real", "false", "unsure", "n/a"] as string[]).includes(value))
    throw new Error(`invalid finding verdict: ${value}`);
  return value as Finding["verdict"];
}

function scanConfidence(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new Error(`invalid finding confidence: ${value}`);
  return value;
}

function scanLeaseTtl(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 7 * 24 * 60 * 60 * 1000)
    throw new Error(`invalid scan lease TTL: ${value}`);
  return value;
}
function nat(value: number): number {
  if (!Number.isInteger(value) || value < 0) throw new Error(`invalid count: ${value}`);
  return value;
}

function parseChunkCacheKeyComponents(value: string | null): ChunkCacheKeyComponents | null {
  if (!value || Buffer.byteLength(value) > 64 * 1024) return null;
  try {
    const parsed = JSON.parse(value) as Partial<ChunkCacheKeyComponents>;
    return parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.repo === "string" &&
      typeof parsed.profile === "string" &&
      typeof parsed.reviewer === "string" &&
      typeof parsed.model === "string" &&
      Array.isArray(parsed.task_ids) &&
      Array.isArray(parsed.hunk_hashes) &&
      Array.isArray(parsed.chunk_files) &&
      parsed.policy_parts &&
      typeof parsed.policy_parts === "object" &&
      !Array.isArray(parsed.policy_parts)
      ? (parsed as ChunkCacheKeyComponents)
      : null;
  } catch {
    return null;
  }
}

function normalizeChunkResultsSql(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\s*([(),])\s*/g, "$1");
}
function chunkKeyValue(value: string): string {
  if (!CHUNK_KEY.test(value)) throw new Error(`invalid chunk key: ${value}`);
  return value;
}
function cacheNow(value: number): number {
  if (!Number.isFinite(value)) throw new Error(`invalid cache time: ${value}`);
  return value;
}
function cacheTimestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value ? value : null;
}
function invalidCacheTimestamp(value: unknown): never {
  throw new Error(`invalid cache timestamp: ${value}`);
}

function cacheSummary(value: unknown): CacheSummary | null {
  if (typeof value !== "string" || Buffer.byteLength(value) > 32 * 1024) return null;
  try {
    const parsed = JSON.parse(value) as Partial<CacheSummary>;
    if (
      !(["off", "active", "write_skipped", "written", "partial", "skipped"] as string[]).includes(
        parsed.status ?? "",
      ) ||
      (parsed.reason !== null && typeof parsed.reason !== "string") ||
      !cacheCount(parsed.reused) ||
      !cacheCount(parsed.total) ||
      parsed.reused > parsed.total
    )
      return null;
    const map = (input: unknown): Record<string, number> | undefined => {
      if (input === undefined) return undefined;
      if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
      const entries = Object.entries(input);
      if (
        entries.length > 64 ||
        entries.some(([key, count]) => !key || key.length > 200 || !cacheCount(count))
      )
        return undefined;
      return Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
    };
    const miss_components = map(parsed.miss_components);
    const rejections = map(parsed.rejections);
    if (
      (parsed.failure !== undefined && !isCacheFailure(parsed.failure)) ||
      (parsed.miss_components !== undefined && !miss_components) ||
      (parsed.rejections !== undefined && !rejections) ||
      (parsed.written !== undefined && !cacheCount(parsed.written)) ||
      (parsed.rejected !== undefined && !cacheCount(parsed.rejected))
    )
      return null;
    return {
      status: parsed.status as CacheSummary["status"],
      reason: parsed.reason,
      reused: parsed.reused,
      total: parsed.total,
      ...(miss_components ? { miss_components } : {}),
      ...(rejections ? { rejections } : {}),
      ...(parsed.written === undefined ? {} : { written: parsed.written }),
      ...(parsed.rejected === undefined ? {} : { rejected: parsed.rejected }),
      ...(parsed.failure === undefined ? {} : { failure: parsed.failure }),
    };
  } catch {
    return null;
  }
}

function cacheSummaryJson(value: CacheSummary): string {
  const summary = cacheSummary(JSON.stringify(value));
  if (!summary) throw new Error("invalid cache summary");
  return JSON.stringify(summary);
}

function cacheFields(
  input: { cache?: CacheSummary; tasks_reused?: number; tasks_total?: number },
  current?: Pick<RunDetail, "tasks_reused" | "tasks_total">,
): void {
  if (input.cache !== undefined) cacheSummaryJson(input.cache);
  const reused = nat(input.tasks_reused ?? current?.tasks_reused ?? 0);
  const total = nat(input.tasks_total ?? current?.tasks_total ?? 0);
  if (reused > total) throw new Error("invalid task cache counts");
}
function taskCounts(
  input: { successful?: number; failed?: number; planned?: number; completed?: number },
  current?: Pick<RunDetail, "successful" | "failed" | "planned" | "completed">,
): { planned: number; completed: number; successful: number; failed: number } {
  const successful = nat(input.successful ?? current?.successful ?? 0);
  const failed = nat(input.failed ?? current?.failed ?? 0);
  const completed = nat(input.completed ?? current?.completed ?? 0);
  const planned = nat(input.planned ?? current?.planned ?? 0);
  if (successful > completed - failed || completed > planned) throw new Error("invalid task counts");
  return { planned, completed, successful, failed };
}
function prefixCacheCounts(
  input: { prefix_cache_hits?: number; prefix_cache_measured?: number },
  current?: Pick<RunDetail, "prefix_cache_hits" | "prefix_cache_measured">,
): [number | null, number | null] {
  const hits = input.prefix_cache_hits ?? current?.prefix_cache_hits ?? null;
  const measured = input.prefix_cache_measured ?? current?.prefix_cache_measured ?? null;
  if (hits === null || measured === null) {
    if (hits !== measured) throw new Error("invalid prefix cache counts");
    return [null, null];
  }
  if (hits > nat(measured)) throw new Error("invalid prefix cache counts");
  return [nat(hits), nat(measured)];
}
function parseJson<T>(value: string, parse: (value: unknown) => T | null): T | null {
  try {
    return parse(JSON.parse(value));
  } catch {
    return null;
  }
}
function parseCachedUsage(value: unknown): RunUsage | null {
  if (
    !cacheRecord(value, ["version", "usage"]) ||
    value.version !== CHUNK_USAGE_VERSION ||
    !cacheRecord(value.usage, ["input", "cache_read", "cache_write", "output", "reasoning", "turns"])
  )
    return null;
  const usage = value.usage;
  const input = usage.input;
  const cacheRead = usage.cache_read;
  const cacheWrite = usage.cache_write;
  const output = usage.output;
  const reasoning = usage.reasoning;
  const turns = usage.turns;
  if (
    !cacheCount(input) ||
    !cacheCount(cacheRead) ||
    !cacheCount(cacheWrite) ||
    !cacheCount(output) ||
    !cacheCount(reasoning) ||
    !cacheCount(turns)
  )
    return null;
  return { input, cache_read: cacheRead, cache_write: cacheWrite, output, reasoning, turns };
}

function cachedUsage(usage: RunUsage): RunUsage {
  const { input, cache_read, cache_write, output, reasoning, turns } = usage;
  return { input, cache_read, cache_write, output, reasoning, turns };
}
function cacheRecord(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => keys.includes(key))
  );
}
function cacheCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value) && value >= 0;
}
function positiveInt(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`invalid ${name}: ${value}`);
  return value;
}
function profile(value = "standard"): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value) || value.length > 80) throw new Error(`invalid profile: ${value}`);
  return value;
}
const CLASSIFICATIONS = new Set(["source", "test", "docs", "config", "mixed"]);
const BASE_CLASSIFICATIONS = new Set(["source", "test", "docs", "config"]);

function classificationValue(value: string): string {
  if (!CLASSIFICATIONS.has(value)) throw new Error(`invalid classification: ${value}`);
  return value;
}

function classificationMix(value: string[]): string[] {
  if (!value.every((item) => BASE_CLASSIFICATIONS.has(item))) throw new Error("invalid classification_mix");
  const sorted = [...value].sort();
  if (new Set(sorted).size !== sorted.length) throw new Error("invalid classification_mix");
  return sorted;
}

function validEvidence(value: unknown): boolean {
  return (
    cacheRecord(value, ["status", "symbols", "sites", "bytes", "truncated", "missing"]) &&
    ["ok", "partial", "unavailable"].includes(value.status as string) &&
    ["symbols", "sites", "bytes", "truncated", "missing"].every((key) => safeNat(value[key]))
  );
}

// biome-ignore format: strict decoder stays compact.
function validInstance(item: unknown): item is ReviewerInstanceStats {
  if (!cacheRecord(item, ["reviewer", "chunk", "sample", "tokens_est", "cached_input_tokens", "usage", "usage_complete", "usage_detail_complete", "cache_read_complete", "session_id", "model", "variant", "classification", "classification_mix", "kind", "chunk_id", "task_id", "provenance", "evidence", "redundant_searches", "read_targets", "read_targets_incomplete", "timed_out", "finalized_after_cap", "backend", "endpoint", "provider", "billing", "fallback_from", "cost_reported", "variant_ignored", "effective_effort", "variant_downgraded"])) return false;
  const value = item as Record<string, unknown>;
  try {
    if (value.provenance !== undefined) validateReviewerTaskProvenance(value.provenance as Parameters<typeof validateReviewerTaskProvenance>[0]);
    return (
      ["correctness", "guidelines", "security", "maintainability"].includes(value.reviewer as string) &&
      safeNat(value.chunk) &&
      safeNat(value.sample) &&
      safeNat(value.tokens_est) &&
      (value.cached_input_tokens === undefined || safeNat(value.cached_input_tokens)) &&
      (value.usage === undefined || validUsage(value.usage)) &&
      (value.usage_complete === undefined || typeof value.usage_complete === "boolean") &&
      (value.usage_detail_complete === undefined || typeof value.usage_detail_complete === "boolean") &&
      (value.cache_read_complete === undefined || typeof value.cache_read_complete === "boolean") &&
      (value.session_id === undefined || (typeof value.session_id === "string" && providerId(value.session_id, "session_id") === value.session_id)) &&
      (value.model === undefined || (typeof value.model === "string" && modelId(value.model) === value.model)) &&
      (value.variant === undefined || ["low", "medium", "high"].includes(value.variant as string)) &&
      (value.backend === undefined || (typeof value.backend === "string" && providerId(value.backend, "backend") === value.backend)) &&
      (value.endpoint === undefined || (typeof value.endpoint === "string" && providerId(value.endpoint, "endpoint") === value.endpoint)) &&
      (value.provider === undefined || (typeof value.provider === "string" && providerId(value.provider, "provider") === value.provider)) &&
      (value.billing === undefined || ["api", "subscription"].includes(value.billing as string)) &&
      (value.fallback_from === undefined || isSafeEndpointAlias(value.fallback_from)) &&
      (value.cost_reported === undefined || (typeof value.cost_reported === "number" && Number.isFinite(value.cost_reported) && value.cost_reported >= 0)) &&
      (value.effective_effort === undefined || ["low", "medium", "high"].includes(value.effective_effort as string)) &&
      (value.variant_downgraded === undefined || typeof value.variant_downgraded === "boolean") &&
      (value.variant_ignored === undefined || typeof value.variant_ignored === "boolean") &&
      (value.classification === undefined || (typeof value.classification === "string" && classificationValue(value.classification) === value.classification)) &&
      (value.classification_mix === undefined || (Array.isArray(value.classification_mix) && value.classification_mix.every((part) => typeof part === "string") && classificationMix(value.classification_mix).length === value.classification_mix.length))
      && (value.kind === undefined || ["ordinary", "body", "file-level"].includes(value.kind as string))
      && (value.chunk_id === undefined || (typeof value.chunk_id === "string" && value.chunk_id.length > 0))
      && (value.task_id === undefined || (typeof value.task_id === "string" && value.task_id.length > 0))
      && (value.evidence === undefined || validEvidence(value.evidence))
      && (value.redundant_searches === undefined || safeNat(value.redundant_searches))
      && (value.read_targets === undefined || validReadTargets(value.read_targets))
      && (value.read_targets_incomplete === undefined || typeof value.read_targets_incomplete === "boolean")
      && (value.timed_out === undefined || typeof value.timed_out === "boolean")
      && (value.finalized_after_cap === undefined || typeof value.finalized_after_cap === "boolean")
    );
  } catch {
    return false;
  }
}

// biome-ignore format: strict encoder stays compact.
function instanceStatsJson(value: ReviewerInstanceStats[]): string {
  if (!value.every(validInstance)) throw new Error("invalid reviewer instance");
  const items = value.map((item) => ({
    reviewer: item.reviewer,
    chunk: nat(item.chunk),
    sample: nat(item.sample),
    tokens_est: nat(item.tokens_est),
    ...(item.cached_input_tokens == null ? {} : { cached_input_tokens: nat(item.cached_input_tokens) }),
    ...(item.usage ? { usage: checkedUsage(item.usage) } : {}),
    ...(item.usage_complete == null ? {} : { usage_complete: item.usage_complete }),
    ...(item.usage_detail_complete === undefined ? {} : { usage_detail_complete: item.usage_detail_complete }),
    ...(item.cache_read_complete === undefined ? {} : { cache_read_complete: item.cache_read_complete }),
    ...(item.session_id ? { session_id: providerId(item.session_id, "session_id") } : {}),
    ...(item.model === undefined ? {} : { model: modelId(item.model) }),
    ...(item.variant === undefined ? {} : { variant: item.variant }),
    ...(item.backend === undefined ? {} : { backend: providerId(item.backend, "backend") }),
    ...(item.endpoint === undefined ? {} : { endpoint: providerId(item.endpoint, "endpoint") }),
    ...(item.provider === undefined ? {} : { provider: providerId(item.provider, "provider") }),
    ...(item.billing === undefined ? {} : { billing: item.billing }),
    ...(item.fallback_from === undefined ? {} : { fallback_from: item.fallback_from }),
    ...(item.cost_reported === undefined ? {} : { cost_reported: item.cost_reported }),
    ...(item.effective_effort === undefined ? {} : { effective_effort: item.effective_effort }),
    ...(item.variant_downgraded === undefined ? {} : { variant_downgraded: item.variant_downgraded }),
    ...(item.variant_ignored === undefined ? {} : { variant_ignored: item.variant_ignored }),
    ...(item.classification === undefined ? {} : { classification: classificationValue(item.classification) }),
    ...(item.classification_mix === undefined ? {} : { classification_mix: classificationMix(item.classification_mix) }),
    ...(item.kind === undefined ? {} : { kind: item.kind }),
    ...(item.chunk_id === undefined ? {} : { chunk_id: item.chunk_id }),
    ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
    ...(item.provenance === undefined ? {} : { provenance: item.provenance }),
    ...(item.evidence === undefined ? {} : { evidence: item.evidence }),
    ...(item.redundant_searches === undefined ? {} : { redundant_searches: nat(item.redundant_searches) }),
    ...(item.read_targets === undefined ? {} : { read_targets: checkedReadTargets(item.read_targets) }),
    ...(item.read_targets_incomplete === undefined ? {} : { read_targets_incomplete: item.read_targets_incomplete }),
    ...(item.timed_out === undefined ? {} : { timed_out: item.timed_out }),
    ...(item.finalized_after_cap === undefined ? {} : { finalized_after_cap: item.finalized_after_cap }),
  }));
  let json = JSON.stringify(items);
  if (json.length <= INSTANCE_STATS_MAX_CHARS) return json;
  items.length = Math.floor((items.length * INSTANCE_STATS_MAX_CHARS) / json.length);
  while (json.length > INSTANCE_STATS_MAX_CHARS) {
    items.pop();
    json = JSON.stringify(items);
  }
  return json;
}

function validReadTargets(value: unknown): boolean {
  return (
    cacheRecord(value, ["caller", "other_changed", "chunk", "unrelated", "unknown"]) &&
    ["caller", "other_changed", "chunk", "unrelated", "unknown"].every((key) => safeNat(value[key]))
  );
}

function checkedReadTargets(value: NonNullable<ReviewerInstanceStats["read_targets"]>) {
  if (!validReadTargets(value)) throw new Error("invalid read_targets");
  return {
    caller: value.caller,
    other_changed: value.other_changed,
    chunk: value.chunk,
    unrelated: value.unrelated,
    unknown: value.unknown,
  };
}

function instanceStats(json: string): ReviewerInstanceStats[] {
  if (json.length > INSTANCE_STATS_MAX_CHARS) return [];
  try {
    const value = JSON.parse(json);
    return Array.isArray(value) ? value.filter(validInstance) : [];
  } catch {
    return [];
  }
}

// biome-ignore format: strict usage codec stays compact.
function checkedUsage(value: NonNullable<ReviewerInstanceStats["usage"]>) {
  if (!validUsage(value)) throw new Error("invalid usage");
  const { input, cache_read, cache_write, output, reasoning, turns, first_turn_cache_read } = value;
  return { input, cache_read, cache_write, output, reasoning, turns, ...(first_turn_cache_read === undefined ? {} : { first_turn_cache_read }) };
}

// biome-ignore format: strict usage codec stays compact.
function validUsage(value: unknown): value is NonNullable<ReviewerInstanceStats["usage"]> {
  if (!cacheRecord(value, ["input", "cache_read", "cache_write", "output", "reasoning", "turns", "first_turn_cache_read"])) return false;
  return ["input", "cache_read", "cache_write", "output", "reasoning", "turns"].every((key) => safeNat(value[key])) && (value.first_turn_cache_read === undefined || safeNat(value.first_turn_cache_read));
}

function safeNat(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function modelStatsJson(value: ModelStats): string {
  const json = JSON.stringify(Object.fromEntries(Object.entries(value).sort()));
  if (json.length > 2_000) throw new Error("model stats too large");
  return json;
}
function modelStats(json: string): ModelStats {
  if (json.length > 2_000) return {};
  try {
    const value = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(([, model]) => typeof model === "string"),
    ) as ModelStats;
  } catch {
    return {};
  }
}

function skippedStatsJson(value: ReviewerSkippedStats): string {
  const refusal = (value as ReviewerSkippedStats & { refusal?: { reason?: unknown } }).refusal;
  const json = JSON.stringify({
    correctness: nat(value.correctness ?? 0),
    guidelines: nat(value.guidelines ?? 0),
    security: nat(value.security ?? 0),
    ...(nat(value.maintainability ?? 0) > 0 ? { maintainability: nat(value.maintainability ?? 0) } : {}),
    ...(typeof refusal?.reason === "string" ? { refusal: { reason: refusal.reason } } : {}),
  });
  if (json.length > 200) throw new Error("skipped stats too large");
  return json;
}

function skippedStats(json: string): ReviewerSkippedStats {
  if (json.length > 200) return {};
  try {
    const value = JSON.parse(json);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const out: ReviewerSkippedStats & { refusal?: { reason: string } } = {};
    for (const reviewer of ["correctness", "guidelines", "security", "maintainability"] as const) {
      const count = value[reviewer];
      if (Number.isInteger(count) && count > 0) out[reviewer] = count;
    }
    if (typeof value.refusal?.reason === "string") out.refusal = { reason: value.refusal.reason };
    return out;
  } catch {
    return {};
  }
}

function addSkippedStats(target: ReviewerSkippedStats, value: ReviewerSkippedStats): void {
  for (const reviewer of ["correctness", "guidelines", "security", "maintainability"] as const) {
    const count = value[reviewer] ?? 0;
    if (count > 0) target[reviewer] = (target[reviewer] ?? 0) + count;
  }
}
function now(): string {
  return new Date().toISOString();
}
