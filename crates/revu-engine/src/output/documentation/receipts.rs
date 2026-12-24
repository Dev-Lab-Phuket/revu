use std::collections::{HashMap, HashSet};

use revu_core::{
    output::js_number::json_sha256,
    types::{Finding, FindingKind, FindingSource, Severity, TaskCounts, Verdict},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{DocumentationEvidence, DocumentationHttpCounts, DocumentationLink};

pub fn documentation_candidate_digest(finding: &Finding) -> String {
    #[derive(Serialize)]
    struct Candidate<'a> {
        source: FindingSource,
        kind: FindingKind,
        severity: Severity,
        file: &'a str,
        rule_id: &'a str,
        confidence: f64,
        title: &'a str,
        body: &'a str,
        suggestion: &'a str,
    }
    json_sha256(&Candidate {
        source: finding.source,
        kind: finding.kind,
        severity: finding.severity,
        file: &finding.file,
        rule_id: finding.rule_id.as_deref().unwrap_or_default(),
        confidence: finding.confidence,
        title: &finding.title,
        body: &finding.body,
        suggestion: finding.suggestion.as_deref().unwrap_or_default(),
    })
}

pub fn documentation_receipt_digest(finding: &Finding) -> Option<String> {
    #[derive(Serialize)]
    struct Receipt<'a> {
        candidate: String,
        verdict: Verdict,
        verifier_reason: &'a str,
    }
    let verifier_reason = finding
        .verifier_reason
        .as_deref()
        .filter(|reason| !reason.is_empty())?;
    Some(json_sha256(&Receipt {
        candidate: documentation_candidate_digest(finding),
        verdict: finding.verdict,
        verifier_reason,
    }))
}

pub fn inventory_group_id(finding: &Finding) -> String {
    #[derive(Serialize)]
    struct Group {
        candidate: String,
        receipt: String,
    }
    json_sha256(&Group {
        candidate: documentation_candidate_digest(finding),
        receipt: documentation_receipt_digest(finding).unwrap_or_default(),
    })
}

pub fn documentation_claim_id(group: &str, span: &DocumentationSpan) -> String {
    #[derive(Serialize)]
    struct Claim<'a> {
        group: &'a str,
        #[serde(flatten)]
        span: &'a DocumentationSpan,
    }
    json_sha256(&Claim { group, span })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationSpan {
    pub field: String,
    pub start: usize,
    pub end: usize,
    pub assertion: String,
    pub library: String,
    pub api: String,
    pub version: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationClaimRecord {
    pub claim_id: String,
    pub candidate_id: String,
    pub assertion: String,
    pub span: DocumentationSpan,
    pub package: Option<Value>,
    pub retrieval: Option<Value>,
    pub resolved_version: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationContributor {
    pub raw_id: Option<String>,
    pub finding: Finding,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DocumentationCandidateKind {
    RepositoryOnly,
    External,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationCandidateRecord {
    pub candidate_id: String,
    pub group_id: String,
    pub digest: String,
    pub receipt_digest: Option<String>,
    pub canonical_finding_id: String,
    pub finding: Finding,
    pub occurrences: Vec<DocumentationContributor>,
    pub kind: DocumentationCandidateKind,
    pub claims: Vec<DocumentationClaimRecord>,
    pub complete: bool,
    pub suppression_reason: Option<String>,
    pub suppression_diagnostic_reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationAssessment {
    pub claim_id: String,
    pub candidate_id: String,
    pub digest: String,
    #[serde(flatten)]
    pub result: DocumentationDisposition,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "disposition", rename_all = "snake_case")]
pub enum DocumentationDisposition {
    Affirmative {
        evidence_id: String,
        excerpt: String,
    },
    Negative,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DocumentationInventoryResult {
    pub candidates: Vec<DocumentationCandidateRecord>,
    pub claims: Vec<DocumentationClaimRecord>,
    pub evidence: Vec<DocumentationEvidence>,
    pub links: Vec<DocumentationLink>,
    pub assessments: Vec<DocumentationAssessment>,
    pub conflicting_evidence_ids: Vec<String>,
    pub task_counts: TaskCounts,
    pub http: DocumentationHttpCounts,
    pub complete: bool,
    pub suppression_reasons: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DocumentationPublicationSidecar {
    pub candidate_id: String,
    pub digest: String,
    pub receipt_digest: String,
    pub claims: Vec<DocumentationClaimRecord>,
    pub assessments: Vec<DocumentationAssessment>,
    pub evidence: Vec<DocumentationEvidence>,
    pub links: Vec<DocumentationLink>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct DocumentationQualification {
    pub findings: Vec<Finding>,
    pub sidecars: Vec<DocumentationPublicationSidecar>,
    pub suppressed: Vec<DocumentationSuppression>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DocumentationSuppression {
    pub candidate_id: String,
    pub digest: String,
    pub reason: String,
}

pub fn qualify_documentation(input: &DocumentationInventoryResult) -> DocumentationQualification {
    qualify_for_review(input, &|_| false)
}

/// Only fresh reviews can supply host decisions. Fix checks and wire validation stay strict.
pub(crate) fn qualify_for_review(
    input: &DocumentationInventoryResult,
    unavailable: &dyn Fn(&DocumentationCandidateRecord) -> bool,
) -> DocumentationQualification {
    let index = QualificationIndex::build(input);
    let mut groups: Vec<Vec<&DocumentationCandidateRecord>> = Vec::new();
    let mut indexes = HashMap::new();
    for candidate in &input.candidates {
        let index = indexes
            .entry(&candidate.canonical_finding_id)
            .or_insert_with(|| {
                groups.push(Vec::new());
                groups.len() - 1
            });
        groups[*index].push(candidate);
    }
    let mut result = DocumentationQualification::default();
    for group in groups {
        let validated = index.as_ref().map_err(|reason| *reason).and_then(|index| {
            group
                .iter()
                .find_map(|candidate| candidate_reason(candidate, index, unavailable(candidate)))
                .map_or(Ok(index), Err)
        });
        match validated {
            Err(reason) => {
                result
                    .suppressed
                    .extend(group.iter().map(|candidate| DocumentationSuppression {
                        candidate_id: candidate.candidate_id.clone(),
                        digest: candidate.digest.clone(),
                        reason: reason.into(),
                    }));
            }
            Ok(_) => {
                result.findings.push(group[0].finding.clone());
                result.sidecars.extend(
                    group
                        .into_iter()
                        .filter(|candidate| candidate.kind != DocumentationCandidateKind::Unknown)
                        .map(|candidate| publication_sidecar(candidate, input)),
                );
            }
        }
    }
    result
}

#[derive(Default)]
struct QualificationIndex<'a> {
    assessments: HashMap<&'a str, &'a DocumentationAssessment>,
    evidence: HashMap<&'a str, &'a DocumentationEvidence>,
    pairs: HashSet<(&'a str, &'a str)>,
    conflicts: HashSet<&'a str>,
}

impl<'a> QualificationIndex<'a> {
    fn build(input: &'a DocumentationInventoryResult) -> Result<Self, &'static str> {
        let mut index = Self::default();
        let claims: HashMap<_, _> = input
            .claims
            .iter()
            .map(|claim| (claim.claim_id.as_str(), claim))
            .collect();
        let candidates: HashMap<_, _> = input
            .candidates
            .iter()
            .map(|candidate| (candidate.candidate_id.as_str(), candidate))
            .collect();
        if claims.len() != input.claims.len() || candidates.len() != input.candidates.len() {
            return Err("duplicate documentation identity");
        }
        let mut owned_counts = HashMap::<&str, usize>::new();
        for claim in &input.claims {
            if !candidates.contains_key(claim.candidate_id.as_str()) {
                return Err("orphan documentation claim");
            }
            *owned_counts.entry(&claim.candidate_id).or_default() += 1;
        }
        for candidate in &input.candidates {
            if candidate.group_id.is_empty()
                || candidate.digest != documentation_candidate_digest(&candidate.finding)
                || candidate.receipt_digest != documentation_receipt_digest(&candidate.finding)
                || owned_counts
                    .get(candidate.candidate_id.as_str())
                    .copied()
                    .unwrap_or(0)
                    != candidate.claims.len()
                || candidate.claims.iter().any(|claim| {
                    claim.candidate_id != candidate.candidate_id
                        || claim.claim_id
                            != documentation_claim_id(&candidate.group_id, &claim.span)
                        || !span_matches(&claim.span, &candidate.finding)
                        || claims.get(claim.claim_id.as_str()) != Some(&claim)
                })
                || candidate
                    .claims
                    .iter()
                    .map(|claim| &claim.claim_id)
                    .collect::<HashSet<_>>()
                    .len()
                    != candidate.claims.len()
            {
                return Err("forged documentation candidate");
            }
        }
        for assessment in &input.assessments {
            let claim_id = assessment.claim_id.as_str();
            let Some(candidate) = claims
                .get(claim_id)
                .and_then(|claim| candidates.get(claim.candidate_id.as_str()))
            else {
                return Err("extra or duplicate documentation assessment");
            };
            if index.assessments.insert(claim_id, assessment).is_some() {
                return Err("extra or duplicate documentation assessment");
            }
            if assessment.candidate_id != candidate.candidate_id
                || Some(&assessment.digest) != candidate.receipt_digest.as_ref()
            {
                return Err("forged documentation assessment");
            }
        }
        index.evidence = input
            .evidence
            .iter()
            .map(|item| (item.evidence_id.as_str(), item))
            .collect();
        let mut linked = HashSet::new();
        for link in &input.links {
            let (claim_id, evidence_id) = (link.claim_id.as_str(), link.evidence_id.as_str());
            if !claims.contains_key(claim_id)
                || !index.evidence.contains_key(evidence_id)
                || !index.pairs.insert((claim_id, evidence_id))
            {
                return Err("foreign or duplicate documentation evidence");
            }

            linked.insert(evidence_id);
        }
        if linked.len() != input.evidence.len() {
            return Err("extra or duplicate documentation evidence");
        }
        index.conflicts = input
            .conflicting_evidence_ids
            .iter()
            .map(String::as_str)
            .collect();
        Ok(index)
    }
}

fn span_matches(span: &DocumentationSpan, finding: &Finding) -> bool {
    let source = match span.field.as_str() {
        "title" => finding.title.as_str(),
        "body" => finding.body.as_str(),
        "suggestion" => finding.suggestion.as_deref().unwrap_or_default(),
        "reason" => finding.verifier_reason.as_deref().unwrap_or_default(),
        _ => return false,
    };
    let utf16: Vec<_> = source.encode_utf16().collect();
    span.end > span.start
        && utf16
            .get(span.start..span.end)
            .is_some_and(|slice| slice.iter().copied().eq(span.assertion.encode_utf16()))
}

fn candidate_reason<'a>(
    candidate: &'a DocumentationCandidateRecord,
    index: &QualificationIndex<'_>,
    unavailable: bool,
) -> Option<&'a str> {
    if candidate.occurrences.iter().any(|occurrence| {
        occurrence.raw_id.as_deref().is_none_or(str::is_empty)
            || occurrence.raw_id.as_ref() != Some(&occurrence.finding.id)
            || inventory_group_id(&occurrence.finding) != candidate.group_id
    }) {
        return Some("documentation occurrence changed");
    }
    if !candidate.complete {
        return Some(
            candidate
                .suppression_diagnostic_reason
                .as_deref()
                .or(candidate.suppression_reason.as_deref())
                .unwrap_or("documentation assessment incomplete"),
        );
    }
    if unavailable
        && candidate.kind == DocumentationCandidateKind::Unknown
        && candidate.claims.is_empty()
        && candidate.receipt_digest.is_some()
        && candidate.finding.verdict == Verdict::Real
        && candidate.finding.id == candidate.canonical_finding_id
        && !candidate.occurrences.is_empty()
    {
        return None;
    }
    if candidate.kind == DocumentationCandidateKind::RepositoryOnly {
        return (!candidate.claims.is_empty()).then_some("repository-only claim overflow");
    }
    if candidate.kind != DocumentationCandidateKind::External
        || candidate.claims.is_empty()
        || candidate.receipt_digest.is_none()
        || candidate
            .claims
            .iter()
            .any(|claim| claim.package.as_ref().is_none_or(Value::is_null))
    {
        return Some("documentation assessment incomplete");
    }
    for claim in &candidate.claims {
        let Some(DocumentationDisposition::Affirmative {
            evidence_id,
            excerpt,
        }) = index
            .assessments
            .get(claim.claim_id.as_str())
            .map(|item| &item.result)
        else {
            return Some("missing documentation assessment");
        };
        if index.conflicts.contains(evidence_id.as_str())
            || !index
                .evidence
                .get(evidence_id.as_str())
                .is_some_and(|item| {
                    item.excerpt == *excerpt
                        && item.version
                            == *claim
                                .resolved_version
                                .as_ref()
                                .unwrap_or(&claim.span.version)
                })
            || !index
                .pairs
                .contains(&(claim.claim_id.as_str(), evidence_id.as_str()))
        {
            return Some("missing or forged documentation evidence");
        }
    }
    None
}

fn publication_sidecar(
    candidate: &DocumentationCandidateRecord,
    input: &DocumentationInventoryResult,
) -> DocumentationPublicationSidecar {
    let claims: HashSet<_> = candidate
        .claims
        .iter()
        .map(|claim| claim.claim_id.as_str())
        .collect();
    let assessments: Vec<_> = input
        .assessments
        .iter()
        .filter(|item| claims.contains(item.claim_id.as_str()))
        .cloned()
        .collect();
    let ids: HashSet<_> = assessments
        .iter()
        .filter_map(|item| match &item.result {
            DocumentationDisposition::Affirmative { evidence_id, .. } => Some(evidence_id.as_str()),
            _ => None,
        })
        .collect();
    DocumentationPublicationSidecar {
        candidate_id: candidate.candidate_id.clone(),
        digest: candidate.digest.clone(),
        receipt_digest: candidate.receipt_digest.clone().unwrap_or_default(),
        claims: candidate.claims.clone(),
        evidence: input
            .evidence
            .iter()
            .filter(|item| ids.contains(item.evidence_id.as_str()))
            .cloned()
            .collect(),
        links: input
            .links
            .iter()
            .filter(|item| {
                claims.contains(item.claim_id.as_str()) && ids.contains(item.evidence_id.as_str())
            })
            .cloned()
            .collect(),
        assessments,
    }
}
