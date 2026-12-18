//! Shared review stages. Comparison selection and publication belong to callers.

mod cancellation;
pub(crate) mod config_context;
pub(crate) mod contracts;
pub(crate) mod decisions;
pub(crate) mod documentation;
pub(crate) mod equivalence;
pub(crate) mod execute;
pub(crate) mod linked;
pub(crate) mod observed_cost;
pub(crate) mod planned_cost;
pub(crate) mod pr_snapshot;
pub(crate) mod scope;
pub(crate) mod walkthrough;
