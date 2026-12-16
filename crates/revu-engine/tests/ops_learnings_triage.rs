use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

use revu_core::{
    test_support::TestContext,
    types::{Finding, LearningKind, LearningOrigin, Outcome},
};
use revu_engine::{
    feedback::{
        classify::LearningCandidate,
        triage::{Triage, TriageRequest, TriageStatus},
    },
    memory::{
        MemoryProvider,
        hindsight::{HindsightStatus, RecallResult, RetainResult, RetentionPhase, TuiRetention},
        learnings::LearningStore,
        provider::MemoryOperation,
    },
    output::protocol::OutputEvent,
    state::{
        StateDb,
        db::transactions::{RunMetrics, StartRun},
    },
};
use serde_json::{Value, json};

const REPO: &str = "owner/repo";
const FP: &str = "abcdefabcdefabcdefabcdefabcdefabcdefabcd";
const STAMP: &str = "2026-01-01T00:00:00.000Z";

struct Memory {
    store: LearningStore,
    calls: Mutex<Vec<(Outcome, bool)>>,
    lose_on_apply: AtomicBool,
}

impl MemoryProvider for Memory {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn learning_store(&self) -> &LearningStore {
        &self.store
    }
    fn check(&self) -> MemoryOperation<'_, (bool, String)> {
        Box::pin(async { panic!("triage does not check providers") })
    }
    fn recall<'a>(
        &'a self,
        _: Option<&'a StateDb>,
        _: &'a str,
        _: &'a [String],
        _: usize,
    ) -> MemoryOperation<'a, Option<RecallResult>> {
        Box::pin(async { panic!("triage does not recall") })
    }
    fn retain_outcome<'a>(
        &'a self,
        db: Option<&'a mut StateDb>,
        _: &'a str,
        _: &'a Finding,
        outcome: Outcome,
        _: Option<&'a str>,
        retention: Option<&'a TuiRetention<'_>>,
    ) -> MemoryOperation<'a, RetainResult> {
        Box::pin(async move {
            let undo = matches!(retention.unwrap().phase, RetentionPhase::Undo);
            self.calls.lock().unwrap().push((outcome, undo));
            if self.lose_on_apply.load(Ordering::SeqCst) && !undo {
                db.unwrap().connection().execute("UPDATE findings SET outcome_revision=outcome_revision+1,outcome_action_id=NULL WHERE fingerprint=?1", [FP]).unwrap();
            }
            RetainResult {
                status: HindsightStatus::Ok,
                retained: true,
                notes: Vec::new(),
            }
        })
    }
}

fn fixture() -> (TestContext, StateDb, LearningStore, Value) {
    let context = TestContext::new().unwrap();
    let db = StateDb::open(context.repo.join("state.db")).unwrap();
    let store = LearningStore::new(&context.repo.join("learnings.yaml")).unwrap();
    let finding = json!({"id":"finding", "source":"correctness", "kind":"bug", "severity":"high", "file":"a.rs", "line":2, "title":"Check", "body":"Body", "confidence":1, "verdict":"real", "fingerprint":FP});
    db.start_run(StartRun {
        id: "run",
        repo: REPO,
        pr: None,
        mode: "branch",
        started_at: Some(STAMP),
        pid: None,
        metrics: RunMetrics::default(),
    })
    .unwrap();
    for payload in [
        json!({"type":"run.started","mode":"branch","repo":REPO,"profile":"standard","reason":"fixture", "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}}),
        json!({"type":"finding.added","finding":finding}),
    ] {
        db.append_output_event(&OutputEvent::new(STAMP, "run", &payload).unwrap())
            .unwrap();
    }
    (context, db, store, finding)
}

fn request(
    finding: &Value,
    id: &str,
    origin: LearningOrigin,
    outcome: Outcome,
    revision: i64,
) -> TriageRequest {
    TriageRequest {
        request_id: id.into(),
        session_id: "session".into(),
        run_id: "run".into(),
        finding_id: "finding".into(),
        expected_revision: revision,
        author: "local".into(),
        finding: finding.clone(),
        outcome,
        reason: None,
        evidence: None,
        origin: Some(origin),
        retention: (origin == LearningOrigin::Cli).then(|| "local-only".into()),
        learning: (outcome == Outcome::Rejected).then(|| LearningCandidate {
            kind: LearningKind::Preference,
            scope: None,
            pattern: None,
            rule_id: None,
            statement: "Keep the guard".into(),
        }),
    }
}

#[tokio::test]
async fn ops_learnings_triage_cli_replay_stale_undo_and_no_memory() {
    let (context, mut db, store, finding) = fixture();
    let memory = Memory {
        store: store.clone(),
        calls: Mutex::default(),
        lose_on_apply: AtomicBool::new(false),
    };
    let mut triage = Triage {
        db: &mut db,
        store: &store,
        memory: Some(&memory),
        repo: REPO,
    };
    let rejected = request(
        &finding,
        "cli:rejected",
        LearningOrigin::Cli,
        Outcome::Rejected,
        0,
    );
    let receipt = triage.apply(&rejected).await.unwrap();
    assert_eq!(receipt.status, TriageStatus::Committed);
    assert_eq!(receipt.revision, Some(1));
    assert_eq!(receipt.as_json()["outcome"], "rejected");
    let id = receipt.action_id.unwrap();
    assert_eq!(store.load().learnings[0].source.thread, format!("cli:{id}"));
    triage.db.connection().execute(
        "INSERT INTO tui_actions(id,request_id,session_id,repo,pr,fingerprint,run_id,finding_id,author,outcome,phase,expected_revision,before_json,request_json,created_at,updated_at) SELECT 'unrelated','cli:unrelated',session_id,repo,pr,'unrelated-target',run_id,finding_id,author,outcome,'prepared',0,before_json,json_set(request_json,'$.requestId','cli:unrelated','$.request.requestId','cli:unrelated'),created_at,updated_at FROM tui_actions WHERE id=?1", [&id]
    ).unwrap();
    triage
        .db
        .connection()
        .execute("UPDATE tui_actions SET apply_synced=0 WHERE id=?1", [&id])
        .unwrap();
    assert_eq!(
        triage.recover(Some("cli:rejected")).await.unwrap().status,
        TriageStatus::Committed
    );
    assert_eq!(
        triage
            .db
            .triage_request_phase("cli:unrelated")
            .unwrap()
            .as_deref(),
        Some("prepared")
    );
    assert!(memory.calls.lock().unwrap().is_empty());
    let replay = triage.apply(&rejected).await.unwrap();
    assert_eq!(replay.action_id.as_deref(), Some(id.as_str()));
    assert_eq!(store.load().learnings.len(), 1);
    let stale = triage
        .apply(&request(
            &finding,
            "other",
            LearningOrigin::Cli,
            Outcome::Accepted,
            0,
        ))
        .await
        .unwrap();
    assert_eq!(
        (stale.status, stale.revision),
        (TriageStatus::Conflict, Some(1))
    );
    assert_eq!(
        triage.undo_last("wrong-session").await.unwrap().status,
        TriageStatus::Failed
    );
    // Exact guidance already removed by an operator does not prevent undo.
    store.remove("L-0001").unwrap();
    let undo = triage.undo_last("session").await.unwrap();
    assert_eq!(
        (undo.status, undo.revision),
        (TriageStatus::Committed, Some(2))
    );
    assert!(undo.as_json()["outcome"].is_null());
    assert_eq!(triage.apply(&rejected).await.unwrap().revision, Some(2));
    assert!(store.load().learnings.is_empty());
    assert!(memory.calls.lock().unwrap().is_empty());
    let reopened = StateDb::open_read_only(context.repo.join("state.db")).unwrap();
    let stored = reopened
        .state()
        .read_local_finding(REPO, "run", "finding")
        .unwrap();
    assert_eq!((stored.outcome, stored.revision), (None, 2));
    let flags: (String, bool, bool, i64) = reopened
        .state()
        .connection()
        .query_row(
            "SELECT phase,apply_synced,undo_synced,retention_version FROM tui_actions WHERE id=?1",
            [&id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(flags, ("undone".into(), true, true, 2));
}

#[tokio::test]
async fn ops_learnings_triage_undo_refuses_edited_guidance() {
    let (_context, mut db, store, finding) = fixture();
    let mut triage = Triage {
        db: &mut db,
        store: &store,
        memory: None,
        repo: REPO,
    };
    let rejected = request(
        &finding,
        "rejected",
        LearningOrigin::Tui,
        Outcome::Rejected,
        0,
    );
    assert_eq!(
        triage.apply(&rejected).await.unwrap().status,
        TriageStatus::Committed
    );
    let row = store.load().learnings.pop().unwrap();
    use revu_engine::memory::learnings::{LearningEdit, learning_record_hash};
    assert!(
        store
            .update_if_unchanged(
                &row.id,
                &learning_record_hash(&row),
                LearningEdit {
                    statement: Some("Newer guidance".into()),
                    ..LearningEdit::default()
                }
            )
            .unwrap()
    );
    let bytes = std::fs::read(store.path()).unwrap();
    let undo = triage.undo_last("session").await.unwrap();
    assert_eq!(undo.status, TriageStatus::Conflict);
    assert_eq!(undo.error.as_deref(), Some("learning changed"));
    assert_eq!(std::fs::read(store.path()).unwrap(), bytes);
    assert_eq!(
        triage
            .db
            .read_local_finding(REPO, "run", "finding")
            .unwrap()
            .revision,
        1
    );
    assert_eq!(
        triage
            .db
            .triage_request_phase("rejected")
            .unwrap()
            .as_deref(),
        Some("committed")
    );
}

#[tokio::test]
async fn ops_learnings_triage_tui_retention_observes_apply_and_undo_ownership() {
    let (_context, mut db, store, finding) = fixture();
    let memory = Memory {
        store: store.clone(),
        calls: Mutex::default(),
        lose_on_apply: AtomicBool::new(false),
    };
    let mut triage = Triage {
        db: &mut db,
        store: &store,
        memory: Some(&memory),
        repo: REPO,
    };
    assert_eq!(
        triage
            .apply(&request(
                &finding,
                "accepted",
                LearningOrigin::Tui,
                Outcome::Accepted,
                0
            ))
            .await
            .unwrap()
            .status,
        TriageStatus::Committed
    );
    assert_eq!(
        triage.undo_last("session").await.unwrap().status,
        TriageStatus::Committed
    );
    assert_eq!(
        *memory.calls.lock().unwrap(),
        [(Outcome::Accepted, false), (Outcome::Open, true)]
    );
    memory.lose_on_apply.store(true, Ordering::SeqCst);
    let receipt = triage
        .apply(&request(
            &finding,
            "question",
            LearningOrigin::Tui,
            Outcome::Question,
            2,
        ))
        .await
        .unwrap();
    assert_eq!(receipt.status, TriageStatus::Committed);
    let synced: bool = triage
        .db
        .connection()
        .query_row(
            "SELECT apply_synced FROM tui_actions WHERE id=?1",
            [receipt.action_id.unwrap()],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!synced);
    triage.recover(None).await.unwrap();
    assert_eq!(memory.calls.lock().unwrap().len(), 3);
    assert_eq!(
        triage.undo_last("session").await.unwrap().status,
        TriageStatus::Conflict
    );
    assert_eq!(memory.calls.lock().unwrap().len(), 3);
}
