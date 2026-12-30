use std::path::PathBuf;

use revu_engine::{
    output::protocol::{
        JsonEventSink, MAX_OUTPUT_EVENT_BYTES, OutputEvent, serialize_final_json, write_final_json,
    },
    state::{StateDb, db::events::OutputEventPage},
};
use serde_json::{Value, json};

const TS: &str = "2025-02-03T04:05:06.789Z";

fn skipped(run_id: &str, reason: &str) -> OutputEvent {
    #[derive(serde::Serialize)]
    struct Payload<'a> {
        r#type: &'static str,
        reason: &'a str,
    }
    OutputEvent::new(
        TS,
        run_id,
        &Payload {
            r#type: "run.skipped",
            reason,
        },
    )
    .unwrap()
}

#[test]
fn wire_protocol_schema_distinguishes_final_json_and_ndjson() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../docs/output-protocol.schema.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let branches = [0, 1].map(|i| {
        let mut branch = schema["oneOf"][i].clone();
        branch["$schema"] = schema["$schema"].clone();
        branch["definitions"] = schema["definitions"].clone();
        jsonschema::validator_for(&branch).unwrap()
    });
    let final_result = json!({"run":{"id":"r", "mode":"changes", "repo":"o/r"},
        "profile":{"name":"standard","reason":"fixture"},
        "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0},
        "findings":[],"skipped":{},"stats":{"findings_n":0},"exit_code":0});
    let final_result: Value =
        serde_json::from_str(&serialize_final_json(&final_result).unwrap()).unwrap();
    let event: Value = serde_json::from_str(&skipped("r", "empty").to_json()).unwrap();
    for (i, value) in [final_result.clone(), event.clone()].iter().enumerate() {
        assert!(validator.is_valid(value));
        assert!(branches[i].is_valid(value));
        assert!(!branches[1 - i].is_valid(value));
    }
    for (cost, complete) in [
        (json!(0.25), true),
        (json!(0.25), false),
        (Value::Null, false),
    ] {
        let task = json!({"type":"task.completed","ts":TS,"run_id":"r","reviewer":"correctness",
            "chunk":1,"sample":1,"completed":1,"total":1,"duration_ms":0,"findings_n":0,
            "remaining_est_ms":0,"cost_usd":cost,"cost_complete":complete});
        assert!(validator.is_valid(&task));
        assert!(OutputEvent::from_json(&task.to_string()).is_ok());
    }
    // Paired counts are a reference runtime invariant the checked-in schema does not enforce.
    let mut invalid_pair = final_result.clone();
    invalid_pair["stats"]["tasks_reused"] = json!(1);
    assert!(validator.is_valid(&invalid_pair));
    assert!(serialize_final_json(&invalid_pair).is_err());

    for (value, key, enum_key) in [(final_result, "plan", "status"), (event, "reason", "type")] {
        let mut missing = value.clone();
        missing.as_object_mut().unwrap().remove(key);
        assert!(!validator.is_valid(&missing));
        let mut invalid = value;
        invalid[enum_key] = json!("bogus");
        assert!(!validator.is_valid(&invalid));
    }
}

#[test]
fn wire_protocol_validates_finding_items_and_optional_run_metadata_before_io() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../docs/output-protocol.schema.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let finding = json!({"id":"f", "source":"correctness", "kind":"bug", "severity":"high", "file":"a.rs", "line":2, "title":"Check", "body":"Body", "confidence":1, "verdict":"real", "seen_in":{"count":1,"total":2}});
    let mut result = json!({"run":{"id":"r", "mode":"pr", "repo":"o/r", "pr":42, "base_sha":"base", "head_sha":"head"},
        "profile":{"name":"standard","reason":"fixture"},
        "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0},
        "findings":[finding.clone()],"skipped":{},"stats":{"findings_n":1},"exit_code":0});
    assert!(validator.is_valid(&result));
    assert!(serialize_final_json(&result).is_ok());
    for (key, bad) in [
        ("pr", json!("42")),
        ("pr", json!(4.2)),
        ("base_sha", json!(null)),
        ("head_sha", json!(3)),
        ("extra", json!(true)),
    ] {
        let mut malformed = result.clone();
        malformed["run"][key] = bad;
        assert!(!validator.is_valid(&malformed), "{key}");
        let mut stdout = Vec::new();
        assert!(write_final_json(&mut stdout, &malformed).is_err(), "{key}");
        assert!(stdout.is_empty());
    }
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new("r", || TS.into(), Vec::new(), |m: &str| panic!("{m}"));
    sink.attach_state(&db);
    sink.emit(&json!({"type":"run.started","mode":"pr","repo":"o/r","profile":"standard","reason":"fixture",
        "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}})).unwrap();
    let mut malformed_findings = vec![json!({}), Value::Null];
    for (key, bad) in [
        ("line", json!(1.5)),
        ("severity", json!("unknown")),
        ("confidence", json!("1")),
        ("suggestion", Value::Null),
        ("seen_in", json!({"count":1})),
        ("extra", json!(true)),
    ] {
        let mut malformed = finding.clone();
        malformed[key] = bad;
        malformed_findings.push(malformed);
    }
    for malformed in malformed_findings {
        let payload = json!({"type":"finding.added","finding":malformed});
        let event = OutputEvent::new(TS, "r", &payload).unwrap();
        assert!(!validator.is_valid(&serde_json::from_str(&event.to_json()).unwrap()));
        assert!(sink.emit(&payload).is_err());
        assert!(db.append_output_event(&event).is_err());
        result["findings"] = json!([malformed]);
        assert!(!validator.is_valid(&result));
        let mut stdout = Vec::new();
        assert!(write_final_json(&mut stdout, &result).is_err());
        assert!(stdout.is_empty());
    }
    let payload = json!({"type":"finding.added","finding":finding});
    let valid = OutputEvent::new(TS, "r", &payload).unwrap();
    assert!(validator.is_valid(&serde_json::from_str(&valid.to_json()).unwrap()));
    sink.emit(&payload).unwrap();
    let stdout = String::from_utf8(sink.into_writer()).unwrap();
    let rows = db.list_output_events("r", Default::default()).unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[1].event, valid);
    assert_eq!(
        rows.iter()
            .map(|row| row.event.to_json())
            .collect::<Vec<_>>(),
        stdout.lines().collect::<Vec<_>>()
    );
}

#[test]
fn wire_protocol_skipped_duplicate_check_round_trips_and_unknown_status_is_rejected() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../docs/output-protocol.schema.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new("r", || TS.into(), Vec::new(), |m: &str| panic!("{m}"));
    sink.attach_state(&db);
    let stats = |status| {
        json!({"findings_n":0,"duplicate_check":{
            "enabled":true,"status":status,"candidate_pairs":1,"selected_pairs":0,"omitted_pairs":1,
            "requests":0,"same":0,"different":0,"unsure":0,"merged":0,"reasons":[]
        }})
    };
    let plan = json!({"chunks":0,"reviewers":[],"samples":{},"review_runs":0});
    sink.emit(&json!({"type":"run.started","mode":"pr","repo":"o/r","profile":"standard","reason":"fixture","plan":plan})).unwrap();
    for (status, valid) in [("unknown", false), ("skipped", true)] {
        let result = json!({"run":{"id":"r","mode":"pr","repo":"o/r"},
            "profile":{"name":"standard","reason":"fixture"},"plan":plan,"findings":[],"skipped":{},"stats":stats(status),"exit_code":0});
        assert_eq!(validator.is_valid(&result), valid);
        assert_eq!(serialize_final_json(&result).is_ok(), valid);
        let payload = json!({"type":"run.completed","exit_code":0,"status":"completed","stats":stats(status)});
        let event = OutputEvent::new(TS, "r", &payload).unwrap();
        assert_eq!(
            validator.is_valid(&serde_json::from_str(&event.to_json()).unwrap()),
            valid
        );
        if !valid {
            assert!(db.append_output_event(&event).is_err());
        }
        assert_eq!(sink.emit(&payload).is_ok(), valid);
    }
    let rows = db.list_output_events("r", Default::default()).unwrap();
    assert_eq!(rows.len(), 2);
    let event: Value = serde_json::from_str(&rows[1].event.to_json()).unwrap();
    assert_eq!(event["stats"]["duplicate_check"]["status"], "skipped");
    assert_eq!(
        (event["status"].as_str(), event["exit_code"].as_u64()),
        (Some("completed"), Some(0))
    );
}

#[test]
fn wire_protocol_number_decoding_preserves_strings_and_rejects_malformed_json() {
    let input = r#"{"type":"run.skipped","reason":"escaped \"1e-6\" and \\42","numbers":[1e-6,{"10":2,"2":1,"n":42,"n":1.9317589319748704e-10}],"ts":"now","run_id":"r"}"#;
    let expected = r#"{"type":"run.skipped","reason":"escaped \"1e-6\" and \\42","numbers":[0.000001,{"2":1,"10":2,"n":1.9317589319748704e-10}],"ts":"now","run_id":"r"}"#;
    assert_eq!(OutputEvent::from_json(input).unwrap().to_json(), expected);
    for number in ["01", "-.5", "1e", "1-2", "1e400"] {
        assert!(
            OutputEvent::from_json(&input.replace("[1e-6,", &format!("[{number},"))).is_err(),
            "{number}"
        );
    }
}

#[test]
fn wire_protocol_storage_is_bounded_and_sequences_are_per_run() {
    let db = StateDb::open(":memory:").unwrap();
    let base = skipped("a", "").to_json().len();
    let reason = format!(
        "{}{}",
        "é".repeat((MAX_OUTPUT_EVENT_BYTES - base) / 2),
        "x".repeat((MAX_OUTPUT_EVENT_BYTES - base) % 2)
    );
    let exact = skipped("a", &reason);
    assert_eq!(exact.to_json().len(), MAX_OUTPUT_EVENT_BYTES);
    assert!(
        db.append_output_event(&skipped("a", &format!("{reason}x")))
            .is_err()
    );
    let invalid = OutputEvent::new(TS, "a", &json!({"type":"heartbeat", "max_turns":0})).unwrap();
    assert!(db.append_output_event(&invalid).is_err());
    assert!(
        db.list_output_events("a", OutputEventPage::default())
            .unwrap()
            .is_empty()
    );
    assert_eq!(db.append_output_event(&exact).unwrap(), 1);
    assert_eq!(
        db.append_output_event(&skipped("b", "second run")).unwrap(),
        1
    );
    for sequence in 2..=102 {
        assert_eq!(
            db.append_output_event(&skipped("a", "eligible")).unwrap(),
            sequence
        );
    }
    let page = db
        .list_output_events("a", OutputEventPage::default())
        .unwrap();
    assert_eq!(page.len(), 100);
    assert_eq!(page[0].event, exact);
    assert_eq!(page[99].sequence, 100);
    let page = db
        .list_output_events(
            "a",
            OutputEventPage {
                after: Some(99.0),
                limit: Some(2.0),
            },
        )
        .unwrap();
    assert_eq!(
        page.iter().map(|v| v.sequence).collect::<Vec<_>>(),
        [100, 101]
    );
    assert_eq!(
        db.list_output_events(
            "a",
            OutputEventPage {
                limit: Some(1000.0),
                ..Default::default()
            }
        )
        .unwrap()
        .len(),
        102
    );
    for after in [-1.0, 0.5, f64::NAN, f64::INFINITY] {
        assert!(
            db.list_output_events(
                "a",
                OutputEventPage {
                    after: Some(after),
                    limit: None
                }
            )
            .is_err()
        );
    }
    for limit in [0.0, 1.5, 1001.0] {
        assert!(
            db.list_output_events(
                "a",
                OutputEventPage {
                    after: None,
                    limit: Some(limit)
                }
            )
            .is_err()
        );
    }
    for id in [
        String::new(),
        "a\n".into(),
        "a\u{7f}".into(),
        "🦊".repeat(128),
    ] {
        assert!(db.append_output_event(&skipped(&id, "")).is_err());
        assert!(
            db.list_output_events(&id, OutputEventPage::default())
                .is_err()
        );
    }
    let id = format!("{}a", "🦊".repeat(127));
    assert_eq!(db.append_output_event(&skipped(&id, "")).unwrap(), 1);
    assert_eq!(
        db.list_output_events(
            &id,
            OutputEventPage {
                after: Some(0.0),
                limit: Some(1.0)
            }
        )
        .unwrap()
        .len(),
        1
    );
}

#[test]
#[ignore = "Bun interoperability only; run parity/verify/wire-events.ts"]
fn exchange_wire_events() {
    let root = PathBuf::from(
        std::env::var_os("REVU_WIRE_EVENT_ROOT")
            .expect("script-owned temporary directory required"),
    );
    assert!(root.is_absolute() && root.is_dir());
    assert!(
        root.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("revu-wire-events-")
    );
    let path = root.join("events.db");
    assert!(path.is_file());
    let db = StateDb::open(path).unwrap();
    let rows = db
        .list_output_events("ts-run", OutputEventPage::default())
        .unwrap();
    let expected = [
        skipped("ts-run", "first é").to_json(),
        skipped("ts-run", "second 🦊").to_json(),
        format!(
            r#"{{"type":"task.completed","reviewer":"correctness","chunk":0,"sample":0,"completed":1,"total":1,"duration_ms":0,"findings_n":0,"remaining_est_ms":0,"cost_usd":1.9317589319748704e-10,"ts":"{TS}","run_id":"ts-run"}}"#
        ),
        format!(
            r#"{{"type":"run.completed","stats":{{"findings_n":0,"bench_recall":0.000001}},"exit_code":0,"ts":"{TS}","run_id":"ts-run"}}"#
        ),
    ];
    assert_eq!(
        rows.iter().map(|row| row.sequence).collect::<Vec<_>>(),
        [1, 2, 3, 4]
    );
    assert_eq!(
        rows.iter()
            .map(|row| row.event.to_json())
            .collect::<Vec<_>>(),
        expected
    );
    assert!(
        db.list_output_events("rust-run", OutputEventPage::default())
            .unwrap()
            .is_empty()
    );
    for (index, json) in expected.iter().enumerate() {
        let event = OutputEvent::from_json(&json.replace("ts-run", "rust-run")).unwrap();
        assert_eq!(db.append_output_event(&event).unwrap(), (index + 1) as u64);
    }
}
