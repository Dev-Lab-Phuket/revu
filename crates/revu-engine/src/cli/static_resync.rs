//! Refresh only CI-derived sections of an existing marked summary.

use std::{path::Path, sync::Mutex};

use chrono::Utc;

use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{local_review::new_run_id, poll::stamp},
    output::summary::{StaticContext, replace_static_checks_section, replace_static_section},
    stages::r#static::{
        CHECK_RUN_NOT_FOUND_DETAIL, StaticRunnerKind, StaticStageOptions, StaticToolConfig,
        project_static_checks, run_static_stage,
    },
    state::{
        StateDb,
        db::fixcheck::{LeaseKind, PullLease},
    },
    vcs::{Gh, GhError, Operation, PrInfo, PrRef, ProviderError, SUMMARY_MARKER, WriteOptions},
};

pub struct StaticResync<'a> {
    pub checkout: &'a Path,
    pub pr: &'a PrInfo,
    pub provider: &'a Gh,
    pub state: &'a StateDb,
    pub state_path: &'a Path,
    pub tools: &'a [StaticToolConfig],
    pub summary: &'a str,
    pub summary_id: &'a str,
    pub tmp: &'a Path,
    pub cancel: &'a CancellationToken,
}

pub async fn resync_static_summary(options: StaticResync<'_>) -> Result<bool, ProviderError> {
    let tools: Vec<_> = options
        .tools
        .iter()
        .filter(|tool| tool.runner == StaticRunnerKind::Ci)
        .cloned()
        .collect();
    if tools.is_empty() {
        return Ok(false);
    }
    let pr = options.pr;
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
    let mut results = run_static_stage(
        &tools,
        &input,
        StaticStageOptions {
            vcs: Some(options.provider),
            temp_root: Some(options.tmp),
            cancel: Some(options.cancel),
            ..StaticStageOptions::default()
        },
    )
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
        if result.status == StaticStatus::Failed
            && result
                .detail
                .as_deref()
                .is_some_and(|detail| detail != "check run failed or incomplete")
            && result.findings.is_empty()
        {
            return Err(result.detail.clone().unwrap_or_default().into());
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
    let next = replace_static_checks_section(
        &replace_static_section(options.summary, &display),
        &project_static_checks(&results),
    );
    let pending = results
        .iter()
        .any(|row| row.status == StaticStatus::Pending);
    if next == options.summary {
        return Ok(pending);
    }
    let owner = new_run_id();
    let lease = PullLease {
        repo: &pr.repo,
        pr: i64::try_from(pr.number)?,
        owner: &owner,
        kind: LeaseKind::Review,
    };
    let cutoff = stamp(Utc::now() - chrono::Duration::minutes(10));
    if !options.state.acquire_pull_lease(lease, None, &cutoff)? {
        return Ok(false);
    }
    let _guard = SummaryLease {
        state: options.state,
        lease,
    };
    let (summary, id, head) = (options.summary, options.summary_id, pr.head_sha.as_str());
    if !snapshot_matches(options.state, lease, id, summary, head)? {
        return Ok(false);
    }
    let provider = options.provider;
    let author = provider.current_user().await?;
    let state = Mutex::new(StateDb::open(options.state_path)?);
    let before_write = || -> Operation<'_, ()> {
        let state = &state;
        let author = &author;
        let reference = &reference;
        Box::pin(async move {
            let current = provider.get_issue_comment(reference, id).await?;
            let unchanged = current.is_some_and(|comment| {
                comment.body == summary
                    && comment.body.contains(SUMMARY_MARKER)
                    && comment.author.login.eq_ignore_ascii_case(author)
            });
            if !unchanged {
                return Err(GhError::Failed("static summary changed"));
            }
            if !state.lock().is_ok_and(|state| {
                state.renew_pull_lease(lease, None).unwrap_or(false)
                    && snapshot_matches(&state, lease, id, summary, head).unwrap_or(false)
            }) {
                return Err(GhError::Failed(
                    "static summary changed or review lease lost",
                ));
            }
            Ok(())
        })
    };
    let plan = crate::output::github::GithubReviewPlan {
        findings: vec![],
        inline: vec![],
        overflow: vec![],
        comments: vec![],
    };
    let posted = provider
        .post_review(
            &reference,
            crate::vcs::ReviewPost {
                commit_id: head,
                event: "COMMENT",
                summary: &next,
                existing_summary_id: Some(id),
                plan: &plan,
                context: None,
            },
            WriteOptions {
                cancellation: Some(options.cancel),
                before_write: Some(&before_write),
            },
        )
        .await?;
    if posted.summary_id != id {
        return Err("static refresh wrote a different summary".into());
    }
    let updated = options.state.connection().execute(
        "UPDATE prs SET summary_markdown=?5, static_pending=?6, updated_at=?7
         WHERE repo=?1 AND number=?2 AND summary_comment_id=?3 AND summary_markdown=?4
             AND static_pending=1 AND last_reviewed_sha=?8
             AND EXISTS (SELECT 1 FROM pr_review_leases WHERE repo=?1 AND pr=?2 AND owner=?9)",
        (
            lease.repo,
            lease.pr,
            options.summary_id,
            options.summary,
            &next,
            pending,
            stamp(Utc::now()),
            &pr.head_sha,
            lease.owner,
        ),
    )?;
    if updated != 1 {
        return Err("static summary changed or review lease lost before persistence".into());
    }
    Ok(true)
}

fn snapshot_matches(
    state: &StateDb,
    lease: PullLease<'_>,
    id: &str,
    summary: &str,
    head: &str,
) -> Result<bool, ProviderError> {
    Ok(state
        .get_pr_state(lease.repo, lease.pr)?
        .is_some_and(|row| {
            row.static_pending
                && row.last_reviewed_sha.as_deref() == Some(head)
                && row.summary_comment_id.as_deref() == Some(id)
                && row.summary_markdown.as_deref() == Some(summary)
        }))
}

struct SummaryLease<'a> {
    state: &'a StateDb,
    lease: PullLease<'a>,
}

impl Drop for SummaryLease<'_> {
    fn drop(&mut self) {
        let _ = self.state.release_pull_lease(self.lease);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stages::r#static::CiSource;
    use revu_core::{child_env::ChildEnv, test_support::TestContext};
    use std::{fs, os::unix::fs::PermissionsExt};

    #[test]
    fn same_head_summary_replaced_during_ci_is_not_patched() {
        let ctx = TestContext::new().unwrap();
        let state = StateDb::open(&ctx.state).unwrap();
        let pr = PrInfo {
            repo: "owner/repo".into(),
            number: 1,
            head_sha: "a".repeat(40),
            base_sha: "b".repeat(40),
            base_ref: "main".into(),
        };
        let old = format!("{SUMMARY_MARKER}\n\nOld review.\n");
        let new = format!("{SUMMARY_MARKER}\n\nNew review at the same head.\n");
        state.connection().execute(
            "INSERT INTO prs(repo,number,last_reviewed_sha,summary_comment_id,summary_markdown,static_pending,updated_at)
             VALUES (?1,1,?2,'77',?3,1,?4)",
            (&pr.repo, &pr.head_sha, &old, stamp(Utc::now())),
        ).unwrap();
        let bin = ctx.repo.join("gh");
        fs::write(&bin, r#"#!/bin/sh
set -eu
base=${0%/*}
printf '%s\n' "$*" >> "$base/calls"
case "$*" in
    *check-runs*check_name=lint)
        : > "$base/ci-started"
        until [ -f "$base/ci-release" ]; do /bin/sleep 0.02; done
        printf '%s\n' '{"check_runs":[{"id":5,"name":"lint","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}' ;;
    'api repos/owner/repo/check-runs/5/annotations --paginate --slurp') printf '%s\n' '[[]]' ;;
    *) exit 42 ;;
esac
"#).unwrap();
        fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
        let provider = Gh::new(bin, &ChildEnv::new());
        let tool = StaticToolConfig {
            name: "lint".into(),
            runner: StaticRunnerKind::Ci,
            source: Some(CiSource::Annotations),
            check: Some("lint".into()),
            cmd: None,
            image: None,
            artifact: None,
            format: None,
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let cancel = CancellationToken::new();
            let concurrent = async {
                tokio::time::timeout(std::time::Duration::from_secs(5), async {
                    while !ctx.repo.join("ci-started").exists() {
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap();
                let other = StateDb::open(&ctx.state).unwrap();
                let lease = PullLease {
                    repo: &pr.repo,
                    pr: 1,
                    owner: "manual",
                    kind: LeaseKind::Review,
                };
                assert!(
                    other
                        .acquire_pull_lease(lease, None, &stamp(Utc::now()))
                        .unwrap()
                );
                other
                    .update_static_summary(&pr.repo, 1, &new, false)
                    .unwrap();
                assert!(other.release_pull_lease(lease).unwrap());
                fs::write(ctx.repo.join("ci-release"), "").unwrap();
            };
            let tools = [tool];
            let (resync, ()) = tokio::join!(
                resync_static_summary(StaticResync {
                    checkout: &ctx.repo,
                    pr: &pr,
                    provider: &provider,
                    state: &state,
                    state_path: &ctx.state,
                    tools: &tools,
                    summary: &old,
                    summary_id: "77",
                    tmp: ctx.root(),
                    cancel: &cancel,
                }),
                concurrent
            );
            assert!(!resync.unwrap());
        });
        let stored = state.get_pr_state(&pr.repo, 1).unwrap().unwrap();
        assert_eq!(stored.summary_markdown.as_deref(), Some(new.as_str()));
        assert!(stored.static_pending);
        let calls = fs::read_to_string(ctx.repo.join("calls")).unwrap();
        assert_eq!(
            calls.lines().count(),
            2,
            "resync must not attempt a summary write"
        );
    }
}
