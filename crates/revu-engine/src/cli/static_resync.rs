//! Refresh only CI-derived sections of an existing marked summary.

use std::{path::Path, sync::Mutex};

use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::poll,
    output::summary::{StaticContext, ci_only_summary_change, replace_ci_sections},
    stages::r#static::{
        CHECK_RUN_NOT_FOUND_DETAIL, StaticRunnerKind, StaticStageOptions, StaticToolConfig,
        project_static_checks, run_static_stage,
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
}

pub async fn resync_static_summary(options: StaticResync<'_>) -> Result<(), ProviderError> {
    let pr = options.pr;
    let prior = options.prior;
    if !prior.static_pending || prior.last_reviewed_sha.as_deref() != Some(pr.head_sha.as_str()) {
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
    if tools.is_empty() {
        return Ok(());
    }
    let reference = PrRef {
        repo: pr.repo.clone(),
        number: pr.number,
    };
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
    let mut results = Box::pin(run_static_stage(
        &tools,
        &input,
        StaticStageOptions {
            vcs: Some(options.provider),
            temp_root: Some(options.tmp),
            cancel: Some(options.cancel),
            ..StaticStageOptions::default()
        },
    ))
    .await?;
    if options.cancel.is_cancelled() {
        return Err("static stage aborted".into());
    }
    for result in &mut results {
        if result.status == StaticStatus::Skipped
            && result.detail.as_deref() == Some(CHECK_RUN_NOT_FOUND_DETAIL)
        {
            result.status = StaticStatus::Pending;
            result.detail = Some("check run not created yet".into());
        }
    }
    let display: Vec<_> = results
        .iter()
        .map(|result| StaticContext {
            tool: result.tool.clone(),
            status: result.status,
            detail: result.detail.clone(),
            findings: result.findings.clone(),
        })
        .collect();
    let ci_tools: Vec<_> = tools.iter().map(|tool| tool.name.as_str()).collect();
    let next = replace_ci_sections(
        summary,
        &ci_tools,
        &display,
        &project_static_checks(&results),
    )
    .ok_or("CI summary refresh deferred: stored tables are ambiguous")?;
    let pending = results
        .iter()
        .any(|row| row.status == StaticStatus::Pending);
    let owner = format!("{CI_REFRESH_LEASE_PREFIX}{}", uuid::Uuid::new_v4());
    let lease = PullLease {
        repo: &pr.repo,
        pr: i64::try_from(pr.number)?,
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
        if ci_only_summary_change(summary, &remote, &ci_tools) != Some(true) {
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
        if remote != next {
            provider
                .patch_summary(
                    &reference,
                    summary_id,
                    &next,
                    WriteOptions {
                        cancellation: Some(cancel),
                        before_write: Some(&before),
                    },
                )
                .await?;
        } else if *summary != next || prior.static_pending != pending {
            before().await?;
        } else {
            return Ok(());
        }
        if !state
            .lock()
            .map_err(|_| fence_lost())?
            .update_static_summary(lease, prior, &next, pending)?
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
                && row.summary_comment_id == prior.summary_comment_id
                && row.summary_markdown == prior.summary_markdown
                && row.static_pending == prior.static_pending
        }))
}

#[cfg(test)]
mod tests;
