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
    for (fingerprint, comment) in [(FP, "original"), (DELETED, "deleted")] {
        db.connection().execute(
            "INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,thread_id,outcome)
             VALUES ('owner/repo',7,?1,'src/fix.rs',3,'medium',?2,'thread-1','open')",
            [fingerprint, comment],
        ).unwrap();
    }
    let classified = |fingerprint, reason| {
        let snapshot = db
            .lookup_feedback_state(REPO, 7, fingerprint)
            .unwrap()
            .unwrap();
        let mut decision = Decision::for_finding(snapshot);
        decision.thread_id = Some("thread-1".into());
        decision.set(Status::Fixed, reason);
        decision
    };
    // Reuse preclassified evidence to isolate the verifier, effects, and late
    // drain; the second Fixed candidate represents a mapping deletion alone.
    let decision = classified(FP, "candidate");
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
    shell_fixture(
        &fake,
        include_bytes!("../../../../../parity/pull/pr_fixcheck/gh"),
    )
    .unwrap();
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
    let nodes: Vec<_> = [(FP, "original"), (DELETED, "deleted")].map(|(fingerprint, id)| {
        json!({"id":"thread-1","isResolved":false,"viewerCanResolve":true,"path":"src/fix.rs","line":3,
            "comments":{"pageInfo":{"hasNextPage":false},"nodes":[{"id":id,"body":format!("Original private body\n<!-- revu:{fingerprint} -->"),"path":"src/fix.rs","createdAt":"2026-01-01T00:00:00Z","author":{"__typename":"Bot","login":"revu[bot]"}}]}})
    }).into();
    fs::write(temp.path().join("threads.json"), json!({"data":{"repository":{"pullRequest":{"reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":nodes}}}}}).to_string()).unwrap();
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
        expected_bot: Some("revu[bot]"),
        cancel: &cancel,
    };
    let mut result = execute(&input, prepared, &mut FixedModel, "fixture/verifier", None).await;
    assert_eq!(result.successful, 1);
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
                &config, db, &provider, &reference, HEAD, RUN, result, guards, cancel,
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
        "reply\nresolve\nreply\nresolve\n"
    );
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
    let worker = std::thread::spawn(move || {
        (
            server.reply(200, "{}").unwrap(),
            server.reply(200, "{}").unwrap(),
            server,
        )
    });
    let sent = drain(&mut db, &result, &cancel, CommandGuards::default()).await;
    assert_eq!(u32::from(sent.retained), 1);
    assert_eq!(u32::from(sent.attempted), 1);
    let (put, post, server) = worker.join().unwrap();
    let bank = "/v1/default/banks/review%3A%3Aowner__repo";
    assert_eq!((put.method.as_str(), put.target.as_str()), ("PUT", bank));
    assert_eq!(post.method, "POST");
    assert_eq!(post.target, format!("{bank}/memories"));
    let payload: Value = serde_json::from_slice(&post.body).unwrap();
    let content = payload["items"][0]["content"].as_str().unwrap();
    assert!(content.contains("Outcome: fixed"));
    assert!(content.contains("Verified historical fix"));
    assert!(!content.contains("private"));
    assert_eq!(
        u32::from(
            drain(&mut db, &result, &cancel, CommandGuards::default())
                .await
                .attempted
        ),
        0
    );
    assert_eq!(
        server
            .reply_with_timeout(Duration::ZERO, |_| (200, "{}"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::WouldBlock
    );
}
