use revu_core::test_support::TestContext;
use revu_engine::state::{
    SCHEMA_VERSION, StateDb,
    db::decisions::{DecisionInput, DecisionMode, DecisionQuestionId},
};

const SEED: &[u8] = include_bytes!("../../../parity/decisions/seeded.db");

fn new_row() -> DecisionInput {
    DecisionInput {
        run_id: None,
        repo: "Owner/Repo".into(),
        question: DecisionQuestionId::SecondSample,
        subject_key: "rust-readback".into(),
        state_digest: "f".repeat(64),
        state_json: r#"{"from":"rust"}"#.into(),
        probs_json: Some(r#"{"p_true":0.75}"#.into()),
        model: "fixture".into(),
        mode: DecisionMode::Active,
        used: false,
        latency_ms: Some(8.5),
        input_tokens: Some(-2.0),
        truncated: Some(false),
        created_at: "2026-01-02T01:00:00+01:00".into(),
    }
}

fn insert_and_check(state: &StateDb) -> String {
    let mut input = new_row();
    assert!(state.get_decision("no-such-decision").unwrap().is_none());
    assert!(!state.mark_decision_used("no-such-decision").unwrap());
    input.state_digest.make_ascii_uppercase();
    assert!(state.insert_decision(&input).is_err());
    input.state_digest.make_ascii_lowercase();
    let id = state.insert_decision(&input).unwrap();
    let inserted = state.get_decision(&id).unwrap().unwrap();
    assert_eq!(inserted.input.repo, "owner/repo");
    assert_eq!(inserted.input.latency_ms, Some(9.0));
    assert_eq!(inserted.input.input_tokens, Some(0.0));
    assert_eq!(inserted.input.truncated, Some(false));
    assert_eq!(inserted.input.created_at, "2026-01-02T00:00:00.000Z");
    assert!(!inserted.input.used);
    assert!(state.label_decision(&id, Some("true"), None).is_err());
    assert!(state.get_decision(&id).unwrap().unwrap().label.is_none());
    assert!(
        state
            .label_decision(&id, Some("false"), Some("verified_samples"))
            .unwrap()
    );
    assert!(state.label_decision(&id, None, None).unwrap());
    assert!(
        state
            .get_decision(&id)
            .unwrap()
            .unwrap()
            .label_source
            .is_none()
    );
    assert!(
        state
            .label_decision(&id, Some("true"), Some("teacher"))
            .unwrap()
    );
    assert!(state.mark_decision_used(&id).unwrap());
    id
}

#[test]
fn decisions_state_opens_ts_seed_and_updates_accounting_without_a_migration() {
    let context = TestContext::new().unwrap();
    std::fs::write(&context.state, SEED).unwrap();
    let state = StateDb::open(&context.state).unwrap();
    assert_eq!(
        state.get_decision("at").unwrap().unwrap().label.as_deref(),
        Some("light")
    );
    let id = insert_and_check(&state);
    let mut second = new_row();
    second.latency_ms = Some(12.4);
    state.insert_decision(&second).unwrap();
    assert!(state.get_decision(&id).unwrap().unwrap().input.used);
    let filtered = state
        .decision_accounting(Some("Owner/Repo"), Some("2026-01-02"))
        .unwrap();
    assert_eq!(filtered.len(), 4);
    let sample = &filtered[1];
    assert_eq!((sample.calls, sample.used), (3, 1));
    assert_eq!(sample.used_fraction, Some(1.0 / 3.0));
    assert_eq!(sample.median_latency_ms, Some(10.5));
    assert_eq!(filtered[3].used_fraction, None);
    assert_eq!(filtered[3].median_latency_ms, None);
    assert_eq!(
        state
            .connection()
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        SCHEMA_VERSION
    );
}

#[test]
fn decisions_state_rust_write_preserves_the_typescript_storage_contract() {
    let context = TestContext::new().unwrap();
    std::fs::write(&context.state, SEED).unwrap();
    let state = StateDb::open(&context.state).unwrap();
    let id = insert_and_check(&state);
    drop(state);

    // Read the same persisted fields as the archived TypeScript reverse check,
    // independently of Revu's Rust decoding and without migrating the file.
    let db = rusqlite::Connection::open_with_flags(
        &context.state,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )
    .unwrap();
    let found: (String, String, String, i64, i64) = db
        .query_row(
            "SELECT state_json, label, label_source, used, latency_ms FROM decisions WHERE id = ?1",
            [&id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        found,
        (
            r#"{"from":"rust"}"#.into(),
            "true".into(),
            "teacher".into(),
            1,
            9
        )
    );
    let original: String = db
        .query_row("SELECT label FROM decisions WHERE id = 'at'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(original, "light");
}
