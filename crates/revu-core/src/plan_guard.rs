//! Counts work before admitting a review plan. Inventory grouping is local and offline.
use crate::types::Finding;
use std::collections::HashMap;

pub const MAX_OPTIONAL_EQUIVALENCE_RUNS: usize = 4;
pub const DOCUMENTATION_BATCH_SIZE: usize = 5;
pub const VERIFY_BATCH_SIZE: usize = 5;

pub fn optional_equivalence_reservation(verify: bool, required: usize, maximum: usize) -> usize {
    if verify {
        maximum
            .saturating_sub(required)
            .min(MAX_OPTIONAL_EQUIVALENCE_RUNS)
    } else {
        0
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DocumentationContributor<'a> {
    pub task_id: &'a str,
    pub raw_id: Option<&'a str>,
    pub canonical_finding_id: Option<&'a str>,
    pub finding: &'a Finding,
    pub canonical_finding: Option<&'a Finding>,
    pub ineligible: bool,
}

pub fn documentation_inventory_task_count(contributors: &[DocumentationContributor<'_>]) -> usize {
    let mut groups = HashMap::new();
    for contributor in contributors {
        let f = contributor.finding;
        // Same fields as the reference candidate/receipt digests. Equality is enough for counts.
        let key = (
            f.source,
            f.kind,
            f.severity,
            f.file.as_str(),
            f.rule_id.as_deref().unwrap_or_default(),
            (f.confidence + 0.0).to_bits(),
            f.title.as_str(),
            f.body.as_str(),
            f.suggestion.as_deref().unwrap_or_default(),
            f.verifier_reason
                .as_deref()
                .filter(|reason| !reason.is_empty())
                .map(|reason| (f.verdict, reason)),
        );
        let (first, canonical, eligible) = groups.entry(key).or_insert_with(|| {
            let first = contributor.canonical_finding.unwrap_or(f);
            let size: usize = [
                Some(first.title.as_str()),
                Some(first.body.as_str()),
                first.suggestion.as_deref(),
                first.verifier_reason.as_deref(),
            ]
            .into_iter()
            .flatten()
            .map(|text| text.encode_utf16().count())
            .sum();
            (first, None, size <= 12_000)
        });
        let id = contributor
            .canonical_finding_id
            .or_else(|| contributor.canonical_finding.map(|f| f.id.as_str()))
            .unwrap_or(&first.id);
        *eligible &= !contributor.ineligible
            && contributor.raw_id == Some(f.id.as_str())
            && !contributor.task_id.is_empty()
            && *canonical.get_or_insert(id) == id;
    }
    groups
        .values()
        .filter(|(_, _, eligible)| *eligible)
        .count()
        .div_ceil(DOCUMENTATION_BATCH_SIZE)
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PostReviewPlan<'a> {
    pub verify: bool,
    pub fresh_review_runs: usize,
    pub findings: usize,
    /// Absent means the pre-review floor; an explicit empty inventory is distinct.
    pub contributors: Option<&'a [DocumentationContributor<'a>]>,
    pub walkthrough: bool,
    pub equivalence_requests: usize,
}

pub fn post_review_run_count(input: PostReviewPlan<'_>) -> usize {
    let optional = usize::from(input.walkthrough)
        + if input.verify {
            input
                .equivalence_requests
                .min(MAX_OPTIONAL_EQUIVALENCE_RUNS)
        } else {
            0
        };
    if input.fresh_review_runs == 0 || !input.verify {
        return optional;
    }
    optional
        + input.contributors.map_or(2, |contributors| {
            documentation_inventory_task_count(contributors)
                + input.findings.div_ceil(VERIFY_BATCH_SIZE)
        })
}

pub fn planned_run_count(gate_runs: usize, input: PostReviewPlan<'_>) -> usize {
    gate_runs + input.fresh_review_runs + post_review_run_count(input)
}
