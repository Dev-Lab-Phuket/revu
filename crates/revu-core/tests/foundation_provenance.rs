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
fn usage_gaps_round_trip_and_validation() {
    use revu_core::cost::{StageCostRecord, validate_stage_costs};

    let reviewer = r#"{"attempts":[{"ordinal":1,"purpose":"initial","outcome":"success","usage_complete":false}]}"#;
    let stages = r#"[{"usage":{"input":0,"cache_read":0,"cache_write":0,"output":0,"reasoning":0,"turns":0},"usage_complete":false,"stage":"verifier","model":"synthetic"}]"#;
    let read_reviewer = |text| decode_reviewer_task_provenance(serde_json::from_str(text).unwrap());
    let read_stages = |text| serde_json::from_str::<Vec<StageCostRecord>>(text).unwrap();
    assert_eq!(
        serde_json::to_string(&read_reviewer(reviewer).unwrap()).unwrap(),
        reviewer
    );
    assert_eq!(serde_json::to_string(&read_stages(stages)).unwrap(), stages);

    let gap = json!({"reasons":{"http_5xx":1,"cancelled":2},"estimated_input_tokens":300,"estimated_output_tokens":6144});
    let mut review: Value = serde_json::from_str(reviewer).unwrap();
    let mut stage: Value = serde_json::from_str(stages).unwrap();
    review["attempts"][0]["usage_gaps"] = gap.clone();
    stage[0]["usage_gaps"] = gap.clone();
    assert_eq!(
        json!(decode_reviewer_task_provenance(review.clone()).unwrap()),
        review
    );
    validate_stage_costs(Some(&stage)).unwrap();
    assert_eq!(json!(read_stages(&stage.to_string())), stage);

    for (key, value) in [
        ("reasons", json!({"other":1})),
        ("reasons", json!({"cancelled":0})),
        ("reasons", json!({"cancelled":-1})),
        ("estimated_input_tokens", json!(-1)),
        ("estimated_output_tokens", json!(-1)),
    ] {
        let mut invalid = gap.clone();
        invalid[key] = value;
        review["attempts"][0]["usage_gaps"] = invalid.clone();
        stage[0]["usage_gaps"] = invalid;
        assert!(validate_reviewer_task_provenance(Some(&review)).is_err());
        assert!(validate_stage_costs(Some(&stage)).is_err());
    }
}

#[test]
fn full_usage_gaps_fit_a_reviewer_record_at_the_legacy_size_limit() {
    let mut evidence = tool();
    evidence["input"]["path"] = json!("x");
    let attempts: Vec<_> = (1..=MAX_REVIEWER_ATTEMPTS)
        .map(|ordinal| {
            let mut row = attempt();
            row["ordinal"] = json!(ordinal);
            row["tool_evidence"] = json!(vec![evidence.clone(); MAX_PROVENANCE_TOOL_EVIDENCE]);
            row
        })
        .collect();
    let mut record = json!({"attempts": attempts});
    let legacy_limit = 64 * 1024;
    let mut remaining = legacy_limit - record.to_string().len();
    for row in record["attempts"].as_array_mut().unwrap() {
        for evidence in row["tool_evidence"].as_array_mut().unwrap() {
            // Escaped quotes consume two serialized bytes per path byte.
            let extra = remaining.min(2 * (MAX_PROVENANCE_PATH_BYTES - 1));
            evidence["input"]["path"] = json!(format!(
                "x{}{}",
                "\"".repeat(extra / 2),
                "x".repeat(extra % 2)
            ));
            remaining -= extra;
        }
        row["usage_gaps"] = json!({
            "reasons": {
                "request_timeout": u64::MAX, "task_deadline": u64::MAX, "network_error": u64::MAX,
                "http_error": u64::MAX, "http_5xx": u64::MAX, "cancelled": u64::MAX,
                "missing_usage": u64::MAX, "invalid_usage": u64::MAX
            },
            "estimated_input_tokens": u64::MAX,
            "estimated_output_tokens": u64::MAX
        });
    }
    assert_eq!(remaining, 0);
    assert_eq!(record.to_string().len(), MAX_PROVENANCE_BYTES);
    validate_reviewer_task_provenance(Some(&record)).unwrap();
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
