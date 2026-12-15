//! Trusted Direct runner and its API adapters.

pub mod contracts;
pub mod direct;
pub mod http;
pub mod json_fence;
pub mod registry;
pub mod routing;

// Declared here for the adapter owner; enable once their sources are present.
#[cfg(any())]
pub mod anthropic;
#[cfg(any())]
pub mod openai_compatible;
