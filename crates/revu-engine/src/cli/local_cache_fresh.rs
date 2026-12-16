//! Build write proposals from completed reviewer and verifier stage evidence.

use std::collections::{BTreeMap, BTreeSet};

use revu_core::{
    runner::RunUsage,
    types::{Finding, Verdict},
};
use tokio_util::sync::CancellationToken;

use super::local_cache::{
    CacheCancelled, LocalCacheGroup, LocalCachePlan, SignatureFor, cache_signature, check_cancel,
    expected_source, valid_cached_documentation, valid_fingerprint,
};
use crate::input::chunk_cache::{
    CachedCandidate, CachedDisposition, CachedDocumentation, CachedDocumentationCandidate,
    CachedFinding, CachedGroup, CachedOccurrence, DispositionSource, VERSION, anchor_finding,
};
use crate::output::documentation::{DocumentationCandidateKind, inventory_group_id};
use crate::stages::{
    documentation::documentation_policy_digest,
    review::ReviewStageResult,
    verify::{
        VerifyDisposition, VerifyKind, VerifySource, VerifyStageResult, VerifyVerdict,
        assess_verdict,
    },
};
use crate::state::db::{
    chunk_cache::{ChunkResult, valid_timestamp},
    valid_provider_id,
};

pub struct BuildFreshCacheGroups<'a> {
    pub repo: &'a str,
    pub run_id: &'a str,
    pub created_at: &'a str,
    pub review: &'a ReviewStageResult,
    pub verify: &'a VerifyStageResult,
    pub execution_signature: Option<&'a SignatureFor<'a>>,
    pub cancel: &'a CancellationToken,
}

#[derive(Default)]
pub struct FreshCacheGroups {
    pub proposals: Vec<ChunkResult>,
    pub rejections: BTreeMap<String, String>,
}

pub fn build_fresh_cache_groups(
    plan: &LocalCachePlan<'_, '_>,
    args: &BuildFreshCacheGroups<'_>,
) -> Result<FreshCacheGroups, CacheCancelled> {
    check_cancel(args.cancel)?;
    let mut out = FreshCacheGroups::default();
    if !plan.active {
        return Ok(out);
    }
    for group in &plan.groups {
        if plan.reused_tasks.contains(&group.task.task_id) {
            continue;
        }
        check_cancel(args.cancel)?;
        let result = build_group(group, args);
        check_cancel(args.cancel)?;
        match result {
            Ok(proposal) => out.proposals.push(proposal),
            Err(reason) => {
                out.rejections.insert(group.group_id.clone(), reason);
            }
        }
    }
    Ok(out)
}

fn build_group(
    group: &LocalCacheGroup<'_, '_>,
    args: &BuildFreshCacheGroups<'_>,
) -> Result<ChunkResult, String> {
    if !valid_provider_id(args.run_id) {
        return Err("run_id invalid".into());
    }
    if !valid_timestamp(args.created_at) {
        return Err("created_at invalid".into());
    }
    let task = group.task;
    if let Some(execution) = args.execution_signature {
        let result = cache_signature(execution, task.config.model, &group.verifier_model)
            .map_err(|_| "backend failure")?;
        if result.as_deref() != Some(&group.engine_digest) {
            return Err("backend signature invalid".into());
        }
    }
    let mut observations = args
        .review
        .observations
        .iter()
        .filter(|o| o.task_id == task.task_id);
    let observation = observations.next().ok_or("sample completeness")?;
    if observations.next().is_some()
        || !observation.attempted
        || !observation.successful
        || observation.skip_reason.is_some()
        || observation.reviewer != task.config.reviewer
        || observation.model != task.config.model
        || observation.effort != task.config.effort
        || observation.chunk != task.chunk_index
        || observation.sample != task.sample_index
    {
        return Err("sample completeness".into());
    }
    const MAPPING: &str = "raw/canonical/assessed mapping";
    let observed: BTreeMap<_, _> = observation
        .raw_findings
        .iter()
        .map(|f| (f.id.as_str(), f))
        .collect();
    if observed.len() != observation.raw_findings.len() {
        return Err(MAPPING.into());
    }
    if !observed.is_empty() && args.review.contributors.is_empty() {
        return Err("attribution unavailable".into());
    }
    if !observed.is_empty() && args.verify.dispositions.is_empty() {
        return Err("dispositions unavailable".into());
    }
    let mut records = BTreeMap::new();
    for record in &args.verify.documentation.candidates {
        for item in &record.occurrences {
            let Some(raw_finding) = observed.get(item.finding.id.as_str()) else {
                continue;
            };
            if *raw_finding != &item.finding {
                return Err("documentation coverage: raw-content".into());
            }
            if item.finding.source != expected_source(task, item.finding.kind) {
                return Err("source mismatch".into());
            }
            if item.raw_id.as_deref() != Some(item.finding.id.as_str()) {
                return Err("documentation coverage: raw-id".into());
            }
            if record.kind != DocumentationCandidateKind::RepositoryOnly {
                return Err("documentation coverage: candidate-kind".into());
            }
            if !record.complete || !record.claims.is_empty() {
                return Err("documentation coverage: incomplete-coverage".into());
            }
            if record.group_id != inventory_group_id(&item.finding) {
                return Err("documentation coverage: raw-group".into());
            }
            if records.insert(item.finding.id.as_str(), record).is_some() {
                return Err("documentation coverage: duplicate-occurrence".into());
            }
        }
    }
    let mut claimed = BTreeSet::new();
    let mut fingerprints = BTreeSet::new();
    let mut candidates = Vec::new();
    let mut docs_candidates = Vec::new();
    let canonical: BTreeMap<_, _> = args.review.findings.iter().map(|f| (&f.id, f)).collect();
    for (id, contributors) in &args.review.contributors {
        let mut local = contributors.iter().filter(|c| c.task_id == task.task_id);
        let Some(contributor) = local.next() else {
            continue;
        };
        let canonical = canonical.get(id).copied().ok_or(MAPPING)?;
        if contributors.iter().any(|c| c.task_id != task.task_id)
            || canonical.source != expected_source(task, canonical.kind)
        {
            return Err("source mismatch".into());
        }
        let raw_id = contributor.raw_id.as_str();
        if local.next().is_some()
            || contributor.reviewer != task.config.reviewer
            || contributor.chunk != task.chunk_index
            || contributor.sample != task.sample_index
            || !observed.contains_key(raw_id)
            || !claimed.insert(raw_id)
        {
            return Err(MAPPING.into());
        }
        let disposition = args.verify.dispositions.get(id).ok_or(MAPPING)?;
        if !valid_disposition(disposition) && !terminal_drop(disposition) {
            return Err(MAPPING.into());
        }
        let canonical_anchor = anchor_finding(canonical, &task.chunk).map_err(|e| e.to_string())?;
        let record = records
            .get(raw_id)
            .ok_or("documentation coverage: incomplete-coverage")?;
        let raw = observed[raw_id];
        let raw_anchor = anchor_finding(raw, &task.chunk).map_err(|e| e.to_string())?;
        if canonical_anchor.file != raw_anchor.file || span(canonical) != span(raw) {
            return Err("range:sample-mismatch".into());
        }
        let mut assessed_findings = args.verify.findings.iter().filter(|f| f.id == *id);
        let assessed = assessed_findings.next();
        if assessed_findings.next().is_some() {
            return Err(MAPPING.into());
        }
        if terminal_drop(disposition) && assessed.is_some() {
            return Err(MAPPING.into());
        }
        if !valid_disposition(disposition) {
            continue;
        }
        let fingerprint = canonical
            .fingerprint
            .as_deref()
            .filter(|fp| valid_fingerprint(fp))
            .ok_or("fingerprint")?;
        if !fingerprints.insert(fingerprint) {
            return Err("fingerprint".into());
        }
        let verdict = disposition.verdict.expect("validated disposition");
        let reason = disposition.reason.clone().expect("validated disposition");
        let mut finding = assess_verdict(
            raw,
            &VerifyVerdict {
                id: id.clone(),
                verdict,
                reason: reason.clone(),
                line: disposition.line.expect("validated disposition"),
                reason_source: None,
                evidence_claims: None,
                documentation: None,
            },
        )
        .ok_or(MAPPING)?;
        finding.fingerprint = Some(fingerprint.into());
        let retained = verdict != Verdict::False;
        if retained != assessed.is_some() {
            return Err(MAPPING.into());
        }
        if let Some(assessed) = assessed {
            if assessed.source != expected_source(task, assessed.kind) {
                return Err("source mismatch".into());
            }
            if assessed.file != finding.file
                || assessed.line != finding.line
                || assessed.end_line != finding.end_line
                || assessed.verdict != verdict
                || assessed.verifier_reason.as_deref() != Some(&reason)
            {
                return Err(MAPPING.into());
            }
        }
        let anchor = anchor_finding(&finding, &task.chunk).map_err(|e| e.to_string())?;
        if anchor.file != canonical_anchor.file {
            return Err("range:sample-mismatch".into());
        }
        if !valid_cached_documentation(&finding, task) || !valid_cached_documentation(raw, task) {
            return Err("documentation binding".into());
        }
        if record.canonical_finding_id != *id {
            return Err(MAPPING.into());
        }
        docs_candidates.push(CachedDocumentationCandidate {
            candidate_id: record.candidate_id.clone(),
            group_id: record.group_id.clone(),
            digest: record.digest.clone(),
            receipt_digest: record.receipt_digest.clone(),
            canonical_finding_id: id.clone(),
            kind: "repository_only".into(),
            complete: record.complete,
            occurrences: vec![CachedOccurrence {
                task_id: contributor.task_id.clone(),
                raw_id: raw_id.into(),
                finding: raw.clone(),
                canonical_finding_id: Some(id.clone()),
                canonical_finding: Some(canonical.clone()),
            }],
        });
        candidates.push(CachedCandidate {
            canonical_finding_id: id.clone(),
            finding: CachedFinding::from_finding(&finding).ok_or(MAPPING)?,
            anchor,
            samples: vec![0],
            retained,
            contributors: vec![raw_id.into()],
            disposition: CachedDisposition {
                source: if disposition.source == VerifySource::Runner {
                    DispositionSource::Runner
                } else {
                    DispositionSource::Memo
                },
                verdict,
                reason,
            },
        });
    }
    if claimed.len() != observed.len() {
        return Err(MAPPING.into());
    }
    if candidates.len() != observed.len() {
        return Err("documentation coverage: persisted-contributor".into());
    }
    let usage = group_usage(group, args.review).ok_or("usage")?;
    let digest = documentation_policy_digest();
    let group_data = CachedGroup {
        version: VERSION,
        sample_count: 1,
        candidates,
        documentation_binding: group.documentation_binding.clone(),
        documentation: CachedDocumentation {
            policy_digest: digest.clone(),
            inventory_prompt_digest: digest,
            task_ids: vec![task.task_id.clone()],
            zero_candidates: observed.is_empty(),
            candidates: docs_candidates,
        },
    };
    if !group_data.corresponds(std::slice::from_ref(&task.task_id)) {
        return Err(MAPPING.into());
    }
    Ok(ChunkResult {
        chunk_key: group.key.clone(),
        repo: args.repo.into(),
        run_id: args.run_id.into(),
        created_at: args.created_at.into(),
        group: group_data,
        usage,
        key_components: Some(group.key_components.clone()),
    })
}

fn group_usage(group: &LocalCacheGroup<'_, '_>, review: &ReviewStageResult) -> Option<RunUsage> {
    let task = group.task;
    let mut instances = review
        .reviewer_instances
        .iter()
        .filter(|instance| instance.task_id.as_deref() == Some(&task.task_id));
    let instance = instances.next()?;
    if instances.next().is_some()
        || instance.usage_complete != Some(true)
        || instance.timed_out == Some(true)
        || instance.reviewer != task.config.reviewer
        || instance.chunk != task.chunk_index as u64
        || instance.sample != task.sample_index as u64
        || instance.model.as_deref() != Some(task.config.model)
        || instance.variant != task.config.effort
    {
        return None;
    }
    let usage = instance.usage.as_ref()?;
    [
        usage.input,
        usage.cache_read,
        usage.cache_write,
        usage.output,
        usage.reasoning,
        usage.turns,
    ]
    .into_iter()
    .all(|n| n < (1 << 53))
    .then(|| RunUsage {
        first_turn_cache_read: None,
        ..usage.clone()
    })
}

fn span(f: &Finding) -> Option<u64> {
    f.end_line.unwrap_or(f.line).checked_sub(f.line)
}

fn valid_disposition(d: &VerifyDisposition) -> bool {
    matches!(d.source, VerifySource::Memo | VerifySource::Runner)
        && d.successful
        && d.cache_eligible
        && matches!(
            d.verdict,
            Some(Verdict::Real | Verdict::False | Verdict::Unsure)
        )
        && d.reason.as_ref().is_some_and(|reason| !reason.is_empty())
        && d.line.is_some_and(|line| (1..(1 << 53)).contains(&line))
}

pub(crate) fn terminal_drop(d: &VerifyDisposition) -> bool {
    d.source == VerifySource::Runner
        && d.successful
        && if d.cache_eligible {
            d.verdict == Some(Verdict::False)
        } else {
            d.kind == VerifyKind::Invalid
                && matches!(
                    d.reason.as_deref(),
                    Some(
                        "invalid verifier location: missing file"
                            | "invalid verifier location: line beyond EOF"
                            | "invalid verifier location: end_line beyond EOF"
                    )
                )
        }
}
