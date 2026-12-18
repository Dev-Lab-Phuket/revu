//! Pure documentation evidence qualification, projection and output validation.

mod merge;
mod projection;
mod receipts;
mod render;

pub use merge::{DocumentationMerge, merge_documentation};
pub use projection::*;
pub use receipts::*;
pub use render::*;

use std::collections::HashSet;

use chrono::{DateTime, NaiveDate, NaiveDateTime};
use revu_core::provenance::is_safe_non_negative_integer;
use revu_core::types::TaskCounts;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DOCUMENTATION_OUTPUT_MAX_BYTES: usize = 128 * 1024;
const MAX_EXCERPT_BYTES: usize = 12 * 1024;
const REASONS: [&str; 21] = [
    "incomplete",
    "unknown",
    "missing_assessment",
    "missing_evidence",
    "duplicate",
    "overflow",
    "disabled",
    "unresolved",
    "capped",
    "failed",
    "aborted",
    "other",
    "malformed_invalid_json",
    "malformed_not_array_or_length",
    "malformed_candidate_ids",
    "invalid_candidate_schema",
    "invalid_claim_schema",
    "repository_only_claims",
    "package_not_approved",
    "ambiguous_version",
    "attribution",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationOutput {
    pub schema_version: u8,
    pub enabled: bool,
    pub citations: Vec<DocumentationCitation>,
    pub evidence: Vec<DocumentationEvidence>,
    pub omitted: DocumentationOmitted,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<DocumentationDiagnostics>,
}

impl DocumentationOutput {
    pub fn empty(enabled: bool) -> Self {
        Self {
            schema_version: 1,
            enabled,
            diagnostics: None,
            citations: Vec::new(),
            evidence: Vec::new(),
            omitted: DocumentationOmitted::default(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationOmitted {
    pub citations: usize,
    pub evidence: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationCitation {
    pub finding_id: String,
    pub candidate_id: String,
    pub group_id: String,
    pub digest: String,
    pub receipt_digest: String,
    pub claims: Vec<DocumentationLink>,
}

#[derive(Clone, Debug, Eq, Hash, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationLink {
    pub claim_id: String,
    pub evidence_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationEvidence {
    pub evidence_id: String,
    pub source_id: String,
    pub library_id: String,
    pub version: String,
    pub excerpt: String,
    pub content_sha256: String,
    pub retrieved_at: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationDiagnostics {
    pub inventory_complete: bool,
    pub task_counts: TaskCounts,
    pub candidates: DocumentationCandidateCounts,
    pub claims: u64,
    pub assessments: DocumentationAssessmentCounts,
    pub http: DocumentationHttpCounts,
    pub qualified_findings: u64,
    pub suppressed_candidates: u64,
    #[serde(serialize_with = "serialize_reasons")]
    pub suppression_reasons: serde_json::Map<String, Value>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationCandidateCounts {
    pub repository_only: u64,
    pub external: u64,
    pub unknown: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationAssessmentCounts {
    pub affirmative: u64,
    pub negative: u64,
    pub unknown: u64,
    pub missing: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DocumentationHttpCounts {
    pub attempted: u64,
    pub deduped: u64,
    pub failures: u64,
    pub omitted: u64,
    pub unusable: u64,
}

#[derive(Clone, Copy, Debug, thiserror::Error, PartialEq, Eq)]
#[error("invalid documentation output")]
pub struct InvalidDocumentationOutput;

pub fn validate_documentation_output(value: &Value) -> Result<(), InvalidDocumentationOutput> {
    let invalid = InvalidDocumentationOutput;
    if value.get("diagnostics").is_some_and(Value::is_null) {
        return Err(invalid);
    }
    let mut normalized = value.clone();
    if !normalize_integral_numbers(&mut normalized)
        || serde_json::to_vec(&normalized).map_err(|_| invalid)?.len()
            > DOCUMENTATION_OUTPUT_MAX_BYTES
    {
        return Err(invalid);
    }
    let output: DocumentationOutput = serde_json::from_value(normalized).map_err(|_| invalid)?;
    if output.schema_version != 1 {
        return Err(invalid);
    }
    if let Some(diagnostics) = output.diagnostics {
        let counts = diagnostics.task_counts;
        if value["diagnostics"]["task_counts"]
            .as_object()
            .is_none_or(|item| item.len() != 4)
            || counts.successful.saturating_add(counts.failed) > counts.completed
            || counts.completed > counts.planned
            || REASONS[..12]
                .iter()
                .any(|key| !diagnostics.suppression_reasons.contains_key(*key))
            || diagnostics.suppression_reasons.iter().any(|(key, count)| {
                !REASONS.contains(&key.as_str()) || !is_safe_non_negative_integer(count)
            })
        {
            return Err(invalid);
        }
    }
    let mut evidence = HashSet::new();
    for item in &output.evidence {
        if !safe_evidence(item, 512) || !evidence.insert(item.evidence_id.as_str()) {
            return Err(invalid);
        }
    }
    let mut candidates = HashSet::new();
    let mut referenced = HashSet::new();
    for citation in &output.citations {
        if ![
            &citation.finding_id,
            &citation.candidate_id,
            &citation.group_id,
            &citation.digest,
            &citation.receipt_digest,
        ]
        .into_iter()
        .all(|id| safe(id))
            || !candidates.insert(&citation.candidate_id)
            || citation.claims.is_empty()
        {
            return Err(invalid);
        }
        let mut claims = HashSet::new();
        for item in &citation.claims {
            if !safe(&item.claim_id)
                || !claims.insert(&item.claim_id)
                || !evidence.contains(item.evidence_id.as_str())
            {
                return Err(invalid);
            }
            referenced.insert(item.evidence_id.as_str());
        }
    }
    if evidence != referenced {
        return Err(invalid);
    }
    Ok(())
}

fn normalize_integral_numbers(value: &mut Value) -> bool {
    match value {
        Value::Number(_) => {
            if !is_safe_non_negative_integer(value) {
                return false;
            }
            *value = Value::from(value.as_f64().unwrap() as u64);
            true
        }
        Value::Array(items) => items.iter_mut().all(normalize_integral_numbers),
        Value::Object(items) => items.values_mut().all(normalize_integral_numbers),
        _ => true,
    }
}

fn serialize_reasons<S: serde::Serializer>(
    items: &serde_json::Map<String, Value>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    use serde::ser::SerializeMap;
    let mut map = serializer.serialize_map(Some(items.len()))?;
    for key in REASONS {
        if let Some(value) = items.get(key) {
            map.serialize_entry(key, value)?;
        }
    }
    for (key, value) in items {
        if !REASONS.contains(&key.as_str()) {
            map.serialize_entry(key, value)?;
        }
    }
    map.end()
}

fn safe(value: &str) -> bool {
    !value.is_empty() && value.encode_utf16().take(513).count() <= 512
}

fn safe_evidence(item: &DocumentationEvidence, date_limit: usize) -> bool {
    [
        &item.evidence_id,
        &item.source_id,
        &item.library_id,
        &item.version,
        &item.content_sha256,
        &item.retrieved_at,
    ]
    .into_iter()
    .all(|text| safe(text))
        && item.excerpt.len() <= MAX_EXCERPT_BYTES
        && item.retrieved_at.encode_utf16().count() <= date_limit
        && (DateTime::parse_from_rfc3339(&item.retrieved_at).is_ok()
            || DateTime::parse_from_rfc2822(&item.retrieved_at).is_ok()
            || ["%Y-%m-%dT%H:%M:%S%.f", "%Y-%m-%d %H:%M:%S%.f"]
                .iter()
                .any(|format| NaiveDateTime::parse_from_str(&item.retrieved_at, format).is_ok())
            || NaiveDate::parse_from_str(&item.retrieved_at, "%Y-%m-%d").is_ok())
}
