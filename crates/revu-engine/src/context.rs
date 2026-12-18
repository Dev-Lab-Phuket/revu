//! Context provider boundary.

pub mod git;
pub mod gitnexus;
pub mod linked;
pub mod mcp;
mod process;
pub mod provider;
pub mod qmd;
pub mod snapshot;

pub use git::GitContextProvider;
pub(crate) use provider::unavailable;
pub use provider::{
    Availability, ContextProvider, LEAN_CTX_HINTS, PROVIDER_READ_CAP_BYTES, bound_provider_text,
};
