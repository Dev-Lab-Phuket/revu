use revu_core::{cost::UsageCostTotals, test_support::TestContext, types::Billing};
use revu_engine::state::{
    StateDb,
    db::{
        ask::AskReceipt,
        fixcheck::{LeaseKind, PendingEffect, PullLease, Reanchor},
        transactions::{
            FinishRun, PostedFinding, ReviewedContinuity, RunMetrics, RunStatus, StartRun,
            SuccessfulPost, parse_reviewed_blobs, serialize_reviewed_blobs,
        },
    },
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

const REPO: &str = "Owner/Pull";
const MODEL: &str = "fixture/ask";
const AT: &str = "2026-01-01T00:00:00.000Z";
const LATER: &str = "2026-01-01T00:10:00.000Z";
const AFTER: &str = "2026-01-01T00:11:00.000Z";
const HEAD: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TREE: &str = "cccccccccccccccccccccccccccccccccccccccc";
const BLOB: &str = "dddddddddddddddddddddddddddddddddddddddd";
const NEXT: &str = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const FP: &str = "ffffffffffffffffffffffffffffffffffffffff";
const SEED: &[u8] = include_bytes!("../../../parity/pull/state/seed.db");

fn seed(path: &Path) -> StateDb {
    use std::io::Write as _;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .unwrap()
        .write_all(SEED)
        .unwrap();
    StateDb::open(path).unwrap()
}

fn start_pr(db: &StateDb, id: &str) {
    db.start_run(StartRun {
        id,
        repo: REPO,
        pr: Some(7),
        mode: "pr",
        started_at: Some(AT),
        pid: None,
        metrics: RunMetrics::default(),
    })
    .unwrap();
}

fn post<'a>(
    id: &'a str,
    head: &'a str,
    findings: &'a [PostedFinding<'a>],
    status: RunStatus,
) -> SuccessfulPost<'a> {
    SuccessfulPost {
        repo: REPO,
        pr: 7,
        head_sha: head,
        summary_comment_id: "101",
        run_id: id,
        findings,
        static_pending: false,
        summary_markdown: Some("rust summary"),
        continuity: ReviewedContinuity::default(),
        finish: FinishRun {
            status,
            finished_at: Some(AT),
            metrics: RunMetrics {
                profile: Some("deep".into()),
                ..RunMetrics::default()
            },
        },
    }
}

fn finding(fp: &str) -> PostedFinding<'_> {
    PostedFinding {
        fingerprint: fp,
        file: "src/original.rs",
        line: 3,
        rule_id: None,
        severity: "high",
        comment_id: "102",
        thread_id: Some("103"),
        last_seen_comment_id: None,
        current_sha: Some(HEAD),
        current_blob: Some(BLOB),
    }
}

fn continuity_and_ask_receipts(db: &mut StateDb) {
    let state = db.get_pr_state(REPO, 7).unwrap().unwrap();
    assert_eq!(state.last_reviewed_sha.as_deref(), Some(HEAD));
    assert_eq!(state.last_reviewed_base_sha.as_deref(), Some(BASE));
    assert_eq!(state.last_reviewed_tree.as_deref(), Some(TREE));
    assert_eq!(state.last_reviewed_profile.as_deref(), Some("standard"));
    assert_eq!(state.summary_comment_id.as_deref(), Some("100"));
    assert!(state.static_pending);
    assert_eq!(
        parse_reviewed_blobs(state.reviewed_blobs_json.as_deref().unwrap()).unwrap()["src/fixture.rs"],
        BLOB
    );
    assert!(parse_reviewed_blobs(r#"{ "version":1,"blobs":{} }"#).is_none());

    for id in ["dry-run", "no-op"] {
        start_pr(db, id);
        db.finish_run(id, FinishRun::default()).unwrap();
        assert_eq!(
            db.get_pr_state(REPO, 7)
                .unwrap()
                .unwrap()
                .last_reviewed_sha
                .as_deref(),
            Some(HEAD)
        );
    }
    start_pr(db, "rust-partial");
    db.record_successful_post(post(
        "rust-partial",
        NEXT,
        &[finding(FP)],
        RunStatus::Partial,
    ))
    .unwrap();
    let state = db.get_pr_state(REPO, 7).unwrap().unwrap();
    assert_eq!(state.last_reviewed_sha.as_deref(), Some(HEAD));
    assert_eq!(state.last_reviewed_profile.as_deref(), Some("standard"));
    assert_eq!(state.summary_comment_id.as_deref(), Some("101"));
    assert!(!state.static_pending);
    assert!(db.posted_fingerprints(REPO, 7).unwrap().contains(FP));
    start_pr(db, "rust-post");
    let blobs =
        serialize_reviewed_blobs(&BTreeMap::from([("src/moved.rs".into(), BLOB.into())])).unwrap();
    let mut posted = post("rust-post", NEXT, &[], RunStatus::Completed);
    posted.continuity = ReviewedContinuity {
        base_sha: Some(BASE),
        tree_sha: Some(TREE),
        blobs_json: Some(&blobs),
    };
    db.record_successful_post(posted).unwrap();
    let state = db.get_pr_state(REPO, 7).unwrap().unwrap();
    assert_eq!(state.last_reviewed_sha.as_deref(), Some(NEXT));
    assert_eq!(state.last_reviewed_profile.as_deref(), Some("deep"));
    assert_eq!(state.reviewed_blobs_json.as_deref(), Some(blobs.as_str()));

    let expected: Value =
        serde_json::from_str(include_str!("../../../parity/pull/state/ask-guard.json")).unwrap();
    assert_eq!(
        json!(db.estimated_ask_cost(REPO, MODEL).unwrap()),
        expected["cost"]
    );
    assert_eq!(db.estimated_ask_cost(REPO, "missing").unwrap(), None);
    for (billing, key) in [
        (Billing::Api, "metered"),
        (Billing::Subscription, "subscription"),
    ] {
        assert_eq!(
            json!(
                db.ask_cost_guard(REPO, MODEL, Some(billing), 1, Some(0.5))
                    .unwrap()
            ),
            expected[key]
        );
    }
    let skipped = UsageCostTotals::default();
    let mut accounting = UsageCostTotals::default();
    accounting.totals.cost.cost_usd = 0.1;
    accounting.totals.tokens_input = 42;
    for (id, status, ran) in [
        ("rust-ask", RunStatus::Completed, true),
        ("refused", RunStatus::Refused, false),
        ("failed-ask", RunStatus::Failed, true),
        ("aborted", RunStatus::Aborted, false),
    ] {
        db.start_ask_run(id, REPO, 7, MODEL).unwrap();
        assert!(
            db.record_successful_post(post(id, HEAD, &[], RunStatus::Completed))
                .is_err()
        );
        assert_eq!(db.get_run(id).unwrap().unwrap().status, "running");
        db.finish_ask_run(
            id,
            AskReceipt {
                status,
                ran,
                model: MODEL,
                tokens_est: if ran { 64 } else { 0 },
                accounting: if ran { &accounting } else { &skipped },
            },
        )
        .unwrap();
        let row = db.get_run(id).unwrap().unwrap();
        let name = match status {
            RunStatus::Completed => "completed",
            RunStatus::Refused => "refused",
            RunStatus::Failed => "failed",
            RunStatus::Aborted => "aborted",
            _ => unreachable!(),
        };
        assert_eq!(row.status, name);
        assert_eq!(row.pid, None);
        assert_eq!(row.metrics.completed, Some(i64::from(ran)));
        assert_eq!(
            row.metrics.successful,
            Some(i64::from(status == RunStatus::Completed))
        );
        assert_eq!(
            row.metrics.failed,
            Some(i64::from(status == RunStatus::Failed))
        );
        assert_eq!(row.metrics.tokens_input, Some(if ran { 42 } else { 0 }));
        assert_eq!(row.metrics.cost_usd, Some(if ran { 0.1 } else { 0.0 }));
        assert_eq!(row.metrics.cost_complete, Some(true));
    }
    assert_eq!(
        db.get_pr_state(REPO, 7)
            .unwrap()
            .unwrap()
            .last_reviewed_sha
            .as_deref(),
        Some(NEXT)
    );
    assert_eq!(db.posted_fingerprints(REPO, 7).unwrap().len(), 1);
    assert_eq!(
        db.connection()
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        32
    );
}

#[test]
fn pull_foundation_v32_continuity_and_ask_receipts() {
    let ctx = TestContext::new().unwrap();
    continuity_and_ask_receipts(&mut seed(&ctx.root().join("pull.db")));
}

#[test]
fn pr_fixcheck_owner_fences_and_replay() {
    let ctx = TestContext::new().unwrap();
    let path = ctx.root().join("effects.db");
    let mut db = seed(&path);
    let peer = StateDb::open(&path).unwrap();
    const NOTICE_FP: &str = "1111111111111111111111111111111111111111";
    start_pr(&db, "posting");
    db.record_successful_post(post(
        "posting",
        NEXT,
        &[finding(FP), finding(NOTICE_FP)],
        RunStatus::Completed,
    ))
    .unwrap();
    for kind in [LeaseKind::Review, LeaseKind::Feedback] {
        let first = PullLease {
            repo: REPO,
            pr: 7,
            owner: "first",
            kind,
        };
        let second = PullLease {
            owner: "second",
            ..first
        };
        assert!(db.acquire_pull_lease(first, Some(AT), AT).unwrap());
        assert!(!peer.acquire_pull_lease(second, Some(LATER), AT).unwrap());
        assert!(db.renew_pull_lease(first, Some(LATER)).unwrap());
        assert!(!peer.acquire_pull_lease(second, Some(AFTER), LATER).unwrap());
        assert!(peer.acquire_pull_lease(second, Some(AFTER), AFTER).unwrap());
        let anchor = || Reanchor {
            fingerprint: FP,
            path: "src/moved.rs",
            line: 8,
            head: NEXT,
            blob: None,
        };
        assert!(!db.reanchor_fixcheck(first, anchor()).unwrap());
        assert!(!db.renew_pull_lease(first, Some(AFTER)).unwrap());
        assert!(!db.release_pull_lease(first).unwrap());
        assert_eq!(
            peer.reanchor_fixcheck(second, anchor()).unwrap(),
            matches!(kind, LeaseKind::Feedback)
        );
        assert!(peer.release_pull_lease(second).unwrap());
    }
    let lease = PullLease {
        repo: REPO,
        pr: 7,
        owner: "effect",
        kind: LeaseKind::Feedback,
    };
    let successor = PullLease {
        owner: "successor",
        ..lease
    };
    assert!(db.acquire_pull_lease(lease, Some(AT), AT).unwrap());
    let reply = PendingEffect::FixedReply(NEXT);
    let resolve = PendingEffect::FixedResolve(NEXT);
    assert!(
        db.set_fixcheck_pending(lease, FP, None, Some(reply))
            .unwrap()
    );
    assert!(
        !db.set_fixcheck_pending(lease, FP, None, Some(reply))
            .unwrap()
    );
    assert!(db.owns_fixcheck_effect(lease, FP, reply).unwrap());
    assert!(
        peer.acquire_pull_lease(successor, Some(LATER), LATER)
            .unwrap()
    );
    assert!(!db.owns_fixcheck_effect(lease, FP, reply).unwrap());
    assert!(peer.owns_fixcheck_effect(successor, FP, reply).unwrap());
    assert!(
        !db.set_fixcheck_pending(lease, FP, Some(reply), Some(resolve))
            .unwrap()
    );
    let persisted = || db.lookup_feedback_state(REPO, 7, FP).unwrap().unwrap();
    assert_eq!(
        persisted().fix_pending_effect.as_deref(),
        Some(format!("fixed:reply@{NEXT}").as_str())
    );
    assert_eq!(persisted().fingerprint, FP);
    assert_eq!(persisted().current_path.as_deref(), Some("src/moved.rs"));
    assert_eq!(persisted().current_line, Some(8));
    assert_eq!(persisted().current_sha.as_deref(), Some(NEXT));
    assert_eq!(persisted().current_blob.as_deref(), Some(BLOB));
    assert!(
        peer.set_fixcheck_pending(successor, FP, Some(reply), Some(resolve))
            .unwrap()
    );
    assert!(!db.complete_fixcheck_effect(lease, FP, resolve).unwrap());
    assert!(
        peer.complete_fixcheck_effect(successor, FP, resolve)
            .unwrap()
    );
    assert!(
        !peer
            .complete_fixcheck_effect(successor, FP, resolve)
            .unwrap()
    );
    assert!(
        !peer
            .set_fixcheck_pending(successor, FP, None, Some(reply))
            .unwrap()
    );
    assert_eq!(persisted().outcome.as_deref(), Some("fixed"));
    assert_eq!(persisted().fix_pending_effect, None);
    let notice = PendingEffect::StillPresentReply(NEXT);
    assert!(
        peer.set_fixcheck_pending(successor, NOTICE_FP, None, Some(notice))
            .unwrap()
    );
    assert!(
        peer.complete_fixcheck_effect(successor, NOTICE_FP, notice)
            .unwrap()
    );
    assert!(
        !peer
            .set_fixcheck_pending(successor, NOTICE_FP, None, Some(notice))
            .unwrap()
    );
    let notified = db
        .lookup_feedback_state(REPO, 7, NOTICE_FP)
        .unwrap()
        .unwrap();
    assert!(notified.fix_notified);
    assert_eq!(notified.fix_pending_effect, None);
    assert_eq!(notified.outcome.as_deref(), Some("open"));
    assert_eq!(
        db.connection()
            .query_row(
                "SELECT outcome_revision FROM findings WHERE fingerprint = ?",
                [FP],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
}

#[test]
fn pull_foundation_plan_caps_match_typescript() {
    use revu_core::{
        config::parse_config,
        profile::{ResolveProfileInput, resolve_profile},
        types::{ReviewInput, Reviewer},
    };
    use revu_engine::{
        cli::plan_cap::plan_cap_text,
        input::chunk::{ChunkMeta, ChunkWork, ReviewChunk, RuntimeChunkMeta},
    };
    let input: ReviewInput = serde_json::from_value(json!({
        "repo":"fixture", "cwd":"fixture", "mode":"pr", "base_sha":BASE, "head_sha":HEAD,
        "hunks":[], "changed_files":["src/example.rs"]
    }))
    .unwrap();
    let chunks = [ReviewChunk {
        input: input.clone(),
        target_base_sha: None,
        chunk: RuntimeChunkMeta::new(ChunkMeta {
            id: "1".into(),
            index: 1,
            total: 1,
            files: input.changed_files.clone(),
            other_files: vec![],
        }),
        work: ChunkWork::ordinary("1"),
    }];
    let config = parse_config("", None, Path::new("/")).unwrap();
    let mut options = ResolveProfileInput::new(&config);
    options.cli_profile = Some("standard");
    let mut profile = resolve_profile(options).unwrap();
    profile.reviewers = vec![Reviewer::Correctness, Reviewer::Security];
    let expected: Value =
        serde_json::from_str(include_str!("../../../parity/pull/support/plan-cap.json")).unwrap();
    assert_eq!(
        plan_cap_text(&input, &chunks, &profile, &BTreeMap::new()),
        expected["source"]
    );
    assert_eq!(
        plan_cap_text(
            &input,
            &chunks,
            &profile,
            &BTreeMap::from([("src/example.rs".into(), "docs".into())])
        ),
        expected["docs"]
    );
    assert_eq!(
        plan_cap_text(&input, &[], &profile, &BTreeMap::new()),
        expected["empty"]
    );
    profile.max_turns = Some(BTreeMap::from([(Reviewer::Correctness, 3)]));
    assert_eq!(
        plan_cap_text(&input, &chunks, &profile, &BTreeMap::new()),
        expected["mixed"]
    );
    profile
        .max_turns
        .as_mut()
        .unwrap()
        .insert(Reviewer::Security, 3);
    profile.task_timeout_ms = Some(revu_core::types::ReviewerSamples {
        correctness: 1250,
        guidelines: 0,
        security: 1250,
        maintainability: None,
    });
    assert_eq!(
        plan_cap_text(&input, &chunks, &profile, &BTreeMap::new()),
        expected["explicit"]
    );
}

#[tokio::test]
async fn pr_review_pinned_reads_and_explicit_fake_publication() {
    use revu_core::child_env::ChildEnv;
    use revu_engine::{
        cli::pull_input::PullInput,
        input::{
            git::{Git, GitOptions, local::PrepareContext},
            pr::{PrRequest, PreparePrOptions},
        },
        output::github::GithubReviewPlan,
        vcs::{Gh, ReviewPost, WriteOptions},
    };
    use std::{fs, os::unix::fs::PermissionsExt as _, time::Duration};
    let fixture = TestContext::new().unwrap();
    let root = fixture.root();
    let repo = &fixture.repo;
    let bin = root.join("gh");
    fs::write(&bin, include_bytes!("../../../parity/pull/support/gh")).unwrap();
    fs::set_permissions(&bin, fs::Permissions::from_mode(0o700)).unwrap();
    let git_text = |args: &[&str]| {
        String::from_utf8(fixture.git(args).unwrap().stdout)
            .unwrap()
            .trim()
            .to_owned()
    };
    git_text(&["init", "-b", "main"]);
    git_text(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
    ]);
    let commit = |message| {
        git_text(&[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            message,
        ])
    };
    fs::write(repo.join("example.rs"), "pub const N: u32 = 1;\n").unwrap();
    git_text(&["add", "example.rs"]);
    commit("base");
    let base = git_text(&["rev-parse", "HEAD"]);
    fs::write(repo.join("example.rs"), "pub const N: u32 = 2;\n").unwrap();
    git_text(&["add", "example.rs"]);
    commit("head");
    let head = git_text(&["rev-parse", "HEAD"]);
    let env = ChildEnv::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("HOME".into(), fixture.home.as_os_str().into()),
        (
            "XDG_CONFIG_HOME".into(),
            fixture.xdg_config.as_os_str().into(),
        ),
        ("XDG_DATA_HOME".into(), root.into()),
        ("XDG_STATE_HOME".into(), root.into()),
        ("XDG_CACHE_HOME".into(), root.into()),
        ("REVU_STATE_PATH".into(), root.join("vcs.db").into()),
        ("TMPDIR".into(), root.into()),
        ("PULL_FIXTURE".into(), root.into()),
    ]);
    // Block Git transport at the fixture executable even if the adapter tries a fetch.
    let git_bin = root.join("git");
    fs::write(
        &git_bin,
        "#!/bin/sh\nif [ \"$7\" = fetch ]; then exit 1; fi\nexec /usr/bin/git \"$@\"\n",
    )
    .unwrap();
    fs::set_permissions(&git_bin, fs::Permissions::from_mode(0o700)).unwrap();
    let git = Git::new(&env).with_executable(git_bin);
    let context = PrepareContext {
        git: &git,
        tmp: root,
        options: GitOptions {
            timeout: Some(Duration::from_secs(5)),
            ..GitOptions::default()
        },
        diagnostic: &|message| panic!("{message}"),
    };
    let gh = Gh::new(&bin, &env);
    let reader = PullInput::new(&gh);
    let prepare = || {
        reader.prepare(
            context,
            repo,
            PrRequest::Number(7),
            &PreparePrOptions {
                full: true,
                ..PreparePrOptions::default()
            },
        )
    };
    let assert_clean = || {
        assert_eq!(
            git_text(&["worktree", "list", "--porcelain"])
                .lines()
                .filter(|x| x.starts_with("worktree "))
                .count(),
            1
        )
    };
    assert_eq!(
        prepare().unwrap_err().to_string(),
        "gh failed (exit 1): fixture: PR metadata denied"
    );
    assert_clean();
    let metadata = |base: &str| {
        fs::write(root.join("pr.json"), json!({
        "number":7, "baseRefName":"main", "headRefName":"fixture", "baseRefOid":base, "headRefOid":head,
        "author":{"login":"fixture"}, "state":"OPEN"
    }).to_string()).unwrap()
    };
    metadata(BASE);
    assert_eq!(
        prepare().unwrap_err().to_string(),
        "git fetch --no-tags --quiet origin main failed (exit 1): "
    );
    assert_clean();
    metadata(&base);
    let pr = prepare().unwrap();
    assert_eq!(pr.prepared.input.base_sha, base);
    assert_eq!(pr.prepared.input.head_sha, head);
    assert_eq!(pr.prepared.input.changed_files, ["example.rs"]);
    fs::write(root.join("threads.json"), json!({"data":{"repository":{"pullRequest":{
        "headRefOid":head, "baseRefOid":base, "reviewThreads":{"nodes":[], "pageInfo":{"hasNextPage":false, "endCursor":null}}
    }}}}).to_string()).unwrap();
    assert!(reader.threads(&pr, None).await.unwrap().threads.is_empty());
    assert!(!root.join("writes").exists());
    assert!(!root.join("unexpected").exists());
    assert_eq!(
        fs::read_to_string(root.join("reads")).unwrap(),
        "pr view\npr view\npr view\nreviewThreads\nreviewThreads\n"
    );

    let mut publish_env = env.clone();
    publish_env.insert("PULL_ALLOW_POST".into(), "1".into());
    let publisher = Gh::new(&bin, &publish_env);
    for (name, data) in [
        ("user.json", r#"{"login":"fixture"}"#),
        ("issue-comments.json", "[[]]"),
        ("write.json", r#"{"id":101}"#),
    ] {
        fs::write(root.join(name), data).unwrap();
    }
    let plan = GithubReviewPlan {
        findings: vec![],
        inline: vec![],
        overflow: vec![],
        comments: vec![],
    };
    let summary = "<!-- revu:summary -->\nFixture summary";
    let succeeded = publisher
        .post_review(
            &pr.reference,
            ReviewPost {
                commit_id: &head,
                event: "COMMENT",
                summary,
                existing_summary_id: None,
                plan: &plan,
                context: None,
            },
            WriteOptions::default(),
        )
        .await
        .unwrap();
    assert_eq!(succeeded.summary_id, "101");
    assert_eq!(
        fs::read_to_string(root.join("writes")).unwrap(),
        format!(
            "api repos/owner/repo/issues/7/comments --method POST --input -\n{}",
            json!({"body":summary})
        )
    );
    assert!(!root.join("unexpected").exists());
    pr.prepared.cleanup(&git).unwrap();
    assert_clean();
}

#[test]
#[ignore = "explicit fixture-owned Rust-to-TypeScript exporter"]
fn export_pull_state() {
    let root = std::path::PathBuf::from(std::env::var_os("REVU_PULL_STATE_ROOT").unwrap());
    assert!(
        root.is_absolute()
            && root
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("revu-pull-reverse-")
    );
    continuity_and_ask_receipts(&mut seed(&root.join("rust.db")));
}
