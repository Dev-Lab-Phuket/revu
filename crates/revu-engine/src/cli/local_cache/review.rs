use std::collections::BTreeMap;

use revu_core::types::{CacheAccounting, Finding};

use super::{
    CacheCancelled, LocalCachePlan, PersistLocalCache, PrepareLocalCache, persist_local_cache,
    prepare_local_cache_with_evidence_policy,
};
use crate::{
    cli::local_cache_fresh::{BuildFreshCacheGroups, FreshCacheGroups, build_fresh_cache_groups},
    context::qmd::QmdInclusion,
    runner::{
        admission::AdmittedRunner, contracts::Runner, direct::DirectRunner, routing::RouteError,
    },
    stages::{
        documentation::InventoryContributor,
        review::{
            PlannedReviews, ReviewRunOptions, ReviewStageResult, ReviewStopped, run_planned_reviews,
        },
        verify::{
            VERIFY_PARALLELISM, VerifyOptions, VerifyStageResult, VerifyStopped, run_verify_stage,
        },
    },
};

#[derive(Debug, thiserror::Error)]
pub enum CachedReviewError {
    #[error(transparent)]
    Route(#[from] RouteError),
    #[error(transparent)]
    Stopped(#[from] ReviewStopped),
    #[error(transparent)]
    Verification(#[from] VerifyStopped),
}

/// Use the host's already frozen routes; no cache-specific route resolution.
pub fn prepare_cache_for_runner<'p, 'a>(
    plan: &'p PlannedReviews<'a>,
    args: &PrepareLocalCache<'_>,
    runner: &dyn Runner,
    warn: impl FnOnce(&str),
) -> Result<LocalCachePlan<'p, 'a>, CacheCancelled> {
    prepare_cache_for_runner_with_evidence_policy(plan, args, runner, false, warn)
}

/// Restricted posting runs cannot reuse a result built with private evidence.
pub(crate) fn prepare_cache_for_runner_with_evidence_policy<'p, 'a>(
    plan: &'p PlannedReviews<'a>,
    args: &PrepareLocalCache<'_>,
    runner: &dyn Runner,
    restricted_evidence: bool,
    warn: impl FnOnce(&str),
) -> Result<LocalCachePlan<'p, 'a>, CacheCancelled> {
    let signature = |model: &str, agent: &str| Ok(runner.signature(model, agent));
    prepare_local_cache_with_evidence_policy(
        plan,
        &PrepareLocalCache {
            signature_for: Some(&signature),
            ..*args
        },
        restricted_evidence,
        warn,
    )
}

/// Run the same plan and repository identity used to bind the cache hits.
/// Only fresh tasks need a session.
pub async fn run_cached_reviews(
    cache: &LocalCachePlan<'_, '_>,
    runner: &AdmittedRunner<'_, DirectRunner>,
    options: &ReviewRunOptions<'_>,
) -> Result<ReviewStageResult, CachedReviewError> {
    run_cached_reviews_with_qmd(cache, runner, options, None).await
}

pub(crate) async fn run_cached_reviews_with_qmd(
    cache: &LocalCachePlan<'_, '_>,
    runner: &AdmittedRunner<'_, DirectRunner>,
    options: &ReviewRunOptions<'_>,
    qmd_included: Option<&std::cell::RefCell<QmdInclusion>>,
) -> Result<ReviewStageResult, CachedReviewError> {
    let fresh = cache
        .planned
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none() && !cache.reused_tasks.contains(&task.task_id))
        .count();
    let parallel = options
        .max_parallel
        .unwrap_or(options.profile.max_parallel as usize)
        .max(1);
    let sessions_needed = if options.cancel.is_cancelled() {
        0
    } else {
        parallel.min(fresh)
    };
    let mut sessions = (0..sessions_needed)
        .map(|_| runner.fork())
        .collect::<Result<Vec<_>, _>>()?;
    let mut sessions: Vec<&mut dyn Runner> = sessions
        .iter_mut()
        .map(|session| session as &mut dyn Runner)
        .collect();
    let options = ReviewRunOptions {
        reused: Some(&cache.reused_tasks),
        ..*options
    };
    Ok(run_planned_reviews(
        cache.planned,
        &mut sessions,
        &options,
        Some(&cache.repo),
        qmd_included,
    )
    .await?)
}

/// Verify the fresh stage output on the same frozen and admitted routes.
/// Cached groups never enter the verifier or count as verifier attempts.
pub async fn verify_cached_reviews(
    input: &revu_core::types::ReviewInput,
    review: &ReviewStageResult,
    runner: &AdmittedRunner<'_, DirectRunner>,
    options: &VerifyOptions<'_>,
) -> Result<VerifyStageResult, CachedReviewError> {
    let batches = review
        .findings
        .len()
        .div_ceil(crate::stages::verify::VERIFY_BATCH_SIZE);
    let parallel = options
        .max_parallel
        .unwrap_or(VERIFY_PARALLELISM)
        .max(1)
        .min(batches);
    let mut sessions = (0..if options.enabled && !options.cancel.is_cancelled() {
        parallel
    } else {
        0
    })
        .map(|_| runner.fork())
        .collect::<Result<Vec<_>, _>>()?;
    let mut sessions: Vec<&mut dyn Runner> = sessions
        .iter_mut()
        .map(|session| session as &mut dyn Runner)
        .collect();
    Ok(run_verify_stage(input, &review.findings, &mut sessions, options).await?)
}

/// Build documentation inventory inputs from actual reviewer output, not the
/// displayed canonical finding or a reconstructed response.
pub fn documentation_contributors(review: &ReviewStageResult) -> Vec<InventoryContributor> {
    let observations: BTreeMap<_, _> = review
        .observations
        .iter()
        .map(|row| (row.task_id.as_str(), row.raw_findings.as_slice()))
        .collect();
    let mut rows = Vec::new();
    for canonical in &review.findings {
        let mut add = |task_id: &str, raw_id: Option<&str>, raw: Option<&Finding>| {
            rows.push(InventoryContributor {
                task_id: task_id.into(),
                raw_id: raw_id.map(str::to_owned),
                canonical_finding_id: Some(canonical.id.clone()),
                finding: raw.unwrap_or(canonical).clone(),
                canonical_finding: Some(canonical.clone()),
                ineligible: raw.is_none(),
            });
        };
        if let Some(contributors) = review
            .contributors
            .get(&canonical.id)
            .filter(|rows| !rows.is_empty())
        {
            for contributor in contributors {
                let raw = observations
                    .get(contributor.task_id.as_str())
                    .and_then(|findings| {
                        findings
                            .iter()
                            .find(|finding| finding.id == contributor.raw_id)
                    });
                add(&contributor.task_id, Some(&contributor.raw_id), raw);
            }
        } else {
            add("", None, None);
        }
    }
    rows
}

/// Complete only from observed stage evidence, including execution across admitted forks.
pub fn build_cache_for_runner(
    cache: &LocalCachePlan<'_, '_>,
    args: &BuildFreshCacheGroups<'_>,
    runner: &dyn Runner,
) -> Result<FreshCacheGroups, CacheCancelled> {
    let signature = |model: &str, agent: &str| Ok(runner.execution_signature(model, agent));
    build_fresh_cache_groups(
        cache,
        &BuildFreshCacheGroups {
            execution_signature: Some(&signature),
            ..*args
        },
    )
}

/// Check both signatures again before each independent write.
pub fn persist_cache_for_runner(
    cache: &LocalCachePlan<'_, '_>,
    args: &PersistLocalCache<'_>,
    runner: &dyn Runner,
    warn: impl FnOnce(&str),
) -> Result<CacheAccounting, CacheCancelled> {
    let configured = |model: &str, agent: &str| Ok(runner.signature(model, agent));
    let executed = |model: &str, agent: &str| Ok(runner.execution_signature(model, agent));
    persist_local_cache(
        cache,
        &PersistLocalCache {
            configured_signature: Some(&configured),
            execution_signature: Some(&executed),
            ..*args
        },
        warn,
    )
}
