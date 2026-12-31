//! Publish a review against the original pin, then record only confirmed receipts.

use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Mutex,
    time::Duration,
};

use revu_core::{
    rules::config::resolve_repo_config,
    types::{Finding, Severity, Verdict},
};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{poll, static_resync::CI_REFRESH_LEASE_PREFIX},
    feedback::command_host::CommandGuards,
    input::git::{Git, GitOptions},
    output::{
        github::build_github_review_plan,
        review_body::ReviewBodyContext,
        suggestion_source::{PrepareSuggestionsInput, prepare_inline_suggestions},
        summary::{FooterOptions, PrSummaryInput, ci_only_summary_change, render_pr_summary},
    },
    state::{
        StateDb,
        db::transactions::{
            FinishRun, PostedFinding, PrState, ReviewedContinuity, SuccessfulPost,
            serialize_reviewed_blobs,
        },
        db::{
            fixcheck::{LeaseKind, PullLease},
            providers::severity_name,
        },
    },
    vcs::{Gh, GhError, ReviewPost, WriteOptions},
};

use super::{PrOptions, PreparedPrInput, Result, scope_name};

pub(super) struct Publication<'a> {
    pub options: &'a PrOptions<'a>,
    pub guards: CommandGuards<'a>,
    pub git: &'a Git,
    pub skipped_reason: Option<&'a str>,
    pub pinned: &'a PreparedPrInput,
    pub provider: &'a Gh,
    pub prior: Option<&'a PrState>,
    pub run_id: &'a str,
    pub profile: &'a str,
    pub partial: bool,
    pub static_pending: bool,
    pub ci_tools: &'a [&'a str],
    pub summary: PrSummaryInput<'a>,
    pub overflow: &'a [Finding],
    pub event_findings: &'a [Finding],
    pub finish: FinishRun<'a>,
}

pub(super) async fn publish(
    input: Publication<'_>,
    state: &mut StateDb,
    warn: &dyn Fn(&str),
) -> Result<usize> {
    let reference = &input.pinned.reference;
    let lease = PullLease {
        repo: &reference.repo,
        pr: i64::try_from(reference.number)?,
        owner: input.run_id,
        kind: LeaseKind::Review,
    };
    acquire_publication_lease(state, lease, input.options.cancel).await?;
    let result = publish_leased(input, state, lease, warn).await;
    let released = state.release_pull_lease(lease);
    result.and_then(|count| {
        released?;
        Ok(count)
    })
}

async fn acquire_publication_lease(
    state: &mut StateDb,
    lease: PullLease<'_>,
    cancel: &CancellationToken,
) -> Result<()> {
    // A refresh may already be dispatching its PATCH, so wait rather than preempt it.
    let deadline = Instant::now() + Duration::from_secs(10 * 60);
    loop {
        if cancel.is_cancelled() {
            return Err(GhError::Cancelled.into());
        }
        let cutoff = poll::stamp(chrono::Utc::now() - chrono::Duration::minutes(10));
        if state.acquire_pull_lease(lease, None, &cutoff)? {
            return Ok(());
        }
        let now = Instant::now();
        // No owner means the competing lease was released after our attempt.
        if now >= deadline
            || state
                .pull_lease_owner(lease)?
                .is_some_and(|owner| !owner.starts_with(CI_REFRESH_LEASE_PREFIX))
        {
            return Err("PR publication deferred: review lease unavailable".into());
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(GhError::Cancelled.into()),
            () = sleep_until(deadline.min(now + Duration::from_millis(250))) => (),
        }
    }
}

async fn publish_leased(
    input: Publication<'_>,
    state: &mut StateDb,
    lease: PullLease<'_>,
    warn: &dyn Fn(&str),
) -> Result<usize> {
    let Publication {
        options,
        guards,
        git,
        skipped_reason,
        pinned,
        provider,
        prior,
        run_id,
        profile,
        partial,
        static_pending,
        ci_tools,
        summary,
        overflow,
        event_findings,
        finish,
    } = input;
    let reference = &pinned.reference;
    let reviewed = &pinned.prepared.input;
    check_continuity(state, lease, prior, ci_tools)?;
    let current = tokio::select! {
        biased;
        _ = options.cancel.cancelled() => return Err(GhError::Cancelled.into()),
        current = provider.pull_request(reference) => current?,
    };
    // Refresh only suggestion eligibility; posting and continuity keep the original pin.
    let added: BTreeMap<_, BTreeSet<_>> = pinned
        .full_added_lines
        .iter()
        .map(|(file, lines)| (file.clone(), lines.iter().copied().collect()))
        .collect();
    let suggestions = prepare_inline_suggestions(&PrepareSuggestionsInput {
        cwd: pinned.prepared.cwd(),
        head_sha: &reviewed.head_sha,
        current_head_sha: &current.info.head_sha,
        inline: summary.inline,
        full_hunks: &pinned.full_hunk_spans,
        added_lines: &added,
        head_blobs: pinned.prepared.head_blobs.as_ref(),
    });
    let mut diagnostics = summary.diagnostics.to_vec();
    if let Some(reason) = skipped_reason {
        diagnostics.push(format!("Skipped model review: {reason}"));
    }
    if let Some(diagnostic) = suggestions.diagnostic {
        diagnostics.push(diagnostic);
    }
    let plan = build_github_review_plan(summary.inline, overflow, &suggestions.suggestions)?;
    let event = if skipped_reason.is_some() {
        "COMMENT"
    } else {
        tokio::select! {
            biased;
            _ = options.cancel.cancelled() => return Err(GhError::Cancelled.into()),
            event = choose_event(
                options,
                request_changes_workflow(git, pinned),
                provider,
                &current.author,
                event_findings,
                warn,
            ) => event,
        }
    };
    let cfg = &options.config["output"];
    let footer = FooterOptions {
        enabled: cfg["footer"].as_bool().unwrap_or(true),
        url: cfg["footer_url"].as_str().unwrap_or_default().to_owned(),
        label: cfg["footer_label"].as_str().unwrap_or_default().to_owned(),
        run_id: run_id.to_owned(),
        app: None,
    };
    let markdown = render_pr_summary(&PrSummaryInput {
        diagnostics: &diagnostics,
        footer: Some(&footer),
        ..summary
    });
    let context = ReviewBodyContext {
        base_sha: reviewed.base_sha.clone(),
        head_sha: reviewed.head_sha.clone(),
        profile: profile.into(),
        scope: scope_name(pinned.scope).into(),
        scope_reason: Some(pinned.scope_reason.clone()),
        run_id: run_id.into(),
        partial,
        skipped_reason: skipped_reason.map(str::to_owned),
    };
    let blobs = pinned
        .prepared
        .head_blobs
        .as_ref()
        .map(serialize_reviewed_blobs)
        .transpose()?;
    let fence = Mutex::new(StateDb::open(options.state_path)?);
    let before = || -> crate::vcs::Operation<'_, ()> {
        let result = if options.cancel.is_cancelled() {
            Err(GhError::Cancelled)
        } else {
            fence
                .lock()
                .map_err(|_| {
                    GhError::Failed("PR publication continuity changed or review lease lost")
                })
                .and_then(|state| {
                    check_continuity(&state, lease, prior, ci_tools).map_err(|_| {
                        GhError::Failed("PR publication continuity changed or review lease lost")
                    })
                })
                .and_then(|()| {
                    guards
                        .begin_publication(&reviewed.head_sha, run_id)
                        .map_err(|_| GhError::Failed("PR command dispatch ownership lost"))
                })
        };
        Box::pin(async move { result })
    };
    if options.cancel.is_cancelled() {
        return Err(GhError::Cancelled.into());
    }
    let result = provider
        .post_review(
            reference,
            ReviewPost {
                commit_id: &reviewed.head_sha,
                event,
                summary: &markdown,
                existing_summary_id: prior.and_then(|prior| prior.summary_comment_id.as_deref()),
                plan: &plan,
                context: Some(&context),
            },
            WriteOptions {
                cancellation: Some(options.cancel),
                before_write: Some(&before),
            },
        )
        .await?;
    let findings = plan
        .inline
        .iter()
        .filter_map(|finding| {
            let fingerprint = finding.fingerprint.as_deref()?;
            let comment_id = result.comment_ids.get(fingerprint)?;
            Some(PostedFinding {
                fingerprint,
                file: &finding.file,
                line: finding.line as i64,
                rule_id: finding.rule_id.as_deref(),
                severity: severity_name(finding.severity),
                comment_id,
                thread_id: None,
                last_seen_comment_id: None,
                current_sha: Some(&reviewed.head_sha),
                current_blob: pinned
                    .prepared
                    .head_blobs
                    .as_ref()
                    .and_then(|blobs| blobs.get(&finding.file))
                    .map(String::as_str),
            })
        })
        .collect::<Vec<_>>();
    check_continuity(state, lease, prior, ci_tools)?;
    guards.check()?;
    if options.cancel.is_cancelled() {
        return Err(GhError::Cancelled.into());
    }
    state.record_successful_post(SuccessfulPost {
        repo: &reference.repo,
        pr: i64::try_from(reference.number)?,
        head_sha: &reviewed.head_sha,
        summary_comment_id: &result.summary_id,
        run_id,
        findings: &findings,
        static_pending,
        summary_markdown: Some(&markdown),
        continuity: ReviewedContinuity {
            base_sha: Some(&reviewed.base_sha),
            tree_sha: Some(&pinned.prepared.reviewed_tree),
            blobs_json: blobs.as_deref(),
        },
        finish,
    })?;
    warn(&format!(
        "Posted {} inline comments; summary {}",
        plan.inline.len(),
        result.summary_id
    ));
    Ok(plan.inline.len())
}

async fn choose_event(
    options: &PrOptions<'_>,
    request_changes: bool,
    provider: &Gh,
    author: &str,
    findings: &[Finding],
    warn: &dyn Fn(&str),
) -> &'static str {
    if !findings.iter().any(|finding| {
        matches!(finding.severity, Severity::Critical | Severity::High)
            && finding.verdict != Verdict::False
    }) || !request_changes
    {
        return "COMMENT";
    }
    if options.config["github"]["auth"] == "app" {
        return "REQUEST_CHANGES";
    }
    match provider.current_user().await {
        Ok(login) if !login.trim().eq_ignore_ascii_case(author.trim()) => "REQUEST_CHANGES",
        Ok(_) => "COMMENT",
        Err(error) => {
            warn(&format!(
                "Downgraded to COMMENT: could not determine current GitHub user ({error})"
            ));
            "COMMENT"
        }
    }
}

fn check_continuity(
    state: &StateDb,
    lease: PullLease<'_>,
    prior: Option<&PrState>,
    ci_tools: &[&str],
) -> Result<()> {
    if !state.renew_pull_lease(lease, None)? {
        return Err("PR publication review lease lost".into());
    }
    let current = state.get_pr_state(lease.repo, lease.pr)?;
    let unchanged = match (current.as_ref(), prior) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            a.last_reviewed_sha == b.last_reviewed_sha
                && a.last_reviewed_base_sha == b.last_reviewed_base_sha
                && a.last_reviewed_tree == b.last_reviewed_tree
                && a.last_reviewed_profile == b.last_reviewed_profile
                && a.reviewed_blobs_json == b.reviewed_blobs_json
                && a.summary_comment_id == b.summary_comment_id
                && match (a.summary_markdown.as_deref(), b.summary_markdown.as_deref()) {
                    (None, None) => true,
                    (Some(a), Some(b)) if a == b => true,
                    (Some(a), Some(b)) => ci_only_summary_change(b, a, ci_tools) == Some(true),
                    _ => false,
                }
        }
        _ => false,
    };
    if !unchanged {
        return Err("PR publication deferred: review continuity changed".into());
    }
    Ok(())
}

fn request_changes_workflow(git: &Git, pinned: &PreparedPrInput) -> bool {
    let config = resolve_repo_config(".revu.yaml", |path| {
        let object = format!("{}:{path}", pinned.target_base_sha);
        let cwd = pinned.prepared.cwd();
        let opts = GitOptions {
            stdout_limit: Some(1024 * 1024),
            timeout: Some(Duration::from_secs(10)),
            ..Default::default()
        };
        let tree_entry = git
            .text(cwd, &["ls-tree", &pinned.target_base_sha, "--", path], opts)
            .map_err(std::io::Error::other)?
            .ok_or_else(|| std::io::Error::other("base policy tree entry exceeded limit"))?;
        if tree_entry.is_empty() || !tree_entry.starts_with("100") {
            return Ok(None);
        }
        git.text(cwd, &["show", &object], opts)
            .map_err(std::io::Error::other)
    });
    config
        .ok()
        .flatten()
        .and_then(|config| serde_yaml_ng::from_str::<serde_json::Value>(&config.text).ok())
        .is_some_and(|value| value["reviews"]["request_changes_workflow"] == true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::TestContext;

    #[test]
    fn publication_accepts_identical_summary_with_duplicate_static_tools_headings() {
        let ctx = TestContext::new().unwrap();
        let state = StateDb::open(&ctx.state).unwrap();
        let lease = PullLease {
            repo: "owner/repo",
            pr: 1,
            owner: "review-run",
            kind: LeaseKind::Review,
        };
        let summary = "<!-- revu:summary -->\n\n### Static tools\n\n### Static tools\n";
        assert!(ci_only_summary_change(summary, summary, &[]).is_none());
        state.connection().execute(
            "INSERT INTO prs(repo, number, last_reviewed_sha, summary_comment_id, summary_markdown, static_pending, updated_at)
             VALUES (?1, 1, 'reviewed', '77', ?2, 1, '2026-01-01T00:00:00.000Z')",
            [lease.repo, summary],
        ).unwrap();
        let prior = state.get_pr_state(lease.repo, lease.pr).unwrap().unwrap();
        state
            .connection()
            .execute("UPDATE prs SET static_pending = 0", [])
            .unwrap();
        assert!(
            state
                .acquire_pull_lease(lease, None, "2000-01-01T00:00:00.000Z")
                .unwrap()
        );
        check_continuity(&state, lease, Some(&prior), &[]).unwrap();
    }

    #[tokio::test]
    async fn publication_waits_for_ci_refresh_lease_without_preempting_it() {
        let ctx = TestContext::new().unwrap();
        let mut publication = StateDb::open(&ctx.state).unwrap();
        let refresh = StateDb::open(&ctx.state).unwrap();
        let lease = PullLease {
            repo: "owner/repo",
            pr: 1,
            owner: "review-run",
            kind: LeaseKind::Review,
        };
        let owner = format!("{CI_REFRESH_LEASE_PREFIX}fixture");
        let refresh_lease = PullLease {
            owner: &owner,
            ..lease
        };
        assert!(
            refresh
                .acquire_pull_lease(refresh_lease, None, "2000-01-01T00:00:00.000Z")
                .unwrap()
        );
        let cancel = CancellationToken::new();
        let mut acquiring = Box::pin(acquire_publication_lease(&mut publication, lease, &cancel));
        tokio::select! {
            biased;
            result = &mut acquiring => panic!("publication must wait for refresh: {result:?}"),
            () = std::future::ready(()) => (),
        }
        assert_eq!(
            refresh.pull_lease_owner(lease).unwrap().as_deref(),
            Some(owner.as_str())
        );
        assert!(refresh.release_pull_lease(refresh_lease).unwrap());
        tokio::time::timeout(Duration::from_secs(3), acquiring)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            refresh.pull_lease_owner(lease).unwrap().as_deref(),
            Some(lease.owner)
        );

        let competing = PullLease {
            owner: "competing-review",
            ..lease
        };
        tokio::select! {
            biased;
            result = acquire_publication_lease(&mut publication, competing, &cancel) => {
                assert!(result.unwrap_err().to_string().contains("review lease unavailable"));
            }
            () = std::future::ready(()) => panic!("publication must not wait for a competing review"),
        }
        assert!(!refresh.release_pull_lease(competing).unwrap());
        assert!(refresh.release_pull_lease(lease).unwrap());
    }
}
