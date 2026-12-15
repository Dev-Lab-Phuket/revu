mod golden_harness;

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

fn vector(group: &str) -> serde_json::Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(group)
        .join("vectors.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn repo_git_typescript_diff_hunks() {
    let fixture = vector("repo_git");
    let actual =
        revu_engine::diff::parse::parse_unified_diff(fixture["diff"].as_str().unwrap()).unwrap();
    assert_eq!(serde_json::to_value(actual).unwrap(), fixture["hunks"]);
}

#[test]
fn repo_rules_typescript_issue_identity_and_rule_slug() {
    use revu_core::rules::coderabbit::rule_id;
    use revu_core::scan::issues::{has_scan_issue_identity, scan_issue_marker};
    let fixture = vector("repo_rules");
    for case in fixture["identity"].as_array().unwrap() {
        let actual = scan_issue_marker(
            case["repo"].as_str().unwrap(),
            case["fingerprint"].as_str().unwrap(),
        );
        if let Some(expected) = case["marker"].as_str() {
            assert_eq!(actual.unwrap(), expected);
        } else {
            assert_eq!(
                actual.unwrap_err().to_string(),
                case["error"].as_str().unwrap()
            );
        }
    }
    for case in fixture["recognition"].as_array().unwrap() {
        assert_eq!(
            has_scan_issue_identity(case["body"].as_str().unwrap()),
            case["managed"].as_bool().unwrap()
        );
    }
    let rule = &fixture["rule"];
    assert_eq!(
        rule_id(
            serde_json::from_value(rule["source"].clone()).unwrap(),
            rule["path"].as_str().unwrap(),
            rule["instructions"].as_str().unwrap()
        ),
        rule["id"].as_str().unwrap()
    );
}
