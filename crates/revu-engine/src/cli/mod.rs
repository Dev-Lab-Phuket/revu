//! Non-presentation command preparation.

pub mod local_cache;
pub mod local_cache_fresh;
pub mod local_learnings;
pub mod local_repo;
pub mod local_review;
pub mod local_runtime;
pub mod plan_cap;
pub mod poll;
pub mod pr;
pub(crate) mod review_history;
pub mod run_completion;
pub mod static_resync;

fn strings(value: &serde_json::Value) -> Vec<String> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .map(str::to_owned)
        .collect()
}
