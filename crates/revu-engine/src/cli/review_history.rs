//! Historical estimates for metered review tasks.

use revu_core::{
    cost::{Prices, calculate_cost},
    runner::RunUsage,
    types::Billing,
};
use serde::Deserialize;

use crate::state::StateDb;

pub(crate) fn median_task_cost(
    state: &StateDb,
    repo: &str,
    reviewer: &str,
    model: &str,
    prices: &Prices,
) -> rusqlite::Result<Option<f64>> {
    #[derive(Deserialize)]
    struct Sample {
        usage: RunUsage,
        usage_complete: bool,
        billing: Option<Billing>,
    }

    // Bound JSON expansion even when no recent run used the requested model.
    let mut query = state.connection().prepare_cached(
        "WITH recent AS MATERIALIZED (
            SELECT instance_stats_json, finished_at FROM runs INDEXED BY runs_started_at_idx
            WHERE repo = ?1 AND status = 'completed'
            ORDER BY started_at DESC LIMIT 100
         )
         SELECT item.value FROM recent,
         json_each(CASE WHEN json_valid(instance_stats_json) THEN instance_stats_json END) AS item
         WHERE CASE WHEN item.type = 'object' THEN
           json_extract(item.value, '$.reviewer') = ?2 AND json_extract(item.value, '$.model') = ?3
         ELSE 0 END
         ORDER BY finished_at DESC LIMIT 20",
    )?;
    let rows = query.query_map([repo, reviewer, model], |row| row.get::<_, String>(0))?;
    let mut costs = Vec::new();
    for row in rows {
        let Ok(sample) = serde_json::from_str::<Sample>(&row?) else {
            continue;
        };
        if !sample.usage_complete || sample.billing == Some(Billing::Subscription) {
            continue;
        }
        let cost = calculate_cost(Some(model), &sample.usage, prices);
        if cost.priced && cost.cost_usd.is_finite() {
            costs.push(cost.cost_usd);
        }
    }
    costs.sort_by(f64::total_cmp);
    Ok(costs.get(costs.len() / 2).copied())
}
