//! File/Hindsight memory providers and learning-context resolution.

pub mod file;
pub mod hindsight;
pub mod learning_conflicts;
pub mod learning_context;
pub mod learning_promotion;
pub mod learning_proposal;
pub mod learnings;
pub mod provider;
pub(crate) mod retention;

pub use provider::MemoryProvider;

pub const RECALL_QUERY_CAP: usize = 8;
pub(crate) const RECALL_HIT_CAP: usize = 20;

use revu_core::types::wire_number;
use serde::{Deserialize, Serialize};

/// Hindsight is opt-in and can be disabled independently of provider selection.
pub fn hindsight_enabled(config: &revu_core::config::Config) -> bool {
    config["hindsight"]["enabled"] == true && config["memory"]["provider"] == "hindsight"
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecallHit {
    pub id: String,
    pub text: String,
    #[serde(serialize_with = "wire_number")]
    pub score: f64,
    pub tags: Vec<String>,
}
