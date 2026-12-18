use revu_core::{
    provenance::ProvenanceError,
    types::{ReviewerInstanceStats, Verdict},
};
use revu_engine::{
    stages::gate::GateTreatment,
    state::db::{
        StateDb,
        stages::{
            GateVerdictMemoEntry, GateVerdictMemoKey, StageStateError, VerdictMemoAccounting,
            VerdictMemoEntry, VerdictMemoKey,
        },
        transactions::{RunMetrics, StartRun},
    },
};
use serde_json::json;

const WHEN: &str = "2026-01-01T00:00:00.000Z";

fn gate() -> GateVerdictMemoEntry {
    GateVerdictMemoEntry {
        key: GateVerdictMemoKey {
            repo: "fixture/revu".into(),
            path: "src/example.ts".into(),
            blob_id: "a".repeat(40),
            model: "fixture/model".into(),
            prompt_hash: "b".repeat(64),
            diff_hash: "c".repeat(64),
        },
        treatment: GateTreatment::Light,
        reason: "fixture gate evidence".into(),
        decided_at: WHEN.into(),
    }
}

fn verdict() -> VerdictMemoEntry {
    VerdictMemoEntry {
        key: VerdictMemoKey {
            repo: "fixture/revu".into(),
            fingerprint: "a".repeat(40),
            head_line_text_hash: "b".repeat(40),
            model: "fixture/model".into(),
        },
        verdict: Verdict::Real,
        reason: "fixture verifier evidence".into(),
        verified_at: WHEN.into(),
        candidate_digest: Some("candidate".into()),
        group_id: Some("group".into()),
        documentation_policy_digest: Some("policy".into()),
        inventory_prompt_digest: Some("inventory".into()),
        verifier_prompt_digest: Some("verifier".into()),
        final_receipt_digest: Some("receipt".into()),
    }
}

fn database() -> (tempfile::TempDir, StateDb) {
    let root = tempfile::tempdir().unwrap();
    let db = StateDb::open(root.path().join("state.db")).unwrap();
    (root, db)
}

#[test]
fn stages_gate_verify_memo_keys_and_upserts_and_accounting() {
    let (_root, db) = database();
    let mut gate = gate();
    assert!(db.lookup_gate_verdict(&gate.key).unwrap().is_none());
    db.upsert_gate_verdict(&gate).unwrap();
    let k = &gate.key;
    for changed in [
        GateVerdictMemoKey {
            repo: "fixture/other".into(),
            ..k.clone()
        },
        GateVerdictMemoKey {
            path: "src/other.ts".into(),
            ..k.clone()
        },
        GateVerdictMemoKey {
            blob_id: "d".repeat(40),
            ..k.clone()
        },
        GateVerdictMemoKey {
            model: "fixture/other".into(),
            ..k.clone()
        },
        GateVerdictMemoKey {
            prompt_hash: "d".repeat(64),
            ..k.clone()
        },
        GateVerdictMemoKey {
            diff_hash: "d".repeat(64),
            ..k.clone()
        },
    ] {
        assert!(db.lookup_gate_verdict(&changed).unwrap().is_none());
    }
    let alias = GateVerdictMemoKey {
        repo: "Fixture/Revu".into(),
        path: ".\\src\\example.ts".into(),
        blob_id: "A".repeat(40),
        ..k.clone()
    };
    assert_eq!(db.lookup_gate_verdict(&alias).unwrap(), Some(gate.clone()));
    gate.treatment = GateTreatment::Full;
    db.upsert_gate_verdict(&gate).unwrap();
    assert_eq!(
        db.lookup_gate_verdict(&gate.key).unwrap(),
        Some(gate.clone())
    );

    let mut entry = verdict();
    assert_eq!(
        db.verdict_accounting("fixture/revu").unwrap(),
        VerdictMemoAccounting::default()
    );
    db.upsert_verdict(&entry).unwrap();
    assert_eq!(db.lookup_verdict(&entry.key).unwrap(), Some(entry.clone()));
    let k = &entry.key;
    for changed in [
        VerdictMemoKey {
            repo: "fixture/other".into(),
            ..k.clone()
        },
        VerdictMemoKey {
            fingerprint: "c".repeat(40),
            ..k.clone()
        },
        VerdictMemoKey {
            head_line_text_hash: "c".repeat(40),
            ..k.clone()
        },
        VerdictMemoKey {
            model: "fixture/other".into(),
            ..k.clone()
        },
    ] {
        assert!(db.lookup_verdict(&changed).unwrap().is_none());
    }
    entry.verdict = Verdict::False;
    entry.group_id = None;
    db.upsert_verdict(&entry).unwrap();
    assert_eq!(db.lookup_verdict(&entry.key).unwrap(), Some(entry.clone()));
    for (fingerprint, verdict) in [("c", Verdict::Real), ("d", Verdict::Unsure)] {
        entry.key.fingerprint = fingerprint.repeat(40);
        entry.verdict = verdict;
        db.upsert_verdict(&entry).unwrap();
    }
    entry.verdict = Verdict::NA;
    assert!(db.upsert_verdict(&entry).is_err());
    assert_eq!(
        db.verdict_accounting("Fixture/Revu").unwrap(),
        VerdictMemoAccounting {
            count: 3,
            real: 1,
            false_count: 1,
            unsure: 1
        }
    );
}

#[test]
fn stages_gate_verify_legacy_gate_rows_keep_empty_diff_sentinel() {
    let (root, db) = database();
    let entry = gate();
    db.upsert_gate_verdict(&entry).unwrap();
    db.upsert_verdict(&verdict()).unwrap();
    db.connection().execute_batch(
        "ALTER TABLE gate_verdicts RENAME TO fixture_current;
         CREATE TABLE gate_verdicts (repo TEXT NOT NULL, path TEXT NOT NULL, blob_id TEXT NOT NULL,
           model TEXT NOT NULL, prompt_hash TEXT NOT NULL, treatment TEXT NOT NULL, reason TEXT NOT NULL,
           decided_at TEXT NOT NULL, PRIMARY KEY(repo,path,blob_id,model,prompt_hash));
         INSERT INTO gate_verdicts SELECT repo,path,blob_id,model,prompt_hash,treatment,reason,decided_at FROM fixture_current;
         DROP TABLE fixture_current;").unwrap();
    drop(db);
    let db = StateDb::open(root.path().join("state.db")).unwrap();
    assert!(db.lookup_gate_verdict(&entry.key).unwrap().is_none());
    let legacy: (String, String) = db
        .connection()
        .query_row("SELECT diff_hash, reason FROM gate_verdicts", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    assert_eq!(legacy, (String::new(), entry.reason.clone()));
    let temporary: i64 = db
        .connection()
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name = 'gate_verdicts_legacy'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(temporary, 0);
    assert_eq!(db.lookup_verdict(&verdict().key).unwrap(), Some(verdict()));
    db.upsert_gate_verdict(&entry).unwrap();
    assert_eq!(db.lookup_gate_verdict(&entry.key).unwrap(), Some(entry));
}

fn seed(db: &mut StateDb) -> Vec<ReviewerInstanceStats> {
    db.upsert_gate_verdict(&gate()).unwrap();
    db.upsert_verdict(&verdict()).unwrap();
    let instances = serde_json::from_value::<Vec<ReviewerInstanceStats>>(json!([
        {"reviewer":"correctness","chunk":0,"sample":0,"tokens_est":0},
        {"reviewer":"guidelines","chunk":1,"sample":1,"task_id":"fixture-task","model":"fixture/model","variant":"low","tokens_est":0,
            "provenance":{"location":{"file":"src/example.ts","ranges":[{"start":1,"end":2}],"owned_added":[]}}}
    ])).unwrap();
    db.start_run(StartRun {
        id: "fixture-run",
        repo: "fixture/revu",
        pr: None,
        mode: "branch",
        started_at: Some(WHEN),
        pid: None,
        metrics: RunMetrics {
            instance_stats_json: Some(serde_json::to_string(&instances).unwrap()),
            ..RunMetrics::default()
        },
    })
    .unwrap();
    db.replace_reviewer_instances("fixture-run", &instances)
        .unwrap();
    instances
}

#[test]
fn stages_pack_review_provenance_is_nullable_and_replacement_is_atomic() {
    let (_root, mut db) = database();
    let mut instances = seed(&mut db);
    let read = |db: &StateDb| -> Vec<(String, Option<String>, Option<String>)> {
        db.connection()
            .prepare(
                "SELECT reviewer, variant, provenance_json FROM reviewer_instances ORDER BY chunk",
            )
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    let saved = read(&db);
    assert_eq!(
        saved,
        vec![
            ("correctness".into(), None, None),
            (
                "guidelines".into(),
                Some("low".into()),
                Some(serde_json::to_string(instances[1].provenance.as_ref().unwrap()).unwrap())
            )
        ]
    );
    instances[0].chunk = 2;
    instances[1]
        .provenance
        .as_mut()
        .unwrap()
        .location
        .as_mut()
        .unwrap()
        .file = "../outside".into();
    assert!(matches!(
        db.replace_reviewer_instances("fixture-run", &instances),
        Err(StageStateError::Provenance(ProvenanceError::Location))
    ));
    assert_eq!(read(&db), saved);
    // All individual fields are valid, but JSON escaping pushes the aggregate over 64 KiB.
    let tool = json!({"name":"read_file","status":"completed","input_bytes":1024,
        "input_sha256":"a".repeat(64),"input":{"path":"\"".repeat(1024)}});
    let attempt = |ordinal, purpose| {
        json!({"ordinal":ordinal,"purpose":purpose,
        "outcome":"success","usage_complete":false,"tool_evidence":vec![tool.clone();20]})
    };
    instances[1].provenance = Some(
        serde_json::from_value(json!({
            "attempts": [attempt(1, "initial"), attempt(2, "format_repair")]
        }))
        .unwrap(),
    );
    assert!(matches!(
        db.replace_reviewer_instances("fixture-run", &instances),
        Err(StageStateError::Provenance(ProvenanceError::Size))
    ));
    assert_eq!(read(&db), saved);
}

// Opt-in fixture generation only. Ordinary acceptance never touches caller paths.
#[test]
#[ignore = "explicit cross-runtime fixture setup; see parity/stages/README.md"]
fn stages_reverse_write_fixture() {
    let root =
        std::env::var_os("REVU_STAGES_FIXTURE_DIR").expect("set the dedicated fixture directory");
    let root = std::path::Path::new(&root);
    assert!(
        root.is_absolute() && root.is_dir(),
        "expected an absolute fixture directory"
    );
    let path = root.join("rust-stages-fixture.sqlite");
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&path)
        .unwrap();
    let mut db = StateDb::open(&path).unwrap();
    seed(&mut db);
    // Export a standalone fixture without WAL sidecars for the independent reader.
    db.connection()
        .pragma_update(None, "journal_mode", "DELETE")
        .unwrap();
}
