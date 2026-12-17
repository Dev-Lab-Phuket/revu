//! Evidence and output projection shared by local and pull reviews.

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::stages::{
    finding_equivalence::{
        Contributor, DuplicateCheck, EquivalenceEligibility, fresh_equivalence_eligibility,
    },
    review::ReviewStageResult,
    verify::VerifyStageResult,
};

pub(crate) fn eligibility(
    review: &ReviewStageResult,
    verified: &VerifyStageResult,
) -> HashMap<String, EquivalenceEligibility> {
    let provenance = review
        .contributors
        .iter()
        .map(|(id, contributors)| {
            let contributors = contributors
                .iter()
                .map(|contributor| Contributor {
                    identity: contributor.task_id.clone(),
                    custom_agent_name: None,
                })
                .collect();
            (id.clone(), contributors)
        })
        .collect();
    let complete = if review.complete {
        review.contributors.keys().cloned().collect()
    } else {
        Default::default()
    };
    fresh_equivalence_eligibility(verified, &provenance, &complete)
}

pub(crate) fn stats(duplicate: &DuplicateCheck, enabled: bool, local: bool) -> Value {
    let mut stats = json!({"enabled":enabled,"status":duplicate.status});
    let candidate_pairs = duplicate.selected_pairs + duplicate.omitted_pairs;
    if local {
        stats["candidate_pairs"] = json!(candidate_pairs);
        stats["reasons"] = json!(duplicate.reasons);
    } else {
        stats["reasons"] = json!(duplicate.reasons);
        stats["candidate_pairs"] = json!(candidate_pairs);
    }
    stats["selected_pairs"] = json!(duplicate.selected_pairs);
    stats["omitted_pairs"] = json!(duplicate.omitted_pairs);
    stats["requests"] = json!(duplicate.requests);
    stats["same"] = json!(duplicate.same);
    stats["different"] = json!(duplicate.different);
    stats["unsure"] = json!(duplicate.unsure);
    stats["merged"] = json!(duplicate.filtered.merged_duplicates);
    stats
}
