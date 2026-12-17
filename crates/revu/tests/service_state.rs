use revu_engine::{
    feedback::{command_delivery, command_executor, commands},
    state::{
        StateDb,
        db::service::{CommandKey, PollClaim},
    },
};

const AT: &str = "2026-01-01T00:00:00.000Z";
const EXPIRED: &str = "2026-01-01T00:11:00.000Z";
const HEAD: &str = "0123456789abcdef0123456789abcdef01234567";

#[test]
fn service_feedback_outcome_and_cursor_require_live_lease_and_exact_snapshot() {
    use revu_engine::state::db::{
        fixcheck::{LeaseKind, PullLease},
        service::{FeedbackOutcome, FindingCursor},
    };
    let db = StateDb::open(":memory:").unwrap();
    db.connection()
        .execute(
            "INSERT INTO prs(repo,number,updated_at) VALUES ('owner/repo',1,?1)",
            [AT],
        )
        .unwrap();
    db.connection()
        .execute(
            "INSERT INTO findings(repo,pr,fingerprint,file,line,severity,comment_id,posted_at)
        VALUES ('owner/repo',1,?1,'file.rs',1,'medium','anchor',?2)",
            [HEAD, AT],
        )
        .unwrap();
    let old = PullLease {
        repo: "owner/repo",
        pr: 1,
        owner: "old",
        kind: LeaseKind::Feedback,
    };
    let current = PullLease {
        owner: "current",
        ..old
    };
    let empty = FindingCursor { id: None, at: None };
    let set = |revision, outcome| FeedbackOutcome {
        revision,
        outcome,
        source: "reply_explicit",
        learning: None,
        at: Some(AT),
    };
    assert!(db.acquire_pull_lease(old, Some(AT), AT).unwrap());
    assert!(
        db.update_feedback_outcome(old, HEAD, set(0, "fixed"))
            .unwrap()
    );
    assert!(
        !db.update_feedback_outcome(old, HEAD, set(0, "rejected"))
            .unwrap()
    );
    assert!(
        db.advance_feedback_cursor(old, HEAD, empty, "comment", Some(AT))
            .unwrap()
    );
    assert!(
        !db.advance_feedback_cursor(old, HEAD, empty, "different", Some(AT))
            .unwrap()
    );
    assert!(
        db.acquire_pull_lease(current, Some(EXPIRED), "2026-01-01T00:05:00.000Z")
            .unwrap()
    );
    let seen = FindingCursor {
        id: Some("comment"),
        at: Some(AT),
    };
    assert!(!db.owns_feedback_revision(old, HEAD, 1).unwrap());
    assert!(
        !db.update_feedback_outcome(old, HEAD, set(1, "rejected"))
            .unwrap()
    );
    assert!(
        !db.advance_feedback_cursor(old, HEAD, seen, "different", Some(EXPIRED))
            .unwrap()
    );
    assert!(
        db.update_feedback_outcome(current, HEAD, set(1, "question"))
            .unwrap()
    );
    assert!(
        !db.advance_feedback_cursor(
            current,
            HEAD,
            FindingCursor {
                at: Some(EXPIRED),
                ..seen
            },
            "different",
            Some(EXPIRED)
        )
        .unwrap()
    );
    assert!(
        db.advance_feedback_cursor(current, HEAD, seen, "last", Some(EXPIRED))
            .unwrap()
    );
    let row = db
        .lookup_feedback_state("owner/repo", 1, HEAD)
        .unwrap()
        .unwrap();
    assert_eq!(
        (row.outcome.as_deref(), row.last_seen_comment_id.as_deref()),
        (Some("fixed"), Some("last"))
    );
    assert_eq!(db.feedback_revision(current, HEAD).unwrap(), 2);
}

#[test]
fn service_webhook_recovery_cannot_dispatch_twice_or_settle_a_successor() {
    use revu_engine::feedback::command_host::CommandResult;
    use revu_engine::state::db::service::{TerminalCommandStatus, WebhookCommandFence};
    let mut db = StateDb::open(":memory:").unwrap();
    let repo = "owner/repo";
    let parsed = commands::parse_command("@revu review").unwrap();
    let terminal = CommandResult::text(TerminalCommandStatus::Completed, "done");
    let old = WebhookCommandFence {
        delivery: "delivery",
        owner: "old",
        generation: 1,
    };
    let key = CommandKey {
        repo,
        pr: 1,
        comment_id: "11",
    };
    let claim = |token| PollClaim {
        key,
        command: &parsed,
        actor: "author",
        head: HEAD,
        created_at: AT,
        token,
    };
    assert!(
        db.acquire_service_lease("webhook-worker", "old", AT)
            .unwrap()
    );
    db.connection().execute("INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,status,updated_at,claim_generation,claim_lane,worker_owner,acknowledged_at,retry_phase)
        VALUES ('delivery','issue_comment',?1,1,'11','author',?2,'review',?3,?3,'running',?3,1,'execution','old',?3,'execution')",(repo,&parsed.digest,AT)).unwrap();
    assert!(!db.claim_poll_command(claim("poll"), AT).unwrap());
    assert!(db.bind_webhook_command(old, claim("bound"), AT).unwrap());
    assert!(
        db.dispatch_webhook_command(old, "bound", Some(HEAD), AT)
            .unwrap()
    );
    assert!(
        db.acquire_service_lease("webhook-worker", "new", EXPIRED)
            .unwrap()
    );
    assert!(!db.owns_webhook_command(old, "bound", EXPIRED).unwrap());
    assert!(
        !db.finish_webhook_command(old, "bound", &terminal, EXPIRED)
            .unwrap()
    );
    db.settle_webhook_callbacks("new", true, EXPIRED).unwrap();
    let saved = db.command_receipt(key).unwrap().unwrap();
    assert_eq!(saved.status, "failed");
    assert_eq!(saved.dispatched_at.as_deref(), Some(AT));
    assert!(!db.claim_poll_command(claim("poll"), EXPIRED).unwrap());
    db.connection().execute("UPDATE webhook_deliveries SET status='running',worker_owner='new',claim_generation=2 WHERE delivery_id='delivery'",[]).unwrap();
    db.settle_webhook_callbacks("old", false, EXPIRED).unwrap();
    assert_eq!(db.webhook_status().unwrap().counts["running"], 1);
    assert!(
        !db.dispatch_webhook_command(
            WebhookCommandFence {
                owner: "new",
                generation: 2,
                ..old
            },
            "bound",
            Some(HEAD),
            EXPIRED
        )
        .unwrap()
    );
}

#[test]
fn service_fix_prepared_ref_recovery_is_immutable_and_fenced() {
    use revu_engine::{fix::publish::FixReceipt, state::db::service::TerminalCommandStatus};
    let mut db = StateDb::open(":memory:").unwrap();
    let parsed = commands::parse_command("@revu fix").unwrap();
    let key = CommandKey {
        repo: "owner/repo",
        pr: 1,
        comment_id: "11",
    };
    assert!(
        db.claim_poll_command(
            PollClaim {
                key,
                command: &parsed,
                actor: "author",
                head: HEAD,
                created_at: AT,
                token: "original"
            },
            AT
        )
        .unwrap()
    );
    assert!(
        db.dispatch_poll_command(key, "original", AT, Some(HEAD), true)
            .unwrap()
    );
    let receipt = FixReceipt {
        branch: "revu/fix/prepared".into(),
        commit_sha: HEAD.into(),
    };
    assert!(
        db.record_command_fix(key, "original", &receipt, AT)
            .unwrap()
    );
    assert!(
        !db.record_command_fix(
            key,
            "original",
            &FixReceipt {
                branch: "different".into(),
                ..receipt.clone()
            },
            AT
        )
        .unwrap()
    );
    let fix = db
        .stale_prepared_fixes(key.repo, key.pr, EXPIRED)
        .unwrap()
        .pop()
        .unwrap();
    assert_eq!(fix.publication, receipt);
    assert!(
        db.claim_fix_recovery(key, &fix, "successor", EXPIRED)
            .unwrap()
    );
    assert!(!db.claim_fix_recovery(key, &fix, "other", EXPIRED).unwrap());
    assert_eq!(
        db.prepare_fix_recovery(key, &fix, "successor", EXPIRED)
            .unwrap(),
        Some(true)
    );
    assert!(
        db.defer_fix_recovery(key, &fix, "successor", EXPIRED)
            .unwrap()
    );
    assert_eq!(
        db.prepare_fix_recovery(key, &fix, "successor", EXPIRED)
            .unwrap(),
        None
    );
    assert!(
        !db.finish_fix_recovery(
            key,
            &fix,
            "other",
            TerminalCommandStatus::Completed,
            "done",
            EXPIRED
        )
        .unwrap()
    );
    assert!(
        db.finish_fix_recovery(
            key,
            &fix,
            "successor",
            TerminalCommandStatus::Completed,
            "done",
            EXPIRED
        )
        .unwrap()
    );
    assert!(
        !db.owns_fix_recovery(key, &fix, "successor", EXPIRED)
            .unwrap()
    );
    assert_eq!(
        db.command_receipt(key).unwrap().unwrap().status,
        "completed"
    );
}

#[test]
fn service_feedback_parser_preserves_identity_and_limits() {
    let raw = " \r\n@ReVu ask café?\r\n";
    let parsed = commands::parse_command(raw).unwrap();
    assert_eq!(parsed.question, Some(Ok("café?")));
    assert_eq!(
        parsed.digest,
        "ca088d254df69264876cd7812ee4489a40babbb203f5218e44848d9cdcdc15b7"
    );
    assert_ne!(
        parsed.digest,
        commands::command_digest(&raw.replace("\r\n", "\n"))
    );
    assert_eq!(
        commands::parse_command("@revu fix\ncomment")
            .unwrap()
            .command,
        commands::RevuCommand::Fix
    );
    assert!(commands::parse_command("@revu typo").is_none());
    assert!(commands::parse_command(&format!("@revu review\n{}", "x".repeat(8192))).is_none());
    assert!(commands::is_command_reply("\n @REVU typo"));
    assert!(commands::is_command_reply("@revu!"));
    for body in [
        "@revu learn: because",
        "@revu ignore \n: because",
        "@revu scope : repo",
        "@revuBot hello",
    ] {
        // A colon on the next line does not count as a directive.
        assert_eq!(commands::is_command_reply(body), body.contains('\n'));
    }
    for (body, reason) in [
        ("@revu ask".into(), "Usage: @revu ask <question>."),
        (
            format!("@revu ask {}", "a".repeat(2001)),
            "Question must be at most 2,000 Unicode code points (8,192 comment bytes).",
        ),
        (
            format!("@revu ask{}{}", " ".repeat(200), "🦀".repeat(2000)),
            "Question must be at most 2,000 Unicode code points (8,192 comment bytes).",
        ),
    ] {
        let command = commands::parse_command(&body).unwrap();
        assert_eq!(command.digest, commands::command_digest(&body));
        assert_eq!(
            command_executor::command_intent(&command, true, false),
            Err(reason)
        );
        assert_eq!(
            command_executor::command_intent(&command, false, false),
            Err("Review budget is unavailable.")
        );
    }
    assert!(
        commands::parse_command(&format!(
            "@revu ask{}{}",
            " ".repeat(183),
            "🦀".repeat(2000)
        ))
        .unwrap()
        .question
        .unwrap()
        .is_ok()
    );
}

#[test]
fn service_feedback_reply_marker_preserves_bytes_and_author() {
    let marker = command_delivery::command_reply_marker("12-ab_").unwrap();
    assert_eq!(marker, "<!-- revu:command-reply:12-ab_ -->");
    let marked = command_delivery::marked_command_reply("café\r\n 🦀 \u{feff}", "12-ab_").unwrap();
    assert_eq!(marked, format!("café\r\n 🦀\n\n{marker}"));
    assert_eq!(
        command_delivery::marked_command_reply(&marked, "12-ab_").unwrap(),
        marked
    );
    assert!(command_delivery::matches_command_reply(
        &marked,
        "Revu[bot]",
        "revu[bot]",
        &marker
    ));
    assert!(!command_delivery::matches_command_reply(
        &marked,
        "other",
        "revu[bot]",
        &marker
    ));
}

#[test]
fn service_webhook_state_roundtrip_and_claim_fence() {
    let fixture = revu_core::test_support::TestContext::new().unwrap();
    let mut first = StateDb::open(&fixture.state).unwrap();
    let mut second = StateDb::open(&fixture.state).unwrap();
    let key = CommandKey {
        repo: "Owner/Repo",
        pr: 7,
        comment_id: "12",
    };
    let cmd = commands::parse_command("@revu ask café?").unwrap();
    let claim = |token| PollClaim {
        key,
        command: &cmd,
        actor: "teacher",
        head: HEAD,
        created_at: AT,
        token,
    };
    assert!(first.claim_poll_command(claim("first"), AT).unwrap());
    assert!(!second.claim_poll_command(claim("second"), AT).unwrap());
    let persisted = second.command_receipt(key).unwrap().unwrap();
    assert_eq!(persisted.status, "claimed");
    assert_eq!(persisted.body_digest, cmd.digest);
    assert_eq!(persisted.question.as_deref(), Some("café?"));
    assert!(!second.renew_poll_command(key, "second", AT).unwrap());
    assert!(!first.renew_poll_command(key, "first", EXPIRED).unwrap());
    assert!(
        first
            .acquire_service_lease("webhook-worker", "first", AT)
            .unwrap()
    );
    assert!(
        !first
            .renew_service_lease("webhook-worker", "first", EXPIRED)
            .unwrap()
    );
    assert!(
        second
            .acquire_service_lease("webhook-worker", "second", EXPIRED)
            .unwrap()
    );
    assert!(
        !first
            .release_service_lease("webhook-worker", "first")
            .unwrap()
    );
    assert!(
        second
            .renew_service_lease("webhook-worker", "second", EXPIRED)
            .unwrap()
    );
}

#[test]
fn service_webhook_migrates_existing_v31_and_prunes_finished_only() {
    let fixture = revu_core::test_support::TestContext::new().unwrap();
    std::fs::write(
        &fixture.state,
        include_bytes!("../../../parity/state/history/fixtures/v31.db"),
    )
    .unwrap();
    let db = StateDb::open(&fixture.state).unwrap();
    assert_eq!(
        db.connection()
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        32
    );
    let indexes =
        |db: &StateDb| {
            db.connection().query_row(
            "SELECT count(*) FROM pragma_index_list('command_eyes_attempts') WHERE origin='c'",
            [], |row| row.get::<_, u32>(0),
        ).unwrap()
        };
    assert_eq!(
        indexes(&db),
        0,
        "migration preserves the TypeScript index set"
    );
    drop(db);
    let db = StateDb::open(&fixture.state).unwrap();
    assert_eq!(indexes(&db), 0, "reopen must not change the schema");
    for (id, comment, status) in [
        ("prune", "100", "done"),
        ("keep-unsettled", "103", "done"),
        ("keep-eyes", "101", "done"),
        ("keep-queued", "102", "queued"),
    ] {
        db.connection().execute("INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,updated_at,status) VALUES (?1,'issue_comment','fixture/foundation',7,?2,'actor','digest','review',?3,?3,?3,?4)", (id,comment,AT,status)).unwrap();
    }
    db.connection().execute("INSERT INTO pr_command_reactions(repo,pr,comment_id,content,intent_at) VALUES ('fixture/foundation',7,'101','eyes',?1)", [AT]).unwrap();
    db.connection().execute(
        "INSERT INTO command_eyes_attempts(id,repo,pr,comment_id,attempted_at,settled_at) VALUES
          ('settled','fixture/foundation',7,'100',?1,?1),
          ('unsettled','fixture/foundation',7,'103',?1,NULL)", [AT],
    ).unwrap();
    db.prune_webhook_deliveries("2026-01-31T00:00:00.000Z")
        .unwrap();
    assert!(
        db.connection()
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM webhook_deliveries WHERE delivery_id='prune')",
                [],
                |r| r.get::<_, bool>(0)
            )
            .unwrap()
    );
    assert_eq!(
        db.prune_webhook_deliveries("2026-01-31T00:00:00.001Z")
            .unwrap(),
        1
    );
    let mut query = db.connection().prepare("SELECT delivery_id FROM webhook_deliveries WHERE repo='fixture/foundation' ORDER BY delivery_id").unwrap();
    let ids: Vec<String> = query
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(ids, ["keep-eyes", "keep-queued", "keep-unsettled"]);
}

#[test]
fn service_webhook_poll_receipt_dispatch_and_delivery_backoff() {
    use revu_engine::state::db::service::TerminalCommandStatus;
    let mut db = StateDb::open(":memory:").unwrap();
    let command = commands::parse_command("@revu review").unwrap();
    let key = CommandKey {
        repo: "o/r",
        pr: 7,
        comment_id: "20",
    };
    assert!(
        db.claim_poll_command(
            PollClaim {
                key,
                command: &command,
                actor: "author",
                head: HEAD,
                created_at: AT,
                token: "claim"
            },
            AT
        )
        .unwrap()
    );
    let attempted = |db: &StateDb| {
        db.connection()
            .query_row("SELECT last_attempted_sha FROM prs", [], |r| {
                r.get::<_, Option<String>>(0)
            })
            .unwrap()
    };
    assert!(
        !db.dispatch_poll_command(key, "claim", AT, Some(HEAD), false)
            .unwrap()
    );
    assert!(attempted(&db).is_none());
    assert!(
        !db.dispatch_poll_command(key, "stale", AT, Some(HEAD), true)
            .unwrap()
    );
    assert!(attempted(&db).is_none());
    assert!(
        db.dispatch_poll_command(key, "claim", AT, Some(HEAD), true)
            .unwrap()
    );
    assert_eq!(attempted(&db).as_deref(), Some(HEAD));
    assert!(
        db.finish_poll_command(
            key,
            "claim",
            TerminalCommandStatus::Failed,
            "bounded result",
            AT
        )
        .unwrap()
    );
    assert_eq!(db.list_command_prs().unwrap(), vec![("o/r".to_owned(), 7)]);
    assert!(db.claim_command_delivery(key, "delivery", AT).unwrap());
    assert!(db.begin_command_reply(key, "delivery", AT).unwrap());
    assert!(db.due_terminal_command_prs(AT).unwrap().is_empty());
    assert!(
        db.fail_command_reply(key, "delivery", "transient", false, AT)
            .unwrap()
    );
    let retry = "2026-01-01T00:01:00.000Z";
    assert!(
        !db.begin_command_reply(key, "delivery", "2026-01-01T00:00:59.999Z")
            .unwrap()
    );
    assert!(db.begin_command_reply(key, "delivery", retry).unwrap());
    assert!(db.release_command_delivery(key, "delivery").unwrap());
    assert!(db.due_terminal_command_prs(retry).unwrap().is_empty());
    db.connection().execute("INSERT INTO pr_command_reactions(repo,pr,comment_id,content,intent_at) VALUES ('o/r',7,'20','eyes',?1)", [retry]).unwrap();
    assert_eq!(
        db.due_terminal_command_prs(retry).unwrap(),
        vec![("o/r".to_owned(), 7)]
    );
    let later = "2026-01-02T00:00:00.000Z";
    assert!(db.claim_command_delivery(key, "successor", later).unwrap());
    assert!(
        !db.confirm_command_reply(key, "delivery", "remote", later)
            .unwrap()
    );
    assert!(!db.begin_command_reply(key, "successor", later).unwrap());
    assert!(
        db.confirm_command_reply(key, "successor", "remote", later)
            .unwrap()
    );
    assert!(!db.begin_command_reply(key, "successor", later).unwrap());
    assert_eq!(
        db.command_receipt(key).unwrap().unwrap().reply.as_deref(),
        Some("bounded result")
    );
}

#[test]
fn service_webhook_late_intake_preserves_dispatched_poll_ownership() {
    use revu_engine::state::db::service::TerminalCommandStatus::Completed;

    let fixture = revu_core::test_support::TestContext::new().unwrap();
    let mut poll = StateDb::open(&fixture.state).unwrap();
    let webhook = StateDb::open(&fixture.state).unwrap();
    let command = commands::parse_command("@revu review").unwrap();
    for (id, dispatched) in [("21", false), ("22", true)] {
        let key = CommandKey {
            repo: "o/r",
            pr: 7,
            comment_id: id,
        };
        assert!(
            poll.claim_poll_command(
                PollClaim {
                    key,
                    command: &command,
                    actor: "author",
                    head: HEAD,
                    created_at: AT,
                    token: "poll-owner",
                },
                AT
            )
            .unwrap()
        );
        if dispatched {
            assert!(
                poll.dispatch_poll_command(key, "poll-owner", AT, Some(HEAD), true)
                    .unwrap()
            );
        }
        webhook.connection().execute(
            "INSERT INTO webhook_deliveries(delivery_id,event,repo,pr,comment_id,actor,body_digest,command,created_at,received_at,updated_at,status) VALUES (?1,'issue_comment','o/r',7,?1,'author',?2,'review',?3,?3,?3,'pending_ack')",
            (id, &command.digest, AT),
        ).unwrap();
        if !dispatched {
            assert!(
                !poll
                    .dispatch_poll_command(key, "poll-owner", AT, Some(HEAD), true)
                    .unwrap()
            );
        }
        let later = "2026-01-01T00:00:01.000Z";
        assert!(!poll.renew_poll_command(key, "wrong-owner", later).unwrap());
        assert!(
            !poll
                .finish_poll_command(key, "wrong-owner", Completed, "wrong", later)
                .unwrap()
        );
        assert_eq!(
            poll.renew_poll_command(key, "poll-owner", later).unwrap(),
            dispatched
        );
        assert_eq!(
            poll.finish_poll_command(key, "poll-owner", Completed, "result", later)
                .unwrap(),
            dispatched
        );
        let receipt = webhook.command_receipt(key).unwrap().unwrap();
        assert_eq!(
            receipt.status,
            if dispatched { "completed" } else { "claimed" }
        );
        assert_eq!(receipt.reply.as_deref(), dispatched.then_some("result"));
    }
}

#[test]
fn service_webhook_status_keeps_reply_precedence_and_one_effect_per_command() {
    let mut db = StateDb::open(":memory:").unwrap();
    let command = commands::parse_command("@revu review").unwrap();
    let key = CommandKey {
        repo: "o/r",
        pr: 7,
        comment_id: "20",
    };
    assert!(
        db.claim_poll_command(
            PollClaim {
                key,
                command: &command,
                actor: "author",
                head: HEAD,
                created_at: AT,
                token: "poll-owner",
            },
            AT
        )
        .unwrap()
    );
    db.connection()
        .execute(
            "UPDATE pr_commands SET stuck_at=?1,delivery_error='reply failed'",
            [AT],
        )
        .unwrap();
    db.connection().execute(
        "INSERT INTO command_effects(repo,pr,comment_id,effect,started_at,stuck_at,error) VALUES
          ('o/r',7,'20','add-eyes',?1,?1,'shadowed'),
          ('o/r',7,'21','remove-eyes',?1,?1,'not selected'),
          ('o/r',7,'21','add-eyes',?1,?1,'first effect'),
          ('o/r',8,'21','remove-eyes',?1,?1,NULL)", [AT],
    ).unwrap();
    let status = db.webhook_status().unwrap();
    let entries: Vec<_> = status
        .stuck
        .iter()
        .map(|row| (row.pr, row.comment_id.as_str(), row.reason.as_deref()))
        .collect();
    assert_eq!(
        entries,
        [
            (7, "20", Some("reply failed")),
            (7, "21", Some("add-eyes: first effect")),
            (8, "21", Some("remove-eyes: unresolved effect")),
        ]
    );
}
