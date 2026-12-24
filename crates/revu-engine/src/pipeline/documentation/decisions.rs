//! One private decision per canonical finding, before later review filters.
use super::{
    DocumentationCandidateRecord, DocumentationInventoryResult, Lookup, Lookups, VerifyStageResult,
};
use crate::output::documentation::DocumentationCandidateKind as Kind;
use revu_core::types::Verdict;
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Reason {
    RepositoryOnly,
    EvidenceAccepted,
    VerifierFalse,
    VerifierUnsure,
    MissingVerdict,
    InvalidReceipt,
    EvidenceRejected,
    #[serde(untagged)]
    Lookup(Lookup),
}

#[derive(Serialize)]
pub(super) struct Decision {
    id: String,
    title: String,
    file: String,
    line: u64,
    verdict: Option<Verdict>,
    pub outcome: &'static str,
    reason: Reason,
    #[serde(skip)]
    checked: bool,
}

pub(super) fn decisions(
    fresh: Option<&DocumentationInventoryResult>,
    cached: &[DocumentationCandidateRecord],
    lookups: &Lookups,
    verified: &VerifyStageResult,
) -> BTreeMap<String, Decision> {
    let mut rows = BTreeMap::new();
    let candidates = fresh.into_iter().flat_map(|run| &run.candidates);
    for record in candidates.chain(cached) {
        let id = &record.canonical_finding_id;
        let f = &record.finding;
        let verdict = verified
            .dispositions
            .get(id)
            .map_or(Some(f.verdict), |d| d.verdict);
        let reason = match lookups.get(&record.group_id) {
            Some(status) if *status != Lookup::Check => Reason::Lookup(*status),
            _ if record.kind == Kind::External => Reason::EvidenceAccepted,
            _ => Reason::RepositoryOnly,
        };
        let row = rows.entry(id.clone()).or_insert_with(|| Decision {
            id: id.clone(),
            title: f.title.clone(),
            file: f.file.clone(),
            line: f.line,
            verdict,
            outcome: "removed",
            reason,
            checked: false,
        });
        // An unavailable sibling does not erase a checked claim's bound assessment.
        row.checked |= record.kind == Kind::External && record.complete;
        // Only an unavailable sibling must yield to an earlier rejection.
        if matches!(reason, Reason::Lookup(status) if status.unavailable())
            && matches!(row.reason, Reason::Lookup(status) if !status.unavailable())
        {
            continue;
        }
        if matches!(row.reason, Reason::RepositoryOnly) || matches!(reason, Reason::Lookup(_)) {
            row.reason = reason;
        }
    }
    rows
}

impl Decision {
    pub(super) fn finish(&mut self, kept: bool) {
        if kept {
            self.outcome = match self.reason {
                Reason::RepositoryOnly => "repository_only",
                Reason::EvidenceAccepted => "evidence_accepted",
                _ => "kept_without_lookup",
            };
        } else {
            self.reason = match (self.verdict, self.reason) {
                (Some(Verdict::False), _) => Reason::VerifierFalse,
                (None | Some(Verdict::NA), _) => Reason::MissingVerdict,
                (_, Reason::Lookup(status)) if !status.unavailable() => self.reason,
                (Some(Verdict::Unsure), Reason::Lookup(_)) => Reason::VerifierUnsure,
                (_, Reason::EvidenceAccepted) => Reason::EvidenceRejected,
                _ if self.checked => Reason::EvidenceRejected,
                _ => Reason::InvalidReceipt,
            };
        }
    }
}
