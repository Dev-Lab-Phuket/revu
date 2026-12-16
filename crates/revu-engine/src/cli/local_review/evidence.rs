use std::collections::{BTreeMap, BTreeSet};

use revu_core::{
    cost::{Prices, calculate_cost},
    runner::RunUsage,
    types::Billing,
};
use serde::Deserialize;
use serde_json::Value;

use crate::{
    cli::{
        local_cache::LocalCachePlan,
        local_runtime::{CallbackError, LocalRun},
    },
    runner::contracts::Runner,
    stages::review::PlannedReviews,
    state::StateDb,
};

use super::review_error;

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

fn median_task_cost(
    state: &StateDb,
    repo: &str,
    reviewer: &str,
    model: &str,
    prices: &Prices,
) -> rusqlite::Result<Option<f64>> {
    let mut query = state.connection().prepare(
        "SELECT item.value FROM runs,
         json_each(CASE WHEN json_valid(instance_stats_json) THEN instance_stats_json END) AS item
         WHERE runs.status = 'completed' AND runs.repo = ?1
           AND CASE WHEN item.type = 'object' THEN
             json_extract(item.value, '$.reviewer') = ?2
             AND json_extract(item.value, '$.model') = ?3
           ELSE 0 END
         ORDER BY finished_at DESC LIMIT 20",
    )?;
    let rows = query.query_map([repo, reviewer, model], |row| row.get::<_, String>(0))?;
    let mut costs = Vec::new();
    for row in rows {
        let Ok(instance) = serde_json::from_str::<Value>(&row?) else {
            continue;
        };
        if instance["usage_complete"].as_bool() != Some(true) {
            continue;
        }
        let Ok(usage) = RunUsage::deserialize(&instance["usage"]) else {
            continue;
        };
        let cost = calculate_cost(Some(model), &usage, prices);
        if cost.priced && cost.cost_usd.is_finite() {
            costs.push(cost.cost_usd);
        }
    }
    costs.sort_by(f64::total_cmp);
    Ok(costs.get(costs.len() / 2).copied())
}
