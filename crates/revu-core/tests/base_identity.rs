use revu_core::rules::{coderabbit::rule_id, config::RepoConfigSource};
use revu_core::state::{FingerprintInput, finding_fingerprint};
use serde_json::Value;

#[test]
fn base_identity_oracle_vectors() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../parity/vectors/identity/vectors.json"
    ))
    .unwrap();
    for vector in vectors["fingerprints"].as_array().unwrap() {
        let i = &vector["input"];
        let result = finding_fingerprint(FingerprintInput {
            repo: i["repo"].as_str().unwrap(),
            file: i["file"].as_str().unwrap(),
            kind: i["kind"].as_str().unwrap(),
            rule_id: i["rule_id"].as_str(),
            line_text: i["lineText"].as_str().unwrap(),
        });
        if let Some(error) = vector["error"].as_str() {
            assert_eq!(result.unwrap_err().to_string(), error, "{i}");
        } else {
            assert_eq!(result.unwrap(), vector["result"].as_str().unwrap(), "{i}");
        }
    }
    for vector in vectors["rules"].as_array().unwrap() {
        let source: RepoConfigSource = serde_json::from_value(vector["source"].clone()).unwrap();
        assert_eq!(
            rule_id(
                source,
                vector["path"].as_str().unwrap(),
                vector["instructions"].as_str().unwrap()
            ),
            vector["result"].as_str().unwrap()
        );
    }
}
