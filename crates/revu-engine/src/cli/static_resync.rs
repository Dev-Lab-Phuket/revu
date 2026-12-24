//! Refresh only CI-derived sections of an existing marked summary.

use std::path::Path;

use revu_core::types::{ReviewInput, ReviewMode, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    output::summary::{StaticContext, replace_static_checks_section, replace_static_section},
    stages::r#static::{
        CHECK_RUN_NOT_FOUND_DETAIL, StaticRunnerKind, StaticStageOptions, StaticToolConfig,
        project_static_checks, run_static_stage,
    },
    state::StateDb,
    vcs::{Gh, PrInfo, PrRef, ProviderError, ReviewPost, WriteOptions},
};

pub struct StaticResync<'a> {
    pub checkout: &'a Path,
    pub pr: &'a PrInfo,
    pub provider: &'a Gh,
    pub state: &'a StateDb,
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
    options
        .provider
        .post_review(
            &reference,
            ReviewPost {
                commit_id: &pr.head_sha,
                event: "COMMENT",
                summary: &next,
                existing_summary_id: Some(options.summary_id),
                plan: &crate::output::github::GithubReviewPlan {
                    findings: vec![],
                    inline: vec![],
                    overflow: vec![],
                    comments: vec![],
                },
                context: None,
            },
            WriteOptions {
                cancellation: Some(options.cancel),
                ..Default::default()
            },
        )
        .await?;
    options
        .state
        .update_static_summary(&pr.repo, i64::try_from(pr.number)?, &next, !pending)?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{stages::r#static::CiSource, vcs::SUMMARY_MARKER};
    use revu_core::test_support::shell_fixture;
    use revu_core::{child_env::ChildEnv, test_support::TestContext};
    use std::fs;

    #[tokio::test]
    async fn poll_offline_static_resync_patches_only_the_summary_and_clears_pending() {
        let ctx = TestContext::new().unwrap();
        let state = StateDb::open(&ctx.state).unwrap();
        let pr = PrInfo {
            repo: "owner/repo".into(),
            number: 1,
            head_sha: "a".repeat(40),
            base_sha: "b".repeat(40),
            base_ref: "main".into(),
        };
        let summary = format!("{SUMMARY_MARKER}\n\nKeep this review text.\n");
        state.connection().execute(
            "INSERT INTO prs(repo,number,last_reviewed_sha,summary_comment_id,summary_markdown,static_pending,updated_at)
             VALUES (?1,1,?2,'77',?3,1,'2026-01-01T00:00:00.000Z')",
            (&pr.repo, &pr.head_sha, &summary),
        ).unwrap();
        let bin = ctx.repo.join("gh");
        shell_fixture(&bin, r#"#!/bin/sh
set -eu
case "$*" in
    *check-runs*check_name=lint) printf '%s\n' '{"check_runs":[{"id":5,"name":"lint","status":"completed","conclusion":"success","output":{"annotations_count":0}}]}' ;;
    'api repos/owner/repo/check-runs/5/annotations --paginate --slurp') printf '%s\n' '[[]]' ;;
    'api user --jq .login') printf '%s\n' 'revu[bot]' ;;
    'api repos/owner/repo/issues/1/comments --paginate --slurp') printf '%s\n' '[[{"id":77,"body":"<!-- revu:summary -->","user":{"login":"revu[bot]"}}]]' ;;
    'api repos/owner/repo/issues/comments/77 --method PATCH --input -') /bin/cat > "${0%/*}/patch.json"; printf '%s\n' '{"id":77}' ;;
    *) exit 42 ;;
esac
"#).unwrap();
        let provider = Gh::new(bin, &ChildEnv::new());
        let tools = [
            StaticToolConfig {
                name: "lint".into(),
                runner: StaticRunnerKind::Ci,
                source: Some(CiSource::Annotations),
                check: Some("lint".into()),
                cmd: None,
                image: None,
                artifact: None,
                format: None,
            },
            StaticToolConfig {
                name: "docker-lint".into(),
                runner: StaticRunnerKind::Docker,
                source: None,
                check: None,
                cmd: Some("check {files}".into()),
                image: Some("fixture:tag".into()),
                artifact: None,
                format: Some("eslint-json".into()),
            },
        ];
        assert!(
            resync_static_summary(StaticResync {
                checkout: &ctx.repo,
                pr: &pr,
                provider: &provider,
                state: &state,
                tools: &tools,
                summary: &summary,
                summary_id: "77",
                tmp: ctx.root(),
                cancel: &CancellationToken::new(),
            })
            .await
            .unwrap()
        );
        let patch: serde_json::Value =
            serde_json::from_slice(&fs::read(ctx.repo.join("patch.json")).unwrap()).unwrap();
        let body = patch["body"].as_str().unwrap();
        assert!(body.contains("Keep this review text."));
        assert!(body.contains("lint"));
        assert!(
            !body.contains("docker-lint"),
            "CI refresh must not dispatch configured Docker tools"
        );
        let stored = state.get_pr_state(&pr.repo, 1).unwrap().unwrap();
        assert_eq!(stored.summary_markdown.as_deref(), Some(body));
        assert!(!stored.static_pending);
    }
}
