use revu_core::{output::wire::OutputFormat, test_support::TestContext};
use revu_engine::{
    cli::local_runtime::{CallbackError, CallbackInput, run_review_callback},
    output::{protocol::EventKind, stored_event::serialize_event_replay},
    state::{StateDb, db::transactions::FinishRun},
};
use serde_json::json;
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn callback_uses_caller_run_id_and_state_and_returns_outcome() {
    let fixture = TestContext::new().unwrap();
    let mut state = StateDb::open(fixture.root().join("caller.db")).unwrap();
    let cancel = CancellationToken::new();
    let mut output = Vec::new();
    let id = "caller-owned-run";
    let result = run_review_callback(
        CallbackInput { run_id: id, state: Some(&mut state), cancel: &cancel },
        "owner/repo", "branch", true, &|warn| panic!("{warn}"), &|warn| panic!("{warn}"),
        async |run| {
            assert_eq!(run.id, id);
            assert!(std::ptr::eq(run.cancel, &cancel));
            assert_eq!(run.state().unwrap().get_run(id).unwrap().unwrap().status, "running");
            let mut events = run.event_sink(
                OutputFormat::StreamJson,
                || "2025-01-02T03:04:05.000Z".into(),
                &mut output,
                |warn| panic!("{warn}"),
            );
            events.emit(&json!({
                "type": "run.started", "mode": "changes", "repo": "owner/repo", "profile": "fast",
                "reason": "fixture", "plan": {"chunks": 0, "reviewers": [], "samples": {}, "review_runs": 0}
            }))?;
            run.finish(FinishRun::default(), &[])?;
            events.emit(&json!({"type": "run.completed", "stats": {"findings_n": 0}, "exit_code": 0}))?;
            Ok("fixture outcome")
        },
    ).await.unwrap();
    assert_eq!(result, "fixture outcome");
    let row = state.get_run(id).unwrap().unwrap();
    assert_eq!(row.status, "completed");
    assert_eq!(row.mode, "branch");
    assert_eq!(row.metrics.completed, Some(0));
    assert_eq!(
        state
            .connection()
            .query_row("SELECT COUNT(*) FROM runs", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        1
    );
    let events = state.list_output_events(id, Default::default()).unwrap();
    assert_eq!(
        events
            .iter()
            .map(|row| row.event.kind())
            .collect::<Vec<_>>(),
        [EventKind::RunStarted, EventKind::RunCompleted]
    );
    let lines: Vec<_> = std::str::from_utf8(&output).unwrap().lines().collect();
    assert_eq!(lines.len(), events.len());
    for (event, line) in events.iter().zip(lines) {
        assert_eq!(event.event.run_id(), id);
        assert_eq!(event.event.to_json(), line);
    }
    assert!(serialize_event_replay(&events).contains(id));
}

#[tokio::test]
async fn callback_propagates_cancellation_and_finalizes_started_row() {
    let fixture = TestContext::new().unwrap();
    let mut state = StateDb::open(fixture.root().join("caller.db")).unwrap();
    let cancel = CancellationToken::new();
    let result = run_review_callback(
        CallbackInput {
            run_id: "cancelled",
            state: Some(&mut state),
            cancel: &cancel,
        },
        "owner/repo",
        "branch",
        true,
        &|warn| panic!("{warn}"),
        &|warn| panic!("{warn}"),
        async |run| {
            run.cancel.cancel();
            run.check_cancelled()
        },
    )
    .await;
    assert!(matches!(result, Err(CallbackError::Cancelled)));
    assert_eq!(
        state.get_run("cancelled").unwrap().unwrap().status,
        "aborted"
    );
    let result = run_review_callback(
        CallbackInput {
            run_id: "never-started",
            state: Some(&mut state),
            cancel: &cancel,
        },
        "owner/repo",
        "branch",
        true,
        &|warn| panic!("{warn}"),
        &|warn| panic!("{warn}"),
        async |_| -> Result<(), CallbackError> {
            panic!("pre-cancelled caller must not start work")
        },
    )
    .await;
    assert!(matches!(result, Err(CallbackError::Cancelled)));
    assert!(state.get_run("never-started").unwrap().is_none());
}
