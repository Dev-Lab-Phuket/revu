//! Review fanout sample routing for the typed second-sample question.

use std::collections::{BTreeMap, BTreeSet};

use revu_core::types::{
    DiffHunk, EffectiveProfile, Finding, MatchedRule, Reviewer, RiskPriority, RiskReport, Status,
};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::decision_coordinator::DecisionCoordinator;
use crate::runner::{
    decision::DecisionCancellation,
    decision_types::{DecisionAnswer, DecisionQuestionId},
};

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub enum ReviewWorkKind {
    #[default]
    Ordinary,
    Declaration,
    FileLevel,
}

pub struct ReviewChunk<'a> {
    pub id: &'a str,
    pub semantic_id: Option<&'a str>,
    pub files: &'a [String],
    pub hunks: &'a [DiffHunk],
    pub classification: Option<&'a str>,
    pub classification_mix: &'a [&'a str],
    pub kind: ReviewWorkKind,
    pub light_gate: bool,
}

#[derive(Default)]
pub struct ReviewRouting<'a> {
    pub large_pr: bool,
    pub single_sample_correctness: bool,
    pub risk_only_second_sample: bool,
    pub risk: Option<&'a RiskReport>,
    pub security_paths: BTreeSet<String>,
    pub rules: BTreeMap<String, Vec<MatchedRule>>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct ReviewSamplePlan {
    pub samples: u64,
    decision_row: Option<String>,
}

impl From<u64> for ReviewSamplePlan {
    fn from(samples: u64) -> Self {
        Self {
            samples,
            decision_row: None,
        }
    }
}

/// Resolves the sample count used to launch reviewer tasks for this chunk.
pub async fn review_task_sample_count(
    profile: &EffectiveProfile,
    reviewer: Reviewer,
    chunk: &ReviewChunk<'_>,
    routing: &ReviewRouting<'_>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
) -> ReviewSamplePlan {
    if chunk.kind == ReviewWorkKind::FileLevel {
        return 1.into();
    }
    let default = match reviewer {
        Reviewer::Correctness => profile.samples.correctness,
        Reviewer::Guidelines => profile.samples.guidelines,
        Reviewer::Security => profile.samples.security,
        Reviewer::Maintainability => profile.samples.maintainability.unwrap_or(1),
    };
    if profile.samples_explicit == Some(true) {
        return default.into();
    }
    if chunk.light_gate && reviewer == Reviewer::Correctness {
        return 1.into();
    }
    if profile.name != "standard"
        || reviewer != Reviewer::Correctness
        || !(chunk.classification == Some("source") || chunk.classification_mix.contains(&"source"))
    {
        return default.into();
    }
    if routing.single_sample_correctness
        && (routing.large_pr || chunk.kind == ReviewWorkKind::Ordinary)
    {
        return 1.into();
    }
    if chunk
        .files
        .iter()
        .any(|file| routing.security_paths.contains(file))
    {
        return 2.into();
    }
    let (rule, baseline) = match routing.risk.filter(|risk| risk.status == Status::Ok) {
        None => (5, 2),
        Some(risk)
            if routing.risk_only_second_sample
                && !risk.entries.iter().any(|entry| {
                    chunk.files.contains(&entry.file) && entry.priority != RiskPriority::Low
                }) =>
        {
            (6, 1)
        }
        _ => return 2.into(),
    };
    let Some(decision) = decision else {
        return baseline.into();
    };
    let hunks = chunk
        .hunks
        .iter()
        .map(|hunk| (&hunk.file, &hunk.text))
        .collect::<Vec<_>>();
    let identity = json!([chunk.semantic_id.unwrap_or(chunk.id), chunk.files, hunks]);
    let subject = format!("{:x}", Sha256::digest(identity.to_string()));
    let state = json!({
        "path": chunk.files.iter().min_by(|a,b| a.encode_utf16().cmp(b.encode_utf16())).map_or("", String::as_str),
        "classification": chunk.classification.unwrap_or("source"), "rule": rule, "baseline_samples": baseline,
        "changed_lines": chunk.hunks.iter().flat_map(|hunk| hunk.text.split('\n').filter(|line| line.starts_with('+') && !line.starts_with("+++"))).collect::<Vec<_>>(),
        "hunk_headers": chunk.hunks.iter().map(|hunk| hunk.text.split('\n').next().unwrap_or("")).collect::<Vec<_>>(),
        "rule_ids": chunk.files.iter().filter_map(|file| routing.rules.get(file)).flatten().map(|rule| &rule.rule_id).collect::<Vec<_>>(),
    });
    let id = DecisionQuestionId::SecondSample;
    let observation = decision
        .ask(id, &subject, state.as_object().unwrap(), cancellation)
        .await;
    let samples = match observation.answer {
        Some(DecisionAnswer::Noul { p_true }) => {
            if p_true >= decision.threshold(id) {
                2
            } else {
                1
            }
        }
        _ => baseline,
    };
    if samples != baseline {
        decision.mark_used(observation.row_id.as_deref());
    }
    ReviewSamplePlan {
        samples,
        decision_row: observation.row_id,
    }
}

/// One attributed correctness observation for the planned chunk.
pub struct CorrectnessSample<'a> {
    pub index: usize,
    pub attempted: bool,
    pub skipped: bool,
    pub successful: bool,
    pub raw_findings: &'a [Finding],
}

/// Final review finding and its raw contributors. `verified_real` excludes
/// skipped, missing and unsuccessful verifier dispositions.
pub struct VerifiedSampleFinding<'a> {
    pub finding: &'a Finding,
    pub raw_ids: &'a [&'a str],
    pub verified_real: bool,
}

impl ReviewSamplePlan {
    /// Record a teacher label only after the complete two-sample correctness group is verified.
    /// Callers provide observations from the unique group for this chunk.
    pub fn label_verified_samples(
        &self,
        decision: &DecisionCoordinator<'_>,
        observations: &[CorrectnessSample<'_>],
        findings: &[VerifiedSampleFinding<'_>],
    ) {
        if self.samples != 2 || self.decision_row.is_none() {
            return;
        }
        if let Some(label) = second_sample_teacher_label(observations, findings) {
            decision.label(self.decision_row.as_deref(), label, "verified_samples");
        }
    }
}

fn second_sample_teacher_label<'a>(
    observations: &[CorrectnessSample<'_>],
    findings: &[VerifiedSampleFinding<'a>],
) -> Option<&'static str> {
    let [first, second] = observations else {
        return None;
    };
    let (first, second) = if first.index > second.index {
        (second, first)
    } else {
        (first, second)
    };
    if (first.index, second.index) != (0, 1)
        || [first, second]
            .into_iter()
            .any(|sample| !sample.attempted || sample.skipped || !sample.successful)
    {
        return None;
    }
    let mut by_raw = BTreeMap::new();
    for item in findings {
        for &raw in item.raw_ids {
            if let Some(prior) = by_raw.insert(raw, item)
                && prior.finding.id != item.finding.id
            {
                return None;
            }
        }
    }
    let verified = |sample: &CorrectnessSample<'_>| -> Option<BTreeSet<&'a str>> {
        sample
            .raw_findings
            .iter()
            .map(|raw| {
                let item = by_raw.get(raw.id.as_str())?;
                if !item.verified_real {
                    return None;
                }
                item.finding
                    .fingerprint
                    .as_deref()
                    .filter(|id| !id.is_empty())
            })
            .collect()
    };
    let first = verified(first)?;
    let second = verified(second)?;
    if !second.is_subset(&first) {
        Some("true")
    } else if first.len() == second.len() {
        Some("false")
    } else {
        None
    }
}
