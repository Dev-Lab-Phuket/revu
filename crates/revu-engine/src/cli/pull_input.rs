//! Read-only command boundary over the existing pinned input and GitHub adapters.

use crate::{
    input::{
        git::local::{PrepareContext, PrepareError},
        pr::{PrRequest, PreparePrOptions, PreparedPrInput, prepare_pr_input},
    },
    state::db::transactions::{PrState, parse_reviewed_blobs},
    vcs::{AllThreads, Cancellation, Gh, PrRef},
};
use std::path::Path;

/// Give Ask the read surface even when the underlying graph adapter can publish.
/// PR review retains its original adapter for the explicit publication path.
pub struct PullInput<'a> {
    provider: &'a Gh,
}

impl<'a> PullInput<'a> {
    pub fn new(provider: &'a Gh) -> Self {
        Self { provider }
    }

    pub fn prepare(
        &self,
        context: PrepareContext<'_>,
        cwd: &Path,
        request: PrRequest<'_>,
        options: &PreparePrOptions<'_>,
    ) -> Result<PreparedPrInput, PrepareError> {
        prepare_pr_input(context, cwd, request, self.provider, options)
    }

    /// Reuse persisted continuity for incremental review; malformed historical
    /// blob inventories fall back to the existing Git-based selection logic.
    pub fn prepare_review(
        &self,
        context: PrepareContext<'_>,
        cwd: &Path,
        reference: &PrRef,
        options: PreparePrOptions<'_>,
        prior: &PrState,
    ) -> Result<PreparedPrInput, PrepareError> {
        if Some(reference.number) != u64::try_from(prior.number).ok()
            || !reference.repo.eq_ignore_ascii_case(&prior.repo)
        {
            return Err(PrepareError::Message(
                "PR continuity does not match the requested pull request".into(),
            ));
        }
        let blobs = prior
            .reviewed_blobs_json
            .as_deref()
            .and_then(parse_reviewed_blobs);
        let opts = PreparePrOptions {
            incremental_from: prior.last_reviewed_sha.as_deref(),
            reviewed_base_sha: prior.last_reviewed_base_sha.as_deref(),
            reviewed_tree_oid: prior.last_reviewed_tree.as_deref(),
            reviewed_profile: prior.last_reviewed_profile.as_deref(),
            reviewed_blobs: blobs.as_ref(),
            ..options
        };
        self.prepare(context, cwd, PrRequest::Ref(reference), &opts)
    }

    /// Threads are usable only when both advertised revisions still match the
    /// checked-out comparison. The target base can differ from its merge base.
    pub async fn threads(
        &self,
        input: &PreparedPrInput,
        cancel: Option<&Cancellation>,
    ) -> Result<AllThreads, PrepareError> {
        let review = &input.prepared.input;
        let threads = self
            .provider
            .list_all_threads(&input.reference, cancel)
            .await
            .map_err(|error| PrepareError::Provider(Box::new(error)))?;
        if !threads.complete {
            return Err(PrepareError::Message(format!(
                "incomplete PR threads: {}",
                threads.reasons.join(", ")
            )));
        }
        if threads.head_sha.as_deref() != Some(review.head_sha.as_str())
            || threads.base_sha.as_deref() != Some(input.target_base_sha.as_str())
        {
            return Err(PrepareError::Message(
                "PR revisions changed while reading threads".into(),
            ));
        }
        Ok(threads)
    }
}
