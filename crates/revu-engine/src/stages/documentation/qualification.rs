//! Connect inventory receipts to verifier outcomes and publication.

use std::collections::{HashMap, HashSet};

use revu_core::types::{Finding, Verdict};
use serde_json::Value;

use crate::output::documentation::{
    DocumentationAssessment, DocumentationCandidateKind as Kind,
    DocumentationCandidateRecord as Candidate, DocumentationInventoryResult,
    DocumentationPublicationSidecar, DocumentationSuppression, documentation_candidate_digest,
    documentation_receipt_digest, qualify_documentation as qualify_wire,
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
        let qualified = qualify_wire(&scoped);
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

/// Apply only assessments bound to an inventory candidate and a final host-assessed finding.
#[derive(Clone, Debug, PartialEq)]
struct DocumentationUpdate {
    pub candidate_id: String,
    pub group_id: String,
    pub inventory_digest: String,
    pub finding: Finding,
    pub receipt_digest: String,
    pub assessments: Vec<DocumentationAssessment>,
}

/// Convert the verifier owner's live or memo-replayed receipts without trusting its
/// returned candidate roster as authority for publication.
pub fn apply_verifier_documentation(
    input: &mut DocumentationInventoryResult,
    verified: &crate::stages::verify::VerifyStageResult,
) {
    use crate::stages::verify::VerifySource;
    let originals: HashMap<_, _> = input
        .candidates
        .iter()
        .map(|c| (c.candidate_id.as_str(), c))
        .collect();
    // Keep every same-ID row so full finding equality remains order-independent.
    let mut findings_by_id = HashMap::<&str, Vec<&Finding>>::new();
    for finding in &verified.findings {
        findings_by_id.entry(&finding.id).or_default().push(finding);
    }
    let mut updates = Vec::new();
    let mut conflicting = HashSet::new();
    let mut seen = HashMap::new();
    for candidate in &verified.documentation.candidates {
        if seen
            .insert(candidate.candidate_id.as_str(), candidate)
            .is_some_and(|prior| prior != candidate)
        {
            conflicting.insert(candidate.candidate_id.as_str());
        }
        let Some(original) = originals.get(candidate.candidate_id.as_str()) else {
            continue;
        };
        let Some(disposition) = verified.dispositions.get(&original.canonical_finding_id) else {
            continue;
        };
        if !disposition.successful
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
            || candidate.digest != documentation_candidate_digest(&candidate.finding)
            || disposition.verdict != Some(candidate.finding.verdict)
            || disposition.reason != candidate.finding.verifier_reason
            || disposition.line != Some(candidate.finding.line)
            || !findings_by_id
                .get(candidate.finding.id.as_str())
                .is_some_and(|rows| rows.contains(&&candidate.finding))
        {
            continue;
        }
        let Some(receipt) = &candidate.receipt_digest else {
            continue;
        };
        updates.push(DocumentationUpdate {
            candidate_id: candidate.candidate_id.clone(),
            group_id: candidate.group_id.clone(),
            inventory_digest: original.digest.clone(),
            finding: candidate.finding.clone(),
            receipt_digest: receipt.clone(),
            assessments: verified
                .documentation
                .assessments
                .iter()
                .filter(|a| {
                    a.candidate_id == candidate.candidate_id
                        || original
                            .claims
                            .iter()
                            .any(|claim| claim.claim_id == a.claim_id)
                })
                .cloned()
                .collect(),
        });
    }
    updates.retain(|update| !conflicting.contains(update.candidate_id.as_str()));
    apply_documentation_updates(input, &updates);
}

fn apply_documentation_updates(
    input: &mut DocumentationInventoryResult,
    updates: &[DocumentationUpdate],
) {
    let mut grouped = HashMap::<&str, Vec<&DocumentationUpdate>>::new();
    for update in updates {
        grouped
            .entry(&update.candidate_id)
            .or_default()
            .push(update);
    }
    for record in &mut input.candidates {
        if !record.complete || record.kind == Kind::Unknown {
            continue;
        }
        let existing: Vec<_> = input
            .assessments
            .iter()
            .filter(|a| a.candidate_id == record.candidate_id)
            .cloned()
            .collect();
        let next = grouped.get(record.candidate_id.as_str()).and_then(|items| {
            let first = items[0];
            items.iter().all(|item| *item == first).then_some(first)
        });
        let next = next.filter(|update| {
            update.group_id == record.group_id
                && update.inventory_digest == record.digest
                && update.finding.id == record.canonical_finding_id
                && update.finding.verdict != Verdict::False
                && documentation_receipt_digest(&update.finding).as_deref()
                    == Some(&update.receipt_digest)
                && (existing.is_empty() || existing == update.assessments)
                && update.assessments.len() == record.claims.len()
                && update
                    .assessments
                    .iter()
                    .map(|a| &a.claim_id)
                    .collect::<HashSet<_>>()
                    .len()
                    == record.claims.len()
                && update.assessments.iter().all(|a| {
                    a.candidate_id == record.candidate_id
                        && a.digest == update.receipt_digest
                        && record
                            .claims
                            .iter()
                            .any(|claim| claim.claim_id == a.claim_id)
                })
        });
        if let Some(update) = next {
            record.finding = update.finding.clone();
            record.digest = documentation_candidate_digest(&record.finding);
            record.receipt_digest = Some(update.receipt_digest.clone());
            if existing.is_empty() {
                input.assessments.extend(update.assessments.iter().cloned());
            }
        } else {
            record.complete = false;
            record.suppression_reason = Some("documentation assessment incomplete".into());
        }
    }
    if input.candidates.iter().any(|record| {
        record.suppression_reason.as_deref() == Some("documentation assessment incomplete")
    }) && !input
        .suppression_reasons
        .iter()
        .any(|reason| reason == "documentation assessment incomplete")
    {
        input
            .suppression_reasons
            .push("documentation assessment incomplete".into());
    }
    input.complete &= input.candidates.iter().all(|candidate| candidate.complete);
}
