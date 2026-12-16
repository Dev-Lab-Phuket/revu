//! Canonical, source-backed prediction evidence for offline scoring.

use chrono::{SecondsFormat, Utc};
use revu_core::{
    state::{FingerprintInput, finding_fingerprint},
    types::Finding,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::{self, Read, Write},
    path::Path,
};

use super::{
    MAX_MATCH_WORK, MAX_PREDICTIONS, MAX_SNAPSHOT_BYTES, Side, bounded, canonical, digest,
    golden::read_golden, nullable, positive, repo_parts, safe_path, score_golden, sha, utc,
};
use crate::{
    input::git::{Git, git_options},
    memory::learnings::clip_utf16,
    stages::filter::kind_name,
    state::{
        StateDb,
        db::benchmark::{BenchmarkError, BenchmarkMetrics},
    },
};

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq, Hash)]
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

impl Prediction {
    fn valid(&self) -> bool {
        self.fingerprint
            .as_ref()
            .is_none_or(|s| s.encode_utf16().count() <= 512)
            && self.file.as_deref().is_none_or(safe_path)
            && self.line.is_none_or(positive)
            && bounded(&self.title, 500)
            && bounded(&self.body, 16_384)
    }

    fn coordinate(&self) -> (Option<&str>, Option<u64>, Option<Side>) {
        (self.file.as_deref(), self.line, self.side)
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
            && self.predictions.iter().all(Prediction::valid)
            && match (&self.golden_bytes, &self.golden_digest) {
                (None, None) => true,
                (Some(bytes), Some(hash)) => digest(bytes) == *hash,
                _ => false,
            }
    }
}

fn add(reasons: &mut Vec<String>, reason: &str) {
    let reason = clip_utf16(reason, 500);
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
    let mut reasons = Vec::new();
    for reason in &value.completeness_reasons {
        add(&mut reasons, reason);
    }
    if value.predictions.len() > MAX_PREDICTIONS {
        add(&mut reasons, "prediction count exceeds limit");
    }
    let mut predictions = std::mem::take(&mut value.predictions);
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    let mut by_fingerprint = HashMap::new();
    let mut seen = HashSet::new();
    let mut entries: Vec<usize> = Vec::new();
    for (position, p) in predictions.iter().take(MAX_PREDICTIONS).enumerate() {
        if !p.valid() {
            add(&mut reasons, "invalid prediction evidence");
            continue;
        }
        if let Some(fp) = &p.fingerprint {
            let (index, prior) = by_fingerprint
                .entry(fp)
                .or_insert((entries.len(), p.coordinate()));
            if *prior != p.coordinate() {
                add(
                    &mut reasons,
                    "conflicting prediction fingerprint coordinates",
                );
            }
            if let Some(old_position) = entries.get_mut(*index) {
                let old = &predictions[*old_position];
                if p != old && collator.compare(&canonical(p), &canonical(old)).is_lt() {
                    *old_position = position;
                }
                continue;
            }
        } else if !seen.insert(p) {
            continue;
        }
        entries.push(position);
    }
    value.predictions = entries
        .into_iter()
        .map(|position| std::mem::take(&mut predictions[position]))
        .collect();
    if let Some(bytes) = &value.golden_bytes
        && value.golden_digest.as_deref() != Some(digest(bytes).as_str())
    {
        add(&mut reasons, "captured golden digest mismatch");
        value.golden_bytes = None;
        value.golden_digest = None;
    }
    value.completeness_reasons = reasons;
    value.complete &= value.completeness_reasons.is_empty();
    // Compact JSON length is independent of prediction and object key ordering.
    if snapshot_fits(&value) {
        let mut keyed: Vec<_> = value
            .predictions
            .into_iter()
            .map(|p| (canonical(&p), p))
            .collect();
        keyed.sort_by(|a, b| collator.compare(&a.0, &b.0));
        value.predictions = keyed.into_iter().map(|(_, p)| p).collect();
        return value;
    }
    value.predictions.clear();
    add(
        &mut value.completeness_reasons,
        "prediction payload exceeds byte limit",
    );
    value.complete = false;
    if !snapshot_fits(&value) {
        value.golden_bytes = None;
        value.golden_digest = None;
        add(
            &mut value.completeness_reasons,
            "captured golden exceeds byte limit",
        );
    }
    if !snapshot_fits(&value) {
        value.completeness_reasons = vec!["snapshot metadata exceeds byte limit".into()];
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
    let mut snapshot = normalize_snapshot(PredictionSnapshot {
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
        predictions,
        golden_bytes: golden.as_ref().map(|g| g.bytes.clone()),
        golden_digest: golden.as_ref().map(|g| g.digest.clone()),
    });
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

pub fn record_snapshot(
    state: &mut StateDb,
    git: &Git,
    input: &CaptureInput<'_>,
) -> Result<String, BenchmarkError> {
    let (snapshot, metrics) = capture_snapshot(git, input);
    state.record_benchmark_snapshot(&snapshot, Some(&metrics))
}

fn predictions(
    repo: &str,
    root: &Path,
    findings: &[Finding],
    reasons: &mut Vec<String>,
) -> Vec<Prediction> {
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
        let fingerprint = source.and_then(|line_text| {
            finding_fingerprint(FingerprintInput {
                repo,
                file,
                rule_id: finding.rule_id.as_deref(),
                kind: kind_name(finding),
                line_text,
            })
            .ok()
        });
        if let Some(fp) = &fingerprint
            && *seen.entry(fp.clone()).or_insert((file, finding.line)) != (file, finding.line)
        {
            reasons.push(format!("conflicting prediction fingerprint: {fp}"));
        }
        let body = clip_utf16(&finding.body, 16_384);
        if !overflow
            && identities.insert((
                fingerprint.clone(),
                file,
                finding.line,
                &finding.title,
                body,
            ))
        {
            let prediction = Prediction {
                fingerprint,
                file: Some(file.into()),
                line: Some(finding.line),
                side: Some(Side::Right),
                title: finding.title.clone(),
                body: body.into(),
            };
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
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    let mut keyed: Vec<_> = result
        .into_iter()
        .map(|p| (serde_json::to_string(&p).expect("prediction"), p))
        .collect();
    keyed.sort_by(|a, b| collator.compare(&a.0, &b.0));
    keyed.into_iter().map(|(_, p)| p).collect()
}
