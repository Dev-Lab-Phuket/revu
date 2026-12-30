use super::{
    follow::{Follow, replay_run},
    history::read_history,
    reducer::reduce,
};
use revu_core::test_support::TestContext;
use revu_engine::{output::protocol::OutputEvent, state::StateDb};
use revu_tui::viewer::ProgressState;
use serde_json::{Value, json};

const ID: &str = "viewer-fixture";

fn start() -> Value {
    json!({"type":"run.started", "mode":"branch", "repo":"owner/repo", "profile":"standard", "reason":"selected", "plan":{"chunks":1,"reviewers":["correctness"],"samples":{"correctness":1,"guidelines":0,"security":0},"review_runs":1}})
}

fn raw(body: Value, run: &str) -> String {
    let mut body = body;
    body["ts"] = json!("2026-09-06T00:00:00.000Z");
    body["run_id"] = json!(run);
    body.to_string()
}

fn db() -> (TestContext, StateDb) {
    let context = TestContext::new().unwrap();
    let state = StateDb::open(&context.state).unwrap();
    state.connection().execute("INSERT INTO runs(id,repo,mode,status,started_at,updated_at) VALUES(?, 'owner/repo','branch','running','2026-09-06','2026-09-06')",[ID]).unwrap();
    (context, state)
}

fn insert(state: &StateDb, n: u64, payload: &str) {
    state
        .connection()
        .execute(
            "INSERT INTO run_events(run_id,sequence,event_json) VALUES(?,?,?)",
            (ID, n, payload),
        )
        .unwrap();
}

#[test]
fn tui_replay_rejects_malformed_history_and_follow_batch_before_applying() {
    let (_context, db) = db();
    assert!(
        replay_run(&db, ID)
            .unwrap_err()
            .to_string()
            .contains("no stored event history")
    );
    let (mut follow, mut state) = Follow::open(&db, ID).unwrap();
    assert!(follow.active);
    assert_eq!(follow.cursor(), 0);
    insert(&db, 1, &raw(json!({"type":"heartbeat"}), ID));
    assert!(
        replay_run(&db, ID)
            .unwrap_err()
            .to_string()
            .contains("missing run.started")
    );
    db.connection()
        .execute("DELETE FROM run_events", [])
        .unwrap();
    insert(&db, 1, &raw(start(), ID));
    assert!(follow.tick(&db, ID, &mut state).unwrap());
    assert_eq!(state.review.planned, 1);
    insert(
        &db,
        2,
        &raw(json!({"type":"stage.started","stage":"review"}), ID),
    );
    insert(
        &db,
        3,
        &raw(
            json!({"type":"run.completed","exit_code":0,"stats":{"findings_n":0,"task_counts":{"planned":1,"completed":2,"successful":1,"failed":1}}}),
            ID,
        ),
    );
    assert!(follow.tick(&db, ID, &mut state).is_err());
    assert!(!follow.active);
    assert_eq!(follow.cursor(), 1);
    assert!(state.stages.is_empty());
    assert!(!follow.tick(&db, ID, &mut state).unwrap());
    db.connection()
        .execute("DELETE FROM run_events WHERE sequence > 1", [])
        .unwrap();
    insert(&db, 2, &raw(json!({"type":"heartbeat"}), "foreign"));
    assert!(
        read_history(&db, ID, 0)
            .unwrap_err()
            .to_string()
            .contains("foreign run id")
    );
    db.connection()
        .execute("DELETE FROM run_events WHERE sequence > 1", [])
        .unwrap();
    insert(&db, 2, &raw(json!({"type":"other.unrecognized"}), ID));
    assert!(read_history(&db, ID, 0).is_err());
}

#[test]
fn tui_replay_counts_task_variants_without_advancing_gate_progress() {
    let mut state = ProgressState::default();
    let apply = |state: &mut ProgressState, payload: Value| {
        reduce(state, &OutputEvent::from_json(&raw(payload, ID)).unwrap()).unwrap();
    };
    apply(&mut state, start());
    apply(&mut state, json!({"type":"stage.started","stage":"review"}));
    assert!(!state.stages[0].1.done);
    apply(
        &mut state,
        json!({"type":"stage.completed","stage":"review","duration_ms":50,"counts":{"findings":1}}),
    );
    // A late duplicate of stage.started must not rewind the projection.
    apply(&mut state, json!({"type":"stage.started","stage":"review"}));
    assert!(state.stages[0].1.done);
    assert_eq!(state.stages[0].1.duration_ms, Some(50));
    assert_eq!(state.stages[0].1.counts["findings"], 1);
    apply(
        &mut state,
        json!({"type":"heartbeat","reviewer":"correctness","turns":1,"max_turns":3}),
    );
    apply(
        &mut state,
        json!({"type":"retry","reviewer":"correctness","attempt":1,"reason":"timeout"}),
    );
    apply(
        &mut state,
        json!({"type":"retry","reviewer":"correctness","attempt":1,"reason":"timeout"}),
    );
    assert!(state.live_turns.is_empty());
    assert_eq!(state.retries, 1);
    apply(
        &mut state,
        json!({"type":"heartbeat","reviewer":"correctness","turns":2,"max_turns":3,"task_id":"c"}),
    );
    let ordinary = json!({"type":"task.completed","reviewer":"correctness","chunk":0,"sample":0,"task_id":"c","completed":1,"total":1,"duration_ms":100,"findings_n":1,"remaining_est_ms":0,"tokens_est":17});
    apply(&mut state, ordinary.clone());
    apply(&mut state, ordinary);
    assert!(state.live_turns.is_empty());
    apply(
        &mut state,
        json!({"type":"task.reused","reviewer":"guidelines","chunk":0,"sample":0,"task_id":"reuse","completed":2,"total":2,"tokens_est":120}),
    );
    apply(
        &mut state,
        json!({"type":"task.completed","reviewer":"verifier","chunk":0,"sample":0,"completed":1,"total":3,"duration_ms":100,"findings_n":0,"remaining_est_ms":0,"tokens_est":3}),
    );
    apply(
        &mut state,
        json!({"type":"task.failed","reviewer":"verifier","chunk":1,"sample":0,"task_id":"fail","completed":2,"total":3}),
    );
    apply(
        &mut state,
        json!({"type":"task.skipped","reviewer":"verifier","chunk":2,"sample":0,"task_id":"skip","completed":3,"total":3}),
    );
    apply(
        &mut state,
        json!({"type":"task.failed","reviewer":"gate","chunk":0,"sample":0,"task_id":"gate","classification":"gate","completed":7,"total":7}),
    );
    assert_eq!(state.tasks.len(), 6);
    assert_eq!(state.totals().tokens, 20);
    assert_eq!((state.review.completed, state.review.planned), (2, 2));
    assert_eq!((state.verifier.completed, state.verifier.planned), (3, 3));
    let finding = json!({"type":"finding.added","finding":{"id":"a","source":"correctness","kind":"bug","severity":"high","file":"a.rs","line":1,"title":"title","body":"body","verdict":"real","confidence":1},"rule_text":"recorded rule"});
    apply(&mut state, finding.clone());
    apply(&mut state, finding);
    assert_eq!(state.findings().len(), 1);
    assert_eq!(state.rules["a"], "recorded rule");
    apply(&mut state, json!({"type":"run.skipped","reason":"skip"}));
    assert!(state.terminal.is_none());
    apply(
        &mut state,
        json!({"type":"run.failed","error":"failed","stats":{"findings_n":1}}),
    );
    apply(
        &mut state,
        json!({"type":"heartbeat","reviewer":"correctness","turns":1,"max_turns":3}),
    );
    assert!(state.live_turns.is_empty());
}

#[test]
fn tui_replay_rejects_sequence_gaps_after_many_rows() {
    let (_context, mut db) = db();
    insert(&db, 1, &raw(start(), ID));
    append(&mut db, 2, 1_000, &raw(json!({"type":"heartbeat"}), ID));
    insert(&db, 1_002, &raw(json!({"type":"heartbeat"}), ID));
    assert!(
        replay_run(&db, ID)
            .unwrap_err()
            .to_string()
            .contains("non-contiguous")
    );
}

fn append(db: &mut StateDb, first: u64, last: u64, event: &str) {
    let tx = db.connection_mut().transaction().unwrap();
    for n in first..=last {
        tx.execute("INSERT INTO run_events VALUES(?,?,?)", (ID, n, event))
            .unwrap();
    }
    tx.commit().unwrap();
}

#[test]
fn tui_replay_applies_read_limit_per_batch_including_follow() {
    let (_context, mut db) = db();
    insert(&db, 1, &raw(start(), ID));
    let heartbeat = raw(json!({"type":"heartbeat"}), ID);
    append(&mut db, 2, 10_000, &heartbeat);
    assert_eq!(read_history(&db, ID, 0).unwrap().len(), 10_000);
    let (mut follow, mut state) = Follow::open(&db, ID).unwrap();
    append(&mut db, 10_001, 20_000, &heartbeat);
    assert!(
        read_history(&db, ID, 0)
            .unwrap_err()
            .to_string()
            .contains("exceeds 10000")
    );
    assert!(follow.tick(&db, ID, &mut state).unwrap());
    assert_eq!(follow.cursor(), 20_000);
    append(&mut db, 20_001, 30_001, &heartbeat);
    assert!(
        follow
            .tick(&db, ID, &mut state)
            .unwrap_err()
            .to_string()
            .contains("exceeds 10000")
    );
    assert_eq!(follow.cursor(), 20_000);
}

fn large_finding(id: &str) -> String {
    raw(
        json!({"type":"finding.added","finding":{"id":id,"source":"correctness","kind":"bug",
        "severity":"high","file":"a.rs","line":1,"title":"title","body":"x".repeat(128 * 1024),
        "verdict":"real","confidence":1}}),
        ID,
    )
}

#[test]
fn tui_replay_discards_prepared_updates_when_projection_fails() {
    let (_context, db) = db();
    insert(&db, 1, &raw(start(), ID));
    let (mut follow, mut state) = Follow::open(&db, ID).unwrap();
    insert(
        &db,
        2,
        &raw(json!({"type":"stage.started","stage":"review"}), ID),
    );
    let mut invalid: Value = serde_json::from_str(&large_finding("invalid")).unwrap();
    invalid["finding"]["line"] = json!(-1);
    let payload = invalid.to_string();
    // The wire allows signed integers; the viewer's Finding uses u64.
    assert!(OutputEvent::from_json(&payload).is_ok());
    insert(&db, 3, &payload);

    assert!(follow.tick(&db, ID, &mut state).is_err());
    assert_eq!(follow.cursor(), 1);
    assert!(state.stages.is_empty());
    assert!(state.findings().is_empty());
    assert!(!follow.active);
}

#[test]
fn tui_replay_follows_terminal_appended_after_the_run_row_finishes() {
    let (_context, db) = db();
    insert(&db, 1, &raw(start(), ID));
    db.connection()
        .execute("UPDATE runs SET status = 'completed' WHERE id = ?", [ID])
        .unwrap();
    let (mut follow, mut state) = Follow::open(&db, ID).unwrap();
    assert!(follow.active);
    assert!(!follow.tick(&db, ID, &mut state).unwrap());
    insert(
        &db,
        2,
        &raw(
            json!({"type":"run.completed","status":"partial","exit_code":0,"stats":{"findings_n":0}}),
            ID,
        ),
    );
    assert!(follow.tick(&db, ID, &mut state).unwrap());
    assert_eq!(state.terminal.unwrap().exit_code(), 2);
    assert!(!follow.active);
}

#[test]
fn tui_live_cost_respects_task_completeness() {
    use revu_tui::viewer::progress_rows;

    let task = |sample| {
        json!({"type":"task.completed","reviewer":"correctness","chunk":0,
        "sample":sample,"completed":sample,"total":2,"duration_ms":0,"findings_n":0,"remaining_est_ms":0})
    };
    for (cost, complete, expected) in [
        (json!(0.25), true, "cost: $0.7500"),
        (
            Value::Null,
            true,
            "cost: $0.5000 (partial, some task costs unavailable)",
        ),
        (
            json!(0.25),
            false,
            "cost: $0.7500 (partial, some task costs unavailable)",
        ),
    ] {
        let mut state = ProgressState::default();
        let mut legacy = task(1);
        legacy["cost_usd"] = json!(0.5);
        let mut current = task(2);
        let expected_complete = cost.is_number() && complete;
        current["cost_usd"] = cost;
        current["cost_complete"] = json!(complete);
        let reused = json!({"type":"task.reused","reviewer":"guidelines","chunk":0,"sample":0});
        for payload in [start(), legacy, current, reused] {
            reduce(
                &mut state,
                &OutputEvent::from_json(&raw(payload, ID)).unwrap(),
            )
            .unwrap();
        }
        assert_eq!(state.totals().cost_complete, expected_complete);
        let rows = progress_rows(&state, 100, 24);
        let row = rows
            .iter()
            .find(|row| row.text.starts_with("tokens:"))
            .unwrap();
        assert_eq!(row.text, format!("tokens: 0   {expected}"));
    }
}

#[test]
fn tui_qmd_renders_status_and_only_sanitized_metrics() {
    use revu_tui::viewer::progress_rows;
    for (status, label, returned, included, truncated) in [
        ("timeout", "timeout", 2, 0, 0),
        ("no_hits", "no hits", 0, 0, 0),
        ("success", "success", 4, 1, 1),
    ] {
        let mut state = ProgressState::default();
        for payload in [
            start(),
            json!({"type":"stage.completed","stage":format!("qmd.{status}"),"duration_ms":12,
            "counts":{"queries":2,"returned_hits":returned,"included_passages":included,"included_bytes":included * 123,"truncated":truncated,"private-metadata":9}}),
            json!({"type":"run.completed","exit_code":0,"stats":{"findings_n":0}}),
        ] {
            reduce(
                &mut state,
                &OutputEvent::from_json(&raw(payload, ID)).unwrap(),
            )
            .unwrap();
        }
        let rows = progress_rows(&state, 100, 12);
        let row = rows
            .iter()
            .find(|row| row.text.starts_with("QMD:"))
            .unwrap();
        let suffix = if truncated == 1 { ", truncated" } else { "" };
        assert_eq!(
            row.text,
            format!(
                "QMD: {label}{suffix} — {returned} returned, {included} included ({} B), 2 queries, 12 ms",
                included * 123
            )
        );
    }
}

#[test]
fn tui_replay_guard_refusal_preserves_reason_and_exit_code() {
    use revu_tui::viewer::{Outcome, progress_rows};
    for (refusal, reason, label) in [
        (
            json!({"planned":3,"max":2,"reason":"cost"}),
            Some("cost"),
            "status: refused (cost)",
        ),
        (json!({"planned":3,"max":2}), None, "status: refused"),
    ] {
        let mut state = ProgressState::default();
        reduce(
            &mut state,
            &OutputEvent::from_json(&raw(start(), ID)).unwrap(),
        )
        .unwrap();
        let completed = json!({"type":"run.completed","exit_code":2,"stats":{"findings_n":0,"refusal":refusal,"task_counts":{"planned":3,"completed":0,"successful":0,"failed":0}}});
        reduce(
            &mut state,
            &OutputEvent::from_json(&raw(completed, ID)).unwrap(),
        )
        .unwrap();
        let terminal = state.terminal.as_ref().unwrap();
        assert_eq!(
            terminal.outcome,
            Outcome::Completed {
                partial: false,
                code: 2
            }
        );
        assert_eq!(terminal.exit_code(), 2);
        assert_eq!(terminal.refusal.as_ref().unwrap().reason.as_deref(), reason);
        let rows = progress_rows(&state, 80, 24);
        let status = rows
            .iter()
            .find(|row| row.text.starts_with("status:"))
            .unwrap();
        assert_eq!(status.text, label);
        assert_eq!(status.fg, Some("warning"));
        let tasks = rows
            .iter()
            .find(|row| row.text.starts_with("tasks:"))
            .unwrap();
        assert_eq!(tasks.fg, Some("warning"));
    }
}

#[test]
fn tui_replay_follow_preserves_existing_finding_storage() {
    let (_context, db) = db();
    insert(&db, 1, &raw(start(), ID));
    let payload = large_finding("first");
    insert(&db, 2, &payload);
    let (mut follow, state) = Follow::open(&db, ID).unwrap();
    let mut viewer = revu_tui::viewer::Viewer::default();
    viewer.open(ID.into(), state, false);
    let body = viewer.progress.findings()[0].body.as_ptr();
    insert(&db, 3, &large_finding("second"));
    assert!(follow.tick(&db, ID, &mut viewer.progress).unwrap());
    assert_eq!(follow.cursor(), 3);
    assert_eq!(viewer.progress.findings().len(), 2);
    assert_eq!(viewer.progress.findings()[0].body.as_ptr(), body);
    assert_eq!(viewer.progress.findings()[1].id, "second");
}

#[test]
fn tui_replay_dashboard_keeps_polling_other_rows_and_skips_ask() {
    use revu_tui::viewer::{KeyCode, KeyEvent, Viewer};
    use std::time::{Duration, Instant};
    let (_context, db) = db();
    let now = chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now()).to_rfc3339();
    let sql = "INSERT INTO runs(id,repo,mode,status,started_at,updated_at,findings_n,tokens_input,tokens_cache_read,tokens_output,cost_usd,cost_complete) VALUES(?, 'owner/repo',?, 'running',?,?,2,5,3,2,0.1,0)";
    db.connection()
        .execute("UPDATE runs SET started_at=? WHERE id=?", (&now, ID))
        .unwrap();
    db.connection()
        .execute(sql, ("other", "branch", &now, &now))
        .unwrap();
    db.connection()
        .execute(sql, ("ask-accounting", "ask", &now, &now))
        .unwrap();
    insert(&db, 1, &raw(start(), ID));
    db.connection()
        .execute(
            "INSERT INTO run_events VALUES(?,?,?)",
            ("other", 1, raw(start(), "other")),
        )
        .unwrap();
    db.connection()
        .execute("UPDATE runs SET repo='owner/queue' WHERE id='other'", [])
        .unwrap();
    let mut viewer = Viewer::default();
    let mut projection = super::dashboard::Projection::default();
    assert!(
        projection
            .poll(&db, &mut viewer, |_| panic!("no errors yet"))
            .unwrap()
    );
    assert!(
        !projection
            .poll(&db, &mut viewer, |_| panic!("no errors yet"))
            .unwrap()
    );
    assert_eq!(viewer.dashboard.rows.len(), 2);
    let other = viewer
        .dashboard
        .rows
        .iter()
        .find(|row| row.id == "other")
        .unwrap();
    assert_eq!(
        (
            other.findings,
            other.tokens,
            other.cost,
            other.cost_complete
        ),
        (2, 10, Some(0.1), false)
    );
    assert_eq!(other.progress.unwrap().planned, 1);
    let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(80, 10)).unwrap();
    terminal.draw(|frame| viewer.render(frame)).unwrap();
    for ch in "/owner/queue".chars() {
        viewer.key(KeyEvent::from(KeyCode::Char(ch)));
    }
    viewer.key(KeyEvent::from(KeyCode::Enter));
    assert_eq!(viewer.selected_run().unwrap().id, "other");
    let (mut viewing, mut state) = Follow::open(&db, ID).unwrap();
    insert(
        &db,
        2,
        &raw(
            json!({"type":"run.completed","exit_code":0,"stats":{"findings_n":0}}),
            ID,
        ),
    );
    assert!(viewing.tick(&db, ID, &mut state).unwrap());
    assert!(!viewing.active);
    let ordinary = raw(
        json!({"type":"task.completed","reviewer":"correctness","chunk":0,"sample":0,"completed":1,"total":1,"duration_ms":100,"findings_n":1,"remaining_est_ms":0}),
        "other",
    );
    db.connection()
        .execute(
            "INSERT INTO run_events VALUES(?,?,?)",
            ("other", 2, ordinary),
        )
        .unwrap();
    db.connection()
        .execute("UPDATE runs SET status='completed' WHERE id=?", [ID])
        .unwrap();
    assert!(
        projection
            .poll(&db, &mut viewer, |_| panic!("no errors yet"))
            .unwrap()
    );
    assert_eq!(
        viewer
            .dashboard
            .rows
            .iter()
            .find(|r| r.id == "other")
            .unwrap()
            .progress
            .unwrap()
            .completed,
        1
    );
    assert_eq!(viewer.selected_run().unwrap().id, "other");
    db.connection()
        .execute("UPDATE runs SET repo='owner/queue' WHERE id=?", [ID])
        .unwrap();
    assert!(
        projection
            .poll(&db, &mut viewer, |_| panic!("no errors yet"))
            .unwrap()
    );
    assert_eq!(viewer.selected_run().unwrap().id, "other");
    db.connection()
        .execute(
            "UPDATE runs SET repo='owner/unrelated' WHERE id='other'",
            [],
        )
        .unwrap();
    assert!(
        projection
            .poll(&db, &mut viewer, |_| panic!("no errors yet"))
            .unwrap()
    );
    assert_eq!(viewer.selected_run().unwrap().id, ID);
    let now = Instant::now();
    let mut timer = super::follow::Interval::new(now, super::follow::POLL);
    assert!(!timer.due(now + Duration::from_millis(499)));
    assert!(timer.due(now + Duration::from_millis(500)));
    assert!(!timer.due(now + Duration::from_millis(500)));
}

#[test]
fn tui_render_excerpt_uses_recorded_head_index_or_active_worktree() {
    use revu_engine::input::git::{Git, GitOptions};
    use revu_tui::viewer::RunStart;
    let context = TestContext::new().unwrap();
    let mut environment = std::env::vars_os().collect::<revu_core::child_env::ChildEnv>();
    environment.insert("HOME".into(), context.home.as_os_str().into());
    environment.insert("GIT_CONFIG_NOSYSTEM".into(), "1".into());
    environment.insert("GIT_CONFIG_GLOBAL".into(), "/dev/null".into());
    let git = Git::new(&environment);
    let run_git = |args: &[&str]| {
        git.text(
            &context.repo,
            args,
            GitOptions {
                timeout: Some(std::time::Duration::from_secs(5)),
                ..Default::default()
            },
        )
        .unwrap()
        .unwrap()
    };
    run_git(&["init"]);
    let path = context.repo.join("sample.rs");
    let write = |kind| {
        std::fs::write(
            &path,
            (1..=40)
                .map(|i| format!("{kind} {i}\n"))
                .collect::<String>(),
        )
        .unwrap()
    };
    write("head");
    run_git(&["add", "sample.rs"]);
    run_git(&[
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "user.name=Fixture",
        "commit",
        "-m",
        "fixture",
    ]);
    let head = run_git(&["rev-parse", "HEAD"]);
    write("index");
    run_git(&["add", "sample.rs"]);
    write("worktree");
    let mut finding = serde_json::from_value::<revu_core::types::Finding>(json!({"id":"a","source":"correctness","kind":"bug","severity":"high","file":"sample.rs","line":15,"title":"title","body":"body","verdict":"real","confidence":1})).unwrap();
    let mut run = RunStart {
        id: ID.into(),
        repo: "owner/repo".into(),
        mode: String::new(),
        profile: String::new(),
        reason: String::new(),
        chunks: 0,
        reviewers: vec![],
        planned: 0,
        head: Some(head.trim().into()),
    };
    for (mode, terminal, expected) in [
        ("commit", true, "head"),
        ("staged", false, "index"),
        ("changes", false, "worktree"),
    ] {
        run.mode = mode.into();
        let data = super::excerpt::excerpt(&context.repo, &run, &finding, terminal, &|| false)
            .unwrap()
            .unwrap();
        assert_eq!(data.start_line, 5);
        assert_eq!(data.text.lines().count(), 21);
        assert_eq!(data.text.lines().nth(10).unwrap(), format!("{expected} 15"));
        assert_eq!(data.text.lines().last().unwrap(), format!("{expected} 25"));
    }
    assert!(super::excerpt::excerpt(&context.repo, &run, &finding, true, &|| false).is_err());
    finding.file = "../not-in-repo.rs".into();
    assert!(
        super::excerpt::excerpt(&context.repo, &run, &finding, false, &|| false)
            .unwrap()
            .is_none()
    );
}

#[test]
fn tui_replay_normalizes_typescript_legacy_documentation_envelope() {
    let (_context, db) = db();
    insert(&db, 1, &raw(start(), ID));
    // Legacy fixture copied from test/tui-cli.test.ts; no current emitter can produce it.
    let documentation = serde_json::from_str(include_str!("legacy-documentation.json")).unwrap();
    insert(&db, 2, &raw(documentation, ID));
    let events = read_history(&db, ID, 0).unwrap();
    let event = serde_json::to_value(&events[1].event).unwrap();
    let reasons = &event["documentation"]["diagnostics"]["suppression_reasons"];
    assert_eq!(reasons["unknown"], 1);
    for key in [
        "malformed_invalid_json",
        "malformed_not_array_or_length",
        "malformed_candidate_ids",
    ] {
        assert_eq!(reasons[key], 0);
    }
    assert!(replay_run(&db, ID).unwrap().terminal.is_none());
}

#[test]
fn tui_replay_normalizes_legacy_abort_and_preserves_typescript_totals() {
    let (_context, db) = db();
    insert(&db, 1, &raw(start(), ID));
    insert(
        &db,
        2,
        &raw(
            json!({"type":"run.aborted","reason":"fixture cancel","stats":{"findings_n":0,"tokens_est":3}}),
            ID,
        ),
    );
    let replayed = replay_run(&db, ID).unwrap();
    let terminal = replayed.terminal.unwrap();
    assert_eq!(terminal.tokens, Some(3));
    assert_eq!(terminal.exit_code(), 130);
    assert_eq!(
        terminal.counts.unwrap(),
        revu_core::types::TaskCounts {
            planned: 0,
            completed: 0,
            successful: 0,
            failed: 0
        }
    );
    assert_eq!(
        terminal.outcome,
        revu_tui::viewer::Outcome::Failed {
            aborted: true,
            error: "fixture cancel".into()
        }
    );

    let context = TestContext::new().unwrap();
    std::fs::write(
        &context.state,
        include_bytes!("../../../../tests/golden/tui/history.db"),
    )
    .unwrap();
    let db = StateDb::open(&context.state).unwrap();
    let expected: Value =
        serde_json::from_str(include_str!("../../../../tests/golden/tui/expected.json")).unwrap();
    let fixture = expected["id"].as_str().unwrap();
    let stored = replay_run(&db, fixture).unwrap();
    let mut live = ProgressState::default();
    for line in include_str!("../../../../tests/golden/tui/events.ndjson").lines() {
        reduce(&mut live, &OutputEvent::from_json(line).unwrap()).unwrap();
    }
    assert_eq!(stored, live);
    let reducer = &expected["reducer"];
    let stages: serde_json::Map<_, _> = stored
        .stages
        .iter()
        .map(|(name, stage)| {
            (
                name.clone(),
                json!({
                    "state": if stage.done { "completed" } else { "running" },
                    "duration_ms": stage.duration_ms,
                }),
            )
        })
        .collect();
    assert_eq!(json!(stages), reducer["stages"]);
    for (name, progress) in [("review", &stored.review), ("verifier", &stored.verifier)] {
        assert_eq!(
            json!({"completed": progress.completed, "total": progress.planned}),
            reducer[name]
        );
    }
    assert_eq!(json!(stored.tasks.len()), reducer["tasks"]);
    assert_eq!(stored.totals().tokens, 0, "task envelopes omit tokens");
    let terminal = stored.terminal.unwrap();
    assert_eq!(terminal.tokens, expected["run"]["tokens_est"].as_u64());
    assert_eq!(
        json!(terminal.exit_code()),
        reducer["terminal"]["exit_code"]
    );
}
