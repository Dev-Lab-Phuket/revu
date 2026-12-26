//! Historical fix-check evidence and write fencing against a recording fake.

use std::fs;

use revu_core::test_support::{ChildLimits, TEST_WATCHDOG, TestContext};
use revu_engine::{
    input::git::Git,
    runner::contracts::{BoxFuture, RunFailure, RunOptions, RunResult, Runner},
    stages::fixcheck::{self, FixCheckInput},
    state::{
        StateDb,
        db::{
            fixcheck::{LeaseKind, PullLease},
            transactions::{FinishRun, PostedFinding, RunStatus, StartRun, SuccessfulPost},
        },
    },
    vcs::{Gh, PrRef},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const REPO: &str = "owner/repo";
struct FixtureModel(bool);
impl Runner for FixtureModel {
    fn freeze_routes(
        &mut self,
        _: &[&str],
    ) -> Result<(), revu_engine::runner::routing::RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        None
    }
    fn billing_for_model(&self, _: &str) -> Option<revu_core::types::Billing> {
        None
    }
    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        assert!(self.0, "deterministic case dispatched a verifier");
        assert_eq!(options.agent, "fix-verifier");
        assert!(options.prompt.contains(FP));
        Box::pin(async {
            Ok(RunResult {
                text: format!(
                    "```json\n[{{\"id\":\"{FP}\",\"status\":\"moved\",\"line\":2,\"reason\":\"file renamed\",\"reason_source\":\"repository\",\"evidence_claims\":[],\"documentation\":[]}}]\n```"
                ),
                meta: Default::default(),
            })
        })
    }
}

#[test]
fn pr_fixcheck_classification_and_replay() {
    let _slot = super::fixture_slot();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        for case in [
            "unchanged",
            "moved",
            "unsure",
            "no-thread",
            "listing-failed",
            "fixed",
            "lease-held",
            "manual",
            "human-on-reply",
            "partial-on-reply",
            "push-on-reply",
            "stale-head",
            "advance-on-reply",
            "lease-lost-on-reply",
            "partial-refresh",
            "copied-fingerprint",
            "fixed-replay",
            "present-replay",
        ] {
            Box::pin(run(case)).await;
        }
    });
}

async fn run(case: &str) {
    let fixture = TestContext::new().unwrap();
    git(&fixture, &["init", "-b", "main"]);
    fs::write(fixture.repo.join("source.txt"), "one\nflagged\nthree\n").unwrap();
    git(&fixture, &["add", "source.txt"]);
    commit(&fixture, "before");
    let old = git(&fixture, &["rev-parse", "HEAD"]);
    match case {
        "moved" => {
            git(&fixture, &["mv", "source.txt", "renamed.txt"]);
        }
        "fixed"
        | "manual"
        | "human-on-reply"
        | "partial-on-reply"
        | "push-on-reply"
        | "stale-head"
        | "advance-on-reply"
        | "lease-lost-on-reply"
        | "partial-refresh"
        | "copied-fingerprint"
        | "fixed-replay" => {
            git(&fixture, &["rm", "source.txt"]);
        }
        _ => {
            fs::write(fixture.repo.join("other.txt"), "separate change\n").unwrap();
            git(&fixture, &["add", "other.txt"]);
        }
    }
    commit(&fixture, "after");
    let head = git(&fixture, &["rev-parse", "HEAD"]);
    let fake = fixture.root().join("gh");
    revu_core::test_support::shell_fixture(
        &fake,
        include_bytes!("../../../../parity/pull/pr_fixcheck/gh"),
    )
    .unwrap();
    let env = [
        ("PULL_FIXTURE".into(), fixture.root().as_os_str().to_owned()),
        ("PATH".into(), "/usr/bin:/bin".into()),
    ]
    .into_iter()
    .collect();
    let provider = Gh::new(fake, &env);
    let mut db = StateDb::open(&fixture.state).unwrap();
    let prior = if case == "unsure" {
        "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
    } else {
        &old
    };
    seed(&mut db, &old, prior);
    let write_head = |head: &str| {
        fs::write(fixture.root().join("pr.json"), json!({
        "number":7,"baseRefName":"main","baseRefOid":old,"headRefName":"topic","headRefOid":head,
        "author":{"login":"fixture-author"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"
    }).to_string()).unwrap()
    };
    if case == "advance-on-reply" {
        write_head(&old);
        fs::rename(
            fixture.root().join("pr.json"),
            fixture.root().join("pr-later.json"),
        )
        .unwrap();
        fs::write(fixture.root().join("advance-on-reply"), "").unwrap();
    }
    write_head(&head);
    if case == "unchanged" {
        let blob = git(&fixture, &["rev-parse", "HEAD:source.txt"]);
        db.connection()
            .execute("UPDATE findings SET current_blob=?1", [blob])
            .unwrap();
    }
    if case == "present-replay" {
        let blob = git(&fixture, &["rev-parse", "HEAD:source.txt"]);
        db.connection()
            .execute(
                "UPDATE findings SET current_sha=?1, current_blob=?2, fix_pending_effect=?3",
                [head.clone(), blob, format!("still_present:reply@{head}")],
            )
            .unwrap();
    } else if case == "fixed-replay" {
        db.connection()
            .execute(
                "UPDATE findings SET fix_pending_effect=?1",
                [format!("fixed:reply@{head}")],
            )
            .unwrap();
        fs::write(fixture.root().join("writes"), "reply\n").unwrap();
    }
    if case == "manual" {
        fs::write(fixture.root().join("deny-resolve"), "").unwrap();
    }
    // GitHub reports `false` to an app even when it may resolve the thread.
    let mut thread = json!({"id":"thread-1","isResolved":false,"viewerCanResolve":false,"path":"source.txt","line":2,
        "comments":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":"comment-1","body":format!("Original issue\n\n<!-- revu:{FP} -->"),
        "createdAt":"2026-01-01T00:00:00Z","path":"source.txt","author":{"__typename":"Bot","login":"revu[bot]"}}]}});
    let acknowledgement = |at: &str| json!({"id":"ack-1","body":format!("<!-- revu:ack -->\nFixed in {head}: flagged code removed"),"createdAt":at,"path":"source.txt","author":{"__typename":"Bot","login":"revu[bot]"}});
    if case == "fixed-replay" {
        thread["comments"]["nodes"]
            .as_array_mut()
            .unwrap()
            .push(acknowledgement("2026-01-02T00:00:00Z"));
    }
    let write_threads = |partial: bool| {
        let mut nodes = if case == "no-thread" {
            vec![]
        } else {
            vec![thread.clone()]
        };
        if case == "copied-fingerprint" {
            let mut copy = thread.clone();
            copy["id"] = json!("wrong-thread");
            copy["comments"]["nodes"][0]["id"] = json!("copied-root");
            copy["comments"]["nodes"][0]["author"] =
                json!({"__typename":"User","login":"participant"});
            nodes.push(copy);
        }
        if partial {
            nodes[0]["comments"]["pageInfo"]["hasNextPage"] = json!(true);
        }
        fs::write(fixture.root().join("threads.json"), json!({"data":{"repository":{"pullRequest":{"headRefOid":head,"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":nodes}}}}}).to_string()).unwrap();
    };
    if case != "listing-failed" {
        write_threads(false);
    }
    if matches!(
        case,
        "human-on-reply" | "partial-on-reply" | "push-on-reply"
    ) {
        // What GitHub lists once Revu has acknowledged the fix.
        let threads = fixture.root().join("threads.json");
        let mut later: Value = serde_json::from_slice(&fs::read(&threads).unwrap()).unwrap();
        let pull = &mut later["data"]["repository"]["pullRequest"];
        if case == "push-on-reply" {
            pull["headRefOid"] = json!("f".repeat(40));
        }
        let comments = &mut pull["reviewThreads"]["nodes"][0]["comments"];
        let nodes = comments["nodes"].as_array_mut().unwrap();
        match case {
            "human-on-reply" => {
                nodes.push(json!({"id":"dispute","body":"Still broken","createdAt":"2026-01-02T00:00:00Z","path":"source.txt","author":{"__typename":"User","login":"participant"}}))
            }
            "partial-on-reply" => comments["pageInfo"]["hasNextPage"] = json!(true),
            _ => {}
        }
        comments["nodes"]
            .as_array_mut()
            .unwrap()
            .push(acknowledgement("2026-01-02T00:00:01Z"));
        fs::write(fixture.root().join("threads-later.json"), later.to_string()).unwrap();
    }
    let cancel = CancellationToken::new();
    let reference = PrRef {
        repo: REPO.into(),
        number: 7,
    };
    let git = Git::new(&env);
    let input = FixCheckInput {
        provider: &provider,
        reference: &reference,
        git: &git,
        checkout: &fixture.repo,
        old: &old,
        head: &head,
        head_blobs: None,
        fresh: false,
        expected_bot: Some("revu[bot]"),
        cancel: &cancel,
    };
    let prepared = fixcheck::prepare(&input, db.list_open_findings(REPO, 7).unwrap())
        .await
        .unwrap();
    assert_eq!(prepared.planned(), usize::from(case == "moved"), "{case}");
    let mut result = fixcheck::execute(
        &input,
        prepared,
        &mut FixtureModel(case == "moved"),
        "fixture/verifier",
        None,
    )
    .await;
    let golden: Value =
        serde_json::from_str(include_str!("../golden/pr_fixcheck/classification.json")).unwrap();
    let outcome = serde_json::to_value(&result.decisions[0]).unwrap();
    let classification = match case {
        "human-on-reply"
        | "partial-on-reply"
        | "push-on-reply"
        | "stale-head"
        | "advance-on-reply"
        | "lease-lost-on-reply"
        | "partial-refresh"
        | "copied-fingerprint" => "fixed",
        _ => case,
    };
    if case == "fixed-replay" {
        assert_eq!(outcome["status"], "fixed");
    } else if case == "present-replay" {
        assert_eq!(outcome["status"], "still_present");
    } else {
        for key in ["status", "reason", "file", "line"] {
            assert_eq!(outcome[key], golden[classification][key], "{case}: {key}");
        }
    }
    assert_eq!(outcome["fingerprint"], FP);
    let reads = fixture.root().join("reads");
    assert_eq!(fs::read_to_string(&reads).unwrap(), "threads\n");
    assert_eq!(
        db.lookup_feedback_state(REPO, 7, FP)
            .unwrap()
            .unwrap()
            .current_sha
            .as_deref(),
        Some(if case == "present-replay" {
            &head
        } else {
            prior
        })
    );
    if matches!(
        case,
        "unchanged"
            | "moved"
            | "fixed"
            | "manual"
            | "human-on-reply"
            | "partial-on-reply"
            | "push-on-reply"
            | "lease-held"
            | "stale-head"
            | "advance-on-reply"
            | "lease-lost-on-reply"
            | "partial-refresh"
            | "copied-fingerprint"
            | "fixed-replay"
            | "present-replay"
    ) {
        if case == "stale-head" {
            write_head(&old);
        }
        if case == "partial-refresh" {
            write_threads(true);
        }
        if case == "lease-held" {
            assert!(
                db.acquire_pull_lease(
                    PullLease {
                        repo: REPO,
                        pr: 7,
                        owner: "successor",
                        kind: LeaseKind::Feedback
                    },
                    None,
                    "2020-01-01T00:00:00.000Z"
                )
                .unwrap()
            );
        }
        fs::write(fixture.root().join("allow-effects"), "").unwrap();
        let lease_race = async {
            if case == "lease-lost-on-reply" {
                tokio::time::timeout(TEST_WATCHDOG, async {
                    while !fixture.root().join("writes").exists() {
                        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
                    }
                })
                .await
                .expect("reply was not dispatched");
                let successor = StateDb::open(&fixture.state).unwrap();
                assert_eq!(successor.connection().execute(
                    "UPDATE feedback_claims SET owner='successor' WHERE repo=? AND pr=7 AND owner='current'",
                    [REPO],
                ).unwrap(), 1);
                fs::write(fixture.root().join("continue-reply"), "").unwrap();
            }
        };
        if case == "lease-lost-on-reply" {
            fs::write(fixture.root().join("pause-reply"), "").unwrap();
        }
        let (applied, ()) = tokio::join!(
            Box::pin(fixcheck::apply_effects(
                &input,
                &db,
                &fixture.state,
                "current",
                &mut result
            )),
            lease_race,
        );
        applied.unwrap();
        let finding = db.lookup_feedback_state(REPO, 7, FP).unwrap().unwrap();
        assert_eq!(finding.fingerprint, FP);
        match case {
            "fixed" | "manual" | "fixed-replay" | "copied-fingerprint" => {
                assert_eq!(
                    finding.outcome.as_deref(),
                    Some("fixed"),
                    "{case}: {}",
                    serde_json::to_value(&result.decisions).unwrap()
                );
                assert_eq!(finding.fix_pending_effect, None);
                let writes = fixture.root().join("writes");
                let expected = "reply\nresolve\n";
                assert_eq!(fs::read_to_string(&writes).unwrap(), expected, "{case}");
                let diagnostics: &[&str] = if case == "manual" {
                    &["acked, resolve manually: thread-1"]
                } else {
                    &[]
                };
                assert_eq!(result.diagnostics, diagnostics, "{case}");
                rerun(&input, &db, &fixture.state).await;
                assert_eq!(fs::read_to_string(writes).unwrap(), expected);
            }
            "human-on-reply" | "partial-on-reply" | "push-on-reply" => {
                // The thread stays open and its resolution stays pending.
                let writes = fixture.root().join("writes");
                let partial = matches!(case, "partial-on-reply" | "push-on-reply");
                let pending = Some(format!("fixed:resolve@{head}"));
                assert_eq!(fs::read_to_string(&writes).unwrap(), "reply\n", "{case}");
                assert_ne!(finding.outcome.as_deref(), Some("fixed"));
                assert_eq!(finding.fix_pending_effect, pending);
                assert_eq!(result.incomplete_threads, partial);
                assert_eq!(
                    result.decisions[0].reason.as_deref(),
                    Some(if partial {
                        "thread status unavailable"
                    } else {
                        "human reply pending feedback sync"
                    })
                );
                if partial {
                    write_threads(false);
                }
                // Once acknowledged, only an unread reply still blocks a retry.
                rerun(&input, &db, &fixture.state).await;
                let finding = db.lookup_feedback_state(REPO, 7, FP).unwrap().unwrap();
                if partial {
                    assert_eq!(fs::read_to_string(&writes).unwrap(), "reply\nresolve\n");
                    assert_eq!(finding.fix_pending_effect, None);
                    return;
                }
                assert_eq!(fs::read_to_string(&writes).unwrap(), "reply\n");
                assert_eq!(finding.fix_pending_effect, pending);
                // An acknowledgement for an earlier head does not hide the reply either.
                let threads = fixture.root().join("threads.json");
                let earlier = fs::read_to_string(&threads)
                    .unwrap()
                    .replace(&format!("Fixed in {head}"), &format!("Fixed in {old}"));
                fs::write(&threads, earlier).unwrap();
                rerun(&input, &db, &fixture.state).await;
                assert_eq!(fs::read_to_string(&writes).unwrap(), "reply\n");
            }
            "lease-held" | "stale-head" | "partial-refresh" => {
                assert_eq!(finding.current_sha.as_deref(), Some(old.as_str()));
                assert_ne!(finding.outcome.as_deref(), Some("fixed"));
                assert_eq!(finding.fix_pending_effect, None);
            }
            "advance-on-reply" => {
                assert_ne!(finding.outcome.as_deref(), Some("fixed"));
                assert_eq!(
                    finding.fix_pending_effect,
                    Some(format!("fixed:resolve@{head}"))
                );
                assert_eq!(
                    fs::read_to_string(fixture.root().join("writes")).unwrap(),
                    "reply\n"
                );
            }
            "lease-lost-on-reply" => {
                assert_ne!(finding.outcome.as_deref(), Some("fixed"));
                assert_eq!(
                    finding.fix_pending_effect,
                    Some(format!("fixed:reply@{head}"))
                );
                assert_eq!(
                    result.decisions[0].reason.as_deref(),
                    Some("fix-check effects deferred: feedback lease lost")
                );
                assert_eq!(
                    fs::read_to_string(fixture.root().join("writes")).unwrap(),
                    "reply\n"
                );
                assert_eq!(
                    db.connection()
                        .query_row(
                            "SELECT owner FROM feedback_claims WHERE repo=? AND pr=7",
                            [REPO],
                            |row| row.get::<_, String>(0)
                        )
                        .unwrap(),
                    "successor"
                );
            }
            "present-replay" => {
                assert!(finding.fix_notified);
                assert_eq!(finding.fix_pending_effect, None);
                assert_eq!(
                    fs::read_to_string(fixture.root().join("writes")).unwrap(),
                    "reply\n"
                );
            }
            _ => {
                assert_eq!(finding.current_sha.as_deref(), Some(head.as_str()));
                assert_eq!(
                    finding.current_path.as_deref(),
                    golden[case]["file"].as_str()
                );
                assert_eq!(finding.current_line, Some(2));
            }
        }
    }
    if !matches!(
        case,
        "fixed"
            | "manual"
            | "human-on-reply"
            | "partial-on-reply"
            | "push-on-reply"
            | "fixed-replay"
            | "present-replay"
            | "copied-fingerprint"
            | "advance-on-reply"
            | "lease-lost-on-reply"
    ) {
        assert!(!fixture.root().join("writes").exists());
    }
}

/// Boxed here so that the calls do not grow `run`'s stack frame.
fn rerun<'a>(
    input: &'a FixCheckInput<'_>,
    db: &'a StateDb,
    state: &'a std::path::Path,
) -> std::pin::Pin<Box<dyn Future<Output = ()> + 'a>> {
    Box::pin(async move {
        let prepared = fixcheck::prepare(input, db.list_open_findings(REPO, 7).unwrap())
            .await
            .unwrap();
        let mut result = fixcheck::execute(
            input,
            prepared,
            &mut FixtureModel(false),
            "fixture/verifier",
            None,
        )
        .await;
        fixcheck::apply_effects(input, db, state, "replay", &mut result)
            .await
            .unwrap();
    })
}

fn commit(fixture: &TestContext, message: &str) {
    git(
        fixture,
        &[
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "commit",
            "-m",
            message,
        ],
    );
}

fn git(fixture: &TestContext, args: &[&str]) -> String {
    let limit = ChildLimits {
        timeout: std::time::Duration::from_secs(30),
        ..ChildLimits::default()
    };
    let command: Vec<_> = args.iter().map(std::ffi::OsStr::new).collect();
    let result = fixture
        .spawn_in("git", &command, limit, &fixture.repo)
        .unwrap()
        .output()
        .unwrap_or_else(|error| panic!("git {args:?}: {error}"));
    assert!(
        result.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&result.stderr)
    );
    String::from_utf8(result.stdout).unwrap().trim().into()
}

fn seed(db: &mut StateDb, head: &str, prior: &str) {
    db.start_run(StartRun {
        id: "initial",
        repo: REPO,
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    db.record_successful_post(SuccessfulPost {
        repo: REPO,
        pr: 7,
        head_sha: head,
        summary_comment_id: "1",
        run_id: "initial",
        findings: &[PostedFinding {
            fingerprint: FP,
            file: "source.txt",
            line: 2,
            rule_id: None,
            severity: "medium",
            comment_id: "2",
            thread_id: Some("thread-1"),
            last_seen_comment_id: None,
            current_sha: Some(prior),
            current_blob: None,
        }],
        static_pending: false,
        summary_markdown: None,
        continuity: Default::default(),
        finish: FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    })
    .unwrap();
}
