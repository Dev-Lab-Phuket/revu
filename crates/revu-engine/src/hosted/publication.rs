//! Single, commit-bound COMMENT through the authorized controller transport.

use super::{
    contracts::{
        BoxFuture, HostedError, HostedResult, PrIdentity, PublicationReceipt, RunIdentity,
    },
    state::HostedState,
    transport::{GitHubApi, GitHubClient, GitHubRequest, MAX_COMMENT_BYTES},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

const CANCELLED: HostedError = HostedError("hosted publication cancelled before dispatch");
const UNCERTAIN: HostedError = HostedError("hosted publication result uncertain; do not retry");

/// `body` must come from the coordinator's independently validated preview;
/// only the coordinator can establish successful review and worker cleanup.
pub async fn publish(
    api: &GitHubClient<'_>,
    state: &mut HostedState,
    run: &RunIdentity,
    body: &str,
    cancel: &CancellationToken,
) -> HostedResult<PublicationReceipt> {
    publish_once(api, state, run, body, cancel).await
}

trait PublicationApi: GitHubApi {
    fn authorized(&self) -> bool;
    fn reauthorize(&self) -> HostedResult<()>;
    fn recheck(&self) -> BoxFuture<'_, HostedResult<()>>;
    fn current(&self, pr: u64) -> BoxFuture<'_, HostedResult<PrIdentity>>;
}

impl PublicationApi for GitHubClient<'_> {
    fn authorized(&self) -> bool {
        self.post_authorized()
    }

    fn reauthorize(&self) -> HostedResult<()> {
        self.reauthorize_publication()
    }

    fn recheck(&self) -> BoxFuture<'_, HostedResult<()>> {
        Box::pin(self.recheck_installation())
    }

    fn current(&self, pr: u64) -> BoxFuture<'_, HostedResult<PrIdentity>> {
        Box::pin(self.snapshot(pr))
    }
}

async fn publish_once(
    api: &impl PublicationApi,
    state: &mut HostedState,
    run: &RunIdentity,
    body: &str,
    cancel: &CancellationToken,
) -> HostedResult<PublicationReceipt> {
    if !api.authorized() || !run.is_valid() {
        return Err(HostedError("hosted publication is not authorized"));
    }
    if body.trim().is_empty()
        || body.len() > MAX_COMMENT_BYTES
        || body.chars().any(|c| c.is_control() && c != '\n')
    {
        return Err(HostedError("invalid hosted publication body"));
    }
    let write = GitHubRequest::CreateReview {
        number: run.pr,
        head: run.head.clone(),
        body: body.into(),
    };
    let fresh = tokio::select! {
        biased;
        () = cancel.cancelled() => return Err(CANCELLED),
        fresh = async {
            api.recheck().await?;
            api.current(run.pr).await
        } => fresh?,
    };
    if !fresh.matches(run) {
        return Err(HostedError("hosted publication identity changed"));
    }
    if cancel.is_cancelled() {
        return Err(CANCELLED);
    }

    // Reload local policy after the remote checks, without an intervening await
    // before persisting intent and dispatching. A refusal records no intent.
    api.reauthorize()?;

    // This durable, exclusive intent precedes dispatch. Once dispatch starts, a
    // cancellation or any non-confirming response leaves the intent unresolved,
    // including on restart.
    state.begin_publication(run)?;
    let mut dispatched = false;
    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        response = async {
            dispatched = true;
            api.request(write).await
        } => Some(response),
    };
    let response = match response {
        Some(response) => response.map_err(|_| UNCERTAIN)?,
        None if dispatched => return Err(UNCERTAIN),
        None => {
            state.withdraw_publication(run).map_err(|_| UNCERTAIN)?;
            return Err(CANCELLED);
        }
    };
    let receipt = receipt(&response, run)?;
    state.finish_publication(run, &receipt).map_err(|_| {
        HostedError("hosted review was published but its receipt could not be saved; do not retry")
    })?;
    Ok(receipt)
}

fn receipt(value: &Value, run: &RunIdentity) -> HostedResult<PublicationReceipt> {
    if value["commit_id"].as_str() != Some(&run.head)
        || value["state"].as_str() != Some("COMMENTED")
    {
        return Err(UNCERTAIN);
    }
    let review_id = value["id"]
        .as_u64()
        .filter(|id| super::contracts::valid_id(*id))
        .ok_or(UNCERTAIN)?;
    Ok(PublicationReceipt {
        review_id,
        head: run.head.clone(),
    })
}

#[cfg(test)]
mod tests;
