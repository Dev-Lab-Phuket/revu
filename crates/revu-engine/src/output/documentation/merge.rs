use std::collections::{BTreeSet, HashMap};

use super::{DocumentationCandidateRecord, DocumentationInventoryResult};

/// A conflicting identity is not interchangeable with absent inventory.
#[derive(Debug)]
pub enum DocumentationMerge {
    Absent,
    Invalid,
    Valid(Box<DocumentationInventoryResult>),
}

pub fn merge_documentation(
    inputs: impl IntoIterator<Item = DocumentationInventoryResult>,
) -> DocumentationMerge {
    let mut inputs = inputs.into_iter().map(rebase);
    let mut merged = match inputs.next() {
        None => return DocumentationMerge::Absent,
        Some(None) => return DocumentationMerge::Invalid,
        Some(Some(merged)) => merged,
    };
    let mut conflicts: BTreeSet<_> = merged.conflicting_evidence_ids.drain(..).collect();
    let mut reasons: BTreeSet<_> = merged.suppression_reasons.drain(..).collect();
    for input in inputs {
        let Some(input) = input else {
            return DocumentationMerge::Invalid;
        };
        merged.candidates.extend(input.candidates);
        merged.claims.extend(input.claims);
        merged.assessments.extend(input.assessments);
        merged.evidence.extend(input.evidence);
        merged.links.extend(input.links);
        conflicts.extend(input.conflicting_evidence_ids);
        reasons.extend(input.suppression_reasons);
        merged.task_counts.planned += input.task_counts.planned;
        merged.task_counts.completed += input.task_counts.completed;
        merged.task_counts.successful += input.task_counts.successful;
        merged.task_counts.failed += input.task_counts.failed;
        merged.http.attempted += input.http.attempted;
        merged.http.deduped += input.http.deduped;
        merged.http.failures += input.http.failures;
        merged.http.omitted += input.http.omitted;
        merged.http.unusable += input.http.unusable;
        merged.complete &= input.complete;
    }
    if !merge_rows(&mut merged.candidates, candidate_identity)
        || !merge_rows(&mut merged.claims, |row| row.claim_id.clone())
        || !merge_rows(&mut merged.assessments, |row| row.claim_id.clone())
        || !merge_rows(&mut merged.evidence, |row| row.evidence_id.clone())
        || !merge_rows(&mut merged.links, |row| {
            (row.claim_id.clone(), row.evidence_id.clone())
        })
    {
        return DocumentationMerge::Invalid;
    }
    merged.conflicting_evidence_ids = conflicts.into_iter().collect();
    merged.suppression_reasons = reasons.into_iter().collect();
    DocumentationMerge::Valid(Box::new(merged))
}

fn candidate_identity(candidate: &DocumentationCandidateRecord) -> String {
    format!("{}\0{}", candidate.group_id, candidate.digest)
}

fn rebase(mut input: DocumentationInventoryResult) -> Option<DocumentationInventoryResult> {
    let mut ids = HashMap::new();
    for candidate in &input.candidates {
        let identity = candidate_identity(candidate);
        if ids
            .insert(candidate.candidate_id.clone(), identity.clone())
            .is_some_and(|id| id != identity)
        {
            return None;
        }
    }
    let rebase_id = |id: &mut String| {
        if let Some(value) = ids.get(id) {
            id.clone_from(value);
        }
    };
    for candidate in &mut input.candidates {
        rebase_id(&mut candidate.candidate_id);
        for claim in &mut candidate.claims {
            rebase_id(&mut claim.candidate_id);
        }
    }
    for claim in &mut input.claims {
        rebase_id(&mut claim.candidate_id);
    }
    for assessment in &mut input.assessments {
        rebase_id(&mut assessment.candidate_id);
    }
    Some(input)
}

fn merge_rows<T: PartialEq, K: Eq + std::hash::Hash>(
    rows: &mut Vec<T>,
    key: impl Fn(&T) -> K,
) -> bool {
    let mut indices = HashMap::new();
    for row in std::mem::take(rows) {
        match indices.entry(key(&row)) {
            std::collections::hash_map::Entry::Occupied(entry) => {
                if rows[*entry.get()] != row {
                    return false;
                }
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(rows.len());
                rows.push(row);
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::output::documentation::{DocumentationAssessment, DocumentationDisposition};

    fn assessment_inventory(disposition: DocumentationDisposition) -> DocumentationInventoryResult {
        DocumentationInventoryResult {
            candidates: vec![],
            claims: vec![],
            assessments: vec![DocumentationAssessment {
                claim_id: "claim".into(),
                candidate_id: "candidate".into(),
                digest: "digest".into(),
                result: disposition,
            }],
            evidence: vec![],
            links: vec![],
            conflicting_evidence_ids: vec![],
            task_counts: Default::default(),
            http: Default::default(),
            complete: true,
            suppression_reasons: vec![],
        }
    }

    #[test]
    fn documentation_merge_rejects_conflicting_assessments_and_deduplicates_matching_ones() {
        let fresh = assessment_inventory(DocumentationDisposition::Unknown);
        let conflicting = assessment_inventory(DocumentationDisposition::Negative);
        assert!(matches!(
            merge_documentation([fresh.clone(), conflicting]),
            DocumentationMerge::Invalid
        ));
        let DocumentationMerge::Valid(merged) = merge_documentation([fresh.clone(), fresh]) else {
            panic!("identical records should merge");
        };
        assert_eq!(merged.assessments.len(), 1);
    }
}
