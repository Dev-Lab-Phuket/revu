use std::{fs::OpenOptions, path::PathBuf};

use revu_engine::state::{StateDb, db::transactions::*};

#[test]
#[ignore = "explicit Rust-to-TypeScript parity exporter; run parity/state/verify/reverse.ts"]
fn export_rust_state() {
    let root = PathBuf::from(
        std::env::var_os("REVU_PARITY_SEED_ROOT")
            .expect("script-owned temporary directory required"),
    );
    assert!(root.is_absolute() && root.is_dir());
    assert!(
        root.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("revu-rust-state-")
    );
    let path = root.join("rust.db");
    drop(
        OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .expect("refusing to overwrite SQLite seed"),
    );
    let mut db = StateDb::open(path).unwrap();
    let at = "2026-01-01T00:00:00.000Z";
    let head = "b".repeat(40);
    let fp = "a".repeat(40);
    db.start_run(StartRun {
        id: "rust-seeded-run",
        repo: "Owner/Parity",
        pr: Some(7),
        mode: "pr",
        started_at: Some(at),
        pid: Some(3),
        metrics: RunMetrics {
            planned: Some(1),
            tokens_est: Some(42),
            ..RunMetrics::default()
        },
    })
    .unwrap();
    db.record_successful_post(SuccessfulPost {
        repo: "Owner/Parity",
        pr: 7,
        head_sha: &head,
        summary_comment_id: "101",
        run_id: "rust-seeded-run",
        findings: &[PostedFinding {
            fingerprint: &fp,
            file: "src/example.rs",
            line: 9,
            rule_id: Some("parity-rule"),
            severity: "high",
            comment_id: "102",
            thread_id: Some("103"),
            last_seen_comment_id: None,
            current_sha: Some(&head),
            current_blob: None,
        }],
        static_pending: true,
        summary_markdown: Some("Rust generated"),
        continuity: ReviewedContinuity::default(),
        finish: FinishRun {
            finished_at: Some(at),
            metrics: RunMetrics {
                completed: Some(1),
                successful: Some(1),
                ..RunMetrics::default()
            },
            ..FinishRun::default()
        },
    })
    .unwrap();
}
