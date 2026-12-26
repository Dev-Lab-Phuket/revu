use super::*;
use crate::{
    feedback::command_host::CommandGuards,
    memory::retention::drain_pr_retention,
    runner::{
        contracts::{BoxFuture, RunFailure, RunResult},
        routing::RouteError,
    },
    state::{
        StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun, SuccessfulPost},
    },
};
use revu_core::{config::parse_config, test_support::shell_fixture};
use std::fs;

#[allow(dead_code)] // Shared fixture; this suite needs only part of it.
mod http {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/providers_support/http.rs"
    ));
}

const REPO: &str = "owner/repo";
const HEAD: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OLD: &str = "cccccccccccccccccccccccccccccccccccccccc";
const FP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const DELETED: &str = "dddddddddddddddddddddddddddddddddddddddd";
const RUN: &str = "fix-run";

struct FixedModel;
impl Runner for FixedModel {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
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
        assert_eq!(options.agent, "fix-verifier");
        assert!(options.prompt.contains(FP));
        Box::pin(async {
            Ok(RunResult {
                text: format!(
                    "```json\n{}\n```",
                    json!([{"id":FP,"status":"fixed","line":3,"reason":"private verifier reason","reason_source":"repository","evidence_claims":[]}])
                ),
                meta: Default::default(),
            })
        })
    }
}

#[tokio::test]
async fn verified_retention_requires_effect_and_durable_publication() {
    let temp = tempfile::tempdir().unwrap();
    let db_path = temp.path().join("state.db");
    let mut db = StateDb::open(&db_path).unwrap();
    db.connection()
        .execute_batch("INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',7,'now');")
        .unwrap();
    for (fingerprint, comment, thread) in [
        (FP, "original", "thread-1"),
        (DELETED, "deleted", "thread-2"),
    ] {
        db.connection().execute(
            "INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,thread_id,outcome)
             VALUES ('owner/repo',7,?1,'src/fix.rs',3,'medium',?2,?3,'open')",
            [fingerprint, comment, thread],
        ).unwrap();
    }
    let classified = |fingerprint, reason| {
        let snapshot = db
            .lookup_feedback_state(REPO, 7, fingerprint)
            .unwrap()
            .unwrap();
        let mut decision = Decision::for_finding(snapshot);
        decision.thread_id = decision.snapshot.thread_id.clone();
        decision.set(Status::Fixed, reason);
        decision
    };
    // Reuse preclassified evidence to isolate the verifier, effects, and late
    // drain; the second Fixed candidate represents a mapping deletion alone.
    let mut decision = classified(FP, "candidate");
    decision.file = Some("src/renamed.rs".into());
    let prepared = PreparedFixCheck {
        decisions: vec![classified(DELETED, "flagged code removed")],
        candidates: vec![Candidate {
            decision,
            finding: serde_json::from_value(json!({"id":FP,"source":"correctness","kind":"bug","severity":"medium","file":"src/fix.rs","line":3,"title":"Historical finding","body":"private finding body","confidence":1,"fingerprint":FP,"verdict":"real"})).unwrap(),
            prompt: json!({"id":FP, "old_excerpt":"old", "new_excerpt":"verified correction"}),
            start: 1,
            end: 4,
        }],
        ..Default::default()
    };
    let fake = temp.path().join("gh");
    // Two findings have two threads, so record which thread each write targets.
    let script = include_str!("../../../../../parity/pull/pr_fixcheck/gh")
        .replace(
            r#"'"threadId":"thread-1"'"#,
            r#"'"threadId":"thread-'[12]'"'"#,
        )
        .replace(
            "payload=$(/bin/cat)",
            r#"payload=$(/bin/cat)
target=$(printf '%s' "$payload" | /usr/bin/sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p')"#,
        )
        .replace(
            r"printf 'reply\n'",
            r#"printf '%s' "$payload" > "$PULL_FIXTURE/reply-$target.json"
    printf 'reply %s\n' "$target""#,
        )
        .replace(r"printf 'resolve\n'", r#"printf 'resolve %s\n' "$target""#);
    shell_fixture(&fake, script.as_bytes()).unwrap();
    let env = [
        ("PULL_FIXTURE".into(), temp.path().as_os_str().to_owned()),
        ("PATH".into(), "/usr/bin:/bin".into()),
    ]
    .into_iter()
    .collect();
    let write_head = |head: &str| {
        fs::write(
            temp.path().join("pr.json"),
            json!({"number":7,"baseRefName":"main","headRefName":"topic",
            "baseRefOid":OLD,"headRefOid":head,"author":{"login":"author"}})
            .to_string(),
        )
        .unwrap();
    };
    write_head(HEAD);
    let comment = |id: &str, body: String, kind: &str, login: &str| {
        json!({"id":id,"body":body,"path":"src/fix.rs","createdAt":"2026-01-01T00:00:00Z",
            "author":{"__typename":kind,"login":login}})
    };
    let below_limit = comment("below-limit", "x".repeat(59_999), "User", "author");
    let at_limit = comment("at-limit", "x".repeat(60_000), "User", "author");
    let write_threads = |head: &str, resolved: bool, later: &[Value]| {
        let nodes: Vec<_> = [
            (FP, "original", "thread-1"),
            (DELETED, "deleted", "thread-2"),
        ]
        .map(|(fingerprint, id, thread)| {
            let body = format!("Original private body\n<!-- revu:{fingerprint} -->");
            let mut comments = vec![comment(id, body, "User", "revu-owner"), below_limit.clone()];
            comments.extend_from_slice(later);
            json!({"id":thread,"isResolved":resolved,"path":"src/fix.rs","line":3,
                "comments":{"pageInfo":{"hasNextPage":false},"nodes":comments}})
        })
        .into();
        fs::write(temp.path().join("threads.json"), json!({"data":{"repository":{"pullRequest":{"headRefOid":head,"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":nodes}}}}}).to_string()).unwrap();
    };
    write_threads(HEAD, false, std::slice::from_ref(&at_limit));
    fs::write(temp.path().join("allow-effects"), "").unwrap();
    let provider = Gh::new(fake, &env);
    let git = Git::new(&env);
    let reference = PrRef {
        repo: REPO.into(),
        number: 7,
    };
    let cancel = CancellationToken::new();
    let input = FixCheckInput {
        provider: &provider,
        reference: &reference,
        git: &git,
        checkout: temp.path(),
        old: OLD,
        head: HEAD,
        head_blobs: None,
        fresh: false,
        expected_bot: Some("revu-owner"),
        cancel: &cancel,
    };
    let mut result = execute(&input, prepared, &mut FixedModel, "fixture/verifier", None).await;
    assert_eq!(result.successful, 1);
    let decisions = serde_json::to_string(&result.decisions).unwrap();
    assert!(!decisions.contains("Historical finding"));
    assert!(!decisions.contains("private finding body"));
    let server = http::Server::bind();
    let config = parse_config(
        &format!(
            "[memory]\nprovider='hindsight'\n[hindsight]\nenabled=true\nurl='{}'\n",
            server.origin()
        ),
        None,
        temp.path(),
    )
    .unwrap();
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stopped = stop.clone();
    let worker = std::thread::spawn(move || {
        let mut seen = Vec::new();
        loop {
            match server.reply_with_timeout(Duration::from_millis(20), |_| (200, "{}")) {
                Ok(request) => seen.push(request),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    if stopped.load(std::sync::atomic::Ordering::SeqCst) {
                        return (seen, server);
                    }
                }
                Err(error) => panic!("HTTP fixture: {error}"),
            }
        }
    });
    db.start_run(StartRun {
        id: RUN,
        repo: REPO,
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    let drain =
        async |db: &mut StateDb, result: &FixCheckResult, cancel: &CancellationToken, guards| {
            Box::pin(drain_pr_retention(
                &config,
                db,
                &provider,
                &reference,
                HEAD,
                RUN,
                result,
                Some("synthetic-token"),
                guards,
                cancel,
            ))
            .await
        };
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &cancel, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    assert!(!temp.path().join("writes").exists());
    apply_effects(&input, &db, &db_path, RUN, &mut result)
        .await
        .unwrap();
    assert_eq!(
        fs::read_to_string(temp.path().join("writes")).unwrap(),
        "reply thread-2\nresolve thread-2\nreply thread-1\nresolve thread-1\n"
    );
    let posted: Value =
        serde_json::from_slice(&fs::read(temp.path().join("reply-thread-1.json")).unwrap())
            .unwrap();
    let body = posted["variables"]["body"].as_str().unwrap();
    let ack = comment("ack", format!(" {body}\n"), "User", "revu-owner");
    write_threads(HEAD, true, std::slice::from_ref(&ack));
    assert_eq!(result.fixed_retention_receipts().count(), 1);
    assert_eq!(
        result
            .fixed_retention_receipts()
            .next()
            .unwrap()
            .fingerprint,
        FP
    );
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &cancel, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    db.record_successful_post(SuccessfulPost {
        repo: REPO,
        pr: 7,
        head_sha: HEAD,
        summary_comment_id: "summary",
        run_id: RUN,
        findings: &[],
        static_pending: false,
        summary_markdown: None,
        continuity: Default::default(),
        finish: FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    })
    .unwrap();
    write_head(OLD);
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &cancel, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    write_head(HEAD);
    let stopped = CancellationToken::new();
    stopped.cancel();
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &stopped, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    let lost = CommandGuards {
        ownership: Some(&|| false),
        ..Default::default()
    };
    assert_eq!(
        u32::from(drain(&mut db, &result, &cancel, lost).await.attempted),
        0
    );
    // After Revu acknowledged the fix, the acknowledgement disappeared, a human
    // disagreed or reopened the thread, or a push landed after the first head check.
    let dispute = comment("dispute", "Still broken".into(), "User", "author");
    let same_login = comment("same-login", "Still broken".into(), "User", "revu-owner");
    for (head, resolved, later) in [
        (HEAD, true, vec![]),
        (HEAD, true, vec![ack.clone(), dispute]),
        (HEAD, true, vec![ack.clone(), same_login]),
        (HEAD, true, vec![ack.clone(), at_limit]),
        (HEAD, false, vec![ack.clone()]),
        (OLD, true, vec![ack.clone()]),
    ] {
        write_threads(head, resolved, &later);
        let disputed = drain(&mut db, &result, &cancel, CommandGuards::default()).await;
        assert_eq!(u32::from(disputed.attempted), 0);
        assert_eq!(u32::from(disputed.skipped), 1);
    }
    write_threads(HEAD, true, &[ack]);
    let sent = drain(&mut db, &result, &cancel, CommandGuards::default()).await;
    assert_eq!(u32::from(sent.retained), 1);
    assert_eq!(u32::from(sent.attempted), 1);
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &cancel, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    stop.store(true, std::sync::atomic::Ordering::SeqCst);
    let (seen, server) = worker.join().unwrap();
    // A moved head, cancellation or lost ownership never reaches Hindsight. An
    // unpublished run, a dispute or a replay sets up the bank but sends no outcome.
    assert_eq!(
        seen.iter()
            .map(|request| request.method.as_str())
            .collect::<Vec<_>>(),
        [
            "PUT", "PUT", "PUT", "PUT", "PUT", "PUT", "PUT", "PUT", "POST", "PUT"
        ]
    );
    assert!(
        seen.iter()
            .all(|request| request.header("authorization") == Some("Bearer synthetic-token"))
    );
    let (put, post) = (&seen[7], &seen[8]);
    let bank = "/v1/default/banks/review%3A%3Aowner__repo";
    assert_eq!((put.method.as_str(), put.target.as_str()), ("PUT", bank));
    assert_eq!(post.method, "POST");
    assert_eq!(post.target, format!("{bank}/memories"));
    let payload: Value = serde_json::from_slice(&post.body).unwrap();
    let content = payload["items"][0]["content"].as_str().unwrap();
    assert!(content.contains("Outcome: fixed"));
    assert!(content.contains("Title: Historical finding"));
    assert!(content.contains("private finding body"));
    assert!(content.contains("File: src/renamed.rs:3"));
    assert!(!content.contains("private verifier reason"));
    assert!(!content.contains("Original private body"));
    assert!(!content.contains("Fixed in"));
    assert!(!content.contains("Note:"));
    assert!(!content.contains("Instruction:"));
    let decisions = serde_json::to_string(&result.decisions).unwrap();
    assert!(!decisions.contains("Historical finding"));
    assert!(!decisions.contains("private finding body"));

    // Bank setup fails before the drain checks thread evidence or claims a receipt.
    result.decisions = (0..12)
        .map(|index| {
            let snapshot = db.lookup_feedback_state(REPO, 7, FP).unwrap().unwrap();
            let mut decision = Decision::for_finding(snapshot);
            decision.fingerprint = format!("{index:040x}");
            decision.status = Status::Fixed;
            decision.retention = Some(FixedReceipt {
                head: HEAD.into(),
                run_id: RUN.into(),
                repo: REPO.into(),
                pr: 7,
                fingerprint: decision.fingerprint.clone(),
                revision: 1,
                file: "src/renamed.rs".into(),
                line: 3,
                rule_id: None,
                text: OutcomeText::new("Title", "Body", revu_core::types::FindingKind::Bug),
                thread_id: format!("thread-{}", index + 1),
                seen: Vec::new(),
                expected_bot: None,
                acknowledgement: "Fixed".into(),
            });
            decision
        })
        .collect();
    let worker = std::thread::spawn(move || {
        assert_eq!(server.reply(500, "{}").unwrap().method, "PUT");
        server
    });
    let counts = drain(&mut db, &result, &cancel, CommandGuards::default()).await;
    assert_eq!(
        [
            counts.attempted,
            counts.retained,
            counts.failed,
            counts.uncertain,
            counts.skipped
        ]
        .map(u32::from),
        [0, 0, 8, 0, 4]
    );
    assert_eq!(
        worker
            .join()
            .unwrap()
            .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::WouldBlock
    );
}
