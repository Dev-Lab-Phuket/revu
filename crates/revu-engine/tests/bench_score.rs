mod bench_support;

use bench_support::{entry, golden, prediction, snapshot};
use revu_engine::bench::{
    BenchVerdict, MAX_MATCH_WORK, ScoreStatus, Side, golden::AlternateLocation, score_golden,
};

#[test]
fn bench_offline_pairing_alternate_ambiguity_and_unjudged() {
    let mut g = golden();
    let mut matched = entry("real");
    matched.alternate_locations = Some(vec![AlternateLocation {
        file: "moved.ts".into(),
        line: Some(6),
        end_line: Some(8),
    }]);
    let mut unknown = entry("unknown");
    unknown.verdict = BenchVerdict::Unknown;
    unknown.file = Some("unknown.ts".into());
    let mut outdated = entry("outdated");
    outdated.outdated = true;
    let mut left = entry("left");
    left.side = Some(Side::Left);
    let mut unlocated = entry("unlocated");
    unlocated.file = None;
    g.entries = vec![matched, unknown, outdated, left, unlocated];
    let mut s = snapshot("score", &g);
    s.predictions = vec![
        prediction("moved.ts", 10),
        prediction("unknown.ts", 12),
        prediction("unmatched.ts", 1),
    ];
    let score = score_golden(&g, &s, MAX_MATCH_WORK);
    assert_eq!(score.status, ScoreStatus::Ok);
    assert_eq!(score.pairs.len(), 2);
    assert_eq!(score.pairs[0].prediction.file.as_deref(), Some("moved.ts"));
    assert_eq!(score.pairs[0].golden.thread_id, "real");
    assert_eq!(
        (
            score.counts.tp,
            score.counts.fp,
            score.counts.unknown_matches,
            score.counts.unjudged
        ),
        (1, 0, 1, 2)
    );
    assert_eq!(
        (
            score.metrics.recall,
            score.metrics.precision,
            score.metrics.coverage
        ),
        (Some(1.0), Some(1.0), Some(1.0 / 3.0))
    );
    assert_eq!(
        score
            .exclusions
            .iter()
            .map(|e| e.reason)
            .collect::<Vec<_>>(),
        ["outdated", "not current RIGHT side", "unlocatable"]
    );
    let mut duplicate_defect = g.entries[0].clone();
    duplicate_defect.thread_id = "duplicate".into();
    g.entries.push(duplicate_defect);
    let score = score_golden(&g, &s, MAX_MATCH_WORK);
    assert!(score.ambiguous);
    assert_eq!(score.reasons, ["matching is ambiguous"]);
    assert_eq!(score.metrics, Default::default());
}

#[test]
fn bench_offline_fingerprint_match_wins_over_false_location_match() {
    let mut g = golden();
    let fingerprint = "a".repeat(40);
    let mut real = entry("real");
    real.file = Some("src/previous.ts".into());
    real.fingerprint = Some(fingerprint.clone());
    let mut false_thread = entry("false");
    false_thread.verdict = BenchVerdict::False;
    g.entries = vec![false_thread, real];
    let mut s = snapshot("score", &g);
    let mut p = prediction("src/a.ts", 12);
    p.fingerprint = Some(fingerprint);
    s.predictions.push(p);

    let score = score_golden(&g, &s, MAX_MATCH_WORK);
    assert_eq!(score.status, ScoreStatus::Ok);
    assert_eq!(score.pairs.len(), 1);
    assert_eq!(score.pairs[0].kind, "fingerprint");
    assert_eq!(score.pairs[0].golden.thread_id, "real");
    assert_eq!(
        (score.counts.tp, score.counts.fp, score.counts.fn_),
        (1, 0, 0)
    );
    assert_eq!(score.metrics.recall, Some(1.0));
    assert_eq!(score.metrics.precision, Some(1.0));

    s.predictions[0].fingerprint = None;
    let location_only = score_golden(&g, &s, MAX_MATCH_WORK);
    assert_eq!(location_only.status, ScoreStatus::Ok);
    assert_eq!(location_only.pairs.len(), 1);
    assert_eq!(location_only.pairs[0].kind, "location");
    assert_eq!(location_only.pairs[0].golden.thread_id, "false");
    assert_eq!(location_only.metrics.recall, Some(0.0));
}

#[test]
fn bench_offline_work_limit_charges_alternates_and_returns_no_partial_pairs() {
    let mut g = golden();
    let mut e = entry("alt");
    e.alternate_locations = Some(vec![AlternateLocation {
        file: "moved.ts".into(),
        line: None,
        end_line: None,
    }]);
    g.entries.push(e);
    let mut s = snapshot("score", &g);
    s.predictions.push(prediction("moved.ts", 12));
    let exact = score_golden(&g, &s, 5);
    assert_eq!(exact.status, ScoreStatus::Ok);
    let over = score_golden(&g, &s, 4);
    assert_eq!(over.reasons, ["matching work cap exceeded"]);
    assert!(over.pairs.is_empty());
    assert_eq!(over.metrics, Default::default());
    g.entries.clear();
    s.predictions.clear();
    let empty = score_golden(&g, &s, 0);
    assert_eq!(empty.status, ScoreStatus::Ok);
    assert_eq!(empty.metrics, Default::default());
    assert_eq!(empty.counts, Default::default());
}
