mod bench_support;

use bench_support::{STAMP, entry, golden, prediction, snapshot};
use revu_core::{test_support::TestContext, types::TaskCounts};
use revu_engine::{
    bench::{
        MAX_PREDICTIONS,
        golden::{read_golden, write_golden},
        snapshot::{
            CaptureInput, Scope, SnapshotMode, capture_snapshot, normalize_snapshot,
            record_snapshot,
        },
    },
    cli::run_completion::{Stage, finish_review_run},
    input::git::{Git, GitOptions},
    stages::verify::VerifyStageResult,
    state::{
        StateDb,
        db::{
            benchmark::select_snapshot,
            transactions::{FinishRun, StartRun},
        },
    },
};
use std::{fs, os::unix::fs::symlink};

fn finding(file: &str, line: u64) -> revu_core::types::Finding {
    serde_json::from_value(serde_json::json!({
        "id":"synthetic", "source":"correctness", "kind":"bug", "severity":"high",
        "file":file, "line":line, "title":"Fixture title", "body":"Fixture evidence", "confidence":0.9, "verdict":"n/a"
    })).unwrap()
}

#[test]
fn bench_offline_snapshot_preserves_source_failures_and_missing_golden_is_not_incomplete() {
    let ctx = TestContext::new().unwrap();
    let git = Git::default();
    ctx.git(&["init", "-b", "main"]).unwrap();
    fs::write(ctx.repo.join("source.ts"), "same\nsame\n").unwrap();
    let outside = ctx.root().join("outside.ts");
    fs::write(&outside, "outside\n").unwrap();
    symlink(&outside, ctx.repo.join("escape.ts")).unwrap();
    ctx.git(&["add", "source.ts"]).unwrap();
    ctx.git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "fixture",
    ])
    .unwrap();
    let head = git
        .text(&ctx.repo, &["rev-parse", "HEAD"], GitOptions::default())
        .unwrap()
        .unwrap();
    let g = golden();
    let findings = [finding("source.ts", 1)];
    let mut i = CaptureInput {
        run_id: "run",
        repo: &g.repo,
        pr: Some(g.pr),
        mode: SnapshotMode::Pr,
        scope: Scope::Full,
        head_sha: Some(head.trim()),
        base_sha: Some(&g.base_sha),
        target_base_sha: None,
        source_root: &ctx.repo,
        target_root: &ctx.repo,
        findings: &findings,
        captured_at: Some(STAMP),
        complete: true,
        reasons: &[],
    };
    let (s, metrics) = capture_snapshot(&git, &i);
    assert!(s.complete);
    assert!(s.tree_sha.is_some());
    assert!(s.predictions[0].fingerprint.is_some());
    assert_eq!(metrics, Default::default());
    let mut g_stale = g.clone();
    g_stale.entries.push(entry("loc"));
    let path = write_golden(&ctx.repo, &g_stale).unwrap();
    let (stale, metrics) = capture_snapshot(&git, &i);
    assert!(stale.complete);
    assert!(metrics.bench_golden_digest.is_some());
    assert!(metrics.bench_status.is_none());
    fs::remove_file(path).unwrap();
    let mut current = g.clone();
    current.head_sha = head.trim().into();
    let mut matching = entry("match");
    matching.file = Some("source.ts".into());
    matching.line = Some(1);
    current.entries.push(matching);
    write_golden(&ctx.repo, &current).unwrap();
    let mut db = StateDb::open(":memory:").unwrap();
    db.start_run(StartRun {
        id: i.run_id,
        repo: i.repo,
        pr: Some(7),
        mode: "pr",
        started_at: Some(STAMP),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    let done = VerifyStageResult::default();
    let (expected, metrics) = capture_snapshot(&git, &i);
    assert_eq!(
        (
            metrics.bench_recall,
            metrics.bench_precision,
            metrics.bench_coverage
        ),
        (Some(1.0), Some(1.0), Some(1.0))
    );
    assert_eq!(metrics.bench_status.as_deref(), Some("ok"));
    let bad = [
        finding("source.ts", 1),
        finding("source.ts", 2),
        finding("source.ts", 9),
        finding("escape.ts", 1),
        finding("../outside.ts", 1),
    ];
    i.findings = &bad;
    let (partial, metrics) = capture_snapshot(&git, &i);
    assert!(!partial.complete);
    assert!(
        partial
            .completeness_reasons
            .iter()
            .any(|r| r.starts_with("conflicting prediction fingerprint: "))
    );
    for reason in [
        "prediction source unavailable: escape.ts",
        "prediction source unavailable: source.ts",
        "prediction source unavailable: ../outside.ts",
        "invalid prediction evidence",
    ] {
        assert!(
            partial.completeness_reasons.iter().any(|r| r == reason),
            "{reason}"
        );
    }
    assert!(
        partial
            .predictions
            .iter()
            .any(|p| p.file.as_deref() == Some("escape.ts") && p.fingerprint.is_none())
    );
    assert!(metrics.bench_status.is_none());
    i.findings = &findings;
    i.head_sha = Some(&g.head_sha);
    assert!(
        capture_snapshot(&git, &i)
            .0
            .completeness_reasons
            .contains(&"reviewed tree unavailable".into())
    );
    i.head_sha = Some(head.trim());
    i.run_id = "timed-out";
    db.start_run(StartRun {
        id: i.run_id,
        repo: i.repo,
        pr: Some(7),
        mode: "pr",
        started_at: Some(STAMP),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    let timed_out = VerifyStageResult {
        complete: false,
        task_counts: TaskCounts {
            planned: 5,
            completed: 1,
            successful: 0,
            failed: 1,
        },
        ..Default::default()
    };
    finish_review_run(
        &mut db,
        i.run_id,
        FinishRun::default(),
        &[Stage::Verify(&timed_out)],
    )
    .unwrap();
    record_snapshot(
        &mut db,
        &git,
        &CaptureInput {
            complete: false,
            reasons: &["prediction snapshot incomplete".into()],
            ..i
        },
    )
    .unwrap();
    let partial = db.get_benchmark_snapshot(i.run_id).unwrap().unwrap();
    assert!(!partial.snapshot.complete);
    assert!(
        partial
            .snapshot
            .completeness_reasons
            .iter()
            .any(|reason| reason == "prediction snapshot incomplete")
    );
    assert_eq!(partial.snapshot.predictions, expected.predictions);
    assert_eq!(
        select_snapshot(&db, &current, Some(i.run_id))
            .unwrap()
            .unwrap_err(),
        "partial run"
    );
    assert!(db.find_benchmark_snapshot(&current).unwrap().is_none());
    let partial_run = db.get_run(i.run_id).unwrap().unwrap();
    assert_eq!(partial_run.status, "partial");
    assert_eq!(partial_run.metrics.planned, Some(5));
    assert_eq!(partial_run.metrics.completed, Some(1));

    i.run_id = "run";
    finish_review_run(
        &mut db,
        i.run_id,
        FinishRun::default(),
        &[Stage::Verify(&done)],
    )
    .unwrap();
    let digest = record_snapshot(&mut db, &git, &i).unwrap();
    let stored = select_snapshot(&db, &current, Some("run"))
        .unwrap()
        .unwrap();
    assert_eq!(stored.snapshot, expected);
    assert_eq!(stored.digest, digest);
    let current = read_golden(&ctx.repo, &current.repo, current.pr).unwrap();
    let saved: (Option<f64>, Option<String>) = db
        .connection()
        .query_row(
            "SELECT bench_recall, bench_golden_digest FROM runs WHERE id='run'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(saved, (Some(1.0), Some(current.digest)));
}

#[test]
fn bench_offline_capture_caps_escaped_bytes_without_dropping_duplicates_early() {
    let ctx = TestContext::new().unwrap();
    let git = Git::default();
    let mut finding = finding("missing.ts", 1);
    finding.body = "\u{1}".repeat(16_384);
    let findings = vec![finding; 192];
    let input = CaptureInput {
        run_id: "limits",
        repo: "owner/repo",
        pr: None,
        mode: SnapshotMode::Branch,
        scope: Scope::Local,
        head_sha: None,
        base_sha: None,
        target_base_sha: None,
        source_root: &ctx.repo,
        target_root: &ctx.repo,
        findings: &findings,
        captured_at: Some(STAMP),
        complete: true,
        reasons: &[],
    };
    let (duplicates, _) = capture_snapshot(&git, &input);
    assert_eq!(duplicates.predictions.len(), 1);
    assert_eq!(
        duplicates.completeness_reasons,
        ["prediction source unavailable: missing.ts"]
    );
    let mut distinct = findings.clone();
    for (i, p) in distinct.iter_mut().enumerate() {
        p.line = i as u64 + 1;
    }
    let (oversized, metrics) = capture_snapshot(
        &git,
        &CaptureInput {
            findings: &distinct,
            ..input
        },
    );
    assert!(!oversized.complete);
    assert!(oversized.predictions.is_empty());
    assert_eq!(
        oversized.completeness_reasons,
        [
            "prediction source unavailable: missing.ts",
            "prediction payload exceeds byte limit"
        ]
    );
    assert_eq!(metrics, Default::default());
}

#[test]
fn bench_offline_snapshot_normalization_caps_prediction_count_and_bytes() {
    let g = golden();
    let mut s = snapshot("limits", &g);
    s.predictions = (1..=MAX_PREDICTIONS)
        .map(|n| prediction("a.ts", n as u64))
        .collect();
    let exact = normalize_snapshot(s.clone());
    assert!(exact.complete);
    assert_eq!(exact.predictions.len(), MAX_PREDICTIONS);
    s.predictions
        .push(prediction("a.ts", MAX_PREDICTIONS as u64 + 1));
    let overflow = normalize_snapshot(s.clone());
    assert!(!overflow.complete);
    assert_eq!(overflow.predictions, exact.predictions);
    assert_eq!(
        overflow.completeness_reasons,
        ["prediction count exceeds limit"]
    );
    s.predictions.truncate(1024);
    for p in &mut s.predictions {
        p.body = "x".repeat(16_384);
    }
    let oversized = normalize_snapshot(s);
    assert!(!oversized.complete);
    assert!(oversized.predictions.is_empty());
    assert_eq!(
        oversized.completeness_reasons,
        ["prediction payload exceeds byte limit"]
    );
}
