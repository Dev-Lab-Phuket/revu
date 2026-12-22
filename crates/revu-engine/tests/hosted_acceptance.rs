//! Exercise the production broker, coordinator, validator and durable ledger
//! together. The API, worker and metered reviewer here have no live transport.

use std::{
    fs,
    os::unix::fs::PermissionsExt,
    sync::{Arc, Mutex},
    time::Duration,
};

use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};
use revu_engine::hosted::{
    admission::OperatorConfig,
    contracts::{
        BoxFuture, HostedError, HostedInference, HostedResult, MeteredReview, PrIdentity,
        PublicationReceipt, ReviewOutcome, ReviewPreview, ReviewRequest, RunIdentity, SourceInput,
        SourceScope, WorkerEvidence, WorkerLauncher, WorkerSession,
    },
    result::validate,
    review::{ReviewServices, run_admitted},
    state::HostedState,
    transport::{GitHubApi, GitHubRequest},
};
use serde_json::{Value, json};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

const BASE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OLD_TREE: &str = "cccccccccccccccccccccccccccccccccccccccc";
const NEW_TREE: &str = "dddddddddddddddddddddddddddddddddddddddd";
const BLOB: &str = "ce013625030ba8dba906f756967f9e9ca394464a"; // hello\n
const PATCH: &str = "@@ -0,0 +1 @@\n+hello";
const DIFF: &str =
    "diff --git a/a.txt b/a.txt\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+hello\n";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Scenario {
    Good,
    CannotLaunch,
    IncompleteCompare,
    ForgedHead,
    ForgedDiff,
    CleanupFailure,
    OverspendReservation,
    UnknownUsage,
    Overrun,
    FailedInference,
    OffScope,
    CancelSource,
    CancelWorker,
    CancelInference,
}

struct Offline {
    scenario: Scenario,
    trace: Arc<Mutex<Vec<&'static str>>>,
    cancel: CancellationToken,
    deadline: Instant,
}

impl Offline {
    fn new(scenario: Scenario) -> Self {
        Self {
            scenario,
            trace: Arc::default(),
            cancel: CancellationToken::new(),
            deadline: Instant::now() + Duration::from_secs(60),
        }
    }

    fn step(&self, label: &'static str) {
        self.trace.lock().unwrap().push(label);
    }

    fn steps(&self) -> Vec<&'static str> {
        self.trace.lock().unwrap().clone()
    }

    async fn run(
        &self,
        state: &mut HostedState,
        config: &OperatorConfig,
    ) -> HostedResult<(RunIdentity, ReviewPreview)> {
        let (run, outcome) = self.run_request(state, config, false).await?;
        assert!(outcome.publication.is_none());
        Ok((run, outcome.preview))
    }

    async fn run_request(
        &self,
        state: &mut HostedState,
        config: &OperatorConfig,
        post: bool,
    ) -> HostedResult<(RunIdentity, ReviewOutcome)> {
        let repo = config.authorize(&ReviewRequest {
            installation_id: 1,
            repository_id: 2,
            slug: "dummy/repo".into(),
            pr: 3,
            post,
        })?;
        run_admitted(
            state,
            ReviewServices {
                api: self,
                launcher: self,
                inference: self,
            },
            config.inference(),
            &repo,
            identity(),
            &self.cancel,
            self.deadline,
            async |_, run, body, _| {
                self.step("publish");
                assert_eq!(run.pr, 3);
                assert_eq!(run.head, HEAD);
                assert!(body.contains(&format!("Hosted Revu review of commit {HEAD}")));
                assert!(body.contains(&finding().body));
                Ok(PublicationReceipt {
                    review_id: 42,
                    head: run.head.clone(),
                })
            },
        )
        .await
    }
}

fn identity() -> PrIdentity {
    PrIdentity {
        installation_id: 1,
        repository_id: 2,
        pr: 3,
        base: BASE.into(),
        head: HEAD.into(),
        changed_files: 1,
    }
}

impl GitHubApi for Offline {
    fn request(&self, request: GitHubRequest) -> BoxFuture<'_, HostedResult<Value>> {
        Box::pin(async move {
            if let GitHubRequest::Compare { base, head } = &request {
                assert_eq!((base.as_str(), head.as_str()), (BASE, HEAD));
            }
            let response = match request {
                GitHubRequest::Compare { .. } => {
                    self.step("compare");
                    if self.scenario == Scenario::CancelSource {
                        self.cancel.cancel();
                        return std::future::pending().await;
                    }
                    let mut comparison = json!({
                        "status": "ahead", "behind_by": 0, "ahead_by": 1, "total_commits": 1,
                        "base_commit": {"sha": BASE}, "merge_base_commit": {"sha": BASE},
                        "commits": [{"sha": HEAD}],
                        "files": [{"filename": "a.txt", "sha": BLOB, "status": "added", "patch": PATCH, "additions": 1, "deletions": 0, "changes": 1}]
                    });
                    if self.scenario == Scenario::IncompleteCompare {
                        comparison["files"] = json!([]);
                    }
                    comparison
                }
                GitHubRequest::Commit { sha } if sha == BASE => {
                    self.step("base commit");
                    json!({"sha": BASE, "tree": {"sha": OLD_TREE}})
                }
                GitHubRequest::Commit { sha } if sha == HEAD => {
                    self.step("head commit");
                    json!({"sha": HEAD, "tree": {"sha": NEW_TREE}})
                }
                GitHubRequest::Tree { sha } if sha == OLD_TREE => {
                    self.step("base tree");
                    json!({"sha": OLD_TREE, "truncated": false, "tree": [
                        {"path": "unrelated.txt", "sha": BASE, "mode": "100644", "type": "blob", "size": 13}
                    ]})
                }
                GitHubRequest::Tree { sha } if sha == NEW_TREE => {
                    self.step("head tree");
                    json!({"sha": NEW_TREE, "truncated": false, "tree": [
                        {"path": "a.txt", "sha": BLOB, "mode": "100644", "type": "blob", "size": 6},
                        {"path": "unrelated.txt", "sha": BASE, "mode": "100644", "type": "blob", "size": 13}
                    ]})
                }
                GitHubRequest::Blob { sha } if sha == BLOB => {
                    self.step("changed blob");
                    json!({"sha": BLOB, "size": 6, "encoding": "base64", "content": "aGVsbG8K", "url": "https://unused.invalid"})
                }
                _ => panic!("unexpected route; preview must only read pinned changed objects"),
            };
            Ok(response)
        })
    }
}

impl WorkerLauncher for Offline {
    fn launch(
        &self,
        run: RunIdentity,
        _: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<Box<dyn WorkerSession>>> {
        Box::pin(async move {
            self.step("launch");
            if self.scenario == Scenario::CannotLaunch {
                return Err(HostedError("dummy containment unavailable"));
            }
            Ok(Box::new(Worker {
                run,
                scenario: self.scenario,
                trace: self.trace.clone(),
            }) as Box<dyn WorkerSession>)
        })
    }
}

struct Worker {
    run: RunIdentity,
    scenario: Scenario,
    trace: Arc<Mutex<Vec<&'static str>>>,
}

impl WorkerSession for Worker {
    fn materialize(
        &mut self,
        input: SourceInput,
        cancel: CancellationToken,
    ) -> BoxFuture<'_, HostedResult<WorkerEvidence>> {
        Box::pin(async move {
            self.trace.lock().unwrap().push("materialize");
            assert_eq!(input.run, self.run);
            assert_eq!(input.merge_base, BASE);
            assert_eq!(input.files.len(), 1);
            let file = &input.files[0];
            assert_eq!(file.path, "a.txt");
            assert_eq!(file.patch, PATCH);
            assert!(file.before.is_none());
            let blob = file.after.as_ref().unwrap();
            assert_eq!(blob.sha, BLOB);
            assert_eq!(blob.content_base64, "aGVsbG8K");
            if self.scenario == Scenario::CancelWorker {
                cancel.cancel();
                return Err(HostedError("dummy worker cancelled"));
            }
            let mut evidence = WorkerEvidence {
                run: self.run.clone(),
                diff: DIFF.into(),
            };
            if self.scenario == Scenario::ForgedHead {
                evidence.run.head = OLD_TREE.into();
            }
            if self.scenario == Scenario::ForgedDiff {
                evidence.diff.push_str("+forged\n");
            }
            Ok(evidence)
        })
    }

    fn cleanup(self: Box<Self>) -> BoxFuture<'static, HostedResult<()>> {
        Box::pin(async move {
            self.trace.lock().unwrap().push("cleanup");
            if self.scenario == Scenario::CleanupFailure {
                Err(HostedError("dummy cleanup failed"))
            } else {
                Ok(())
            }
        })
    }
}

impl HostedInference for Offline {
    fn reserve_microusd(&self, diff: &str) -> HostedResult<u64> {
        self.step("estimate");
        assert_eq!(diff, DIFF);
        Ok(if self.scenario == Scenario::OverspendReservation {
            101
        } else {
            80
        })
    }

    fn review<'a>(
        &'a self,
        evidence: &'a WorkerEvidence,
        cancel: CancellationToken,
    ) -> BoxFuture<'a, MeteredReview> {
        Box::pin(async move {
            self.step("inference");
            assert_eq!(evidence.run.head, HEAD);
            assert_eq!(evidence.diff, DIFF);
            let mut finding = finding();
            if self.scenario == Scenario::OffScope {
                finding.line = 2;
            }
            if self.scenario == Scenario::CancelInference {
                cancel.cancel();
            }
            MeteredReview {
                result: if self.scenario == Scenario::FailedInference {
                    Err(HostedError("dummy review failed"))
                } else {
                    Ok(vec![finding])
                },
                actual_microusd: match self.scenario {
                    Scenario::UnknownUsage => None,
                    Scenario::Overrun => Some(81),
                    _ => Some(30),
                },
            }
        })
    }
}

fn finding() -> Finding {
    Finding {
        id: "fixture-1".into(),
        source: FindingSource::Correctness,
        kind: FindingKind::Bug,
        severity: Severity::High,
        file: "a.txt".into(),
        line: 1,
        end_line: None,
        rule_id: None,
        title: "Greeting is unconditional".into(),
        body: "The routine now ignores the caller preference.".into(),
        suggestion: None,
        suggestion_base: None,
        confidence: 0.9,
        verdict: Verdict::Real,
        fingerprint: None,
        custom_agent_name: None,
        seen_in: None,
        verifier_reason: None,
    }
}

#[test]
fn hosted_acceptance_filters_unverified_duplicates_and_rejects_unsafe_output() {
    let mut scope = SourceScope {
        run: identity().new_run(),
        expected_diff: DIFF.into(),
        head_lines: [("a.txt".into(), [1, 3].into_iter().collect())].into(),
    };
    let mut real = finding();
    real.title = "Greeting doesn’t respect preferences".into();
    real.body = "Always says “hello” — even when disabled.".into();
    real.verifier_reason = Some("The new branch doesn’t handle an empty value.".into());
    let mut unverified = real.clone();
    unverified.verdict = Verdict::Unsure;
    // A rejected candidate is never published, so it cannot cost the others.
    let mut off_scope = real.clone();
    off_scope.verdict = Verdict::False;
    off_scope.line = 2;
    off_scope.body = "`unsafe`".into();
    let mut distinct = real.clone();
    distinct.body = "The fallback branch also ignores the locale.".into();
    let preview = validate(
        &scope,
        vec![
            unverified,
            off_scope,
            real.clone(),
            real.clone(),
            distinct.clone(),
        ],
    )
    .unwrap();
    assert_eq!(preview.findings, vec![real.clone(), distinct.clone()]);
    assert_eq!(preview.body.matches(&real.title).count(), 2);
    assert_eq!(preview.body.matches(&real.body).count(), 1);
    assert_eq!(preview.body.matches(&distinct.body).count(), 1);
    for body in [
        "The metadata: field is unused.",
        "Hotel: rooms/beds.",
        "Loading a private key fails when the optional field is empty.",
    ] {
        let mut prose = real.clone();
        prose.body = body.into();
        assert!(validate(&scope, vec![prose]).is_ok(), "refused {body:?}");
    }
    for body in [
        "data:text/html",
        "call tel:123",
        "unsafe\noutput",
        "escaped\x1b[0m",
        "zero\u{200b}width",
        "bidi\u{202e}override",
        "@team",
        "#5",
        "![image]",
        "<em>bold</em>",
        "```suggestion",
        "https://unused.invalid",
        "www.unused.invalid",
        "ghp_dummy",
        "xoxb-000000000000-000000000000-not-a-real-token",
        "Bearer dummy",
        "api key: dummy",
        "-----BEGIN PRIVATE KEY-----\nc3ludGhldGlj\n-----END PRIVATE KEY-----",
        "-----BEGIN PRIVATE KEY-----",
        "__emphasis__",
    ] {
        let mut unsafe_finding = real.clone();
        unsafe_finding.body = body.into();
        assert!(
            validate(&scope, vec![unsafe_finding]).is_err(),
            "accepted {body:?}"
        );
    }
    let mut invalid = real.clone();
    invalid.body = format!("{}’", "a".repeat(798)); // 801 UTF-8 bytes
    assert!(validate(&scope, vec![invalid]).is_err());
    let mut invalid = real.clone();
    invalid.end_line = Some(3); // range crosses an unchanged line
    assert!(validate(&scope, vec![invalid]).is_err());
    let mut invalid = real.clone();
    invalid.suggestion = Some("replacement".into());
    assert!(validate(&scope, vec![invalid]).is_err());
    let mut invalid = real.clone();
    invalid.verifier_reason = Some("@team".into());
    assert!(validate(&scope, vec![invalid]).is_err());
    assert!(validate(&scope, vec![real.clone(); 13]).is_err());
    scope.run.head = "not-a-commit".into();
    assert!(validate(&scope, vec![real]).is_err());
}

#[test]
fn hosted_acceptance_allows_www_in_scoped_paths_but_not_prose() {
    let path = "www.example/handler.rs";
    let scope = SourceScope {
        run: identity().new_run(),
        expected_diff: DIFF.replace("a.txt", path),
        head_lines: [(path.into(), [1].into())].into(),
    };
    let mut confirmed = finding();
    confirmed.file = path.into();
    let preview = validate(&scope, vec![confirmed.clone()]).unwrap();
    assert_eq!(preview.findings, vec![confirmed.clone()]);
    assert!(preview.body.contains("```text\nwww.example/handler.rs:1"));

    confirmed.body = "See www.example for details.".into();
    assert!(validate(&scope, vec![confirmed]).is_err());
}

#[test]
fn hosted_acceptance_rejects_credential_markers_in_scoped_paths() {
    let path = "glpat-abcdefghijklmnopqrst/handler.rs";
    let scope = SourceScope {
        run: identity().new_run(),
        expected_diff: DIFF.replace("a.txt", path),
        head_lines: [(path.into(), [1].into())].into(),
    };
    let mut confirmed = finding();
    confirmed.file = path.into();
    assert!(validate(&scope, vec![confirmed]).is_err());
}

fn fixture() -> (tempfile::TempDir, OperatorConfig) {
    fixture_with_post(false)
}

fn fixture_with_post(allow_post: bool) -> (tempfile::TempDir, OperatorConfig) {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let state = root.join("state");
    fs::create_dir(&state).unwrap();
    fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
    let app = root.join("app.key");
    let api = root.join("api.key");
    let path = root.join("config.toml");
    let settings = format!(
        r#"enabled = true
state_dir = {state:?}
worker_image = "revu-worker@sha256:{digest}"
allow_post = {allow_post}
[github]
app_id = 4
private_key_file = {app:?}
[inference]
endpoint = "https://unused.invalid/v1/chat/completions"
api_key_file = {api:?}
model = "dummy"
per_run_microusd = 100
daily_microusd = 120
input_microusd_per_million_tokens = 1
output_microusd_per_million_tokens = 1
[[repositories]]
installation_id = 1
repository_id = 2
slug = "dummy/repo"
allow_post = {allow_post}
"#,
        digest = "b".repeat(64)
    );
    for (file, content) in [
        (app, "dummy-app"),
        (api, "dummy-api"),
        (path.clone(), &settings),
    ] {
        fs::write(&file, content).unwrap();
        fs::set_permissions(file, fs::Permissions::from_mode(0o600)).unwrap();
    }
    (dir, OperatorConfig::load(&path).unwrap())
}

#[tokio::test]
async fn hosted_acceptance_previews_with_pinned_evidence_and_accounts_actual_spend() {
    let (_dir, config) = fixture();
    let mut state = HostedState::open(config.state_dir()).unwrap();
    let offline = Offline::new(Scenario::Good);
    let (run, preview) = offline.run(&mut state, &config).await.unwrap();
    assert_eq!(run.head, HEAD);
    assert_eq!(preview.findings, vec![finding()]);
    assert!(
        preview
            .body
            .contains(&format!("Hosted Revu review of commit {HEAD}"))
    );
    assert!(
        preview
            .body
            .contains("a.txt:1 [high] Greeting is unconditional")
    );
    assert_eq!(
        offline.steps(),
        [
            "launch",
            "compare",
            "base commit",
            "head commit",
            "base tree",
            "head tree",
            "changed blob",
            "materialize",
            "cleanup",
            "estimate",
            "inference"
        ]
    );
    assert_eq!(persisted_usage(&config), (Some(30), false));
}

#[tokio::test]
async fn hosted_acceptance_expired_deadline_reconciles_without_dispatch() {
    let (_dir, config) = fixture();
    let mut state = HostedState::open(config.state_dir()).unwrap();
    let offline = Offline {
        deadline: Instant::now() - Duration::from_secs(1),
        ..Offline::new(Scenario::Good)
    };
    let error = offline.run(&mut state, &config).await.err().unwrap();
    assert_eq!(error.0, "hosted review timed out");
    assert!(!offline.cancel.is_cancelled());
    assert!(!offline.steps().contains(&"inference"));
    assert_eq!(persisted_usage(&config), (Some(0), false));

    let limits = config.inference();
    state
        .reserve(
            &identity().new_run(),
            limits.per_run_microusd(),
            limits.per_run_microusd(),
            limits.daily_microusd(),
        )
        .unwrap();
}

fn persisted_usage(config: &OperatorConfig) -> (Option<u64>, bool) {
    rusqlite::Connection::open_with_flags(
        config.state_dir().join("hosted.sqlite3"),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap()
    .query_row("SELECT actual, uncertain FROM spend", [], |row| {
        Ok((row.get(0)?, row.get(1)?))
    })
    .unwrap()
}

#[tokio::test]
async fn hosted_acceptance_publishes_only_when_requested_and_cleanup_succeeds() {
    let (_dir, config) = fixture_with_post(true);
    let mut state = HostedState::open(config.state_dir()).unwrap();

    let preview = Offline::new(Scenario::Good);
    let (_, outcome) = preview
        .run_request(&mut state, &config, false)
        .await
        .unwrap();
    assert!(outcome.publication.is_none());
    assert!(!preview.steps().contains(&"publish"));

    let post = Offline::new(Scenario::Good);
    let (_, outcome) = post.run_request(&mut state, &config, true).await.unwrap();
    let receipt = outcome.publication.unwrap();
    assert_eq!((receipt.review_id, receipt.head.as_str()), (42, HEAD));
    let steps = post.steps();
    assert!(steps.ends_with(&["cleanup", "estimate", "inference", "publish"]));
    assert_eq!(steps.iter().filter(|&&step| step == "publish").count(), 1);

    let failed = Offline::new(Scenario::CleanupFailure);
    let error = failed
        .run_request(&mut state, &config, true)
        .await
        .err()
        .unwrap();
    assert_eq!(error.0, "dummy cleanup failed");
    assert!(failed.steps().ends_with(&["materialize", "cleanup"]));
    assert!(!failed.steps().contains(&"publish"));
}

#[tokio::test]
async fn hosted_acceptance_refuses_unsafe_evidence_cleanup_and_reservations_before_inference() {
    for scenario in [
        Scenario::CannotLaunch,
        Scenario::IncompleteCompare,
        Scenario::ForgedHead,
        Scenario::ForgedDiff,
        Scenario::CleanupFailure,
        Scenario::OverspendReservation,
        Scenario::CancelSource,
        Scenario::CancelWorker,
    ] {
        let (_dir, config) = fixture();
        let mut state = HostedState::open(config.state_dir()).unwrap();
        let offline = Offline::new(scenario);
        let attempt = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            offline.run(&mut state, &config),
        )
        .await
        .unwrap();
        assert!(attempt.is_err(), "{scenario:?}");
        assert!(!offline.steps().contains(&"inference"), "{scenario:?}");
        let steps = offline.steps();
        match scenario {
            Scenario::CannotLaunch => assert_eq!(steps, ["launch"]),
            Scenario::IncompleteCompare | Scenario::CancelSource => {
                assert_eq!(steps, ["launch", "compare", "cleanup"]);
            }
            Scenario::OverspendReservation => assert!(steps.ends_with(&["cleanup", "estimate"])),
            _ => assert!(steps.ends_with(&["materialize", "cleanup"])),
        }
        assert!(
            Offline::new(Scenario::Good)
                .run(&mut state, &config)
                .await
                .is_ok()
        );
    }
}

#[tokio::test]
async fn hosted_acceptance_reconciles_failures_and_persists_uncertainty_across_restart() {
    for (scenario, actual, blocked) in [
        (Scenario::UnknownUsage, None, true),
        (Scenario::Overrun, Some(81), true),
        (Scenario::FailedInference, Some(30), false),
        (Scenario::OffScope, Some(30), false),
        (Scenario::CancelInference, Some(30), false),
    ] {
        let (_dir, config) = fixture();
        let mut state = HostedState::open(config.state_dir()).unwrap();
        let offline = Offline::new(scenario);
        assert!(
            offline.run(&mut state, &config).await.is_err(),
            "{scenario:?}"
        );
        assert!(offline.steps().contains(&"inference"), "{scenario:?}");
        drop(state);
        let mut state = HostedState::open(config.state_dir()).unwrap();
        assert_eq!(
            persisted_usage(&config),
            (actual, actual.is_none()),
            "{scenario:?}"
        );
        let next = Offline::new(Scenario::Good);
        assert_eq!(
            next.run(&mut state, &config).await.is_err(),
            blocked,
            "{scenario:?}"
        );
        assert_eq!(
            next.steps().contains(&"inference"),
            !blocked,
            "{scenario:?}"
        );
    }
}

#[tokio::test]
async fn hosted_acceptance_refuses_duplicate_or_uncertain_posts_before_spend() {
    for (previous_head, confirmed) in [(HEAD, true), (HEAD, false), (BLOB, false)] {
        let (_dir, config) = fixture_with_post(true);
        let mut state = HostedState::open(config.state_dir()).unwrap();
        let previous = PrIdentity {
            head: previous_head.into(),
            ..identity()
        }
        .new_run();
        state.reserve(&previous, 100, 100, 120).unwrap();
        state.reconcile(&previous, Some(2)).unwrap();
        state.begin_publication(&previous).unwrap();
        if confirmed {
            state
                .finish_publication(
                    &previous,
                    &PublicationReceipt {
                        review_id: 42,
                        head: previous.head.clone(),
                    },
                )
                .unwrap();
        }
        drop(state);

        let mut state = HostedState::open(config.state_dir()).unwrap();
        let post = Offline::new(Scenario::Good);
        let error = post
            .run_request(&mut state, &config, true)
            .await
            .err()
            .unwrap();
        assert_eq!(error.0, "hosted publication already attempted or uncertain");
        assert!(post.steps().is_empty(), "post must be refused before work");

        let preview = Offline::new(Scenario::Good);
        let (next, _) = preview.run(&mut state, &config).await.unwrap();
        assert_ne!(previous.run_id, next.run_id);
        // The final ledger check still blocks replay independently of preflight.
        assert!(state.begin_publication(&next).is_err());
    }
}

#[tokio::test]
async fn hosted_acceptance_requires_effective_spend_writes() {
    for (operation, inference_allowed) in [("INSERT", false), ("UPDATE", true)] {
        let (_dir, config) = fixture();
        let mut state = HostedState::open(config.state_dir()).unwrap();
        let db = rusqlite::Connection::open(config.state_dir().join("hosted.sqlite3")).unwrap();
        db.execute_batch(&format!(
            "CREATE TRIGGER ignore_spend BEFORE {operation} ON spend BEGIN SELECT RAISE(IGNORE); END;"
        ))
        .unwrap();
        let offline = Offline::new(Scenario::Good);
        let result = offline.run(&mut state, &config).await;
        assert_eq!(offline.steps().contains(&"inference"), inference_allowed);
        assert!(
            result.is_err(),
            "ignored {operation} must not return a preview"
        );
    }
}

#[cfg(not(target_os = "linux"))]
#[tokio::test]
async fn hosted_acceptance_refuses_non_linux_before_opening_state() {
    let (_dir, config) = fixture();
    let request = ReviewRequest {
        installation_id: 1,
        repository_id: 2,
        slug: "dummy/repo".into(),
        pr: 3,
        post: false,
    };
    let result = revu_engine::hosted::review::run(&config, request, CancellationToken::new()).await;
    assert_eq!(
        result.err().unwrap().0,
        "hosted review requires a Linux controller"
    );
    assert!(fs::read_dir(config.state_dir()).unwrap().next().is_none());
}

#[tokio::test]
async fn hosted_acceptance_rejects_unauthorized_routes_before_opening_state() {
    let (_dir, config) = fixture();
    for (installation_id, repository_id, slug, pr, post) in [
        (9, 2, "dummy/repo", 3, false),
        (1, 9, "dummy/repo", 3, false),
        (1, 2, "https://unused.invalid", 3, false),
        (1, 2, "dummy/repo", 0, false),
        (1, 2, "dummy/repo", 3, true),
    ] {
        let request = ReviewRequest {
            installation_id,
            repository_id,
            slug: slug.into(),
            pr,
            post,
        };
        let result =
            revu_engine::hosted::review::run(&config, request, CancellationToken::new()).await;
        assert!(result.is_err());
        assert!(fs::read_dir(config.state_dir()).unwrap().next().is_none());
    }
}
