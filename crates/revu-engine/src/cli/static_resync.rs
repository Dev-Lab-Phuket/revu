//! Refresh only CI-derived sections of an existing marked summary.

use std::{path::Path, sync::Mutex};

use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::poll,
    output::{
        github::GITHUB_COMMENT_BODY_LIMIT,
        summary::{StaticContext, ci_only_summary_change, expire_ci_sections, replace_ci_sections},
    },
    stages::r#static::{
        StaticRunnerKind, StaticStageOptions, StaticToolConfig, project_static_checks,
        run_static_stage,
    },
    state::{
        StateDb,
        db::{
            fixcheck::{LeaseKind, PullLease},
            transactions::PrState,
        },
    },
    vcs::{Gh, GhError, Operation, PrInfo, PrRef, ProviderError, WriteOptions},
};

pub(crate) const CI_REFRESH_LEASE_PREFIX: &str = "ci-refresh:";

pub struct StaticResync<'a> {
    pub checkout: &'a Path,
    pub pr: &'a PrInfo,
    pub provider: &'a Gh,
    pub state: &'a mut StateDb,
    pub tools: &'a [StaticToolConfig],
    pub prior: &'a PrState,
    pub tmp: &'a Path,
    pub cancel: &'a CancellationToken,
    pub now: chrono::DateTime<chrono::Utc>,
    pub diagnostic: &'a mut dyn FnMut(&str),
}

pub async fn resync_static_summary(options: StaticResync<'_>) -> Result<(), ProviderError> {
    let pr = options.pr;
    let prior = options.prior;
    let summary_head = prior
        .summary_head_sha
        .as_deref()
        .or(prior.last_reviewed_sha.as_deref());
    if !prior.static_pending || summary_head != Some(pr.head_sha.as_str()) {
        return Ok(());
    }
    let (Some(summary), Some(summary_id)) = (&prior.summary_markdown, &prior.summary_comment_id)
    else {
        return Ok(());
    };
    let tools: Vec<_> = options
        .tools
        .iter()
        .filter(|tool| tool.runner == StaticRunnerKind::Ci)
        .cloned()
        .collect();
    let reference = PrRef {
        repo: pr.repo.clone(),
        number: pr.number,
    };
    let number = i64::try_from(pr.number)?;
    let finished: Option<chrono::DateTime<chrono::Utc>> = match &prior.summary_run_id {
        Some(id) => options
            .state
            .get_run(id)?
            .and_then(|run| run.finished_at?.parse().ok()),
        None => None,
    };
    if finished.is_none() {
        (options.diagnostic)("CI summary expiry deferred: no posted run with a valid finish time");
    }
    let expired = finished.is_some_and(|time| options.now - time >= chrono::Duration::hours(24));
    if tools.is_empty() && !expired {
        return Ok(());
    }
    let ci_tools: Vec<_> = tools.iter().map(|tool| tool.name.as_str()).collect();
    let (next, pending) = if expired {
        (expire_ci_sections(summary, &ci_tools), false)
    } else {
        let input = ReviewInput {
            repo: pr.repo.clone(),
            cwd: options.checkout.to_string_lossy().into_owned(),
            mode: ReviewMode::Pr,
            pr: Some(pr.number),
            base_sha: pr.base_sha.clone(),
            head_sha: pr.head_sha.clone(),
            hunks: vec![],
            changed_files: vec![],
            author_instructions: None,
            source_snapshot: None,
        };
        let results = Box::pin(run_static_stage(
            &tools,
            &input,
            StaticStageOptions {
                vcs: Some(options.provider),
                retry_ci_request_errors: true,
                temp_root: Some(options.tmp),
                cancel: Some(options.cancel),
                ..StaticStageOptions::default()
            },
        ))
        .await?;
        let display: Vec<_> = results
            .iter()
            .map(|result| StaticContext {
                tool: result.tool.clone(),
                status: result.status,
                detail: result.detail.clone(),
                findings: result.findings.clone(),
            })
            .collect();
        let next = replace_ci_sections(
            summary,
            &ci_tools,
            &display,
            &project_static_checks(&results, &ci_tools),
        );
        (
            next,
            results
                .iter()
                .any(|row| row.status == StaticStatus::Pending),
        )
    };
    if options.cancel.is_cancelled() {
        return Err("static stage aborted".into());
    }
    let next = next.ok_or("CI summary refresh deferred: stored tables are ambiguous")?;
    let oversized = next.len() > GITHUB_COMMENT_BODY_LIMIT;
    let next = if oversized {
        (options.diagnostic)(
            "CI summary refresh: updated rows would exceed the comment body limit",
        );
        summary
    } else {
        &next
    };
    let owner = format!("{CI_REFRESH_LEASE_PREFIX}{}", uuid::Uuid::new_v4());
    let lease = PullLease {
        repo: &pr.repo,
        pr: number,
        owner: &owner,
        kind: LeaseKind::Review,
    };
    let cutoff = poll::stamp(chrono::Utc::now() - chrono::Duration::minutes(10));
    if !options.state.acquire_pull_lease(lease, None, &cutoff)? {
        return Ok(());
    }
    let state = Mutex::new(options.state);
    let provider = options.provider;
    let cancel = options.cancel;
    let result = async {
        if !matches_snapshot(*state.lock().map_err(|_| fence_lost())?, lease, prior)? {
            return Ok(());
        }
        let remote = provider
            .summary_for_refresh(&reference, summary_id, cancel)
            .await?;
        if remote != *summary
            && remote != *next
            && ci_only_summary_change(summary, &remote, &ci_tools) != Some(true)
        {
            return Err(
                "CI summary refresh deferred: GitHub summary differs outside CI rows".into(),
            );
        }
        let before = || -> Operation<'_, ()> {
            Box::pin(async {
                let current = tokio::select! {
                    biased;
                    _ = cancel.cancelled() => return Err(GhError::Cancelled),
                    current = provider.pull_request(&reference) => current?,
                };
                if current.info.head_sha != pr.head_sha {
                    return Err(GhError::Failed(
                        "CI summary refresh deferred: PR head moved",
                    ));
                }
                let state = state.lock().map_err(|_| fence_lost())?;
                if !state
                    .renew_pull_lease(lease, None)
                    .map_err(|_| fence_lost())?
                    || !matches_snapshot(&state, lease, prior).map_err(|_| fence_lost())?
                {
                    return Err(fence_lost());
                }
                Ok(())
            })
        };
        // An oversized refresh or unchanged expiry may only update the local flag.
        let keep_body = oversized || (expired && summary == next);
        if !keep_body && remote != *next {
            provider
                .patch_summary(
                    &reference,
                    summary_id,
                    next,
                    WriteOptions {
                        cancellation: Some(cancel),
                        before_write: Some(&before),
                    },
                )
                .await?;
        } else if oversized || summary != next || prior.static_pending != pending {
            before().await?;
        } else {
            return Ok(());
        }
        if !state
            .lock()
            .map_err(|_| fence_lost())?
            .update_static_summary(lease, prior, next, pending)?
        {
            return Err(fence_lost().into());
        }
        Ok(())
    }
    .await;
    let released = state
        .into_inner()
        .map_err(|_| fence_lost())?
        .release_pull_lease(lease);
    result.and(released.map(|_| ()).map_err(Into::into))
}

fn fence_lost() -> GhError {
    GhError::Failed("CI summary refresh deferred: summary snapshot changed or review lease lost")
}

fn matches_snapshot(
    state: &StateDb,
    lease: PullLease<'_>,
    prior: &PrState,
) -> Result<bool, crate::state::db::transactions::TransactionError> {
    Ok(state
        .get_pr_state(lease.repo, lease.pr)?
        .is_some_and(|row| {
            row.last_reviewed_sha == prior.last_reviewed_sha
                && row.summary_run_id == prior.summary_run_id
                && row.summary_head_sha == prior.summary_head_sha
                && row.summary_comment_id == prior.summary_comment_id
                && row.summary_markdown == prior.summary_markdown
                && row.static_pending == prior.static_pending
        }))
}

#[cfg(test)]
mod tests;
