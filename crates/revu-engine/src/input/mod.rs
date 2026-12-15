//! Repository input preparation.

pub mod git;
pub mod reviewed_source;
pub mod worktree;

// Feature owners enable these declarations when their leaves land.
#[cfg(any())]
pub mod chunk;
#[cfg(any())]
pub mod docs_contract;
#[cfg(any())]
pub mod docs_contract_markdown;
#[cfg(any())]
pub mod docs_drift;
#[cfg(any())]
pub mod pr;
#[cfg(any())]
pub mod producer_consumer;
#[cfg(any())]
pub mod scan;
#[cfg(any())]
pub mod selection;
