//! Canonical, source-backed prediction evidence for offline scoring.

use chrono::{SecondsFormat, Utc};
use revu_core::{
    state::{FingerprintInput, finding_fingerprint},
    types::Finding,
};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    io::{self, Read, Write},
    path::Path,
};

use super::{
    MAX_MATCH_WORK, MAX_PREDICTIONS, MAX_SNAPSHOT_BYTES, Side, bounded, canonical, digest,
    golden::read_golden, hex, nullable, positive, repo_parts, safe_path, score_golden, sha, utc,
};
use crate::{
    input::git::{Git, git_options},
    state::{
        StateDb,
        db::benchmark::{BenchmarkError, BenchmarkMetrics},
    },
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(deny_unknown_fields)]
pub struct Prediction {
    #[serde(deserialize_with = "nullable")]
    pub fingerprint: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub file: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub line: Option<u64>,
    #[serde(deserialize_with = "nullable")]
    pub side: Option<Side>,
    pub title: String,
    pub body: String,
}

// Keep capture evidence borrowed until the final, deduplicated payload fits.
#[derive(Clone, Debug, Serialize, PartialEq, Eq, Hash)]
struct PredictionRef<'a> {
    fingerprint: Option<Cow<'a, str>>,
    file: Option<&'a str>,
    line: Option<u64>,
    side: Option<Side>,
    title: &'a str,
    body: &'a str,
}

impl<'a> From<&'a Prediction> for PredictionRef<'a> {
    fn from(p: &'a Prediction) -> Self {
        Self {
            fingerprint: p.fingerprint.as_deref().map(Cow::Borrowed),
            file: p.file.as_deref(),
            line: p.line,
            side: p.side,
            title: &p.title,
            body: &p.body,
        }
    }
}

impl<'a> PredictionRef<'a> {
    fn valid(&self) -> bool {
        self.fingerprint
            .as_ref()
            .is_none_or(|s| s.encode_utf16().count() <= 512)
            && self.file.is_none_or(safe_path)
            && self.line.is_none_or(positive)
            && bounded(self.title, 500)
            && bounded(self.body, 16_384)
    }

    fn coordinate(&self) -> (Option<&'a str>, Option<u64>, Option<Side>) {
        (self.file, self.line, self.side)
    }

    fn into_owned(self) -> Prediction {
        Prediction {
            fingerprint: self.fingerprint.map(Cow::into_owned),
            file: self.file.map(str::to_owned),
            line: self.line,
            side: self.side,
            title: self.title.to_owned(),
            body: self.body.to_owned(),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SnapshotMode {
    Pr,
    Branch,
    Staged,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Full,
    Incremental,
    Local,
}

impl Scope {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Full => "full",
            Self::Incremental => "incremental",
            Self::Local => "local",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct PredictionSnapshot {
    pub version: u8,
    pub run_id: String,
    pub repo: String,
    #[serde(deserialize_with = "nullable")]
    pub pr: Option<u64>,
    #[serde(deserialize_with = "nullable")]
    pub head_sha: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub tree_sha: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub base_sha: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub target_base_sha: Option<String>,
    pub mode: SnapshotMode,
    pub scope: Scope,
    pub captured_at: String,
    pub complete: bool,
    pub completeness_reasons: Vec<String>,
    pub predictions: Vec<Prediction>,
    #[serde(deserialize_with = "nullable")]
    pub golden_bytes: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub golden_digest: Option<String>,
}

impl PredictionSnapshot {
    pub(crate) fn validated(&self) -> bool {
        self.version == 1
            && bounded(&self.run_id, 512)
            && repo_parts(&self.repo).is_some()
            && self.pr.is_none_or(positive)
            && utc(&self.captured_at)
            && [
                &self.head_sha,
                &self.tree_sha,
                &self.base_sha,
                &self.target_base_sha,
            ]
            .into_iter()
            .flatten()
            .all(|s| sha(s))
            && self.completeness_reasons.len() <= 100
            && self.completeness_reasons.iter().all(|s| bounded(s, 500))
            && self.predictions.len() <= MAX_PREDICTIONS
            && self
                .predictions
                .iter()
                .all(|p| PredictionRef::from(p).valid())
            && match (&self.golden_bytes, &self.golden_digest) {
                (None, None) => true,
                (Some(bytes), Some(hash)) => hex(hash, 64) && digest(bytes) == *hash,
                _ => false,
            }
    }
}

fn trim_utf16(text: &str, limit: usize) -> &str {
    let mut left = limit;
    for (index, c) in text.char_indices() {
        let Some(next) = left.checked_sub(c.len_utf16()) else {
            return &text[..index];
        };
        left = next;
    }
    text
}

fn add(reasons: &mut Vec<String>, reason: &str) {
    let reason = trim_utf16(reason, 500);
    if reasons.iter().any(|s| s == reason) {
        return;
    }
    if reasons.len() == 100 {
        reasons.pop();
    }
    reasons.push(reason.to_owned());
}

struct ByteBudget(usize);

impl Write for ByteBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::other("snapshot byte limit exceeded"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

pub(crate) fn snapshot_fits(value: &PredictionSnapshot) -> bool {
    serde_json::to_writer(ByteBudget(MAX_SNAPSHOT_BYTES), value).is_ok()
}

pub fn normalize_snapshot(mut value: PredictionSnapshot) -> PredictionSnapshot {
    let predictions = std::mem::take(&mut value.predictions);
    normalize(value, predictions.iter().map(PredictionRef::from), false)
}

fn normalize<'a>(
    mut value: PredictionSnapshot,
    predictions: impl ExactSizeIterator<Item = PredictionRef<'a>>,
    captured: bool,
) -> PredictionSnapshot {
    let mut reasons = Vec::new();
    for reason in &value.completeness_reasons {
        add(&mut reasons, reason);
    }
    if predictions.len() > MAX_PREDICTIONS {
        add(&mut reasons, "prediction count exceeds limit");
    }
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    let capture_tiebreak = |a: &PredictionRef<'_>, b: &PredictionRef<'_>| {
        if captured {
            // Capture previously ordered by declaration-order JSON first.
            collator.compare(
                &serde_json::to_string(a).expect("prediction"),
                &serde_json::to_string(b).expect("prediction"),
            )
        } else {
            std::cmp::Ordering::Equal
        }
    };
    let mut by_fingerprint = HashMap::new();
    let mut without_fingerprint = HashSet::new();
    let mut entries: Vec<PredictionRef<'_>> = Vec::new();
    for p in predictions.take(MAX_PREDICTIONS) {
        if !p.valid() {
            add(&mut reasons, "invalid prediction evidence");
            continue;
        }
        if let Some(fp) = &p.fingerprint {
            let coord = p.coordinate();
            let (index, prior) = by_fingerprint
                .entry(fp.clone())
                .or_insert((entries.len(), coord));
            if *prior != coord {
                add(
                    &mut reasons,
                    "conflicting prediction fingerprint coordinates",
                );
            }
            if let Some(old) = entries.get_mut(*index) {
                if p != *old
                    && collator
                        .compare(&canonical(&p), &canonical(old))
                        .then_with(|| capture_tiebreak(&p, old))
                        .is_lt()
                {
                    *old = p;
                }
                continue;
            }
        } else if !without_fingerprint.insert(p.clone()) {
            continue;
        }
        entries.push(p);
    }
    if let Some(bytes) = &value.golden_bytes
        && value.golden_digest.as_deref() != Some(digest(bytes).as_str())
    {
        add(&mut reasons, "captured golden digest mismatch");
        value.golden_bytes = None;
        value.golden_digest = None;
    }
    value.completeness_reasons = reasons;
    value.complete &= value.completeness_reasons.is_empty();
    // Compact JSON has the same byte length regardless of field order. All
    // valid numeric fields are integers in the JavaScript safe range.
    let fits = (|| {
        let mut budget = ByteBudget(MAX_SNAPSHOT_BYTES);
        serde_json::to_writer(&mut budget, &value).ok()?;
        for (index, prediction) in entries.iter().enumerate() {
            if index > 0 {
                budget.write_all(b",").ok()?;
            }
            serde_json::to_writer(&mut budget, prediction).ok()?;
        }
        Some(())
    })()
    .is_some();
    if fits {
        let mut keyed: Vec<_> = entries.into_iter().map(|p| (canonical(&p), p)).collect();
        keyed.sort_by(|(a_key, a), (b_key, b)| {
            collator
                .compare(a_key, b_key)
                .then_with(|| capture_tiebreak(a, b))
        });
        value.predictions = keyed.into_iter().map(|(_, p)| p.into_owned()).collect();
        return value;
    }
    for (index, reason) in [
        "prediction payload exceeds byte limit",
        "captured golden exceeds byte limit",
        "snapshot metadata exceeds byte limit",
    ]
    .into_iter()
    .enumerate()
    {
        if index > 0 {
            if snapshot_fits(&value) {
                break;
            }
            value.golden_bytes = None;
            value.golden_digest = None;
        }
        if index == 2 {
            value.completeness_reasons.clear();
        }
        add(&mut value.completeness_reasons, reason);
        value.complete = false;
    }
    value
}

pub struct CaptureInput<'a> {
    pub run_id: &'a str,
    pub repo: &'a str,
    pub pr: Option<u64>,
    pub mode: SnapshotMode,
    pub scope: Scope,
    pub head_sha: Option<&'a str>,
    pub base_sha: Option<&'a str>,
    pub target_base_sha: Option<&'a str>,
    pub source_root: &'a Path,
    pub target_root: &'a Path,
    pub findings: &'a [Finding],
    pub captured_at: Option<&'a str>,
    pub complete: bool,
    pub reasons: &'a [String],
}

pub fn capture_snapshot(
    git: &Git,
    input: &CaptureInput<'_>,
) -> (PredictionSnapshot, BenchmarkMetrics) {
    let mut reasons = input.reasons.to_vec();
    let predictions = predictions(input.repo, input.source_root, input.findings, &mut reasons);
    let valid_sha = |value: Option<&str>| value.filter(|s| sha(s)).map(str::to_owned);
    let head_sha = valid_sha(input.head_sha);
    let base_sha = valid_sha(input.base_sha);
    let target_base_sha = valid_sha(input.target_base_sha.or(input.base_sha));
    let tree_sha = head_sha.as_deref().and_then(|head| {
        let tree = git
            .text(
                input.source_root,
                &["rev-parse", "--verify", &format!("{head}^{{tree}}")],
                git_options(256),
            )
            .ok()
            .flatten()
            .map(|s| {
                s.trim_end_matches(revu_core::control::js_whitespace)
                    .to_owned()
            })
            .filter(|s| sha(s));
        if tree.is_none() {
            reasons.push("reviewed tree unavailable".into());
        }
        tree
    });
    let golden = input
        .pr
        .filter(|_| input.mode == SnapshotMode::Pr && input.scope == Scope::Full)
        .and_then(|pr| read_golden(input.target_root, input.repo, pr).ok());
    reasons.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    reasons.dedup();
    let mut snapshot = normalize(
        PredictionSnapshot {
            version: 1,
            run_id: input.run_id.into(),
            repo: input.repo.into(),
            pr: input.pr,
            head_sha,
            tree_sha,
            base_sha,
            target_base_sha,
            mode: input.mode,
            scope: input.scope,
            captured_at: input.captured_at.map(str::to_owned).unwrap_or_else(|| {
                chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
                    .to_rfc3339_opts(SecondsFormat::Millis, true)
            }),
            complete: input.complete,
            completeness_reasons: reasons,
            predictions: Vec::new(),
            golden_bytes: golden.as_ref().map(|g| g.bytes.clone()),
            golden_digest: golden.as_ref().map(|g| g.digest.clone()),
        },
        predictions.into_iter(),
        true,
    );
    let mut metrics = BenchmarkMetrics {
        bench_golden_digest: golden.as_ref().map(|g| g.digest.clone()),
        ..Default::default()
    };
    if let Some(g) = golden
        && snapshot.complete
        && snapshot.head_sha.as_deref() == Some(&g.golden.head_sha)
        && snapshot.target_base_sha.as_deref() == Some(&g.golden.base_sha)
    {
        let bytes = snapshot.golden_bytes.take();
        let hash = snapshot.golden_digest.take();
        let score = score_golden(&g.golden, &snapshot, MAX_MATCH_WORK);
        snapshot.golden_bytes = bytes;
        snapshot.golden_digest = hash;
        metrics.bench_recall = score.metrics.recall;
        metrics.bench_precision = score.metrics.precision;
        metrics.bench_coverage = score.metrics.coverage;
        metrics.bench_status = Some(score.status.as_str().into());
    }
    (snapshot, metrics)
}

/// Finish a reviewed run with the existing stage results before saving its evidence.
pub fn finish_and_record_snapshot(
    state: &mut StateDb,
    git: &Git,
    input: CaptureInput<'_>,
    finish: crate::state::db::transactions::FinishRun<'_>,
    stages: &[crate::cli::run_completion::Stage<'_>],
) -> Result<String, BenchmarkError> {
    let status =
        crate::cli::run_completion::finish_review_run(state, input.run_id, finish, stages)?;
    if status == crate::state::db::transactions::RunStatus::Partial {
        let mut reasons = input.reasons.to_vec();
        add(&mut reasons, "prediction snapshot incomplete");
        return record_snapshot(
            state,
            git,
            &CaptureInput {
                complete: false,
                reasons: &reasons,
                ..input
            },
        );
    }
    record_snapshot(state, git, &input)
}

pub fn record_snapshot(
    state: &mut StateDb,
    git: &Git,
    input: &CaptureInput<'_>,
) -> Result<String, BenchmarkError> {
    let (snapshot, metrics) = capture_snapshot(git, input);
    state.record_benchmark_snapshot(&snapshot, Some(&metrics))
}

fn predictions<'a>(
    repo: &str,
    root: &Path,
    findings: &'a [Finding],
    reasons: &mut Vec<String>,
) -> Vec<PredictionRef<'a>> {
    let base = root.canonicalize().ok();
    let mut files = HashMap::new();
    let mut seen = HashMap::new();
    let mut identities = HashSet::new();
    let mut result = Vec::new();
    let mut overflow = false;
    for finding in findings {
        let file = finding.file.as_str();
        let lines = files.entry(file).or_insert_with(|| {
            let root = base.as_deref()?;
            if !safe_path(file) {
                return None;
            }
            let path = root.join(file).canonicalize().ok()?;
            if !path.starts_with(root) {
                return None;
            }
            let mut source = crate::tools::path::open_absolute_nofollow(&path).ok()?;
            if !source.metadata().ok()?.is_file() {
                return None;
            }
            let mut bytes = Vec::new();
            source.read_to_end(&mut bytes).ok()?;
            Some(
                String::from_utf8_lossy(&bytes)
                    .replace("\r\n", "\n")
                    .split('\n')
                    .map(str::to_owned)
                    .collect::<Vec<_>>(),
            )
        });
        let source = finding
            .line
            .checked_sub(1)
            .and_then(|n| usize::try_from(n).ok())
            .and_then(|index| lines.as_ref()?.get(index));
        if source.is_none() {
            reasons.push(format!("prediction source unavailable: {file}"));
        }
        let kind = serde_json::to_value(finding.kind).expect("finding kind");
        let fingerprint = source.and_then(|line_text| {
            finding_fingerprint(FingerprintInput {
                repo,
                file,
                rule_id: finding.rule_id.as_deref(),
                kind: kind.as_str().expect("finding kind string"),
                line_text,
            })
            .ok()
        });
        let prediction = PredictionRef {
            fingerprint: fingerprint.map(Cow::Owned),
            file: Some(file),
            line: Some(finding.line),
            side: Some(Side::Right),
            title: &finding.title,
            body: trim_utf16(&finding.body, 16_384),
        };
        if let Some(fp) = &prediction.fingerprint {
            let coordinate = prediction.coordinate();
            let stored = seen
                .entry(fp.clone())
                .or_insert((file, coordinate.1, coordinate.2));
            if *stored != (file, coordinate.1, coordinate.2) {
                reasons.push(format!("conflicting prediction fingerprint: {fp}"));
            }
        }
        if !overflow && identities.insert(prediction.clone()) {
            result.push(prediction);
            if result.len() > MAX_PREDICTIONS {
                // A capture over the reference limit retains no prediction prefix.
                // Continue scanning to retain source and fingerprint diagnostics.
                overflow = true;
                identities.clear();
                result.clear();
            }
        }
    }
    if overflow {
        reasons.push("prediction limit exceeded".into());
        return Vec::new();
    }
    result
}
