//! Verification prefilter with a fail-open path to the ordinary verifier.

use std::future::Future;

use revu_core::types::{DiffHunk, Finding, Severity, Verdict};
use serde_json::json;

use super::decision_coordinator::DecisionCoordinator;
use crate::runner::{
    decision::DecisionCancellation,
    decision_types::{DecisionAnswer, DecisionQuestionId},
};

pub struct VerifyCandidate<'a> {
    pub finding: &'a Finding,
    pub hunks: &'a [DiffHunk],
    pub already_posted: bool,
    pub source_available: bool,
    pub documentation_candidate: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum VerifyRoute<T> {
    AlreadyPosted,
    DecisionDrop,
    Verified(T),
}

/// The verifier's optional teacher verdict must come from a successful runner result.
pub async fn verify_finding<T>(
    candidate: VerifyCandidate<'_>,
    decision: Option<&DecisionCoordinator<'_>>,
    cancellation: &DecisionCancellation,
    verify: impl Future<Output = (T, Option<Verdict>)>,
) -> VerifyRoute<T> {
    if candidate.already_posted {
        return VerifyRoute::AlreadyPosted;
    }
    let finding = candidate.finding;
    let mut row = None;
    if let Some(decision) = decision
        && candidate.source_available
        && !candidate.documentation_candidate
        && !finding
            .rule_id
            .as_deref()
            .is_some_and(|id| id.starts_with("docs:"))
        && let Some(lines) = prefilter_hunk_lines(candidate.hunks, finding)
    {
        let subject = finding
            .fingerprint
            .clone()
            .unwrap_or_else(|| format!("{}:{}:{}", finding.file, finding.line, finding.id));
        let state = json!({
            "path": finding.file, "title": finding.title, "severity": finding.severity,
            "rule_id": finding.rule_id, "fingerprint": finding.fingerprint,
            "body": utf16_prefix(&finding.body, 400), "hunk_lines": lines,
        });
        let id = DecisionQuestionId::VerifyPrefilter;
        let observation = decision
            .ask(id, &subject, state.as_object().unwrap(), cancellation)
            .await;
        row = observation.row_id;
        if matches!(finding.severity, Severity::Medium | Severity::Low)
            && matches!(observation.answer, Some(DecisionAnswer::Noul { p_true }) if p_true <= decision.threshold(id))
        {
            decision.mark_used(row.as_deref());
            return VerifyRoute::DecisionDrop;
        }
    }
    let (result, label) = verify.await;
    if let Some(decision) = decision {
        match label {
            Some(Verdict::Real) => decision.label(row.as_deref(), "real", "verifier"),
            Some(Verdict::False) => decision.label(row.as_deref(), "false", "verifier"),
            _ => {}
        }
    }
    VerifyRoute::Verified(result)
}

fn prefilter_hunk_lines<'a>(hunks: &'a [DiffHunk], finding: &Finding) -> Option<Vec<&'a str>> {
    let hunk = hunks.iter().find(|hunk| {
        hunk.file == finding.file
            && finding
                .line
                .checked_sub(hunk.new_start)
                .is_some_and(|offset| offset < hunk.new_lines)
    })?;
    let mut line = hunk.new_start;
    let lines: Vec<_> = hunk
        .text
        .split(['\r', '\n'])
        .filter_map(|text| {
            let content = text.strip_prefix(['+', ' '])?;
            let within = line.abs_diff(finding.line) <= 6;
            line = line.saturating_add(1);
            within.then_some(content)
        })
        .collect();
    (!lines.is_empty()).then_some(lines)
}

fn utf16_prefix(value: &str, limit: usize) -> String {
    String::from_utf16_lossy(&value.encode_utf16().take(limit).collect::<Vec<_>>())
}
