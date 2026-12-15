//! Host-bound tool capabilities.

pub mod path;
pub mod policy;

// Declared here for the handler owner; enable once their sources are present.
#[rustfmt::skip]
#[cfg(any())]
pub mod budget;
#[rustfmt::skip]
#[cfg(any())]
pub mod edit;
#[rustfmt::skip]
#[cfg(any())]
pub mod evidence;
#[rustfmt::skip]
#[cfg(any())]
pub mod git;
#[rustfmt::skip]
#[cfg(any())]
pub mod gitnexus;
#[rustfmt::skip]
#[cfg(any())]
pub mod process;
#[rustfmt::skip]
#[cfg(any())]
pub mod read;
#[rustfmt::skip]
#[cfg(any())]
pub mod search;
