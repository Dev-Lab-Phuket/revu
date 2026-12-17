//! Gate treatment selection; deterministic floors and memos take precedence.

use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use revu_core::{
    control::{js_whitespace, utf16_prefix},
    cost::{ReportedCostAccumulator, StageAttemptCost},
    types::{DiffHunk, RiskEntry, RiskPriority, TaskCounts},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;

use super::{
    accounting::{add_usage, attempt_cost},
    delta::DeltaClassification,
    prompts::GATE,
};
use crate::{
    input::selection::FileClassification,
    runner::{
        contracts::{RunError, RunFailure, RunLimit, RunOptions, RunUsage, Runner},
        http::TransportError,
    },
    state::db::{
        StateDb,
        stages::{GateVerdictMemoEntry, GateVerdictMemoKey, StageStateError},
    },
};

use super::decision_coordinator::{DecisionCoordinator, EffectiveMode, confident_choice};
use crate::runner::{decision::DecisionCancellation, decision_types::DecisionQuestionId};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateTreatment {
    Full,
    Light,
    Skip,
}

impl GateTreatment {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Light => "light",
            Self::Skip => "skip",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateSource {
    Floor,
    Memo,
    Decision,
    Model,
    Unavailable,
}

impl GateSource {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Floor => "floor",
            Self::Memo => "memo",
            Self::Decision => "decision",
            Self::Model => "model",
            Self::Unavailable => "unavailable",
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct GateFile<'a> {
    pub path: &'a str,
    pub classification: &'a str,
    pub added: u64,
    pub removed: u64,
    pub total_changed_lines: u64,
    pub truncated: bool,
    pub security: bool,
    pub open_finding: bool,
    pub new_source: bool,
    pub hunk_headers: &'a [String],
    pub changed_lines: &'a [String],
    pub risk: &'a [RiskEntry],
    pub rule_ids: &'a [String],
}

const MAX_FILES: usize = 40;
const MAX_LINES: usize = 60;
const MAX_BYTES: usize = 60 * 1024;
const TRUNCATED_SKIP: &str = "skip not allowed on truncated diff";

#[derive(Clone, Debug, Default)]
pub struct GateCandidate<'a> {
    pub file: GateFile<'a>,
    pub blob_id: Option<&'a str>,
}

#[derive(Default)]
pub struct GateFilesInput<'a> {
    pub paths: &'a [String],
    pub hunks: &'a [DiffHunk],
    pub classifications: BTreeMap<String, FileClassification>,
    pub blobs: BTreeMap<String, String>,
    pub risk: &'a [RiskEntry],
    pub rules: BTreeMap<String, Vec<String>>,
    pub security_paths: BTreeSet<String>,
    pub open_finding_paths: BTreeSet<String>,
    pub new_files: BTreeSet<String>,
}

/// Owns derived file summaries so the planner borrows the original evidence.
pub struct GateFileSummary<'a> {
    file: GateFile<'a>,
    blob_id: Option<&'a str>,
    hunk_headers: Vec<String>,
    changed_lines: Vec<String>,
    risk: Vec<RiskEntry>,
}

impl<'a> GateFileSummary<'a> {
    pub fn candidate(&self) -> GateCandidate<'_> {
        GateCandidate {
            file: GateFile {
                hunk_headers: &self.hunk_headers,
                changed_lines: &self.changed_lines,
                risk: &self.risk,
                ..self.file.clone()
            },
            blob_id: self.blob_id,
        }
    }
}

pub fn gate_files<'a>(input: &'a GateFilesInput<'a>) -> Vec<GateFileSummary<'a>> {
    let mut by_file: BTreeMap<&str, Vec<&DiffHunk>> = BTreeMap::new();
    for hunk in input.hunks {
        by_file.entry(&hunk.file).or_default().push(hunk);
    }
    input
        .paths
        .iter()
        .filter_map(|path| {
            let classification = match input.classifications.get(path) {
                Some(FileClassification::Docs | FileClassification::Config) => return None,
                Some(FileClassification::Source) => "source",
                Some(FileClassification::Test) => "test",
                None => "mixed",
            };
            let mut added = BTreeSet::new();
            let mut removed = 0;
            let mut hunk_headers = Vec::new();
            let mut changed_lines = Vec::new();
            for hunk in by_file.get(path.as_str()).into_iter().flatten() {
                added.extend(hunk.added_lines.iter().copied());
                hunk_headers.push(hunk.text.split('\n').next().unwrap_or_default().to_owned());
                for line in hunk.text.split('\n') {
                    if let Some(text) = line.strip_prefix('-') {
                        removed += 1;
                        changed_lines.push(text.to_owned());
                    } else if let Some(text) = line.strip_prefix('+') {
                        changed_lines.push(text.to_owned());
                    }
                }
            }
            Some(GateFileSummary {
                blob_id: input
                    .blobs
                    .get(path)
                    .map(String::as_str)
                    .filter(|s| !s.is_empty()),
                file: GateFile {
                    path,
                    classification,
                    added: added.len() as u64,
                    removed,
                    total_changed_lines: changed_lines.len() as u64,
                    truncated: changed_lines.len() > MAX_LINES,
                    security: input.security_paths.contains(path),
                    open_finding: input.open_finding_paths.contains(path),
                    new_source: classification == "source" && input.new_files.contains(path),
                    rule_ids: input.rules.get(path).map_or(&[], Vec::as_slice),
                    ..GateFile::default()
                },
                hunk_headers,
                changed_lines,
                risk: input
                    .risk
                    .iter()
                    .filter(|entry| &entry.file == path)
                    .cloned()
                    .collect(),
            })
        })
        .collect()
}

pub fn gate_prompt_hash(prompt: &str, signature: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(prompt);
    hash.update([0]);
    hash.update(signature);
    format!("{:x}", hash.finalize())
}

pub fn gate_diff_hash(file: &GateFile<'_>) -> String {
    digest(&json!({
        "path": file.path, "classification": file.classification, "added": file.added,
        "removed": file.removed, "hunk_headers": file.hunk_headers, "changed_lines": file.changed_lines,
        "total_changed_lines": file.total_changed_lines, "truncated": file.truncated, "risk": file.risk,
        "rule_ids": file.rule_ids, "security": file.security, "open_finding": file.open_finding,
        "new_source": file.new_source,
    }))
}

fn digest(value: &Value) -> String {
    format!("{:x}", Sha256::digest(value.to_string()))
}

fn payload(file: &GateFile<'_>) -> Value {
    json!({
        "path": file.path, "classification": file.classification, "added": file.added,
        "removed": file.removed, "changed_line_count": file.total_changed_lines,
        "total_changed_lines": file.total_changed_lines, "truncated": file.truncated,
        "hunk_headers": file.hunk_headers, "changed_lines": &file.changed_lines[..file.changed_lines.len().min(MAX_LINES)],
        "risk": file.risk, "rule_ids": file.rule_ids,
    })
}

pub fn gate_floor(file: &GateFile<'_>, prompt: Option<&str>) -> Option<&'static str> {
    if file.security {
        Some("security path")
    } else if file.risk.iter().any(|r| r.priority == RiskPriority::High) {
        Some("high risk")
    } else if file.open_finding {
        Some("open posted finding")
    } else if file.removed > 0 && file.added == 0 {
        Some("removal-only file")
    } else if file.new_source && file.added > 400 {
        Some("new source >400 added lines")
    } else if prompt.is_some_and(|p| {
        p.trim_matches(js_whitespace).len() + 4 + payload(file).to_string().len() > MAX_BYTES
    }) {
        Some("gate payload exceeds byte limit")
    } else {
        None
    }
}

/// File-level full always wins. Otherwise an eligible fix-local hunk overrides
/// the file treatment; other hunks keep the file-level verdict.
pub fn hunk_treatment(
    file: Option<GateTreatment>,
    floor: bool,
    delta: Option<&DeltaClassification>,
    index: usize,
) -> GateTreatment {
    if floor || file == Some(GateTreatment::Full) {
        GateTreatment::Full
    } else if delta.is_some_and(|d| d.light_override(index)) {
        GateTreatment::Light
    } else {
        file.unwrap_or(GateTreatment::Full)
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum GateMode {
    #[default]
    Off,
    Shadow,
    On,
}

pub trait GateStore {
    fn lookup(
        &self,
        key: &GateVerdictMemoKey,
    ) -> Result<Option<GateVerdictMemoEntry>, StageStateError>;
    fn upsert(&self, entry: &GateVerdictMemoEntry) -> Result<(), StageStateError>;
}

impl GateStore for StateDb {
    fn lookup(
        &self,
        key: &GateVerdictMemoKey,
    ) -> Result<Option<GateVerdictMemoEntry>, StageStateError> {
        self.lookup_gate_verdict(key)
    }
    fn upsert(&self, entry: &GateVerdictMemoEntry) -> Result<(), StageStateError> {
        self.upsert_gate_verdict(entry)
    }
}

pub struct GateOptions<'a> {
    pub mode: GateMode,
    pub profile: &'a str,
    pub force: bool,
    pub repo: &'a str,
    pub model: &'a str,
    pub signature: Option<&'a str>,
    pub available: bool,
    pub decision: Option<&'a DecisionCoordinator<'a>>,
    pub store: Option<&'a dyn GateStore>,
    pub cancellation: &'a DecisionCancellation,
}

#[derive(Debug)]
pub struct GateVerdict {
    pub entry: GateVerdictMemoEntry,
    pub source: GateSource,
}

#[derive(Debug)]
pub struct GateBatch {
    pub task_id: String,
    pub prompt: String,
    files: Vec<PendingFile>,
}

impl GateBatch {
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.files.iter().map(|file| file.key.path.as_str())
    }
}

#[derive(Debug)]
struct PendingFile {
    key: GateVerdictMemoKey,
    truncated: bool,
    decision_row: Option<String>,
}

#[derive(Debug)]
pub struct GatePlan {
    pub prompt_hash: Option<String>,
    batches: Vec<GateBatch>,
    pub result: GateResult,
    repo: String,
    model: String,
    signature: Option<String>,
}

impl GatePlan {
    pub fn batches(&self) -> &[GateBatch] {
        &self.batches
    }
}

#[derive(Debug)]
pub struct GateResult {
    pub verdicts: Vec<GateVerdict>,
    pub memo_hits: usize,
    pub diagnostics: Vec<String>,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub cost_reported: Option<f64>,
    pub tokens_est: u64,
    pub planned: usize,
    pub attempts: Vec<GateAttempt>,
    pub failure: Option<GateBatchFailure>,
}

impl Default for GateResult {
    fn default() -> Self {
        Self {
            verdicts: vec![],
            memo_hits: 0,
            diagnostics: vec![],
            usage: RunUsage::default(),
            usage_complete: true,
            cost_reported: None,
            tokens_est: 0,
            planned: 0,
            attempts: vec![],
            failure: None,
        }
    }
}

impl GateResult {
    pub fn task_counts(&self) -> TaskCounts {
        let completed = self.attempts.len() as u64;
        let failed = self
            .attempts
            .iter()
            .filter(|attempt| attempt.failure.is_some())
            .count() as u64;
        TaskCounts {
            planned: self.planned as u64,
            completed,
            successful: completed - failed,
            failed,
        }
    }
}

/// The result of one gate batch attempt.
///
/// ```
/// use revu_engine::stages::gate::GateAttempt;
///
/// let attempt = GateAttempt {
///     task_id: "gate:example".into(),
///     usage: Default::default(),
///     usage_complete: true,
///     cost_reported: None,
///     attempt_cost: Default::default(),
///     failure: None,
/// };
/// let GateAttempt { task_id, usage: _, usage_complete: _, cost_reported: _,
///     attempt_cost: _, failure: _ } = attempt;
/// assert_eq!(task_id, "gate:example");
/// ```
#[derive(Debug)]
pub struct GateAttempt {
    pub task_id: String,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub cost_reported: Option<f64>,
    pub attempt_cost: StageAttemptCost,
    pub failure: Option<GateBatchFailure>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub enum GateFailureReason {
    InvalidResponse,
    IncompleteUsage,
    Timeout,
    Aborted,
    RunnerError,
}

#[derive(Clone, Debug, serde::Serialize)]
pub struct GateBatchFailure {
    pub stage: &'static str,
    pub task_id: String,
    pub model: String,
    pub reason_code: GateFailureReason,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport_code: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fatal_code: Option<&'static str>,
}

#[derive(Debug, thiserror::Error)]
#[error("gate stopped")]
pub struct GateStopped {
    pub result: Box<GateResult>,
    #[source]
    pub cause: GateStopCause,
}

#[derive(Debug, thiserror::Error)]
pub enum GateStopCause {
    #[error("gate plan repository, model, or signature does not match execution options")]
    PlanMismatch,
    #[error(transparent)]
    Runner(#[from] RunFailure),
}

pub fn gate_treatments(
    verdicts: &[GateVerdict],
    review_gate: bool,
) -> BTreeMap<String, GateTreatment> {
    verdicts
        .iter()
        .filter(|v| review_gate || v.source == GateSource::Decision)
        .map(|v| (v.entry.key.path.clone(), v.entry.treatment))
        .collect()
}

pub fn gate_task_id(
    repo: &str,
    model: &str,
    prompt_hash: Option<&str>,
    index: usize,
    keys: &[GateVerdictMemoKey],
) -> String {
    let files: Vec<_> = keys
        .iter()
        .map(|key| {
            (
                &key.path,
                (!key.blob_id.is_empty()).then_some(&key.blob_id),
                &key.diff_hash,
            )
        })
        .collect();
    format!(
        "gate:{}",
        digest(&json!([
            "gate-batch-v1",
            repo,
            model,
            prompt_hash,
            index,
            files
        ]))
    )
}

fn gate_verdict(
    key: GateVerdictMemoKey,
    treatment: GateTreatment,
    reason: &str,
    source: GateSource,
) -> GateVerdict {
    GateVerdict {
        entry: GateVerdictMemoEntry {
            key,
            treatment,
            reason: utf16_prefix(reason, 120),
            decided_at: chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
                .to_rfc3339_opts(SecondsFormat::Millis, true),
        },
        source,
    }
}

fn unavailable(key: GateVerdictMemoKey) -> GateVerdict {
    gate_verdict(
        key,
        GateTreatment::Full,
        "gate unavailable",
        GateSource::Unavailable,
    )
}

fn memo_matches(expected: &GateVerdictMemoKey, observed: &GateVerdictMemoKey) -> bool {
    use revu_core::state::{normalize_identity_path, normalize_repo};
    expected.blob_id.eq_ignore_ascii_case(&observed.blob_id)
        && expected.model == observed.model
        && expected.prompt_hash == observed.prompt_hash
        && expected.diff_hash == observed.diff_hash
        && normalize_repo(&expected.repo).ok().as_deref() == Some(&observed.repo)
        && normalize_identity_path(&expected.path).ok().as_deref() == Some(&observed.path)
}

fn persist(store: Option<&dyn GateStore>, verdict: &GateVerdict, diagnostics: &mut Vec<String>) {
    if !verdict.entry.key.blob_id.is_empty()
        && !verdict.entry.key.prompt_hash.is_empty()
        && store.is_some_and(|s| s.upsert(&verdict.entry).is_err())
    {
        diagnostics.push(format!(
            "Gate verdict memo not persisted: {}",
            utf16_prefix(&verdict.entry.key.path, 200)
        ));
    }
}

fn seal_batch(
    plan: &mut GatePlan,
    files: Vec<PendingFile>,
    payloads: &[String],
    options: &GateOptions<'_>,
) {
    let keys: Vec<_> = files.iter().map(|file| file.key.clone()).collect();
    let task_id = gate_task_id(
        options.repo,
        options.model,
        plan.prompt_hash.as_deref(),
        plan.batches.len(),
        &keys,
    );
    let prompt = format!(
        "{}\n\n[{}]",
        GATE.trim_matches(js_whitespace),
        payloads.join(",")
    );
    plan.batches.push(GateBatch {
        task_id,
        prompt,
        files,
    });
}

pub async fn plan_gate(candidates: &[GateCandidate<'_>], options: &GateOptions<'_>) -> GatePlan {
    use GateSource::*;
    use GateTreatment::*;
    let mut plan = GatePlan {
        prompt_hash: None,
        batches: vec![],
        result: GateResult::default(),
        repo: options.repo.into(),
        model: options.model.into(),
        signature: options.signature.map(str::to_owned),
    };
    if (options.mode == GateMode::Off && options.decision.is_none())
        || options.force
        || !matches!(options.profile, "standard" | "quick")
    {
        return plan;
    }
    plan.prompt_hash = options
        .signature
        .filter(|s| !s.is_empty())
        .map(|s| gate_prompt_hash(GATE, s));
    let mut files = Vec::new();
    let mut payloads = Vec::new();
    let overhead = GATE.trim_matches(js_whitespace).len() + 4;
    let mut bytes = overhead;
    for candidate in candidates {
        let file = &candidate.file;
        let key = GateVerdictMemoKey {
            repo: options.repo.into(),
            model: options.model.into(),
            path: file.path.into(),
            blob_id: candidate.blob_id.unwrap_or_default().into(),
            prompt_hash: plan.prompt_hash.clone().unwrap_or_default(),
            diff_hash: gate_diff_hash(file),
        };
        if options.cancellation.is_cancelled() {
            plan.result.usage_complete = false;
            plan.result.verdicts.push(unavailable(key));
            continue;
        }
        if let Some(reason) = gate_floor(file, Some(GATE)) {
            plan.result
                .verdicts
                .push(gate_verdict(key, Full, reason, Floor));
            continue;
        }
        let mut memo = None;
        if !key.blob_id.is_empty()
            && !key.prompt_hash.is_empty()
            && let Some(store) = options.store
        {
            match store.lookup(&key) {
                Ok(Some(entry)) if memo_matches(&key, &entry.key) => {
                    let upgraded = file.truncated && entry.treatment == Skip;
                    let value = if upgraded {
                        gate_verdict(key.clone(), Full, TRUNCATED_SKIP, Memo)
                    } else {
                        gate_verdict(key.clone(), entry.treatment, &entry.reason, Memo)
                    };
                    if upgraded {
                        persist(options.store, &value, &mut plan.result.diagnostics);
                    }
                    memo = Some(value);
                }
                Ok(_) => {}
                Err(_) => plan.result.diagnostics.push(format!(
                    "Gate verdict memo not read: {}",
                    utf16_prefix(file.path, 200)
                )),
            }
        }
        let id = DecisionQuestionId::Gate;
        if memo.is_some()
            && options
                .decision
                .is_some_and(|d| d.effective_mode(id) == EffectiveMode::Active)
        {
            plan.result.memo_hits += 1;
            plan.result.verdicts.extend(memo);
            continue;
        }
        let state = payload(file);
        let mut row = None;
        if let Some(decision) = options.decision {
            let observed = tokio::select! {
                biased;
                () = options.cancellation.cancelled() => None,
                value = decision.ask(id, file.path, state.as_object().expect("gate payload object"), options.cancellation) => Some(value),
            };
            let Some(observed) = observed.filter(|_| !options.cancellation.is_cancelled()) else {
                plan.result.usage_complete = false;
                plan.result.verdicts.push(unavailable(key));
                continue;
            };
            row = observed.row_id;
            if let Some(value) = &memo {
                decision.label(row.as_deref(), value.entry.treatment.as_str(), "memo");
            } else if let Some(treatment) = observed
                .answer
                .as_ref()
                .and_then(|a| confident_choice(a, decision.threshold(id)))
                .and_then(|(choice, _)| match choice {
                    "full" => Some(Full),
                    "light" => Some(Light),
                    "skip" if !file.truncated => Some(Skip),
                    _ => None,
                })
            {
                decision.mark_used(row.as_deref());
                plan.result
                    .verdicts
                    .push(gate_verdict(key, treatment, "decision model", Decision));
                continue;
            }
        }
        if let Some(value) = memo {
            plan.result.memo_hits += 1;
            plan.result.verdicts.push(value);
        } else if options.mode == GateMode::Off || !options.available || plan.prompt_hash.is_none()
        {
            plan.result.verdicts.push(unavailable(key));
        } else {
            let encoded = state.to_string();
            if !files.is_empty()
                && (files.len() == MAX_FILES || bytes + 1 + encoded.len() > MAX_BYTES)
            {
                seal_batch(&mut plan, std::mem::take(&mut files), &payloads, options);
                payloads.clear();
                bytes = overhead;
            }
            bytes += usize::from(!files.is_empty()) + encoded.len();
            files.push(PendingFile {
                key,
                truncated: file.truncated,
                decision_row: row,
            });
            payloads.push(encoded);
        }
    }
    if !files.is_empty() {
        seal_batch(&mut plan, files, &payloads, options);
    }
    plan.result.planned = plan.batches.len();
    plan
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GateRow {
    path: String,
    treatment: GateTreatment,
    reason: String,
}

fn parse_rows(text: &str, files: &[PendingFile]) -> Option<BTreeMap<String, GateRow>> {
    let rows: Vec<GateRow> = serde_json::from_str(text).ok()?;
    if rows.len() != files.len() {
        return None;
    }
    let mut parsed = BTreeMap::new();
    for row in rows {
        if row.reason.is_empty()
            || row.reason.len() > 120
            || row.reason.bytes().any(|b| b < 32 || b == 127)
        {
            return None;
        }
        if parsed.insert(row.path.clone(), row).is_some() {
            return None;
        }
    }
    files
        .iter()
        .all(|file| parsed.contains_key(&file.key.path))
        .then_some(parsed)
}

fn batch_failure(task_id: &str, model: &str, reason_code: GateFailureReason) -> GateBatchFailure {
    GateBatchFailure {
        stage: "gate",
        task_id: task_id.into(),
        model: model.into(),
        reason_code,
        transport_code: None,
        http_status: None,
        fatal_code: None,
    }
}

pub(crate) fn task_run_failure(
    stage: &'static str,
    task_id: &str,
    model: &str,
    error: &RunError,
    aborted: bool,
) -> GateBatchFailure {
    use crate::state::subscription::Error as SubscriptionError;
    use GateFailureReason::*;
    let reason_code = if aborted || error.is_aborted() {
        Aborted
    } else if matches!(
        error,
        RunError::Limit(RunLimit::Timeout)
            | RunError::Transport(TransportError::Timeout)
            | RunError::SubscriptionAdmission(SubscriptionError::Busy)
    ) {
        Timeout
    } else {
        RunnerError
    };
    let http_status = match error {
        RunError::Transport(TransportError::Http { status, .. })
            if (100..=599).contains(status) =>
        {
            Some(*status)
        }
        _ => None,
    };
    let transport_code = match error {
        RunError::Transport(TransportError::Http { .. }) if http_status.is_some() => Some("http"),
        RunError::Transport(TransportError::Network) => Some("network"),
        RunError::Transport(TransportError::Aborted) => Some("abort"),
        RunError::Transport(TransportError::Redirect) => Some("redirect"),
        RunError::Transport(TransportError::Protocol(_)) => Some("protocol"),
        _ => None,
    };
    GateBatchFailure {
        stage,
        http_status,
        fatal_code: error.fatal_code(),
        transport_code,
        ..batch_failure(task_id, model, reason_code)
    }
}

pub async fn run_gate_stage(
    candidates: &[GateCandidate<'_>],
    options: &GateOptions<'_>,
    runner: &mut dyn Runner,
    timeout: Duration,
) -> Result<GateResult, GateStopped> {
    let plan = plan_gate(candidates, options).await;
    execute_gate(plan, options, runner, timeout).await
}

/// The runner owns deadlines and returns measured usage even when cancelled.
/// A started call is awaited; only its observations, not its late rows, survive.
pub async fn execute_gate(
    plan: GatePlan,
    options: &GateOptions<'_>,
    runner: &mut dyn Runner,
    timeout: Duration,
) -> Result<GateResult, GateStopped> {
    execute_gate_with_tokens(plan, options, runner, timeout, |_| {}).await
}

/// Report one token estimate for each completed attempt, including on early stop.
pub(crate) async fn execute_gate_with_tokens(
    plan: GatePlan,
    options: &GateOptions<'_>,
    runner: &mut dyn Runner,
    timeout: Duration,
    mut record_tokens: impl FnMut(u64) + Send,
) -> Result<GateResult, GateStopped> {
    if plan.repo != options.repo
        || plan.model != options.model
        || plan.signature.as_deref() != options.signature
    {
        // Even already-resolved verdicts may be from the wrong repository or route.
        return Err(GateStopped {
            result: Box::new(GateResult::default()),
            cause: GateStopCause::PlanMismatch,
        });
    }
    let mut result = plan.result;
    let mut reported = ReportedCostAccumulator::default();
    for batch in plan.batches {
        if options.cancellation.is_cancelled() {
            result.usage_complete = false;
            result
                .verdicts
                .extend(batch.files.into_iter().map(|f| unavailable(f.key)));
            continue;
        }
        let cancel = CancellationToken::new();
        let call = runner.run(RunOptions {
            model: options.model,
            agent: "gate",
            prompt: &batch.prompt,
            max_turns: Some(1),
            tool_budget: Some(0),
            timeout,
            finalize_on_limit: false,
            transport_retries: true,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
            cancel: &cancel,
        });
        tokio::pin!(call);
        let outcome = tokio::select! { biased;
            () = options.cancellation.cancelled() => { cancel.cancel(); call.await }
            outcome = &mut call => outcome,
        };
        let aborted = options.cancellation.is_cancelled();
        let mut stop = None;
        let mut rows = None;
        let returned = outcome.is_ok();
        let (meta, complete, partial, batch_failure) = match outcome {
            Ok(run) => {
                let reason = if aborted {
                    Some(GateFailureReason::Aborted)
                } else if !run.meta.usage_complete {
                    Some(GateFailureReason::IncompleteUsage)
                } else if run.meta.limit == Some(RunLimit::Timeout) {
                    Some(GateFailureReason::Timeout)
                } else {
                    rows = parse_rows(&run.text, &batch.files);
                    rows.is_none().then_some(GateFailureReason::InvalidResponse)
                };
                let complete = run.meta.usage_complete
                    && !aborted
                    && run.meta.limit != Some(RunLimit::Timeout);
                (
                    run.meta,
                    complete,
                    aborted || !complete,
                    reason.map(|reason_code| {
                        batch_failure(&batch.task_id, options.model, reason_code)
                    }),
                )
            }
            Err(error) => {
                let detail =
                    task_run_failure("gate", &batch.task_id, options.model, &error.kind, aborted);
                if detail.fatal_code.is_some() {
                    stop = Some(error.kind);
                }
                (*error.meta, false, true, Some(detail))
            }
        };
        add_usage(&mut result.usage, &meta.usage);
        result.usage_complete &= complete;
        let tokens_est = if returned {
            meta.usage.input
                + meta.usage.cache_read
                + meta.usage.cache_write
                + meta.usage.output
                + meta.usage.reasoning
        } else {
            0
        };
        result.tokens_est += tokens_est;
        reported.add(meta.cost_reported);
        result.cost_reported = reported.cost_reported();
        let attempt_cost = attempt_cost(&meta, partial);
        if stop.is_some() {
            result.failure = batch_failure.clone();
        }
        result.attempts.push(GateAttempt {
            task_id: batch.task_id,
            usage: meta.usage.clone(),
            usage_complete: attempt_cost.usage_complete.unwrap_or(false),
            cost_reported: meta.cost_reported,
            attempt_cost,
            failure: batch_failure,
        });
        record_tokens(tokens_est);
        if let Some(kind) = stop {
            return Err(GateStopped {
                result: Box::new(result),
                cause: RunFailure {
                    kind,
                    meta: Box::new(meta),
                }
                .into(),
            });
        }
        for file in batch.files {
            let Some(row) = rows.as_mut().and_then(|rows| rows.remove(&file.key.path)) else {
                result.verdicts.push(unavailable(file.key));
                continue;
            };
            let (treatment, reason) = if file.truncated && row.treatment == GateTreatment::Skip {
                (GateTreatment::Full, TRUNCATED_SKIP)
            } else {
                (row.treatment, row.reason.as_str())
            };
            let value = gate_verdict(file.key, treatment, reason, GateSource::Model);
            if let Some(decision) = options.decision {
                decision.label(file.decision_row.as_deref(), treatment.as_str(), "model");
            }
            persist(options.store, &value, &mut result.diagnostics);
            result.verdicts.push(value);
        }
    }
    Ok(result)
}

/// Resolve the already-eligible file; `model` runs the ordinary gate when available.
/// `floor` carries upstream floors such as the rendered prompt size limit.
pub async fn run_gate(
    file: &GateFile<'_>,
    floor: bool,
    memo: Option<GateTreatment>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
    model: impl Future<Output = Option<GateTreatment>>,
) -> (GateTreatment, GateSource) {
    use GateSource::*;
    use GateTreatment::*;
    let reconcile = |treatment| {
        if file.truncated && treatment == Skip {
            Full
        } else {
            treatment
        }
    };
    let memo = memo.map(reconcile);
    if cancellation.is_cancelled() {
        return (Full, Unavailable);
    }
    if floor || gate_floor(file, Some(GATE)).is_some() {
        return (Full, Floor);
    }

    let mut row = None;
    if let Some(decision) = decision {
        let id = DecisionQuestionId::Gate;
        if let Some(treatment) = memo
            && decision.effective_mode(id) == EffectiveMode::Active
        {
            return (treatment, Memo);
        }
        let state = payload(file);
        let observation = decision
            .ask(id, file.path, state.as_object().unwrap(), cancellation)
            .await;
        if cancellation.is_cancelled() {
            return (Full, Unavailable);
        }
        row = observation.row_id;
        if let Some(treatment) = memo {
            decision.label(row.as_deref(), treatment.as_str(), "memo");
            return (treatment, Memo);
        }
        let selected = observation
            .answer
            .as_ref()
            .and_then(|a| confident_choice(a, decision.threshold(id)))
            .and_then(|(choice, _)| match choice {
                "full" => Some(Full),
                "light" => Some(Light),
                "skip" if !file.truncated => Some(Skip),
                _ => None,
            });
        if let Some(treatment) = selected {
            decision.mark_used(row.as_deref());
            return (treatment, Decision);
        }
    } else if let Some(treatment) = memo {
        return (treatment, Memo);
    }
    tokio::select! {
        biased;
        () = cancellation.cancelled() => (Full, Unavailable),
        treatment = model => match treatment {
            Some(treatment) if !cancellation.is_cancelled() => {
                let treatment = reconcile(treatment);
                if let Some(decision) = decision { decision.label(row.as_deref(), treatment.as_str(), "model"); }
                (treatment, Model)
            }
            _ => (Full, Unavailable),
        }
    }
}
