use std::{fs, io, os::unix::fs::symlink, sync::Barrier, time::Duration};

use revu_core::{
    test_support::TestContext,
    types::{LearningKind, LearningScope, LearningSource},
};
use revu_engine::{
    memory::learnings::{
        AddLearning, LearningEdit, LearningStore, learning_record_hash, lock_path,
    },
    rules::repo_write::{ConfigRevision, RepoWritePreview},
    state::{StateDb, db::snapshot::SnapshotError},
};

#[test]
fn admin_files_refuses_stale_or_symlinked_config_and_never_writes_fallback() {
    let tmp = TestContext::new().unwrap();
    let target = tmp.repo.join(".revu.yaml");
    let fallback = tmp.repo.join(".coderabbit.yaml");
    let init = RepoWritePreview::init(&tmp.repo).unwrap();
    assert!(!init.publish(false).unwrap());
    assert_eq!(fs::read_dir(&tmp.repo).unwrap().count(), 0);
    let init = RepoWritePreview::init(&tmp.repo).unwrap();
    fs::write(&fallback, "reviews: {}\n").unwrap();
    assert!(
        init.publish(true)
            .unwrap_err()
            .to_string()
            .contains("run revu rules migrate")
    );
    assert!(!target.exists());
    let preview = || {
        RepoWritePreview::new(
            &tmp.repo,
            ".revu.yaml",
            ConfigRevision::read(target.clone()).unwrap(),
            vec![ConfigRevision::read(fallback.clone()).unwrap()],
            "revu: {}\n".into(),
        )
        .unwrap()
    };
    let stale = preview();
    fs::write(&fallback, "reviews: {auto_review: {enabled: false}}\n").unwrap();
    assert!(stale.publish(true).is_err());
    assert!(!target.exists());
    let stale = preview();
    symlink(&fallback, &target).unwrap();
    assert!(stale.publish(true).is_err());
    assert!(fs::symlink_metadata(&target).unwrap().is_symlink());
    fs::remove_file(&target).unwrap();
    let old = fs::read(&fallback).unwrap();
    assert!(preview().publish(true).unwrap());
    assert_eq!(fs::read_to_string(&target).unwrap(), "revu: {}\n");
    assert_eq!(fs::read(&fallback).unwrap(), old);
}

#[test]
fn ops_learnings_alias_only_edit_invalidates_stale_edits_and_removal() {
    let tmp = TestContext::new().unwrap();
    let path = tmp.repo.join("learnings.yaml");
    let store = LearningStore::new(&path).unwrap();
    let row = store
        .add_at(
            AddLearning {
                kind: LearningKind::Preference,
                scope: LearningScope::File,
                pattern: "src/a.rs".into(),
                rule_id: Some("rule-original".into()),
                aliases: Some(vec!["rule-stale".into()]),
                statement: "Respect this guard".into(),
                source: LearningSource {
                    thread: "fixture".into(),
                    author: "operator".into(),
                    pr: 1,
                    origin: None,
                },
            },
            "2000-01-01T00:00:00.000Z",
        )
        .unwrap();
    let hash = learning_record_hash(&row);
    let barrier = Barrier::new(2);
    let results = std::thread::scope(|scope| {
        let run = |alias: &'static str| {
            let id = &row.id;
            let hash = &hash;
            let store = &store;
            let barrier = &barrier;
            scope.spawn(move || {
                barrier.wait();
                store
                    .update_if_unchanged(
                        id,
                        hash,
                        LearningEdit {
                            aliases: Some(Some(vec![alias.into()])),
                            ..Default::default()
                        },
                    )
                    .unwrap()
            })
        };
        let a = run("rule-updated-a");
        let b = run("rule-updated-b");
        [a.join().unwrap(), b.join().unwrap()]
    });
    assert_eq!(results.into_iter().filter(|value| *value).count(), 1);
    let (_, rows) = store.read_strict_snapshot().unwrap();
    assert_ne!(learning_record_hash(&rows[0]), hash);
    let alias = &rows[0].aliases.as_ref().unwrap()[0];
    assert_eq!(store.match_many(&["src/a.rs".into()], Some(alias)).len(), 1);
    assert!(
        store
            .match_many(&["src/a.rs".into()], Some("rule-stale"))
            .is_empty()
    );
    let newer = fs::read(&path).unwrap();
    assert!(
        !store
            .remove_if_unchanged(&row.id, "fixture", &hash)
            .unwrap()
    );
    assert_eq!(fs::read(&path).unwrap(), newer);

    let target = tmp.repo.join(".revu.yaml");
    let preview = || {
        RepoWritePreview::new(
            &tmp.repo,
            ".revu.yaml",
            ConfigRevision::read(target.clone()).unwrap(),
            vec![],
            "revu: {}\n".into(),
        )
        .unwrap()
    };
    let config_lock = lock_path(&target);
    assert!(
        preview()
            .publish_promotion(&store, &row.id, &hash, false)
            .is_err()
    );
    assert!(!config_lock.exists());
    assert!(
        preview()
            .publish_promotion(&store, &row.id, &hash, true)
            .is_err()
    );
    assert!(!target.exists());
    preview()
        .publish_promotion(&store, &row.id, &learning_record_hash(&rows[0]), true)
        .unwrap();
    assert_eq!(fs::read_to_string(target).unwrap(), "revu: {}\n");

    let (before, _) = store.read_strict_snapshot().unwrap();
    let after = before
        .as_ref()
        .unwrap()
        .replace("Respect this guard", "Prefer this guard");
    let count = fs::read_dir(&tmp.repo).unwrap().count();
    let result = store.with_lock(|lock| {
        store.replace_text_if_unchanged_locked(lock, before.as_deref(), &after, || {
            Err(io::Error::other("injected before publication"))
        })
    });
    assert!(result.unwrap_err().to_string().contains("injected"));
    assert_eq!(fs::read(&path).unwrap(), newer);
    assert_eq!(fs::read_dir(&tmp.repo).unwrap().count(), count);
    store.with_lock(|_| Ok(())).unwrap();
}

#[test]
fn ops_learnings_existing_lock_retries_transient_contention() {
    let tmp = TestContext::new().unwrap();
    let path = tmp.repo.join("learnings.yaml");
    let store = LearningStore::new(&path).unwrap();
    let mut db = rusqlite::Connection::open(lock_path(&path)).unwrap();
    let lock = db
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .unwrap();
    std::thread::scope(|scope| {
        let (started, ready) = std::sync::mpsc::channel();
        let retry = scope.spawn(move || {
            started.send(()).unwrap();
            store.with_lock(|_| Ok(17)).unwrap()
        });
        ready.recv().unwrap();
        std::thread::sleep(Duration::from_millis(30));
        lock.rollback().unwrap();
        assert_eq!(retry.join().unwrap(), 17);
    });
}

#[test]
fn ops_learnings_evidence_reader_refuses_missing_state_without_creating_it() {
    let tmp = TestContext::new().unwrap();
    let before = fs::read_dir(tmp.root()).unwrap().count();
    assert!(
        matches!(StateDb::open_read_only(&tmp.state), Err(SnapshotError::Io(error)) if error.kind() == io::ErrorKind::NotFound)
    );
    assert_eq!(fs::read_dir(tmp.root()).unwrap().count(), before);
    assert!(!tmp.state.exists());
}
