//! Review stages and their provider-backed adapters.

pub mod accounting;
pub mod custom_agent_tasks;
pub mod decision_coordinator;
pub mod decision_state;
pub mod delta;
pub mod documentation;
pub mod equivalence;
pub mod equivalence_source;
pub mod filter;
pub mod finding_equivalence;
pub mod gate;
pub mod linked;
pub mod prompts;
pub mod recall;
pub mod review;
pub mod risk;
pub mod sessions;
pub mod r#static;
pub mod verify;
pub mod walkthrough;
