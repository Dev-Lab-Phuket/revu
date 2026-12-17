use super::*;
use revu_core::{
    test_support::TestContext,
    types::{LearningKind, LearningOrigin, LearningSource},
};
use revu_engine::{
    memory::{
        learning_context::LearningMode,
        learnings::{AddLearning, LearningStore},
    },
    output::protocol::OutputEvent,
    state::db::transactions::StartRun,
};
use serde_json::json;

fn learning(label: &str) -> AddLearning {
    AddLearning {
        kind: LearningKind::Rule,
        scope: LearningScope::File,
        pattern: "src/a.rs".into(),
        rule_id: None,
        aliases: None,
        statement: label.into(),
        source: LearningSource {
            pr: 1,
            thread: label.into(),
            author: "local".into(),
            origin: None,
        },
    }
}
fn context(root: &Path, key: &str) -> LearningContext {
    LearningContext {
        store: LearningStore::new(&root.join(format!("{key}.yaml"))).unwrap(),
        repo_key: key.into(),
        invoked_path: root.into(),
        repo_path: root.into(),
        policy_path: root.into(),
        git_root: Some(root.into()),
        learning_mode: LearningMode::User,
        promotion_root: root.into(),
    }
}

#[tokio::test]
async fn tui_actions_learning_preview_cancel_conflict_and_authoritative_edit() {
    let temp = TestContext::new().unwrap();
    let primary = context(&temp.repo, "primary");
    let alias = context(&temp.repo, "alias");
    let unrelated = primary
        .store
        .add(AddLearning {
            pattern: "src/other.rs".into(),
            ..learning("Keep another rule")
        })
        .unwrap();
    let selected = alias
        .store
        .add(learning("Preserve the fixture invariant"))
        .unwrap();
    let aliases = [&alias];
    let mut actions = Learnings::new(&primary, Some("historic"), &aliases);
    assert_eq!(actions.list().learnings.len(), 2);
    assert!(
        matches!(actions.promote(&selected),Receipt::Failed(error) if error == "preview promotion first")
    );
    let rules = temp.repo.join(".revu.yaml");
    assert!(
        actions
            .preview(&selected)
            .unwrap()
            .0
            .contains(&selected.statement)
    );
    assert!(!rules.exists());
    actions.cancel_preview();
    assert!(!rules.exists());
    actions.preview(&selected).unwrap();
    std::fs::write(&rules, "# external edit\n").unwrap();
    assert!(matches!(actions.promote(&selected), Receipt::Conflict(_)));
    assert_eq!(
        std::fs::read_to_string(&rules).unwrap(),
        "# external edit\n"
    );
    actions.preview(&selected).unwrap();
    assert_eq!(
        actions.promote(&selected).refresh(),
        Some(&Refresh::Learnings("primary".into()))
    );
    assert!(
        std::fs::read_to_string(&rules)
            .unwrap()
            .contains(&selected.statement)
    );

    let edit = LearningEdit {
        scope: Some(LearningScope::Repo),
        pattern: Some("ignored".into()),
        statement: Some("Updated actual rule".into()),
        ..Default::default()
    };
    assert!(matches!(
        actions.edit(&selected, edit),
        Receipt::Committed { .. }
    ));
    let current = alias.store.load().learnings.pop().unwrap();
    assert_eq!(current.scope, LearningScope::Repo);
    assert_eq!(&current.pattern, "**");
    assert_eq!(current.statement, "Updated actual rule");
    assert_eq!(primary.store.load().learnings[0].id, unrelated.id);
    assert!(matches!(
        actions.remove(&selected, true),
        Receipt::Conflict(_)
    ));
    assert!(matches!(
        actions.remove(&current, false),
        Receipt::Aborted(_)
    ));
    assert_eq!(alias.store.load().learnings.len(), 1);
    assert!(matches!(
        actions.remove(&current, true),
        Receipt::Committed { .. }
    ));
    assert!(alias.store.load().learnings.is_empty());
}

#[tokio::test]
async fn tui_actions_triage_conflict_requires_reload_and_undo_refreshes_receipt_target() {
    let context = TestContext::new().unwrap();
    let mut db = StateDb::open(&context.state).unwrap();
    let store = LearningStore::new(&context.repo.join("learnings.yaml")).unwrap();
    let stamp = "2026-09-06T00:00:00.000Z";
    let repo = "owner/repo";
    db.start_run(StartRun {
        id: "fixture",
        repo,
        pr: None,
        mode: "branch",
        started_at: Some(stamp),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    let one = json!({"id":"one","source":"correctness","kind":"bug","severity":"high","file":"a.rs","line":2,"title":"Title","body":"Body","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});
    let mut two = one.clone();
    two["id"] = json!("two");
    two["fingerprint"] = json!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    for event in [
        json!({"type":"run.started","mode":"branch","repo":repo,"profile":"standard","reason":"fixture","plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}}),
        json!({"type":"finding.added","finding":one}),
        json!({"type":"finding.added","finding":two}),
    ] {
        db.append_output_event(&OutputEvent::new(stamp, "fixture", &event).unwrap())
            .unwrap();
    }
    let first = FindingRef {
        run_id: "fixture".into(),
        finding_id: "one".into(),
    };
    let second = FindingRef {
        run_id: "fixture".into(),
        finding_id: "two".into(),
    };
    let mut callbacks = TriageCallbacks::default();
    let callback = callbacks.for_run("fixture");
    assert!(std::sync::Arc::ptr_eq(
        &callback,
        &callbacks.for_run("fixture")
    ));
    assert!(!std::sync::Arc::ptr_eq(
        &callback,
        &callbacks.for_run("other")
    ));
    let mut callback = callback.lock().await;
    let row = callback.load(&db, repo, &first).unwrap();
    let request = TriageRequest {
        request_id: "request-one".into(),
        session_id: "session".into(),
        run_id: first.run_id.clone(),
        finding_id: first.finding_id.clone(),
        expected_revision: row.revision,
        author: "local".into(),
        finding: one,
        outcome: Outcome::Accepted,
        reason: None,
        evidence: None,
        origin: Some(LearningOrigin::Tui),
        retention: None,
        learning: None,
    };
    let mut service = Triage {
        db: &mut db,
        store: &store,
        memory: None,
        repo,
    };
    assert_eq!(
        callback.apply(&mut service, &request).await.refresh(),
        Some(&Refresh::Finding(first.clone()))
    );
    let stale = TriageRequest {
        request_id: "request-stale".into(),
        outcome: Outcome::Question,
        ..request
    };
    assert!(matches!(
        callback.apply(&mut service, &stale).await,
        Receipt::Conflict(_)
    ));
    assert_eq!(callback.cached_revision(&first), None);
    assert_eq!(
        callback.load(service.db, repo, &first).unwrap().outcome,
        Some(Outcome::Accepted)
    );
    assert_eq!(
        callback.load(service.db, repo, &second).unwrap().outcome,
        None
    );
    assert_eq!(
        callback.undo(&mut service, "session").await.refresh(),
        Some(&Refresh::Finding(first.clone()))
    );
    assert_eq!(
        callback.load(service.db, repo, &first).unwrap().outcome,
        None
    );
    assert_eq!(
        callback.load(service.db, repo, &second).unwrap().outcome,
        None
    );
}
