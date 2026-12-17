//! GitHub adapters use the existing repository-input seam and wire helpers.

pub mod actions;
pub mod adapter;
pub mod feedback;
pub mod objects;
pub mod publication;
pub mod pull;
pub mod service;
pub mod threads;
pub mod transport;

pub use crate::github_app::*;
pub use crate::input::pr_provider::{PrInfo, PrRef, ProviderError, VcsProvider};
pub use crate::output::github::{
    ACK_MARKER, SUMMARY_MARKER, build_github_review_plan, build_revision_bound_review_plan,
    inline_body,
};
pub use crate::providers::build_github_vcs_provider as github_provider;
use adapter::{json, pr_repo, provider_id, repo_name, rest_id, sha, slurp};
pub use {actions::*, feedback::*, objects::*, publication::*, pull::*, threads::*, transport::*};
