//! Offline-testable PR metadata and checkout boundary. No live adapter here.

use super::git::{Git, GitOptions};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrRef {
    pub repo: String,
    pub number: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrInfo {
    pub repo: String,
    pub number: u64,
    pub head_sha: String,
    pub base_sha: String,
    pub base_ref: String,
}

pub type ProviderError = Box<dyn std::error::Error + Send + Sync>;

pub trait VcsProvider {
    fn pr_info(&self, reference: &PrRef) -> Result<PrInfo, ProviderError>;

    /// Materialize a checkout at the exact path allocated by the preparer.
    fn checkout_worktree(
        &self,
        info: &PrInfo,
        cwd: &Path,
        repo: &Path,
        git: &Git,
        options: GitOptions<'_>,
    ) -> Result<(), ProviderError>;
}
