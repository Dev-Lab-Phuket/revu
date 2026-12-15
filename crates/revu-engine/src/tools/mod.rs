//! Host-bound tool capabilities.

pub mod path;
pub mod policy;

// Declared here for the handler owner; enable once their sources are present.
#[cfg(any())]
pub mod budget;
#[cfg(any())]
pub mod edit;
#[cfg(any())]
pub mod evidence;
#[cfg(any())]
pub mod git;
#[cfg(any())]
pub mod gitnexus;
#[cfg(any())]
pub mod process;
#[cfg(any())]
pub mod read;
#[cfg(any())]
pub mod search;
