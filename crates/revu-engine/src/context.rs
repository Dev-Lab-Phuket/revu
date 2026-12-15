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

use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

use crate::input::pr_provider::ProviderError;

/// The runner supplies only the trusted, checkout-scoped GitNexus client.
/// The implementation must enforce the runner's tool policy and read bounds.
pub trait GitNexusToolBridge: Send + Sync {
    fn call<'a>(
        &'a self,
        tool: &'a str,
        arguments: Value,
    ) -> Pin<Box<dyn Future<Output = Result<Value, ProviderError>> + Send + 'a>>;
}
