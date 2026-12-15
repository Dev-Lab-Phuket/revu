use revu_core::types::*;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

fn roundtrip<T: DeserializeOwned + Serialize>(all: &Value, key: &str) {
    let cases = all[key]
        .as_array()
        .unwrap_or_else(|| panic!("missing wire cases for {key}"));
    assert!(!cases.is_empty(), "empty wire cases for {key}");
    for case in cases {
        let decoded =
            serde_json::from_value::<T>(case.clone()).unwrap_or_else(|e| panic!("{key}: {e}"));
        assert_eq!(serde_json::to_value(decoded).unwrap(), *case, "{key}");
    }
}

// The listed types are the src/types.ts wire inventory. Constants and the
// runtime-only notImplemented() helper are not additional DTOs.
#[test]
fn base_identity_shared_wire_inventory() {
    let all =
        serde_json::from_str(include_str!("../../../parity/vectors/identity/wire.json")).unwrap();
    macro_rules! cases {
        ($($ty:ident),* $(,)?) => {{
            $(roundtrip::<$ty>(&all,stringify!($ty));)*
            assert_eq!(all.as_object().unwrap().len(),[$(stringify!($ty)),*].len());
        }};
    }
    cases!(
        Severity,
        Reviewer,
        ReviewerSamples,
        FindingSource,
        FindingKind,
        Verdict,
        Outcome,
        RunMode,
        TaskCounts,
        EffectiveProfile,
        ReviewerTaskLocation,
        ReviewerAttemptProvenance,
        ReviewerTaskProvenance,
        ReviewerEvidenceStats,
        ReviewerReadTarget,
        ReviewerInstanceStats,
        ReviewerSkippedStats,
        StaticCheckStat,
        ModelStage,
        ModelStats,
        Finding,
        LearningKind,
        LearningScope,
        Learning,
        RiskEntry,
        RiskReport,
        DiffHunk,
        RecordedInputEntry,
        RecordedInputSnapshot,
        ReviewInput,
        MatchedRule,
        CacheFailure,
        CacheSummary,
        CacheAccounting,
        RunStats
    );
    for invalid in [
        serde_json::json!({"phase":"group","cause":"busy","extra":1}),
        serde_json::json!({"phase":"group","cause":"other"}),
        serde_json::json!(null),
    ] {
        assert!(!is_cache_failure(&invalid));
    }
}
