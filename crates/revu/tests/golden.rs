mod golden_harness;

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn decisions_export() {
    golden_harness::run_group("decisions_export").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn decisions_export_canonical_state_and_calibration() {
    use revu_core::test_support::TestContext;
    use revu_engine::stages::decision_state::*;
    use serde_json::{Value, json};

    let fixture: Value =
        serde_json::from_str(include_str!("../../../parity/decisions/state.json")).unwrap();
    let instructions = fixture["instructions"].as_str().unwrap();
    let criteria = fixture["criteria"].as_object().unwrap();
    let version = fixture["version"].as_str().unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    for (index, case) in cases.iter().enumerate() {
        let actual = build_decision_state(
            case["source"].as_object().unwrap(),
            instructions,
            version,
            criteria,
        );
        assert_eq!(json!(actual), case["result"], "case {index}");
        if let Some(actual) = actual {
            assert_eq!(
                canonical_json(&json!(actual.state)),
                case["canonical"].as_str().unwrap(),
                "case {index}"
            );
            assert_eq!(canonical_json(&json!({"state": actual.state, "instructions": instructions, "criteria": criteria})).len(), case["bytes"].as_u64().unwrap() as usize);
        }
    }
    let context = TestContext::new().unwrap();
    let path = context.repo.join("decisions/calibration.json");
    assert!(read_decision_calibration(&context.repo).is_empty());
    std::fs::create_dir_all(&path).unwrap();
    assert!(read_decision_calibration(&context.repo).is_empty());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, b"{").unwrap();
    assert!(read_decision_calibration(&context.repo).is_empty());
    let calibration = fixture["calibration"]
        .to_string()
        .replace("\"temperature\":0", "\"temperature\":1e400");
    std::fs::write(&path, calibration).unwrap();
    let rows = read_decision_calibration(&context.repo);
    assert_eq!(rows.len(), 1);
    assert_eq!(
        calibration_digest(&rows),
        fixture["calibration_digest"].as_str().unwrap()
    );
    let options = ["full".into(), "skip".into()];
    assert_eq!(
        calibration_for(&rows, "fixture-sidecar", "gate", &options, "v1"),
        rows.first()
    );
    assert!(calibration_for(&rows, "other-model", "gate", &options, "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "reply", &options, "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "gate", &options[..1], "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "gate", &options, "v2").is_none());
}
