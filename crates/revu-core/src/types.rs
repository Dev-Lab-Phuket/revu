//! Shared TypeScript wire contracts. Keep field names and declaration order stable.
use crate::runner::{RunInputDigest, RunUsage, ToolEvidence};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::Arc};

pub type ReviewerSkippedStats = BTreeMap<Reviewer, u64>;
pub type ModelStats = BTreeMap<ModelStage, String>;

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Severity {
    #[serde(rename = "critical")]
    Critical,
    #[serde(rename = "high")]
    High,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "low")]
    Low,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Reviewer {
    #[serde(rename = "correctness")]
    Correctness,
    #[serde(rename = "guidelines")]
    Guidelines,
    #[serde(rename = "security")]
    Security,
    #[serde(rename = "maintainability")]
    Maintainability,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum FindingSource {
    #[serde(rename = "static")]
    Static,
    #[serde(rename = "risk")]
    Risk,
    #[serde(rename = "correctness")]
    Correctness,
    #[serde(rename = "guidelines")]
    Guidelines,
    #[serde(rename = "security")]
    Security,
    #[serde(rename = "maintainability")]
    Maintainability,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum FindingKind {
    #[serde(rename = "bug")]
    Bug,
    #[serde(rename = "rule-violation")]
    RuleViolation,
    #[serde(rename = "test-gap")]
    TestGap,
    #[serde(rename = "security")]
    Security,
    #[serde(rename = "lint")]
    Lint,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Verdict {
    #[serde(rename = "real")]
    Real,
    #[serde(rename = "false")]
    False,
    #[serde(rename = "unsure")]
    Unsure,
    #[serde(rename = "n/a")]
    NA,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Outcome {
    #[serde(rename = "open")]
    Open,
    #[serde(rename = "accepted")]
    Accepted,
    #[serde(rename = "fixed")]
    Fixed,
    #[serde(rename = "rejected")]
    Rejected,
    #[serde(rename = "instruction")]
    Instruction,
    #[serde(rename = "question")]
    Question,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ReviewMode {
    #[serde(rename = "pr")]
    Pr,
    #[serde(rename = "branch")]
    Branch,
    #[serde(rename = "staged")]
    Staged,
    #[serde(rename = "scan")]
    Scan,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum RunMode {
    #[serde(rename = "pr")]
    Pr,
    #[serde(rename = "branch")]
    Branch,
    #[serde(rename = "staged")]
    Staged,
    #[serde(rename = "scan")]
    Scan,
    #[serde(rename = "commit")]
    Commit,
    #[serde(rename = "ask")]
    Ask,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ProfileSource {
    #[serde(rename = "cli")]
    Cli,
    #[serde(rename = "security")]
    Security,
    #[serde(rename = "risk")]
    Risk,
    #[serde(rename = "repo")]
    Repo,
    #[serde(rename = "global")]
    Global,
    #[serde(rename = "poll")]
    Poll,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum VerifierEffort {
    #[serde(rename = "low")]
    Low,
    #[serde(rename = "medium")]
    Medium,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Effort {
    #[serde(rename = "low")]
    Low,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "high")]
    High,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum CorrectnessModel {
    #[serde(rename = "correctness")]
    Correctness,
    #[serde(rename = "correctness_tests")]
    CorrectnessTests,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ReviewTestsPolicy {
    #[serde(rename = "full")]
    Full,
    #[serde(rename = "cheap")]
    Cheap,
    #[serde(rename = "skip")]
    Skip,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum AttemptPurpose {
    #[serde(rename = "initial")]
    Initial,
    #[serde(rename = "format_repair")]
    FormatRepair,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum AttemptOutcome {
    #[serde(rename = "success")]
    Success,
    #[serde(rename = "invalid_response")]
    InvalidResponse,
    #[serde(rename = "timeout")]
    Timeout,
    #[serde(rename = "cancelled")]
    Cancelled,
    #[serde(rename = "error")]
    Error,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Status {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "partial")]
    Partial,
    #[serde(rename = "unavailable")]
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ReviewerReadTarget {
    #[serde(rename = "caller")]
    Caller,
    #[serde(rename = "other_changed")]
    OtherChanged,
    #[serde(rename = "chunk")]
    Chunk,
    #[serde(rename = "unrelated")]
    Unrelated,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ReviewerTaskKind {
    #[serde(rename = "ordinary")]
    Ordinary,
    #[serde(rename = "body")]
    Body,
    #[serde(rename = "file-level")]
    FileLevel,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum StaticStatus {
    #[serde(rename = "ok")]
    Ok,
    #[serde(rename = "skipped")]
    Skipped,
    #[serde(rename = "pending")]
    Pending,
    #[serde(rename = "failed")]
    Failed,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum ModelStage {
    #[serde(rename = "correctness")]
    Correctness,
    #[serde(rename = "guidelines")]
    Guidelines,
    #[serde(rename = "security")]
    Security,
    #[serde(rename = "maintainability")]
    Maintainability,
    #[serde(rename = "correctness_tests")]
    CorrectnessTests,
    #[serde(rename = "verifier")]
    Verifier,
    #[serde(rename = "classifier")]
    Classifier,
    #[serde(rename = "gate")]
    Gate,
    #[serde(rename = "ask")]
    Ask,
    /// Host-configured fixer model, not a CLI-overridable review stage.
    #[serde(rename = "fixer")]
    Fixer,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum LearningKind {
    #[serde(rename = "exception")]
    Exception,
    #[serde(rename = "rule")]
    Rule,
    #[serde(rename = "preference")]
    Preference,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum LearningScope {
    #[serde(rename = "file")]
    File,
    #[serde(rename = "path")]
    Path,
    #[serde(rename = "rule")]
    Rule,
    #[serde(rename = "repo")]
    Repo,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum LearningOrigin {
    #[serde(rename = "tui")]
    Tui,
    #[serde(rename = "cli")]
    Cli,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum HasTest {
    #[serde(rename = "yes")]
    Yes,
    #[serde(rename = "no")]
    No,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum RiskPriority {
    #[serde(rename = "high")]
    High,
    #[serde(rename = "medium")]
    Medium,
    #[serde(rename = "low")]
    Low,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum CacheFailurePhase {
    #[serde(rename = "signature")]
    Signature,
    #[serde(rename = "group")]
    Group,
    #[serde(rename = "pack")]
    Pack,
    #[serde(rename = "key")]
    Key,
    #[serde(rename = "lookup")]
    Lookup,
    #[serde(rename = "rebase")]
    Rebase,
    #[serde(rename = "write")]
    Write,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum CacheFailureCause {
    #[serde(rename = "busy")]
    Busy,
    #[serde(rename = "locked")]
    Locked,
    #[serde(rename = "constraint")]
    Constraint,
    #[serde(rename = "corrupt")]
    Corrupt,
    #[serde(rename = "readonly")]
    Readonly,
    #[serde(rename = "io")]
    Io,
    #[serde(rename = "permission")]
    Permission,
    #[serde(rename = "unavailable")]
    Unavailable,
    #[serde(rename = "unknown")]
    Unknown,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum CacheStatus {
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "active")]
    Active,
    #[serde(rename = "write_skipped")]
    WriteSkipped,
    #[serde(rename = "written")]
    Written,
    #[serde(rename = "partial")]
    Partial,
    #[serde(rename = "skipped")]
    Skipped,
}

#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd, Serialize, Deserialize)]
pub enum Billing {
    #[serde(rename = "api")]
    Api,
    #[serde(rename = "subscription")]
    Subscription,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TaskCounts {
    pub planned: u64,
    pub completed: u64,
    pub successful: u64,
    pub failed: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReviewerSamples {
    pub correctness: u64,
    pub guidelines: u64,
    pub security: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintainability: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EffectiveProfile {
    pub name: String,
    pub source: ProfileSource,
    pub reason: String,
    pub reviewers: Vec<Reviewer>,
    pub samples: ReviewerSamples,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub samples_explicit: Option<bool>,
    pub chunk_max_files: u64,
    pub chunk_max_lines: u64,
    pub max_tool_reads: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tool_reads_explicit: Option<bool>,
    pub verifier_effort: VerifierEffort,
    pub correctness_model: CorrectnessModel,
    pub verify: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub review_tests: Option<ReviewTestsPolicy>,
    pub max_parallel: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_timeout_ms: Option<ReviewerSamples>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_turns: Option<BTreeMap<Reviewer, u64>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LineRange {
    pub start: u64,
    pub end: u64,
}

impl LineRange {
    pub fn contains(&self, line: u64) -> bool {
        self.start <= line && line <= self.end
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewerTaskLocation {
    pub file: String,
    pub ranges: Vec<LineRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ranges_truncated: Option<bool>,
    pub owned_added: Vec<LineRange>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_added_truncated: Option<bool>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageGapReason {
    RequestTimeout,
    TaskDeadline,
    NetworkError,
    HttpError,
    #[serde(rename = "http_5xx")]
    Http5xx,
    Cancelled,
    MissingUsage,
    InvalidUsage,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageGaps {
    pub reasons: BTreeMap<UsageGapReason, u64>,
    pub estimated_input_tokens: u64,
    pub estimated_output_tokens: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewerAttemptProvenance {
    pub ordinal: u64,
    pub purpose: AttemptPurpose,
    pub outcome: AttemptOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<RunUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_complete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_gaps: Option<UsageGaps>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_detail_complete: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "nullable_field"
    )]
    pub session_id: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub application_prompt: Option<RunInputDigest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub first_step_usage: Option<RunUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_evidence: Option<Vec<ToolEvidence>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_evidence_truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing: Option<Billing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_wire_number"
    )]
    pub cost_reported: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_ignored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_downgraded: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReviewerTaskProvenance {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub location: Option<ReviewerTaskLocation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attempts: Option<Vec<ReviewerAttemptProvenance>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReviewerEvidenceStats {
    pub status: Status,
    pub symbols: u64,
    pub sites: u64,
    pub bytes: u64,
    pub truncated: u64,
    pub missing: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReviewerInstanceStats {
    pub reviewer: Reviewer,
    pub chunk: u64,
    pub sample: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<ReviewerTaskKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunk_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    pub tokens_est: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<RunUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_complete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_detail_complete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_read_complete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub classification_mix: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provenance: Option<ReviewerTaskProvenance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<ReviewerEvidenceStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redundant_searches: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_targets: Option<BTreeMap<ReviewerReadTarget, u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_targets_incomplete: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalized_after_cap: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_ignored: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant_downgraded: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing: Option<Billing>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_from: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        serialize_with = "optional_wire_number"
    )]
    pub cost_reported: Option<f64>,
}

/// Static runner evidence before the pack and wire projections.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StaticResult {
    pub tool: String,
    pub status: StaticStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    pub findings: Vec<Finding>,
    /// True only for coverage rows emitted by the built-in checks.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub builtin: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StaticCheckStat {
    pub tool: String,
    pub status: StaticStatus,
    pub findings_n: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Finding {
    pub id: String,
    pub source: FindingSource,
    pub kind: FindingKind,
    pub severity: Severity,
    pub file: String,
    pub line: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion_base: Option<String>,
    #[serde(serialize_with = "wire_number")]
    pub confidence: f64,
    pub verdict: Verdict,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_agent_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_in: Option<SeenIn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SeenIn {
    pub count: u64,
    pub total: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Learning {
    pub id: String,
    pub kind: LearningKind,
    pub scope: LearningScope,
    pub pattern: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,
    pub statement: String,
    pub source: LearningSource,
    pub hits: u64,
    pub last_hit: Option<String>,
    pub created: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LearningSource {
    pub pr: u64,
    pub thread: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<LearningOrigin>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RiskEntry {
    pub file: String,
    pub symbol: String,
    pub fan_in: i64,
    pub flows: Vec<String>,
    pub has_test: HasTest,
    pub priority: RiskPriority,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RiskReport {
    pub entries: Vec<RiskEntry>,
    pub summary: String,
    pub status: Status,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notes: Option<Vec<String>>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QmdStatus {
    #[default]
    Disabled,
    Unmapped,
    Unavailable,
    Timeout,
    NoHits,
    Success,
}

/// Operator diagnostics only. Never part of prompt rendering or cache identity.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct QmdReport {
    pub status: QmdStatus,
    pub queries: usize,
    /// Rows in complete responses, before authorization, thresholding, or deduplication.
    pub returned_hits: usize,
    pub elapsed_ms: u64,
    pub truncated: bool,
    /// Set by the consumer from evidence actually included in review input.
    pub included_passages: usize,
    pub included_bytes: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DiffHunk {
    pub file: String,
    pub text: String,
    pub new_start: u64,
    pub new_lines: u64,
    pub added_lines: Vec<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordedInputEntry {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oid: Option<String>,
    pub deleted: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordedInputSnapshot {
    pub version: SnapshotVersion,
    pub patch: String,
    pub entries: Vec<RecordedInputEntry>,
    pub digest: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReviewInput {
    pub repo: String,
    pub cwd: String,
    pub mode: ReviewMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    pub base_sha: String,
    pub head_sha: String,
    pub hunks: Vec<DiffHunk>,
    pub changed_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_instructions: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_snapshot: Option<Arc<RecordedInputSnapshot>>,
}

impl ReviewInput {
    /// Reuse immutable input metadata without cloning the entire original diff.
    pub fn with_changes(&self, hunks: Vec<DiffHunk>, changed_files: Vec<String>) -> Self {
        Self {
            repo: self.repo.clone(),
            cwd: self.cwd.clone(),
            mode: self.mode,
            pr: self.pr,
            base_sha: self.base_sha.clone(),
            head_sha: self.head_sha.clone(),
            hunks,
            changed_files,
            author_instructions: self.author_instructions.clone(),
            source_snapshot: self.source_snapshot.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MatchedRule {
    pub rule_id: String,
    pub path: String,
    pub instructions: String,
    pub source: String,
    pub docs: Vec<RuleDoc>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RuleDoc {
    pub path: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CacheFailure {
    pub phase: CacheFailurePhase,
    pub cause: CacheFailureCause,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CacheSummary {
    pub status: CacheStatus,
    pub reason: Option<String>,
    pub reused: u64,
    pub total: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub miss_components: Option<BTreeMap<String, u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub written: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejected: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejections: Option<BTreeMap<String, u64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure: Option<CacheFailure>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CacheAccounting {
    pub cache: CacheSummary,
    pub tasks_reused: u64,
    pub tasks_total: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunStats {
    pub id: String,
    pub repo: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    pub mode: ReviewMode,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    pub tokens_est: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cached_input_tokens: Option<u64>,
    pub findings_n: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chunks: Option<u64>,
    pub chunks_reused: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<CacheSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks_reused: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_cache_hits: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_cache_measured: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub samples: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instances: Option<Vec<ReviewerInstanceStats>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skipped: Option<ReviewerSkippedStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub models: Option<ModelStats>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verifier_reused: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix_checks: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropped_low: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inline_overflow: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalized_after_cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub static_checks: Option<Vec<StaticCheckStat>>,
}

pub fn wire_number<S: serde::Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    // JSON.stringify emits an integer token for small integral JavaScript numbers.
    if value.fract() == 0.0 && value.abs() <= crate::output::js_number::MAX_SAFE_INTEGER as f64 {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

pub(crate) fn optional_wire_number<S: serde::Serializer>(
    value: &Option<f64>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(number) => wire_number(number, serializer),
        None => serializer.serialize_none(),
    }
}

fn nullable_field<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<Option<T>>, D::Error> {
    Option::<T>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(try_from = "u8", into = "u8")]
pub struct SnapshotVersion;

impl TryFrom<u8> for SnapshotVersion {
    type Error = &'static str;
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        if value == 1 {
            Ok(Self)
        } else {
            Err("invalid snapshot version")
        }
    }
}

impl From<SnapshotVersion> for u8 {
    fn from(_: SnapshotVersion) -> Self {
        1
    }
}

pub fn is_cache_failure(value: &serde_json::Value) -> bool {
    CacheFailure::deserialize(value).is_ok()
}
