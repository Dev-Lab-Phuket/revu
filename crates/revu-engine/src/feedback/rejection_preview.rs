//! Read-only preview of a local rejection learning.

use super::classify::{Classifier, LearningCandidate, ThreadInput, extract_learning_candidate};
use revu_core::{control::js_whitespace, types::Finding};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RejectProposal {
    pub reason: String,
    pub candidate: LearningCandidate,
}

#[derive(Debug, thiserror::Error)]
#[error("rejection reason is required")]
pub struct MissingReason;

/// Preview only. No store or provider factory is available to this function;
/// the caller may supply an already admitted read-only classifier runner.
pub async fn propose_reject(
    finding: &Finding,
    reason: &str,
    classifier: Option<Classifier<'_>>,
) -> Result<RejectProposal, MissingReason> {
    let reason = reason.trim_matches(js_whitespace);
    if reason.is_empty() {
        return Err(MissingReason);
    }
    let fallback = LearningCandidate::preference(reason.into());
    let candidate = extract_learning_candidate(
        &ThreadInput {
            id: "tui:proposal",
            file: &finding.file,
            line: finding.line,
            comments: &[],
        },
        classifier,
        ("missing", &finding.body),
        Some(fallback.clone()),
        &[],
    )
    .await
    .unwrap_or(fallback);
    Ok(RejectProposal {
        reason: reason.into(),
        candidate,
    })
}
