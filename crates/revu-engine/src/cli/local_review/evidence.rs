use std::collections::{BTreeMap, BTreeSet};

use revu_core::{cost::Prices, types::Billing};

use crate::{
    cli::{
        local_cache::{LocalCachePlan, PrepareLocalCache, prepare_cache_for_runner},
        local_runtime::{CallbackError, LocalRun},
        review_history::median_task_cost,
    },
    runner::contracts::Runner,
    stages::review::PlannedReviews,
};

use super::review_error;

pub(super) fn prepare_cache<'p, 'a>(
    run: &LocalRun<'_>,
    planned: &'p PlannedReviews<'a>,
    args: &PrepareLocalCache<'_>,
    runner: &dyn Runner,
    warn: &dyn Fn(&str),
) -> Result<LocalCachePlan<'p, 'a>, CallbackError> {
    let state = run.state();
    prepare_cache_for_runner(
        planned,
        &PrepareLocalCache {
            state: state
                .as_deref()
                .map(|db| db as &dyn crate::state::db::chunk_cache::CacheState),
            ..*args
        },
        runner,
        warn,
    )
    .map_err(|_| CallbackError::Cancelled)
}

pub(super) fn rejected_fingerprints(
    run: &LocalRun<'_>,
) -> Result<Option<BTreeSet<String>>, CallbackError> {
    let Some(state) = run.state() else {
        return Ok(None);
    };
    let mut query = state
        .connection()
        .prepare("SELECT fingerprint FROM findings WHERE repo = ? AND outcome = 'rejected'")
        .map_err(review_error)?;
    let rows = query
        .query_map([run.repo], |row| row.get(0))
        .map_err(review_error)?;
    Ok(Some(rows.collect::<Result<_, _>>().map_err(review_error)?))
}

pub(super) fn estimate_gate_cost(
    run: &LocalRun<'_>,
    runner: &dyn Runner,
    prices: &Prices,
    model: &str,
    runs: usize,
) -> f64 {
    if runs == 0 || runner.billing_for_model(model) == Some(Billing::Subscription) {
        return 0.0;
    }
    run.state()
        .and_then(|state| {
            median_task_cost(&state, run.repo, "gate", model, prices)
                .ok()
                .flatten()
        })
        .unwrap_or_default()
        * runs as f64
}

pub(super) fn estimate_cost(
    run: &LocalRun<'_>,
    planned: &PlannedReviews<'_>,
    cache: &LocalCachePlan<'_, '_>,
    runner: &dyn Runner,
    prices: &Prices,
    verifier: (&str, usize),
    warn: &dyn Fn(&str),
) -> Option<f64> {
    let (verifier_model, verifier_runs) = verifier;
    let state = run.state()?;
    let median = |reviewer: &str, model: &str| match median_task_cost(
        &state, run.repo, reviewer, model, prices,
    ) {
        Ok(cost) => cost,
        Err(_) => {
            warn("Cost estimate unavailable: could not read task history");
            None
        }
    };
    let mut fresh = BTreeMap::new();
    for task in &planned.tasks {
        let model = task.config.model;
        if task.skip_reason.is_some()
            || cache.reused_tasks.contains(&task.task_id)
            || runner.billing_for_model(model) == Some(Billing::Subscription)
        {
            continue;
        }
        *fresh.entry((task.config.reviewer, model)).or_insert(0) += 1;
    }
    let mut total = 0.0;
    for ((reviewer, model), count) in fresh {
        let role = serde_json::to_value(reviewer).ok()?;
        total += median(role.as_str()?, model)? * f64::from(count);
    }
    if verifier_runs != 0 && runner.billing_for_model(verifier_model) != Some(Billing::Subscription)
    {
        total += median("verifier", verifier_model).unwrap_or_default() * verifier_runs as f64;
    }
    Some(total)
}
