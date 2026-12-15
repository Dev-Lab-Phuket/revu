use std::collections::{HashMap, HashSet};
use std::io::{self, Write};

use revu_core::types::{Finding, FindingKind, FindingSource, Severity, TaskCounts, Verdict};
use serde::{Deserialize, Serialize};
use serde_json::{Serializer, Value, ser::Formatter};
use sha2::{Digest, Sha256};

use super::{DocumentationEvidence, DocumentationHttpCounts, DocumentationLink};

struct IdentityJson;

impl Formatter for IdentityJson {
    fn write_f64<W: ?Sized + Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        writer.write_all(revu_core::output::js_number::stringify(value).as_bytes())
    }
}

fn hash(value: &impl Serialize) -> String {
    let mut bytes = Vec::new();
    value
        .serialize(&mut Serializer::with_formatter(&mut bytes, IdentityJson))
        .expect("serializable documentation identity");
    format!("{:x}", Sha256::digest(bytes))
}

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
    hash(&Candidate {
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
    Some(hash(&Receipt {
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
    hash(&Group {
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
    hash(&Claim { group, span })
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
                .find_map(|candidate| candidate_reason(candidate, index))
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
            Ok(index) => {
                result.findings.push(group[0].finding.clone());
                result.sidecars.extend(
                    group
                        .into_iter()
                        .map(|candidate| publication_sidecar(candidate, index)),
                );
            }
        }
    }
    result
}

#[derive(Default)]
struct QualificationIndex<'a> {
    assessments: HashMap<&'a str, (usize, &'a DocumentationAssessment)>,
    evidence: HashMap<&'a str, (usize, &'a DocumentationEvidence)>,
    links: HashMap<&'a str, Vec<(usize, &'a DocumentationLink)>>,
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
        for (position, assessment) in input.assessments.iter().enumerate() {
            let claim_id = assessment.claim_id.as_str();
            let Some(candidate) = claims
                .get(claim_id)
                .and_then(|claim| candidates.get(claim.candidate_id.as_str()))
            else {
                return Err("extra or duplicate documentation assessment");
            };
            if index
                .assessments
                .insert(claim_id, (position, assessment))
                .is_some()
            {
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
            .enumerate()
            .map(|(position, item)| (item.evidence_id.as_str(), (position, item)))
            .collect();
        let mut linked = HashSet::new();
        for (position, link) in input.links.iter().enumerate() {
            let (claim_id, evidence_id) = (link.claim_id.as_str(), link.evidence_id.as_str());
            if !claims.contains_key(claim_id)
                || !index.evidence.contains_key(evidence_id)
                || !index.pairs.insert((claim_id, evidence_id))
            {
                return Err("foreign or duplicate documentation evidence");
            }
            index
                .links
                .entry(claim_id)
                .or_default()
                .push((position, link));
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
            .map(|(_, item)| &item.result)
        else {
            return Some("missing documentation assessment");
        };
        if index.conflicts.contains(evidence_id.as_str())
            || !index
                .evidence
                .get(evidence_id.as_str())
                .is_some_and(|(_, item)| {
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
    index: &QualificationIndex<'_>,
) -> DocumentationPublicationSidecar {
    let claim_ids = candidate.claims.iter().map(|claim| claim.claim_id.as_str());
    let assessments: Vec<_> = claim_ids
        .clone()
        .filter_map(|id| index.assessments.get(id).copied())
        .collect();
    let ids: HashSet<_> = assessments
        .iter()
        .filter_map(|(_, item)| match &item.result {
            DocumentationDisposition::Affirmative { evidence_id, .. } => Some(evidence_id.as_str()),
            _ => None,
        })
        .collect();
    let evidence = ids.iter().filter_map(|id| index.evidence.get(id).copied());
    let links = claim_ids
        .filter_map(|id| index.links.get(id))
        .flatten()
        .copied()
        .filter(|(_, link)| ids.contains(link.evidence_id.as_str()));
    DocumentationPublicationSidecar {
        candidate_id: candidate.candidate_id.clone(),
        digest: candidate.digest.clone(),
        receipt_digest: candidate.receipt_digest.clone().unwrap_or_default(),
        claims: candidate.claims.clone(),
        evidence: in_inventory_order(evidence),
        links: in_inventory_order(links),
        assessments: in_inventory_order(assessments),
    }
}

fn in_inventory_order<'a, T: Clone + 'a>(
    items: impl IntoIterator<Item = (usize, &'a T)>,
) -> Vec<T> {
    let mut items: Vec<_> = items.into_iter().collect();
    items.sort_unstable_by_key(|(position, _)| *position);
    items.into_iter().map(|(_, item)| item.clone()).collect()
}
