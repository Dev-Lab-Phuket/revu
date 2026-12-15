use revu_core::provenance::*;
use serde_json::{Value, json};
use std::path::Path;

fn tool() -> Value {
    json!({"name":"read_file","status":"completed","input_bytes":0,"input_sha256":"a".repeat(64),"input":{"path":"src/a.rs","symbol":"$Type.method#member:1"}})
}
fn attempt() -> Value {
    json!({"ordinal":1,"purpose":"initial","outcome":"success","usage_complete":false,"session_id":null,"tool_evidence":[tool()]})
}

#[test]
fn foundation_provenance_shape_counts_and_size() {
    let mut v = json!({"attempts":[attempt()], "location":{"file":"a.rs","ranges":[{"start":1,"end":1}],"owned_added":[]}});
    assert_eq!(
        serde_json::to_value(decode_reviewer_task_provenance(v.clone()).unwrap()).unwrap(),
        v
    );
    v["attempts"][0]
        .as_object_mut()
        .unwrap()
        .remove("session_id");
    assert_eq!(
        serde_json::to_value(decode_reviewer_task_provenance(v.clone()).unwrap()).unwrap(),
        v
    );
    for (field, value, error) in [
        ("ordinal", json!(2), ProvenanceError::Attempt),
        ("unrecognized", json!(false), ProvenanceError::Attempt),
        (
            "application_prompt",
            json!({"bytes":0,"sha256":"b"}),
            ProvenanceError::Attempt,
        ),
        (
            "tool_evidence",
            json!(vec![tool(); 21]),
            ProvenanceError::Tool,
        ),
    ] {
        let mut invalid = v.clone();
        invalid["attempts"][0][field] = value;
        assert_eq!(
            validate_reviewer_task_provenance(Some(&invalid)),
            Err(error)
        );
    }
    for number in [json!(-1), json!(0.25), json!(9_007_199_254_740_992u64)] {
        assert!(!is_safe_non_negative_integer(&number));
    }
    let mut evidence = tool();
    evidence["input"]["path"] = json!("\"".repeat(1024));
    let mut a = attempt();
    a["tool_evidence"] = json!(vec![evidence; 20]);
    let mut b = a.clone();
    b["ordinal"] = json!(2);
    assert_eq!(
        validate_reviewer_task_provenance(Some(&json!({"attempts":[a,b]}))),
        Err(ProvenanceError::Size)
    );
}

#[test]
fn foundation_provenance_evidence_and_paths() {
    assert!(is_valid_tool_evidence(&tool()));
    for input in [
        json!({"path":"../escape"}),
        json!({"path":"c:escape"}),
        json!({"symbol":"2invalid"}),
        json!({"symbol":"a".repeat(129)}),
        json!({"extra":"b"}),
    ] {
        let mut evidence = tool();
        evidence["input"] = input;
        assert!(!is_valid_tool_evidence(&evidence));
    }
    assert!(is_safe_evidence_symbol(&"a".repeat(128)));
    assert!(is_safe_endpoint_alias(&"a".repeat(255)));
    for alias in ["".into(), "a/b".into(), "a".repeat(256)] {
        assert!(!is_safe_endpoint_alias(&alias));
    }
    let root = Path::new("/repo");
    for path in ["/repo/src/a.rs", "./src/a.rs", "src/a.rs"] {
        assert_eq!(
            normalize_provenance_repo_path(path, root).as_deref(),
            Some("src/a.rs")
        );
    }
    for path in [
        "../escape",
        "/repo/../other/a",
        "/repo-other/a",
        "/repo",
        "https:x",
        "a\\b",
    ] {
        assert_eq!(normalize_provenance_repo_path(path, root), None);
    }
}
