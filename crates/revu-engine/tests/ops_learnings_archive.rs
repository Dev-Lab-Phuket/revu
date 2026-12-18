use std::{fs, os::unix::fs::symlink, path::Path};

use revu_core::test_support::TestContext;
use revu_engine::{
    feedback::missed_finding_records::MissArchive,
    memory::{
        learning_proposal::{
            MissArchiveEntry, MissProposal, build_miss_proposal, parse_miss_archive_entry,
        },
        learnings::{LearningError, LearningStore},
    },
};
use serde_json::{Value, json};

const RECORD: &str = include_str!("../../../parity/ops/ops_learnings/record-only.json");
const STAMP: &str = "2000-01-01T00:00:00.000Z";

fn proposal(candidate: bool, reason: &str) -> MissProposal {
    let record: Value = serde_json::from_str(RECORD).unwrap();
    let mut value = record["proposal"].clone();
    value.as_object_mut().unwrap().shift_remove("digest");
    value["reason"] = json!(reason);
    if candidate {
        value["candidate"] = json!({"kind":"rule", "scope":"file", "pattern":"src/a.ts", "statement":"Keep the guard"});
    }
    build_miss_proposal(value).unwrap()
}

#[test]
fn ops_learnings_archive_record_only_reference_and_committed_replay() {
    let fixture = TestContext::new().unwrap();
    let dir = &fixture.repo;
    let archive = MissArchive::new(&dir.join("state.db"), "/fixture/work", "owner/repo").unwrap();
    let store = LearningStore::new(&dir.join("learnings.yaml")).unwrap();
    assert!(archive.list().unwrap().records.is_empty());
    assert!(!dir.join("missed-findings").exists());
    let proposal = proposal(false, "Existing guard");
    assert_eq!(proposal.record(None, STAMP).unwrap(), RECORD);
    assert!(matches!(
        parse_miss_archive_entry(serde_json::from_str(RECORD).unwrap()).unwrap(),
        MissArchiveEntry::Record {
            learning_id: None,
            ..
        }
    ));
    assert!(
        archive
            .apply(&store, &proposal, "wrong", |_, _| panic!(
                "must not revalidate"
            ))
            .is_err()
    );
    assert!(!dir.join("missed-findings").exists());
    let committed = archive
        .apply(&store, &proposal, proposal.digest(), |_, _| Ok(()))
        .unwrap();
    assert!(!committed.replay);
    assert_eq!(committed.learning_id, None);
    assert!(!store.path().exists());
    let record: Value = serde_json::from_slice(&fs::read(&committed.record).unwrap()).unwrap();
    assert_eq!(record["proposal"], *proposal.as_json());
    assert!(record["learning_id"].is_null());
    assert_eq!(
        committed.record,
        dir.canonicalize()
            .unwrap()
            .join("missed-findings/owner~repo")
            .join(format!("{}.json", proposal.digest()))
    );
    let replay = archive
        .apply(&store, &proposal, proposal.digest(), |_, _| {
            panic!("committed replay cannot need live state")
        })
        .unwrap();
    assert!(replay.replay);
    assert_eq!(replay.record, committed.record);
    let listed = archive.list().unwrap();
    assert_eq!(listed.records.len(), 1);
    assert!(listed.pending.is_empty());
    let other = MissArchive::new(&dir.join("state.db"), "/fixture/other", "owner/other").unwrap();
    assert!(other.list().unwrap().records.is_empty());
}

#[test]
fn ops_learnings_archive_serializes_the_final_slot_across_distinct_stores() {
    let fixture = TestContext::new().unwrap();
    let dir = &fixture.repo;
    let archive = MissArchive::new(&dir.join("state.db"), "/fixture/work", "owner/repo").unwrap();
    let record_dir = dir.join("missed-findings/owner~repo");
    fs::create_dir_all(&record_dir).unwrap();
    for n in 0..999 {
        let existing = proposal(false, &format!("Stored report {n}"));
        fs::write(
            record_dir.join(format!("{}.json", existing.digest())),
            existing.record(None, STAMP).unwrap(),
        )
        .unwrap();
    }
    let stores = [
        LearningStore::new(&dir.join("first.yaml")).unwrap(),
        LearningStore::new(&dir.join("second.yaml")).unwrap(),
    ];
    let candidates = [
        proposal(true, "First contender"),
        proposal(true, "Second contender"),
    ];
    let barrier = std::sync::Barrier::new(2);
    let outcomes = std::thread::scope(|threads| {
        let join: Vec<_> = stores
            .iter()
            .zip(&candidates)
            .map(|(store, candidate)| {
                threads.spawn(|| {
                    barrier.wait();
                    archive.apply(store, candidate, candidate.digest(), |_, _| Ok(()))
                })
            })
            .collect();
        join.into_iter()
            .map(|thread| thread.join().unwrap())
            .collect::<Vec<_>>()
    });
    assert_eq!(
        outcomes.iter().filter(|result| result.is_ok()).count(),
        1,
        "{outcomes:?}"
    );
    for ((result, store), candidate) in outcomes.iter().zip(&stores).zip(&candidates) {
        let Err(error) = result else { continue };
        assert!(!store.path().exists());
        let capacity = if matches!(error, LearningError::Sqlite(err) if matches!(err.sqlite_error_code(), Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)))
        {
            // The shared 500 ms lock wait can expire while the winner validates
            // all 999 records. Retrying after both threads exit must hit capacity.
            archive
                .apply(store, candidate, candidate.digest(), |_, _| {
                    panic!("a full archive must not revalidate evidence")
                })
                .unwrap_err()
                .to_string()
        } else {
            error.to_string()
        };
        assert!(capacity.contains("capacity"), "{capacity}");
    }
    assert_eq!(archive.list().unwrap().records.len(), 1000);
    for ((result, store), candidate) in outcomes.iter().zip(&stores).zip(&candidates) {
        if result.is_ok() {
            assert_eq!(store.load().learnings.len(), 1);
            assert!(
                archive
                    .apply(store, candidate, candidate.digest(), |_, _| panic!(
                        "committed replay cannot need evidence"
                    ))
                    .unwrap()
                    .replay
            );
        } else {
            assert!(!store.path().exists());
        }
    }
}

#[test]
fn ops_learnings_archive_rejects_unsafe_entries_and_binding_mismatch() {
    let fixture = TestContext::new().unwrap();
    let dir = &fixture.repo;
    let archive = MissArchive::new(&dir.join("state.db"), "/fixture/work", "owner/repo").unwrap();
    let records = dir.join("missed-findings/owner~repo");
    fs::create_dir_all(&records).unwrap();
    let unexpected = records.join("surprise.txt");
    fs::write(&unexpected, "no").unwrap();
    assert!(
        archive
            .list()
            .unwrap_err()
            .to_string()
            .contains("unexpected or unsafe")
    );
    fs::remove_file(unexpected).unwrap();
    let entry = records.join(format!("{}.json", "0".repeat(64)));
    fs::write(&entry, RECORD).unwrap();
    assert!(
        archive
            .list()
            .unwrap_err()
            .to_string()
            .contains("binding mismatch")
    );
    fs::remove_file(&entry).unwrap();
    symlink(Path::new("missing"), &entry).unwrap();
    assert!(
        archive
            .list()
            .unwrap_err()
            .to_string()
            .contains("unexpected or unsafe")
    );
}
