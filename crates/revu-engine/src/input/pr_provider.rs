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
pub type FetchResult = Result<Git, ProviderError>;

pub trait VcsProvider {
    fn pr_info(&self, reference: &PrRef) -> Result<PrInfo, ProviderError>;

    fn fetch_git(&self, _info: &PrInfo, _: &Path, git: &Git, _opts: GitOptions<'_>) -> FetchResult {
        Ok(git.clone())
    }
    /// Fetch the pinned head's objects into the trusted source repository.
    /// Providers with objects already present may leave this as a no-op.
    fn fetch_head(
        &self,
        _info: &PrInfo,
        _repo: &Path,
        _git: &Git,
        _options: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        Ok(())
    }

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
