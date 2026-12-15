mod golden_harness;

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

fn vector(group: &str) -> serde_json::Value {
    let _context = revu_core::test_support::TestContext::new().unwrap();
    golden_harness::repo_vector(group).unwrap_or_else(|e| panic!("{e:#}"))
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

// A fixture integrity seed until the chunk/GFM builder can run this same input.
#[test]
fn repo_chunks_typescript_recorded_and_rerun_digests() {
    use sha2::{Digest, Sha256};
    let fixture = vector("repo_chunks");
    let recorded = fixture["recorded"].as_str().unwrap();
    let digest = format!("{:x}", Sha256::digest(recorded));
    assert_eq!(digest, fixture["digest"].as_str().unwrap());
    let recording: serde_json::Value = serde_json::from_str(recorded).unwrap();
    assert_eq!(recording["version"], 2);
    let chunks = recording["chunks"].as_array().unwrap();
    let boundaries = fixture["boundaries"].as_array().unwrap();
    let manifests = fixture["manifests"].as_array().unwrap();
    assert_eq!(chunks.len(), 2);
    assert_eq!(boundaries.len(), chunks.len());
    assert_eq!(manifests.len(), chunks.len());
    for ((chunk, boundary), manifest) in chunks.iter().zip(boundaries).zip(manifests) {
        let id = chunk["chunk"]["id"].as_str().unwrap();
        assert_eq!(boundary["id"], id);
        assert_eq!(boundary["files"], chunk["chunk"]["files"]);
        assert_eq!(manifest["input_ref"], digest);
        assert_eq!(manifest["chunk_id"], id);
        let framed = serde_json::to_vec(&["revu-rerun/v3", &digest, id]).unwrap();
        assert_eq!(
            format!("{:x}", Sha256::digest(framed)),
            manifest["digest"].as_str().unwrap()
        );
    }
}
