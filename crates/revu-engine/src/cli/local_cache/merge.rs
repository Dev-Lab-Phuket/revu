use std::collections::{BTreeMap, BTreeSet, HashMap};

use revu_core::types::{Finding, FindingSource, SeenIn, Verdict};

use super::{LocalCachePlan, expected_source, valid_fingerprint};
use crate::cli::local_cache_fresh::terminal_drop;
use crate::output::documentation::{
    DocumentationCandidateKind, DocumentationCandidateRecord, DocumentationContributor,
    documentation_candidate_digest, documentation_receipt_digest,
};
use crate::stages::{
    finding_equivalence::{
        Contributor, EligibilityReceipt, EquivalenceEligibility, canonical_finding_key,
    },
    review::{PlannedReviewTask, ReviewStageResult, attribution_ranges},
    verify::VerifyStageResult,
};

pub struct MergedFindings {
    pub findings: Vec<Finding>,
    pub cache_runs: BTreeMap<String, String>,
    pub attributions: BTreeMap<String, String>,
    pub documentation: Vec<DocumentationCandidateRecord>,
    pub equivalence: HashMap<String, EquivalenceEligibility>,
}

/// Fresh verifier results are authoritative. Cached metadata is attached only to winning cached findings.
pub fn merge_findings(
    plan: &LocalCachePlan<'_, '_>,
    review: &ReviewStageResult,
    verify: &VerifyStageResult,
    fresh_equivalence: HashMap<String, EquivalenceEligibility>,
) -> MergedFindings {
    let negative: BTreeSet<_> = review
        .findings
        .iter()
        .filter(|f| verify.dispositions.get(&f.id).is_some_and(terminal_drop))
        .filter_map(|f| f.fingerprint.as_deref().filter(|fp| valid_fingerprint(fp)))
        .collect();
    let tasks: BTreeMap<_, _> = plan
        .planned
        .tasks
        .iter()
        .map(|task| (task.task_id.as_str(), task))
        .collect();
    let fresh_task = |id: &str| {
        review
            .contributors
            .get(id)
            .and_then(|contributors| contributors.first())
            .and_then(|contributor| tasks.get(contributor.task_id.as_str()).copied())
    };
    let ownership: BTreeMap<_, _> = plan
        .groups
        .iter()
        .map(|group| group.task.chunk.as_ref())
        .fold(BTreeMap::new(), |mut by_chunk, chunk| {
            by_chunk
                .entry(std::ptr::from_ref(chunk))
                .or_insert_with(|| attribution_ranges(chunk));
            by_chunk
        });
    let reviewed: BTreeMap<_, _> = review
        .findings
        .iter()
        .map(|finding| (finding.id.as_str(), finding))
        .collect();
    let fresh: BTreeMap<_, _> = verify
        .findings
        .iter()
        .filter_map(|f| {
            Some((
                (
                    f.fingerprint
                        .as_deref()
                        .filter(|fp| valid_fingerprint(fp))
                        .or_else(|| {
                            reviewed
                                .get(f.id.as_str())?
                                .fingerprint
                                .as_deref()
                                .filter(|fp| valid_fingerprint(fp))
                        })?,
                    fresh_task(&f.id).and_then(task_lane),
                ),
                f,
            ))
        })
        .collect();
    let groups: BTreeMap<_, _> = plan
        .groups
        .iter()
        .map(|g| ((g.key.as_str(), g.task.task_id.as_str()), g))
        .collect();
    let mut winners = BTreeMap::new();
    let mut observations: BTreeMap<_, BTreeSet<_>> = BTreeMap::new();
    for hit in &plan.hits {
        let Some(group) = groups.get(&(hit.key.as_str(), hit.task_id.as_str())) else {
            continue;
        };
        let Ok(timestamp) = chrono::DateTime::parse_from_rfc3339(&hit.row.created_at) else {
            continue;
        };
        for (index, candidate) in hit.group.candidates.iter().enumerate() {
            let finding = &candidate.finding;
            let Some(key) = finding.fingerprint.as_deref() else {
                continue;
            };
            let identity = (key, task_lane(group.task));
            if negative.contains(key) {
                continue;
            }
            observations
                .entry((identity, finding.source))
                .or_default()
                .insert(&hit.task_id);
            let order = (group.task.task_index, index);
            let incoming = (timestamp, order, hit, group.task, candidate);
            winners
                .entry(identity)
                .and_modify(|winner: &mut (_, _, _, _, _)| {
                    if timestamp > winner.0 || (timestamp == winner.0 && order < winner.1) {
                        *winner = incoming;
                    }
                })
                .or_insert(incoming);
        }
    }
    let mut out = MergedFindings {
        findings: verify.findings.clone(),
        cache_runs: BTreeMap::new(),
        attributions: verify
            .findings
            .iter()
            .filter_map(|finding| {
                let task = fresh_task(&finding.id)?;
                Some((finding.id.clone(), task.chunk.chunk.wire.id.clone()))
            })
            .collect(),
        documentation: Vec::new(),
        equivalence: fresh_equivalence,
    };
    let mut selected = BTreeMap::new();
    let mut winners: Vec<_> = winners.into_iter().collect();
    winners.sort_by_key(|(_, (_, order, _, _, _))| *order);
    for (identity, (_, _, hit, task, candidate)) in winners {
        if let Some(&finding) = fresh.get(&identity) {
            selected.insert(identity, finding.clone());
            continue;
        }
        if !candidate.stored.retained {
            continue;
        }
        let mut finding = candidate.finding.clone();
        let count = observations[&(identity, finding.source)].len() as u64;
        finding.seen_in = Some(SeenIn {
            count,
            total: relevant_total(plan, &finding, identity.1, &ownership).max(count),
        });
        out.attributions
            .insert(finding.id.clone(), task.chunk.chunk.wire.id.clone());
        out.cache_runs
            .insert(finding.id.clone(), hit.row.run_id.clone());
        let evidence_key = canonical_finding_key(&finding);
        out.equivalence.remove(&evidence_key);
        if finding.verdict == Verdict::Real
            && candidate.stored.disposition.verdict == Verdict::Real
            && finding.verifier_reason.as_deref() == Some(&candidate.stored.disposition.reason)
        {
            out.equivalence
                .entry(evidence_key)
                .or_insert_with(|| EquivalenceEligibility {
                    receipt: EligibilityReceipt::ValidatedRetainedMemo,
                    contributors: vec![Contributor {
                        identity: task.task_id.clone(),
                        custom_agent_name: task.custom_agent.map(|a| a.name.clone()),
                    }],
                    contributors_complete: true,
                });
        }
        selected.insert(identity, finding.clone());
        out.findings.push(finding);
    }
    for hit in &plan.hits {
        let Some(group) = groups.get(&(hit.key.as_str(), hit.task_id.as_str())) else {
            continue;
        };
        let candidates: BTreeMap<_, _> = hit
            .group
            .candidates
            .iter()
            .map(|candidate| (candidate.finding.id.as_str(), &candidate.finding))
            .collect();
        for record in &hit.group.documentation.candidates {
            let Some(finding) = candidates
                .get(record.canonical_finding_id.as_str())
                .and_then(|finding| {
                    selected.get(&(finding.fingerprint.as_deref()?, task_lane(group.task)))
                })
            else {
                continue;
            };
            out.documentation.push(DocumentationCandidateRecord {
                candidate_id: record.candidate_id.clone(),
                group_id: record.group_id.clone(),
                digest: documentation_candidate_digest(finding),
                receipt_digest: documentation_receipt_digest(finding),
                canonical_finding_id: finding.id.clone(),
                finding: finding.clone(),
                occurrences: record
                    .occurrences
                    .iter()
                    .map(|item| DocumentationContributor {
                        raw_id: Some(item.raw_id.clone()),
                        finding: item.finding.clone(),
                    })
                    .collect(),
                kind: DocumentationCandidateKind::RepositoryOnly,
                claims: vec![],
                complete: record.complete,
                suppression_reason: None,
                suppression_diagnostic_reason: None,
            });
        }
    }
    let keys: BTreeSet<_> = out.findings.iter().map(canonical_finding_key).collect();
    out.equivalence.retain(|key, _| keys.contains(key));
    out
}

fn task_lane<'a>(task: &PlannedReviewTask<'a>) -> Option<&'a str> {
    task.custom_agent.map(|agent| agent.identity.as_str())
}

type Ownership<'a> = BTreeMap<
    *const crate::input::chunk::ReviewChunk,
    BTreeMap<&'a str, Vec<crate::input::chunk::LineRange>>,
>;

fn relevant_total(
    plan: &LocalCachePlan<'_, '_>,
    finding: &Finding,
    lane: Option<&str>,
    ownership: &Ownership<'_>,
) -> u64 {
    let mut fallback = None;
    let total = plan
        .groups
        .iter()
        .filter(|group| {
            let task = group.task;
            if expected_source(task, finding.kind) != finding.source || task_lane(task) != lane {
                return false;
            }
            fallback.get_or_insert_with(|| crate::stages::review::source(task.config.reviewer));
            let chunk = task.chunk.as_ref();
            let ranges = &ownership[&std::ptr::from_ref(chunk)];
            ranges.get(finding.file.as_str()).is_some_and(|ranges| {
                ranges
                    .get(ranges.partition_point(|range| range.end < finding.line))
                    .is_some_and(|range| {
                        range.start <= finding.line
                            && finding.end_line.unwrap_or(finding.line) <= range.end
                    })
            })
        })
        .count() as u64;
    if total > 0 {
        return total;
    }
    let samples = &plan.profile_samples;
    match fallback.unwrap_or(finding.source) {
        FindingSource::Correctness => samples.correctness,
        FindingSource::Guidelines => samples.guidelines,
        FindingSource::Security => samples.security,
        FindingSource::Maintainability => samples.maintainability.unwrap_or(1),
        _ => 1,
    }
    .max(1)
}
