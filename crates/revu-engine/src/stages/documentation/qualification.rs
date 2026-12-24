//! Connect inventory receipts to verifier outcomes and publication.

use std::collections::{HashMap, HashSet};

use revu_core::types::{Finding, Verdict};
use serde_json::Value;

use crate::output::documentation::{
    DocumentationCandidateKind as Kind, DocumentationCandidateRecord as Candidate,
    DocumentationInventoryResult, DocumentationPublicationSidecar, DocumentationSuppression,
    documentation_candidate_digest, documentation_receipt_digest, qualify_for_review,
};

#[derive(Debug, Default)]
pub struct DocumentationQualification {
    pub findings: Vec<Finding>,
    pub sidecars: Vec<PublicationSidecar>,
    pub suppressed: Vec<DocumentationSuppression>,
}

#[derive(Debug, PartialEq)]
pub struct PublicationSidecar {
    pub receipt: DocumentationPublicationSidecar,
    pub occurrences: Vec<crate::output::documentation::DocumentationContributor>,
}

impl DocumentationQualification {
    pub fn wire_qualification(&self) -> crate::output::documentation::DocumentationQualification {
        crate::output::documentation::DocumentationQualification {
            findings: self.findings.clone(),
            sidecars: self
                .sidecars
                .iter()
                .map(|item| item.receipt.clone())
                .collect(),
            suppressed: self.suppressed.clone(),
        }
    }
}

/// Isolate canonical groups before applying the existing wire validator, so a malformed
/// assessment on one finding does not disable publication of independent siblings.
pub fn qualify_documentation(input: &DocumentationInventoryResult) -> DocumentationQualification {
    qualify_review(input, &HashMap::new())
}

pub(crate) fn qualify_review(
    input: &DocumentationInventoryResult,
    lookup: &HashMap<String, super::Lookup>,
) -> DocumentationQualification {
    let mut result = DocumentationQualification::default();
    let mut groups = Vec::<Vec<&Candidate>>::new();
    let mut by_id = HashMap::new();
    let mut by_candidate = HashMap::<&str, HashSet<&str>>::new();
    let mut by_claim = HashMap::<&str, HashSet<&str>>::new();
    for record in &input.candidates {
        let canonical = record.canonical_finding_id.as_str();
        let index = by_id.entry(canonical).or_insert_with(|| {
            groups.push(Vec::new());
            groups.len() - 1
        });
        groups[*index].push(record);
        by_candidate
            .entry(&record.candidate_id)
            .or_default()
            .insert(canonical);
        for claim in &record.claims {
            by_claim
                .entry(&claim.claim_id)
                .or_default()
                .insert(canonical);
        }
    }
    for group in groups {
        let ids: HashSet<_> = group.iter().map(|c| c.candidate_id.as_str()).collect();
        let claims: HashSet<_> = group
            .iter()
            .flat_map(|c| c.claims.iter().map(|c| c.claim_id.as_str()))
            .collect();
        let links: Vec<_> = input
            .links
            .iter()
            .filter(|link| claims.contains(link.claim_id.as_str()))
            .cloned()
            .collect();
        let evidence_ids: HashSet<_> = links.iter().map(|link| link.evidence_id.as_str()).collect();
        let evidence = input
            .evidence
            .iter()
            .filter(|item| evidence_ids.contains(item.evidence_id.as_str()))
            .cloned()
            .collect();
        let mut scoped = DocumentationInventoryResult {
            candidates: group.iter().map(|c| (*c).clone()).collect(),
            claims: input
                .claims
                .iter()
                .filter(|c| {
                    ids.contains(c.candidate_id.as_str()) || claims.contains(c.claim_id.as_str())
                })
                .cloned()
                .collect(),
            evidence,
            links,
            assessments: input
                .assessments
                .iter()
                .filter(|a| {
                    ids.contains(a.candidate_id.as_str()) || claims.contains(a.claim_id.as_str())
                })
                .cloned()
                .collect(),
            conflicting_evidence_ids: input.conflicting_evidence_ids.clone(),
            task_counts: input.task_counts.clone(),
            http: input.http.clone(),
            complete: input.complete,
            suppression_reasons: Vec::new(),
        };
        for record in &mut scoped.candidates {
            let reason = if by_candidate[record.candidate_id.as_str()].len() > 1
                || record
                    .claims
                    .iter()
                    .any(|claim| by_claim[claim.claim_id.as_str()].len() > 1)
            {
                Some("duplicate documentation identity")
            } else if record.kind == Kind::External
                && record.claims.iter().any(|claim| {
                    claim
                        .retrieval
                        .as_ref()
                        .and_then(|retrieval| retrieval.get("outcome"))
                        .and_then(Value::as_str)
                        != Some("ok")
                        || claim.resolved_version.is_none()
                })
            {
                Some("documentation assessment incomplete")
            } else {
                None
            };
            if let Some(reason) = reason {
                record.complete = false;
                record.suppression_reason = Some(reason.into());
            }
        }
        let qualified = qualify_for_review(&scoped, &|record| {
            lookup
                .get(&record.group_id)
                .is_some_and(|status| status.unavailable())
        });
        result.findings.extend(qualified.findings);
        result.suppressed.extend(qualified.suppressed);
        result
            .sidecars
            .extend(qualified.sidecars.into_iter().filter_map(|receipt| {
                let record = group
                    .iter()
                    .find(|r| r.candidate_id == receipt.candidate_id)?;
                Some(PublicationSidecar {
                    receipt,
                    occurrences: record.occurrences.clone(),
                })
            }));
    }
    result
}

/// Bind live or memo-replayed receipts to the original inventory and final findings.
pub fn apply_verifier_documentation(
    input: &mut DocumentationInventoryResult,
    verified: &crate::stages::verify::VerifyStageResult,
) {
    bind_receipts(input, verified, &HashMap::new());
}

pub(crate) fn bind_receipts(
    input: &mut DocumentationInventoryResult,
    verified: &crate::stages::verify::VerifyStageResult,
    lookup: &HashMap<String, super::Lookup>,
) {
    use crate::stages::verify::VerifySource;

    let mut candidates: HashMap<&str, Option<&Candidate>> = HashMap::new();
    for candidate in &verified.documentation.candidates {
        candidates
            .entry(&candidate.candidate_id)
            .and_modify(|prior| {
                if *prior != Some(candidate) {
                    *prior = None;
                }
            })
            .or_insert(Some(candidate));
    }
    const INCOMPLETE: &str = "documentation assessment incomplete";
    for original in &mut input.candidates {
        let status = lookup
            .get(&original.group_id)
            .copied()
            .unwrap_or(super::Lookup::Check);
        let unavailable = status.unavailable();
        if status != super::Lookup::Check && !unavailable {
            original.complete = false;
            continue;
        }
        if !unavailable && (!original.complete || original.kind == Kind::Unknown) {
            continue;
        }
        let update = (|| {
            let candidate = candidates
                .get(original.candidate_id.as_str())
                .copied()
                .flatten()?;
            let disposition = verified.dispositions.get(&original.canonical_finding_id)?;
            let finding = &candidate.finding;
            let receipt = candidate.receipt_digest.as_ref()?;
            if unavailable && finding.verdict != Verdict::Real
                || !disposition.successful
                || !matches!(
                    disposition.source,
                    VerifySource::Runner | VerifySource::Memo
                )
                || disposition.source == VerifySource::Memo && original.kind != Kind::RepositoryOnly
                || candidate.group_id != original.group_id
                || candidate.canonical_finding_id != original.canonical_finding_id
                || candidate.kind != original.kind
                || candidate.claims != original.claims
                || candidate.occurrences != original.occurrences
                || candidate.digest != documentation_candidate_digest(finding)
                || disposition.verdict != Some(finding.verdict)
                || disposition.reason != finding.verifier_reason
                || disposition.line != Some(finding.line)
                || finding.id != original.canonical_finding_id
                || finding.verdict == Verdict::False
                || !verified.findings.contains(finding)
                || documentation_receipt_digest(finding).as_ref() != Some(receipt)
            {
                return None;
            }
            let claim_ids: HashSet<_> = original.claims.iter().map(|c| &c.claim_id).collect();
            let assessments: Vec<_> = verified
                .documentation
                .assessments
                .iter()
                .filter(|a| {
                    a.candidate_id == original.candidate_id || claim_ids.contains(&a.claim_id)
                })
                .collect();
            let mut unassessed = claim_ids;
            if assessments.iter().any(|a| {
                a.candidate_id != original.candidate_id
                    || &a.digest != receipt
                    || !unassessed.remove(&a.claim_id)
            }) || !unassessed.is_empty()
                || assessments.len() != original.claims.len()
            {
                return None;
            }
            let mut existing = input
                .assessments
                .iter()
                .filter(|a| a.candidate_id == original.candidate_id)
                .peekable();
            let new_assessments = if existing.peek().is_none() {
                assessments
            } else if existing.eq(assessments) {
                Vec::new()
            } else {
                return None;
            };
            Some((candidate, new_assessments))
        })();
        if let Some((candidate, assessments)) = update {
            original.complete = true;
            original.finding = candidate.finding.clone();
            original.digest.clone_from(&candidate.digest);
            original
                .receipt_digest
                .clone_from(&candidate.receipt_digest);
            input.assessments.extend(assessments.into_iter().cloned());
        } else {
            original.complete = false;
            original.suppression_reason = Some(INCOMPLETE.into());
        }
    }
    if input
        .candidates
        .iter()
        .any(|r| r.suppression_reason.as_deref() == Some(INCOMPLETE))
        && !input.suppression_reasons.iter().any(|r| r == INCOMPLETE)
    {
        input.suppression_reasons.push(INCOMPLETE.into());
    }
    input.complete &= input.candidates.iter().all(|candidate| candidate.complete);
}
