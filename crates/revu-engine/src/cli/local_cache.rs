//! Local review cache planning. An inactive plan never suppresses reviewer tasks.

mod identity;
mod merge;
mod persist;
mod review;

pub use review::{
    CachedReviewError, build_cache_for_runner, documentation_contributors,
    persist_cache_for_runner, prepare_cache_for_runner, run_cached_reviews, verify_cached_reviews,
};

pub use merge::{MergedFindings, merge_findings};
pub use persist::{PersistLocalCache, persist_local_cache};
pub(crate) use review::{
    prepare_cache_for_runner_with_evidence_policy, run_cached_reviews_with_qmd,
};

use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use revu_core::types::{
    CacheAccounting, CacheFailure, CacheFailureCause, CacheFailurePhase, CacheStatus, CacheSummary,
    EffectiveProfile, Finding, FindingKind, FindingSource, ReviewInput, Reviewer,
};
use tokio_util::sync::CancellationToken;

use crate::input::{
    chunk::{ChunkWork, RulesByFile},
    chunk_cache::{
        ChunkCacheKeyComponents, DocumentationCacheBinding, RebasedGroup, rebase_cached_group,
        valid_digest,
    },
    git::is_git_object_id,
    pack::InputPackContext,
};
use crate::runner::registry::framed_digest;
use crate::stages::{
    documentation::documentation_policy_digest,
    review::{PlannedReviewTask, PlannedReviews, ReviewConfig},
};
use crate::state::db::{
    chunk_cache::{CacheState, ChunkCacheError, ChunkResult},
    valid_provider_id,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("cache operation cancelled")]
pub struct CacheCancelled;

pub type SignatureFor<'a> = dyn Fn(&str, &str) -> Result<Option<String>, ChunkCacheError> + 'a;

pub(crate) fn cache_signature(
    signature: &SignatureFor<'_>,
    reviewer: &str,
    verifier: &str,
) -> Result<Option<String>, ChunkCacheError> {
    let reviewer = signature(reviewer, "reviewer")?;
    let verifier = signature(verifier, "verifier")?;
    Ok(reviewer
        .filter(|s| valid_digest(s))
        .zip(verifier.filter(|s| valid_digest(s)))
        .map(|(r, v)| {
            framed_digest(
                "backend-pair",
                [b"direct", r.as_bytes(), b"direct", v.as_bytes()],
            )
        }))
}

pub struct PrepareLocalCache<'a> {
    pub input: &'a ReviewInput,
    pub repo: &'a str,
    pub reviewers: &'a [ReviewConfig<'a>],
    pub rules: &'a RulesByFile,
    pub context: InputPackContext<'a>,
    pub profile: &'a EffectiveProfile,
    pub verifier_model: &'a str,
    pub verifier_effort: Option<&'a str>,
    pub graph_context_identity: Option<&'a str>,
    pub state: Option<&'a dyn CacheState>,
    pub no_cache: bool,
    pub fresh: bool,
    pub signature_for: Option<&'a SignatureFor<'a>>,
    pub now: DateTime<Utc>,
    pub cancel: &'a CancellationToken,
}

pub struct LocalCacheGroup<'p, 'a> {
    pub key: String,
    pub task: &'p PlannedReviewTask<'a>,
    pub engine_digest: String,
    pub verifier_model: String,
    pub key_components: ChunkCacheKeyComponents,
    pub documentation_binding: Option<DocumentationCacheBinding>,
}

#[derive(Debug)]
pub struct CacheHit {
    pub key: String,
    pub task_id: String,
    pub row: ChunkResult,
    pub group: RebasedGroup,
}

pub struct LocalCachePlan<'p, 'a> {
    planned: &'p PlannedReviews<'a>,
    repo: String,
    pub active: bool,
    pub groups: Vec<LocalCacheGroup<'p, 'a>>,
    pub hits: Vec<CacheHit>,
    pub reused_tasks: BTreeSet<String>,
    pub accounting: CacheAccounting,
    profile_samples: revu_core::types::ReviewerSamples,
}

struct PreparationFailure(CacheFailurePhase, Option<CacheFailureCause>, &'static str);

impl PreparationFailure {
    fn backend(phase: CacheFailurePhase, cause: CacheFailureCause) -> Self {
        Self(phase, Some(cause), "backend failure")
    }
    fn unavailable(reason: &'static str) -> Self {
        Self(CacheFailurePhase::Signature, None, reason)
    }
}

pub fn prepare_local_cache<'p, 'a>(
    plan: &'p PlannedReviews<'a>,
    args: &PrepareLocalCache<'_>,
    warn: impl FnOnce(&str),
) -> Result<LocalCachePlan<'p, 'a>, CacheCancelled> {
    prepare_local_cache_with_evidence_policy(plan, args, false, warn)
}

fn prepare_local_cache_with_evidence_policy<'p, 'a>(
    plan: &'p PlannedReviews<'a>,
    args: &PrepareLocalCache<'_>,
    restricted_evidence: bool,
    warn: impl FnOnce(&str),
) -> Result<LocalCachePlan<'p, 'a>, CacheCancelled> {
    check_cancel(args.cancel)?;
    let runnable: Vec<_> = plan
        .tasks
        .iter()
        .filter(|t| t.skip_reason.is_none())
        .collect();
    let ordinary: Vec<_> = runnable
        .iter()
        .copied()
        .filter(|t| matches!(t.chunk.work, ChunkWork::Ordinary { .. }) && t.docs_contract.is_none())
        .collect();
    let inactive = |reason: &str, failure| LocalCachePlan {
        planned: plan,
        repo: args.repo.to_owned(),
        profile_samples: args.profile.samples.clone(),
        active: false,
        groups: vec![],
        hits: vec![],
        reused_tasks: BTreeSet::new(),
        accounting: CacheAccounting {
            tasks_total: runnable.len() as u64,
            tasks_reused: 0,
            cache: CacheSummary {
                failure,
                ..summary(
                    CacheStatus::Off,
                    Some(reason),
                    chunk_count(ordinary.iter().copied()),
                )
            },
        },
    };
    let disabled = if args.no_cache {
        Some("--no-cache")
    } else if !args.profile.verify {
        Some("verifier disabled")
    } else if args.state.is_none() {
        Some("state unavailable")
    } else {
        None
    };
    if let Some(reason) = disabled {
        return Ok(inactive(reason, None));
    }
    let eligible: Vec<_> = ordinary
        .iter()
        .copied()
        .filter(|t| !t.chunk.input.hunks.is_empty())
        .collect();
    if eligible.is_empty() {
        return Ok(inactive("no cacheable reviewer tasks", None));
    }
    let state = args.state.expect("checked above");
    let prepared = prepare_active(
        plan,
        &eligible,
        args,
        state,
        runnable.len() as u64,
        restricted_evidence,
    );
    check_cancel(args.cancel)?;
    match prepared {
        Ok(plan) => Ok(plan),
        Err(PreparationFailure(phase, cause, reason)) => {
            warn(&format!("local cache: off ({reason})"));
            Ok(inactive(
                reason,
                cause.map(|cause| CacheFailure { phase, cause }),
            ))
        }
    }
}

fn prepare_active<'p, 'a>(
    planned: &'p PlannedReviews<'a>,
    tasks: &[&'p PlannedReviewTask<'a>],
    args: &PrepareLocalCache<'_>,
    state: &dyn CacheState,
    runnable_count: u64,
    restricted_evidence: bool,
) -> Result<LocalCachePlan<'p, 'a>, PreparationFailure> {
    let signature = args
        .signature_for
        .ok_or_else(|| PreparationFailure::unavailable("direct signature unavailable"))?;
    let mut plan = LocalCachePlan {
        planned,
        repo: args.repo.to_owned(),
        profile_samples: args.profile.samples.clone(),
        active: true,
        groups: Vec::new(),
        hits: Vec::new(),
        reused_tasks: BTreeSet::new(),
        accounting: CacheAccounting {
            tasks_reused: 0,
            tasks_total: runnable_count,
            cache: summary(
                CacheStatus::Active,
                None,
                chunk_count(tasks.iter().copied()),
            ),
        },
    };
    for &task in tasks {
        if args.cancel.is_cancelled() {
            return Ok(plan);
        }
        let engine = cache_signature(signature, task.config.model, args.verifier_model)
            .map_err(|e| PreparationFailure::backend(CacheFailurePhase::Signature, e.cause()))?
            .ok_or_else(|| PreparationFailure::unavailable("backend signature unavailable"))?;
        plan.groups.push(identity::planned_group(
            task,
            args,
            engine,
            restricted_evidence,
        )?);
    }
    if args.fresh {
        return Ok(plan);
    }
    let mut misses = Vec::new();
    for (index, group) in plan.groups.iter().enumerate() {
        if args.cancel.is_cancelled() {
            return Ok(plan);
        }
        let row = state
            .get_chunk_result(args.repo, &group.key, args.now)
            .map_err(|e| PreparationFailure::backend(CacheFailurePhase::Lookup, e.cause()))?;
        if args.cancel.is_cancelled() {
            return Ok(plan);
        }
        let Some(row) = row else {
            misses.push((index, false));
            continue;
        };
        let Some(rebased) = bind_hit(&row, group, args.repo) else {
            misses.push((index, true));
            continue;
        };
        plan.reused_tasks.insert(group.task.task_id.clone());
        plan.hits.push(CacheHit {
            key: group.key.clone(),
            task_id: group.task.task_id.clone(),
            row,
            group: rebased,
        });
    }
    if !misses.is_empty() {
        let diagnostics = match state.latest_key_components_by_bucket(args.repo, args.now) {
            Ok(baselines) => misses
                .into_iter()
                .flat_map(|(index, unusable)| {
                    let components = &plan.groups[index].key_components;
                    if unusable {
                        vec!["row unusable".into()]
                    } else {
                        baselines
                            .get(&components.bucket())
                            .filter(|base| base.bucket() == components.bucket())
                            .map_or_else(
                                || vec!["no prior row".into()],
                                |base| identity::component_changes(base, components),
                            )
                    }
                })
                .collect(),
            Err(_) => vec!["diagnostics unavailable".into(); misses.len()],
        };
        plan.accounting.cache.miss_components = Some(count(diagnostics));
    } else {
        plan.accounting.cache.miss_components = Some(BTreeMap::new());
    }
    let missed_chunks: BTreeSet<_> = plan
        .groups
        .iter()
        .filter(|g| !plan.reused_tasks.contains(&g.task.task_id))
        .map(|g| &g.task.chunk.chunk.wire.id)
        .collect();
    plan.accounting.cache.reused = plan.accounting.cache.total - missed_chunks.len() as u64;
    plan.accounting.tasks_reused = plan.reused_tasks.len() as u64;
    if plan.hits.is_empty() {
        plan.accounting.cache.reason = Some("no prior results for this profile/model".into());
    }
    Ok(plan)
}

fn bind_hit(
    row: &ChunkResult,
    group: &LocalCacheGroup<'_, '_>,
    repo: &str,
) -> Option<RebasedGroup> {
    let digest = documentation_policy_digest();
    if row.chunk_key != group.key
        || row.repo != repo
        || !valid_provider_id(&row.run_id)
        || row
            .key_components
            .as_ref()
            .is_some_and(|components| components.bucket() != group.key_components.bucket())
        || row.group.documentation.policy_digest != digest
        || row.group.documentation.inventory_prompt_digest != digest
        || row.group.documentation_binding != group.documentation_binding
        || row.group.documentation.task_ids.as_slice() != std::slice::from_ref(&group.task.task_id)
    {
        return None;
    }
    if row.group.documentation.candidates.iter().any(|record| {
        record
            .occurrences
            .iter()
            .any(|occurrence| !valid_documentation_citation(&occurrence.finding, group.task))
    }) {
        return None;
    }
    let rebased = rebase_cached_group(&row.group, &group.task.chunk)?;
    let mut fingerprints = BTreeSet::new();
    for candidate in &rebased.candidates {
        let f = &candidate.finding;
        if f.source != expected_source(group.task, f.kind)
            || f.custom_agent_name.as_deref()
                != group.task.custom_agent.map(|agent| agent.name.as_str())
            || !valid_cached_documentation(f, group.task)
            || !f
                .fingerprint
                .as_ref()
                .is_some_and(|fp| valid_fingerprint(fp) && fingerprints.insert(fp))
        {
            return None;
        }
    }
    Some(rebased)
}

pub(crate) fn valid_cached_documentation(finding: &Finding, task: &PlannedReviewTask<'_>) -> bool {
    if !finding
        .rule_id
        .as_deref()
        .is_some_and(|id| id.starts_with("docs:"))
    {
        return true;
    }
    let Some(docs) = task.documentation else {
        return false;
    };
    if finding.source != FindingSource::Guidelines
        || finding.kind != FindingKind::Bug
        || finding.suggestion.is_some()
        || finding.suggestion_base.is_some()
        || !docs
            .owned_added_by_file
            .get(&finding.file)
            .is_some_and(|ranges| {
                crate::stages::review::merge_ranges(ranges.clone())
                    .iter()
                    .any(|r| {
                        r.contains(finding.line)
                            && r.contains(finding.end_line.unwrap_or(finding.line))
                    })
            })
    {
        return false;
    }
    valid_documentation_citation(finding, task)
}

fn valid_documentation_citation(finding: &Finding, task: &PlannedReviewTask<'_>) -> bool {
    let Some(rule) = finding
        .rule_id
        .as_deref()
        .filter(|id| id.starts_with("docs:"))
    else {
        return true;
    };
    let Some(claim) = task
        .documentation
        .and_then(|docs| docs.projection.claims.iter().find(|c| c.id == rule))
    else {
        return false;
    };
    let Some((header, rest)) = finding
        .body
        .strip_prefix("Documentation claim:\n")
        .and_then(|s| s.split_once('\n'))
    else {
        return false;
    };
    let Some(fence) = header
        .strip_suffix("json")
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b == b'`'))
    else {
        return false;
    };
    let Some((json, body)) = rest.split_once(&format!("\n{fence}\n\n")) else {
        return false;
    };
    let Ok(data) = serde_json::from_str::<serde_json::Value>(json) else {
        return false;
    };
    let Some(quote) = data["quote"]
        .as_str()
        .filter(|q| !q.is_empty() && claim.text.contains(q))
    else {
        return false;
    };
    let canonical = serde_json::json!({ "path": claim.path, "start": claim.start, "end": claim.end, "quote": quote }).to_string();
    !body.is_empty() && json == canonical && fence == crate::input::pack::fence_for(&canonical)
}

pub(crate) fn expected_source(task: &PlannedReviewTask<'_>, kind: FindingKind) -> FindingSource {
    match task.config.reviewer {
        Reviewer::Correctness if task.security_lens && kind == FindingKind::Security => {
            FindingSource::Security
        }
        reviewer => crate::stages::review::source(reviewer),
    }
}

pub(crate) fn valid_fingerprint(value: &str) -> bool {
    value.len() == 40 && is_git_object_id(value)
}

pub(crate) fn check_cancel(cancel: &CancellationToken) -> Result<(), CacheCancelled> {
    if cancel.is_cancelled() {
        Err(CacheCancelled)
    } else {
        Ok(())
    }
}

fn count(values: impl IntoIterator<Item = String>) -> BTreeMap<String, u64> {
    let mut counts = BTreeMap::new();
    for value in values {
        *counts.entry(value).or_default() += 1;
    }
    counts
}

pub(super) fn chunk_count<'p, 'a: 'p>(
    tasks: impl Iterator<Item = &'p PlannedReviewTask<'a>>,
) -> u64 {
    tasks
        .map(|t| &t.chunk.chunk.wire.id)
        .collect::<BTreeSet<_>>()
        .len() as u64
}

pub(super) fn summary(status: CacheStatus, reason: Option<&str>, total: u64) -> CacheSummary {
    CacheSummary {
        status,
        reason: reason.map(str::to_owned),
        reused: 0,
        total,
        miss_components: None,
        rejections: None,
        written: None,
        rejected: None,
        failure: None,
    }
}
