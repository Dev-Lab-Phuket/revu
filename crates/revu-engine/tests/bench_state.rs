mod bench_support;

use bench_support::{golden, run, snapshot};
use revu_engine::{
    bench::snapshot::Scope,
    state::{
        SCHEMA_VERSION, StateDb,
        db::{
            benchmark::{BenchmarkMetrics, select_snapshot},
            transactions::RunStatus,
        },
    },
};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

#[test]
fn bench_offline_typescript_selected_rows_and_corruption() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("state.db");
    fs::copy(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/bench/bench.db"),
        &path,
    )
    .unwrap();
    let mut db = StateDb::open(&path).unwrap();
    assert_eq!(SCHEMA_VERSION, 32);
    let g = golden();
    let selected = select_snapshot(&db, &g, None).unwrap().unwrap();
    assert_eq!(selected.snapshot.run_id, "matching");
    assert_eq!(
        selected.digest,
        "80b1293cbbac6205d5e7829dbd9f190cbbd85c36e37b03de349624a510e1332d"
    );
    for (id, reason) in [
        ("unknown", "run snapshot not found"),
        ("partial", "partial run"),
        ("stale", "run snapshot is incompatible"),
        ("incomplete", "run snapshot is incompatible"),
        ("bounded", "run snapshot is incompatible"),
    ] {
        assert_eq!(
            select_snapshot(&db, &g, Some(id)).unwrap().unwrap_err(),
            reason
        );
    }
    for id in ["new-stale-base", "new-incremental", "new-missing"] {
        run(&mut db, id, &g.repo, RunStatus::Completed);
        let mut evidence = snapshot(id, &g);
        evidence.captured_at = "2029-01-01T00:00:00.000Z".into();
        match id {
            "new-stale-base" => evidence.target_base_sha = Some("f".repeat(40)),
            "new-incremental" => evidence.scope = Scope::Incremental,
            _ => continue,
        }
        db.record_benchmark_snapshot(&evidence, None).unwrap();
    }
    for id in ["new-stale-base", "new-incremental", "new-missing"] {
        assert_eq!(
            select_snapshot(&db, &g, Some(id)).unwrap().unwrap_err(),
            "run snapshot is incompatible"
        );
    }
    assert_eq!(
        select_snapshot(&db, &g, None)
            .unwrap()
            .unwrap()
            .snapshot
            .run_id,
        "matching"
    );
    let original: String = db
        .connection()
        .query_row(
            "SELECT payload_json FROM benchmark_snapshots WHERE run_id='matching'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    db.connection()
        .execute_batch("PRAGMA ignore_check_constraints = ON")
        .unwrap();
    let cases = [
        ("{".into(), None),
        (format!(" {original}"), None),
        (original.clone(), Some("0".repeat(64))),
        ("x".repeat(16 * 1024 * 1024 + 1), None),
    ];
    for (payload, hash) in cases {
        let hash = hash
            .unwrap_or_else(|| revu_core::digest::lower_hex(&Sha256::digest(payload.as_bytes())));
        db.connection()
            .execute(
                "UPDATE benchmark_snapshots SET payload_json=?, digest=? WHERE run_id='matching'",
                [&payload, &hash],
            )
            .unwrap();
        for run_id in [Some("matching"), None] {
            assert_eq!(
                select_snapshot(&db, &g, run_id).unwrap_err().to_string(),
                "corrupt benchmark snapshot"
            );
        }
    }
}

#[test]
fn bench_offline_store_rejects_noncanonical_predictions_and_invalid_run_ids() {
    use revu_engine::bench::snapshot::normalize_snapshot;
    let mut db = StateDb::open(":memory:").unwrap();
    let g = golden();
    run(&mut db, "normalized", &g.repo, RunStatus::Completed);
    let mut s = snapshot("normalized", &g);
    let item = bench_support::prediction("src/a.ts", 12);
    s.predictions = vec![item.clone(), item];
    let normalized = normalize_snapshot(s.clone());
    assert_eq!(normalized.predictions.len(), 1);
    assert!(db.record_benchmark_snapshot(&s, None).is_err());
    assert!(db.get_benchmark_snapshot("normalized").unwrap().is_none());
    let digest = db.record_benchmark_snapshot(&normalized, None).unwrap();
    let saved = db.get_benchmark_snapshot("normalized").unwrap().unwrap();
    assert_eq!(saved.snapshot, normalized);
    assert_eq!(saved.digest, digest);
    assert!(db.get_benchmark_snapshot(&"😀".repeat(128)).is_err());
}

#[test]
fn bench_offline_snapshot_and_metrics_are_one_immutable_transaction() {
    let mut db = StateDb::open(":memory:").unwrap();
    let g = golden();
    let s = snapshot("run", &g);
    let metrics = BenchmarkMetrics {
        bench_recall: Some(0.5),
        bench_golden_digest: Some("f".repeat(64)),
        bench_status: Some("ok".into()),
        ..Default::default()
    };
    assert_eq!(
        db.record_benchmark_snapshot(&s, Some(&metrics))
            .unwrap_err()
            .to_string(),
        "run not found: run"
    );
    run(&mut db, "mismatch", "other/repo", RunStatus::Completed);
    assert_eq!(
        db.record_benchmark_snapshot(&snapshot("mismatch", &g), Some(&metrics))
            .unwrap_err()
            .to_string(),
        "benchmark snapshot repository mismatch"
    );
    run(&mut db, "run", &g.repo, RunStatus::Completed);
    let bad = BenchmarkMetrics {
        bench_precision: Some(f64::NAN),
        ..metrics.clone()
    };
    assert_eq!(
        db.record_benchmark_snapshot(&s, Some(&bad))
            .unwrap_err()
            .to_string(),
        "invalid bench_precision"
    );
    db.connection().execute_batch("CREATE TRIGGER refuse_bench BEFORE UPDATE OF bench_status ON runs BEGIN SELECT RAISE(ABORT, 'injected'); END;").unwrap();
    assert!(
        db.record_benchmark_snapshot(&s, Some(&metrics))
            .unwrap_err()
            .to_string()
            .contains("injected")
    );
    assert!(db.get_benchmark_snapshot("run").unwrap().is_none());
    assert!(db.get_benchmark_snapshot("mismatch").unwrap().is_none());
    let recall = || {
        db.connection()
            .query_row("SELECT bench_recall FROM runs WHERE id='run'", [], |r| {
                r.get::<_, Option<f64>>(0)
            })
            .unwrap()
    };
    assert_eq!(recall(), None);
    db.connection()
        .execute_batch(
            "DROP TRIGGER refuse_bench; UPDATE runs SET bench_status=NULL WHERE id='run';",
        )
        .unwrap();
    let digest = db.record_benchmark_snapshot(&s, Some(&metrics)).unwrap();
    assert_eq!(
        db.record_benchmark_snapshot(&s, Some(&metrics)).unwrap(),
        digest
    );
    let mut conflict = s.clone();
    conflict.tree_sha = Some("f".repeat(40));
    assert_eq!(
        db.record_benchmark_snapshot(&conflict, Some(&BenchmarkMetrics::default()))
            .unwrap_err()
            .to_string(),
        "benchmark snapshot conflict"
    );
    let row = db.get_benchmark_snapshot("run").unwrap().unwrap();
    assert_eq!(row.snapshot, s);
    assert_eq!(row.digest, digest);
    let readback = db.connection().query_row("SELECT bench_recall, bench_precision, bench_coverage, bench_golden_digest, bench_status FROM runs WHERE id='run'", [], |r| Ok(BenchmarkMetrics {
        bench_recall: r.get(0)?, bench_precision: r.get(1)?, bench_coverage: r.get(2)?, bench_golden_digest: r.get(3)?, bench_status: r.get(4)?,
    })).unwrap();
    assert_eq!(readback, metrics);
    db.connection()
        .execute("DELETE FROM runs WHERE id='run'", [])
        .unwrap();
    assert!(db.get_benchmark_snapshot("run").unwrap().is_none());
    assert_eq!(
        select_snapshot(&db, &g, None).unwrap().unwrap_err(),
        "no compatible complete full PR snapshot"
    );
}
