use std::{fs, os::unix::fs::symlink, thread};

use revu_core::{
    test_support::TestContext,
    types::{LearningKind, LearningScope, LearningSource},
};
use revu_engine::memory::{
    learning_promotion::preview_learning_promotion,
    learnings::{AddLearning, LearningEdit, LearningStore, learning_record_hash},
};

#[test]
fn ops_learnings_promotion_requires_consent_rechecks_source_and_holds_learning_lock() {
    let test = TestContext::new().unwrap();
    let repo = &test.repo;
    let store = LearningStore::new(&repo.join("learnings.yaml")).unwrap();
    let row = store
        .add(AddLearning {
            kind: LearningKind::Rule,
            scope: LearningScope::File,
            pattern: "src/a.rs".into(),
            rule_id: None,
            aliases: None,
            statement: "Keep the guard".into(),
            source: LearningSource {
                pr: 1,
                thread: "t".into(),
                author: "a".into(),
                origin: None,
            },
        })
        .unwrap();
    let learned = fs::read(store.path()).unwrap();
    let source = repo.join(".coderabbit.yaml");
    let target = repo.join(".revu.yaml");
    let original = "reviews:\n  path_instructions: []\n";
    fs::write(&source, original).unwrap();
    let preview = preview_learning_promotion(repo, &row).unwrap();
    assert_eq!(
        preview.diff(),
        format!(
            "--- {0}\n+++ {0}\n-\n+reviews:\n+  path_instructions: [ {{ path: src/a.rs, instructions: Keep the guard }} ]\n+",
            target
                .canonicalize()
                .unwrap_or_else(|_| repo.canonicalize().unwrap().join(".revu.yaml"))
                .display()
        )
    );
    assert_eq!(
        preview.publish(&store, false).unwrap_err().to_string(),
        "promotion not confirmed"
    );
    assert!(!target.exists());
    assert_eq!(fs::read(store.path()).unwrap(), learned);
    let preview = preview_learning_promotion(repo, &row).unwrap();
    fs::write(&source, "reviews: {}\n").unwrap();
    assert!(
        preview
            .publish(&store, true)
            .unwrap_err()
            .to_string()
            .contains("preview again")
    );
    assert!(!target.exists());
    fs::write(&source, original).unwrap();
    let preview = preview_learning_promotion(repo, &row).unwrap();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    thread::scope(|scope| {
        store
            .with_lock(|_| {
                let store = &store;
                scope.spawn(move || {
                    started_tx.send(()).unwrap();
                    done_tx.send(preview.publish(store, true)).unwrap();
                });
                started_rx.recv().unwrap();
                assert!(
                    done_rx
                        .recv_timeout(std::time::Duration::from_millis(30))
                        .is_err()
                );
                assert!(!target.exists());
                Ok(())
            })
            .unwrap();
        done_rx.recv().unwrap().unwrap();
    });
    assert!(
        fs::read_to_string(&target)
            .unwrap()
            .contains("instructions: Keep the guard")
    );
    assert_eq!(fs::read(&source).unwrap(), original.as_bytes());
    assert_eq!(fs::read(store.path()).unwrap(), learned);
    let preview = preview_learning_promotion(repo, &row).unwrap();
    assert!(
        store
            .update_if_unchanged(
                &row.id,
                &learning_record_hash(&row),
                LearningEdit {
                    statement: Some("New guidance".into()),
                    ..Default::default()
                }
            )
            .unwrap()
    );
    let changed = fs::read(store.path()).unwrap();
    assert_eq!(
        preview.publish(&store, true).unwrap_err().to_string(),
        "learning changed; refresh and retry"
    );
    assert_eq!(fs::read(store.path()).unwrap(), changed);
    fs::remove_file(&target).unwrap();
    fs::write(repo.join(".revu.yml"), "reviews: {}\n").unwrap();
    assert!(
        preview_learning_promotion(repo, &row)
            .err()
            .unwrap()
            .to_string()
            .contains("blocks promotion")
    );
    fs::remove_file(repo.join(".revu.yml")).unwrap();
    symlink(&source, &target).unwrap();
    assert!(preview_learning_promotion(repo, &row).is_err());
    assert_eq!(fs::read(&source).unwrap(), original.as_bytes());
}
