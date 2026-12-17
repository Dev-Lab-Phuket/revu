//! Public dependency qualification and bounded external evidence retrieval.

mod inventory;
mod packages;
mod qualification;
mod transport;

pub use super::accounting::StageAccounting;
pub use inventory::*;
pub use qualification::*;

use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::LazyLock,
};
use tokio_util::sync::CancellationToken;

use regex::Regex;
use serde::Serialize;
use serde_json::{Value, json};

use crate::output::documentation::{
    DocumentationCandidateKind, DocumentationEvidence, DocumentationInventoryResult,
    DocumentationLink, documentation_candidate_digest, documentation_claim_id,
    documentation_receipt_digest, inventory_group_id,
};

pub use packages::{
    InventoryStatus, PACKAGE_LOCK_MAX_BYTES, PackageInventory, PublicPackage,
    collect_public_packages,
};
pub use transport::{
    CONTEXT7_ORIGIN, Context7Options, DOCUMENTATION_BODY_MAX_BYTES,
    DOCUMENTATION_EVIDENCE_MAX_BYTES, DOCUMENTATION_OUTBOUND_MAX_CHARS,
    DOCUMENTATION_REQUEST_BUDGET, DOCUMENTATION_TIMEOUT, DocumentationProvider, probe_context7,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LookupStatus {
    Ok,
    Disabled,
    Unauthenticated,
    RateLimited,
    Unavailable,
    Malformed,
    Oversized,
    Timeout,
    Ambiguous,
}

impl LookupStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::Disabled => "disabled",
            Self::Unauthenticated => "unauthenticated",
            Self::RateLimited => "rate_limited",
            Self::Unavailable => "unavailable",
            Self::Malformed => "malformed",
            Self::Oversized => "oversized",
            Self::Timeout => "timeout",
            Self::Ambiguous => "ambiguous",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct LookupRequests {
    pub attempted: u64,
    pub deduped: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LookupEvidence {
    pub library_id: String,
    pub version: String,
    pub evidence: Vec<DocumentationEvidence>,
    pub links: Vec<DocumentationLink>,
    pub omitted: u64,
    pub unusable: u64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct LookupResult {
    pub status: LookupStatus,
    pub requests: LookupRequests,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub evidence: Option<LookupEvidence>,
}

impl LookupResult {
    fn failure(status: LookupStatus, attempted: u64) -> Self {
        Self {
            status,
            requests: LookupRequests {
                attempted,
                deduped: 0,
            },
            evidence: None,
        }
    }

    fn for_claim(mut self, claim_id: &str, deduped: bool) -> Self {
        if let Some(bundle) = &mut self.evidence {
            bundle.links = bundle
                .evidence
                .iter()
                .map(|item| DocumentationLink {
                    claim_id: claim_id.into(),
                    evidence_id: item.evidence_id.clone(),
                })
                .collect();
        }
        if deduped {
            self.requests = LookupRequests {
                attempted: 0,
                deduped: 1,
            };
        }
        self
    }
}

/// The renderer owns assessment and publication. Retrieval adds only evidence and links
/// to the existing inventory; it does not certify or publish any finding.
pub async fn retrieve_documentation(
    inventory: &mut DocumentationInventoryResult,
    provider: Option<&DocumentationProvider>,
    root: &Path,
    approved: &HashSet<String>,
) {
    let packages = collect_public_packages(root, approved);
    retrieve_scoped(inventory, provider, &packages, None).await;
}

type LookupScope<'a> = (&'a HashMap<&'a str, &'a [String]>, &'a CancellationToken);

async fn retrieve_scoped(
    inventory: &mut DocumentationInventoryResult,
    provider: Option<&DocumentationProvider>,
    packages: &PackageInventory,
    scope: Option<LookupScope<'_>>,
) {
    let mut lookup_counts = HashMap::<&str, usize>::new();
    for candidate in &mut inventory.candidates {
        let tasks =
            scope.and_then(|(tasks, _)| tasks.get(candidate.candidate_id.as_str()).copied());
        let attributed = scope.is_none() || tasks.is_some_and(|tasks| !tasks.is_empty());
        let mut seen = HashSet::new();
        let validated = attributed
            && candidate.kind == DocumentationCandidateKind::External
            && candidate.complete
            && candidate.occurrences.iter().all(|o| {
                o.raw_id.as_ref() == Some(&o.finding.id)
                    && inventory_group_id(&o.finding) == candidate.group_id
            })
            && (1..=3).contains(&candidate.claims.len())
            && candidate.canonical_finding_id == candidate.finding.id
            && candidate.group_id == inventory_group_id(&candidate.finding)
            && candidate.digest == documentation_candidate_digest(&candidate.finding)
            && candidate.receipt_digest.is_some()
            && candidate.receipt_digest == documentation_receipt_digest(&candidate.finding)
            && candidate.claims.iter().all(|claim| {
                let span = &claim.span;
                let text = match span.field.as_str() {
                    "title" => Some(candidate.finding.title.as_str()),
                    "body" => Some(candidate.finding.body.as_str()),
                    "suggestion" => candidate.finding.suggestion.as_deref(),
                    "reason" => candidate.finding.verifier_reason.as_deref(),
                    _ => None,
                };
                claim.candidate_id == candidate.candidate_id
                    && claim.assertion == span.assertion
                    && seen.insert(&claim.claim_id)
                    && claim.claim_id == documentation_claim_id(&candidate.group_id, span)
                    && valid_api(&span.api)
                    && !span.assertion.is_empty()
                    && span.end.checked_sub(span.start).is_some_and(|len| {
                        text.is_some_and(|text| {
                            text.encode_utf16()
                                .skip(span.start)
                                .take(len)
                                .eq(span.assertion.encode_utf16())
                        })
                    })
                    && packages
                        .resolve(&span.library, Some(&span.version))
                        .is_some()
            });
        for claim in &mut candidate.claims {
            claim.package = validated.then(|| json!({}));
            let (outcome, reason, version) = if scope
                .is_some_and(|(_, cancel)| cancel.is_cancelled())
            {
                ("aborted", "lookup aborted", None)
            } else if let Some(provider) = provider {
                if provider.is_cancelled() {
                    ("aborted", "lookup aborted", None)
                } else if let Some(package) = validated
                    .then(|| packages.resolve(&claim.span.library, Some(&claim.span.version)))
                    .flatten()
                {
                    let tasks = tasks.unwrap_or_default();
                    if tasks.iter().any(|task| {
                        lookup_counts
                            .get(task.as_str())
                            .copied()
                            .unwrap_or_default()
                            >= 3
                    }) {
                        let reason = "documentation lookup cap reached";
                        if !inventory
                            .suppression_reasons
                            .iter()
                            .any(|item| item == reason)
                        {
                            inventory.suppression_reasons.push(reason.into());
                        }
                        claim.retrieval =
                            Some(json!({"outcome": "capped", "reason": "task lookup cap reached"}));
                        claim.resolved_version = None;
                        continue;
                    }
                    for task in tasks {
                        *lookup_counts.entry(task).or_default() += 1;
                    }
                    let lookup = provider.lookup(&claim.claim_id, Some(package), &claim.span.api);
                    tokio::pin!(lookup);
                    let lookup = if let Some((_, cancel)) = scope {
                        tokio::select! {
                            biased;
                            _ = cancel.cancelled() => {
                                provider.cancel();
                                lookup.await
                            }
                            result = &mut lookup => result,
                        }
                    } else {
                        lookup.await
                    };
                    inventory.http.attempted += lookup.requests.attempted;
                    inventory.http.deduped += lookup.requests.deduped;
                    if scope.is_some_and(|(_, cancel)| cancel.is_cancelled())
                        || provider.is_cancelled()
                    {
                        ("aborted", "lookup aborted", None)
                    } else if let Some(bundle) = lookup.evidence {
                        inventory.http.omitted += bundle.omitted;
                        inventory.http.unusable += bundle.unusable;
                        for evidence in bundle.evidence {
                            if let Some(prior) = inventory
                                .evidence
                                .iter()
                                .find(|prior| prior.evidence_id == evidence.evidence_id)
                            {
                                if prior != &evidence
                                    && !inventory
                                        .conflicting_evidence_ids
                                        .contains(&evidence.evidence_id)
                                {
                                    inventory
                                        .conflicting_evidence_ids
                                        .push(evidence.evidence_id);
                                }
                            } else {
                                inventory.evidence.push(evidence);
                            }
                        }
                        inventory.links.extend(bundle.links);
                        ("ok", "retrieved", Some(bundle.version))
                    } else {
                        inventory.http.failures += 1;
                        ("failed", lookup.status.as_str(), None)
                    }
                } else {
                    ("unresolved", "package unresolved", None)
                }
            } else {
                ("disabled", "provider omitted", None)
            };
            claim.retrieval = Some(json!({"outcome": outcome, "reason": reason}));
            claim.resolved_version = version;
        }
    }
    inventory.claims = inventory
        .candidates
        .iter()
        .flat_map(|candidate| candidate.claims.iter().cloned())
        .collect();
}

fn valid_api(api: &str) -> bool {
    static API: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A[A-Za-z_$][A-Za-z0-9_$]*(?:[.#][A-Za-z_$][A-Za-z0-9_$]*)*\z")
            .expect("valid regex")
    });
    api.len() <= DOCUMENTATION_OUTBOUND_MAX_CHARS && API.is_match(api)
}

fn parse_library(json: &Value, package: &PublicPackage) -> Result<String, LookupStatus> {
    let results = json["results"].as_array().ok_or(LookupStatus::Malformed)?;
    let mut matched = None;
    let mut ambiguous = false;
    for raw in results {
        let id = raw["id"].as_str().ok_or(LookupStatus::Malformed)?;
        let title = raw["title"].as_str().ok_or(LookupStatus::Malformed)?;
        let state = raw["state"].as_str().ok_or(LookupStatus::Malformed)?;
        let versions = raw["versions"]
            .as_array()
            .filter(|list| list.iter().all(Value::is_string))
            .ok_or(LookupStatus::Malformed)?;
        if state == "finalized"
            && title.encode_utf16().count() <= 500
            && versions.iter().any(|v| v == &package.version)
            && let Some(id) = base_id(id, &package.name)
        {
            ambiguous |= matched.replace(id).is_some();
        }
    }
    if ambiguous {
        return Err(LookupStatus::Ambiguous);
    }
    matched.ok_or(LookupStatus::Unavailable)
}

fn base_id(id: &str, package: &str) -> Option<String> {
    if id.is_empty()
        || id.len() > 500
        || !id
            .bytes()
            .all(|b| (b' '..=b'~').contains(&b) && !b" \\?#".contains(&b))
    {
        return None;
    }
    let (source, segment) = id.strip_prefix('/')?.split_once('/')?;
    if !matches!(source, "npm" | "packages") {
        return None;
    }
    let mut decoded = Vec::with_capacity(segment.len());
    let mut iter = segment.bytes();
    while let Some(b) = iter.next() {
        if b == b'%' {
            let high = char::from(iter.next()?).to_digit(16)?;
            let low = char::from(iter.next()?).to_digit(16)?;
            decoded.push((high * 16 + low) as u8);
        } else {
            decoded.push(b);
        }
    }
    (decoded == package.as_bytes()).then(|| format!("/{source}/{package}"))
}
