#![allow(dead_code)]

use revu_engine::{
    bench::{
        BenchVerdict, Side,
        golden::{Golden, GoldenEntry, SourceKind},
        snapshot::{Prediction, PredictionSnapshot, Scope, SnapshotMode},
    },
    state::{
        StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun},
    },
};

pub const STAMP: &str = "2026-01-01T00:00:00.000Z";

pub fn golden() -> Golden {
    Golden {
        version: 1,
        repo: "owner/repo".into(),
        pr: 7,
        head_sha: "a".repeat(40),
        base_sha: "b".repeat(40),
        captured_at: STAMP.into(),
        complete: true,
        entries: vec![],
    }
}

pub fn entry(id: &str) -> GoldenEntry {
    GoldenEntry {
        thread_id: id.into(),
        comment_id: None,
        file: Some("src/a.ts".into()),
        line: Some(12),
        side: Some(Side::Right),
        end_line: None,
        alternate_locations: None,
        original_line: None,
        original_commit: None,
        source: None,
        fingerprint: None,
        title: "thread".into(),
        body: "evidence".into(),
        source_kind: SourceKind::Human,
        resolved: false,
        outdated: false,
        minimized: false,
        verdict: BenchVerdict::Real,
    }
}

pub fn prediction(file: &str, line: u64) -> Prediction {
    Prediction {
        fingerprint: None,
        file: Some(file.into()),
        line: Some(line),
        side: Some(Side::Right),
        title: "prediction".into(),
        body: "evidence".into(),
    }
}

pub fn snapshot(id: &str, g: &Golden) -> PredictionSnapshot {
    PredictionSnapshot {
        version: 1,
        run_id: id.into(),
        repo: g.repo.clone(),
        pr: Some(g.pr),
        head_sha: Some(g.head_sha.clone()),
        tree_sha: Some("c".repeat(40)),
        base_sha: Some("d".repeat(40)),
        target_base_sha: Some(g.base_sha.clone()),
        mode: SnapshotMode::Pr,
        scope: Scope::Full,
        captured_at: g.captured_at.clone(),
        complete: true,
        completeness_reasons: vec![],
        predictions: vec![],
        golden_bytes: None,
        golden_digest: None,
    }
}

pub fn run(db: &mut StateDb, id: &str, repo: &str, status: RunStatus) {
    db.start_run(StartRun {
        id,
        repo,
        pr: Some(7),
        mode: "pr",
        started_at: Some(STAMP),
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    db.finish_run(
        id,
        FinishRun {
            status,
            finished_at: Some(STAMP),
            ..Default::default()
        },
    )
    .unwrap();
}
