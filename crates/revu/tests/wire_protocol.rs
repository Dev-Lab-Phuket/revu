use std::{
    cell::{Cell, RefCell},
    io::{self, Write},
};

use revu_core::{runner::RunUsage, types::Finding};
use revu_engine::{
    output::protocol::{
        AskCitation, AskCompleted, AskStatus, FinalJsonOutput, JsonEventSink,
        MAX_OUTPUT_EVENT_BYTES, OutputEvent, OutputPlan, OutputProfile, OutputRun, OutputRunMode,
        serialize_event_replay, serialize_final_json, write_final_json,
    },
    state::{StateDb, db::events::OutputEventPage},
};
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::{Value, json};

const TS: &str = "2025-02-03T04:05:06.789Z";
const ID: &str = "wire-run-01";
const FINAL: &str = r#"{"run":{"id":"r","mode":"changes","repo":"o/r"},"profile":{"name":"standard","reason":"fixture"},"plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0},"findings":[],"skipped":{},"stats":{"findings_n":0,"chunks_reused":0},"exit_code":0}"#;

mod wire_fixtures;
use wire_fixtures::{compare, fixture};

fn value(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap()
}

fn start() -> Value {
    json!({"type":"run.started","mode":"changes","repo":"o/r","profile":"standard","reason":"fixture",
        "plan":{"chunks":0,"reviewers":[],"samples":{},"review_runs":0}})
}

fn terminal(stats: &Value) -> Value {
    json!({"type":"run.completed","exit_code":0,"stats":stats})
}

fn task() -> Value {
    json!({"type":"task.completed","reviewer":"correctness","chunk":0,"sample":0,"completed":1,"total":1,
        "duration_ms":0,"findings_n":0,"remaining_est_ms":0})
}

fn ask() -> AskCompleted {
    AskCompleted {
        status: AskStatus::Completed,
        repo: Some("o/r".into()),
        pr: Some(1),
        model: None,
        base_sha: None,
        head_sha: None,
        answer: "Café 🦊".into(),
        citations: vec![AskCitation {
            path: "a.rs".into(),
            line: 2,
            end_line: Some(3),
            quote: None,
        }],
        dropped_citations: 0,
        uncited: false,
        answer_truncated: false,
        limitations: vec![],
        usage: RunUsage::default(),
        usage_detail_complete: None,
        cost_usd: 0.0,
        cost_complete: true,
        message: None,
        exit_code: 0,
    }
}

fn assert_final_and_terminal(stats: &Value, valid: bool) {
    let mut f = value(FINAL);
    f["stats"] = stats.clone();
    let mut stdout = Vec::new();
    assert_eq!(write_final_json(&mut stdout, &f).is_ok(), valid);
    assert_eq!(!stdout.is_empty(), valid);
    let calls = RefCell::new(Vec::new());
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
    sink.set_persistence(|event| {
        calls.borrow_mut().push(event.kind());
        Ok::<_, String>(())
    });
    sink.emit(&start()).unwrap();
    assert_eq!(sink.emit(&terminal(stats)).is_ok(), valid);
    if !valid {
        assert_eq!(calls.borrow().len(), 1);
        sink.emit(&terminal(&json!({"findings_n":0}))).unwrap();
    }
    assert_eq!(calls.borrow().len(), 2);
    assert_eq!(
        String::from_utf8(sink.into_writer())
            .unwrap()
            .lines()
            .count(),
        2
    );
}

#[test]
fn wire_protocol_final_bytes_and_explicit_null() {
    #[derive(Serialize)]
    struct Stats {
        findings_n: u64,
        chunks_reused: u64,
    }
    let empty = FinalJsonOutput::<_, Value> {
        run: OutputRun {
            id: "r".into(),
            mode: OutputRunMode::Changes,
            repo: "o/r".into(),
            pr: None,
            base_sha: None,
            head_sha: None,
        },
        profile: OutputProfile {
            name: "standard".into(),
            reason: "fixture".into(),
        },
        plan: OutputPlan {
            chunks: 0,
            reviewers: vec![],
            samples: serde_json::from_value(json!({"correctness":0,"guidelines":0,"security":0}))
                .unwrap(),
            review_runs: 0,
        },
        findings: vec![],
        skipped: Default::default(),
        stats: Stats {
            findings_n: 0,
            chunks_reused: 0,
        },
        documentation: None,
        exit_code: 0,
        reviewed_files: None,
        nothing_reviewed: None,
        status: None,
    };
    // The core samples DTO emits its three defined counters even when zero.
    let expected = FINAL.replace(
        r#""samples":{}"#,
        r#""samples":{"correctness":0,"guidelines":0,"security":0}"#,
    );
    assert_eq!(serialize_final_json(&empty).unwrap(), expected);
    let mut stdout = Vec::new();
    write_final_json(&mut stdout, &empty).unwrap();
    assert_eq!(stdout, format!("{expected}\n").into_bytes());

    #[derive(Serialize)]
    struct Cost {
        findings_n: u64,
        cost_usd: Option<f64>,
        cost_complete: bool,
        chunks_reused: u64,
        bench_recall: f64,
        bench_precision: f64,
        bench_coverage: f64,
    }
    let rendered = serialize_final_json(&FinalJsonOutput {
        run: empty.run,
        profile: empty.profile,
        plan: empty.plan,
        findings: empty.findings,
        skipped: empty.skipped,
        documentation: empty.documentation,
        exit_code: empty.exit_code,
        reviewed_files: empty.reviewed_files,
        nothing_reviewed: empty.nothing_reviewed,
        status: empty.status,
        stats: Cost {
            findings_n: 0,
            cost_usd: None,
            cost_complete: false,
            chunks_reused: 0,
            bench_recall: 1e-6,
            bench_precision: 1e-7,
            bench_coverage: -0.0,
        },
    })
    .unwrap();
    assert!(rendered.contains(r#""cost_usd":null,"cost_complete":false,"chunks_reused":0,"bench_recall":0.000001,"bench_precision":1e-7,"bench_coverage":0"#));
}

#[test]
fn wire_protocol_matches_typescript_final_stream_and_replay_bytes() {
    let final_bytes = fixture("protocol/final.json");
    let final_value: Value = serde_json::from_slice(&final_bytes).unwrap();
    #[derive(Serialize)]
    struct Stats {
        findings_n: u64,
        cost_usd: f64,
        cost_complete: bool,
        chunks_reused: u64,
    }
    let mut actual = FinalJsonOutput::<_, revu_engine::output::documentation::DocumentationOutput> {
        run: serde_json::from_value(final_value["run"].clone()).unwrap(),
        profile: serde_json::from_value(final_value["profile"].clone()).unwrap(),
        plan: serde_json::from_value(final_value["plan"].clone()).unwrap(),
        findings: serde_json::from_value::<Vec<Finding>>(final_value["findings"].clone()).unwrap(),
        skipped: serde_json::from_value(final_value["skipped"].clone()).unwrap(),
        stats: Stats {
            findings_n: 1,
            cost_usd: 2.675,
            cost_complete: false,
            chunks_reused: 0,
        },
        documentation: None,
        exit_code: 1,
        reviewed_files: Some(1),
        nothing_reviewed: Some(false),
        status: Some(revu_engine::output::protocol::CompletionStatus::Partial),
    };
    compare(
        "protocol/final.json",
        serialize_final_json(&actual).unwrap().as_bytes(),
    );
    actual.documentation =
        Some(revu_engine::output::documentation::DocumentationOutput::empty(true));
    let mut expected = std::str::from_utf8(&final_bytes)
        .unwrap()
        .trim_end()
        .to_owned();
    assert_eq!(expected.pop(), Some('}'));
    expected.push_str(r#","documentation":{"schema_version":1,"enabled":true,"citations":[],"evidence":[],"omitted":{"citations":0,"evidence":0}}}"#);
    assert_eq!(serialize_final_json(&actual).unwrap(), expected);
    #[derive(Serialize)]
    struct Start<'a> {
        r#type: &'a str,
        mode: &'a str,
        repo: &'a str,
        profile: &'a str,
        reason: &'a str,
        plan: &'a OutputPlan,
    }
    #[derive(Serialize)]
    struct Stage<'a> {
        r#type: &'a str,
        stage: &'a str,
    }
    struct Counts;
    impl Serialize for Counts {
        fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
            let mut map = serializer.serialize_map(Some(4))?;
            for (key, n) in [("z", 1), ("10", 2), ("2", 3), ("a", 4)] {
                map.serialize_entry(key, &n)?;
            }
            map.end()
        }
    }
    #[derive(Serialize)]
    struct StageDone<'a> {
        r#type: &'a str,
        stage: &'a str,
        counts: Counts,
    }
    #[derive(Serialize)]
    struct Complete<'a> {
        r#type: &'a str,
        stats: &'a Stats,
        exit_code: u8,
        reviewed_files: u8,
        status: &'a str,
    }
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new(
        ID,
        || TS.into(),
        Vec::new(),
        |message: &str| panic!("{message}"),
    );
    sink.emit(&Start {
        r#type: "run.started",
        mode: "changes",
        repo: &actual.run.repo,
        profile: &actual.profile.name,
        reason: &actual.profile.reason,
        plan: &actual.plan,
    })
    .unwrap();
    sink.attach_state(&db);
    sink.emit(&Stage {
        r#type: "stage.started",
        stage: "review",
    })
    .unwrap();
    sink.emit(&StageDone {
        r#type: "stage.completed",
        stage: "review",
        counts: Counts,
    })
    .unwrap();
    sink.emit(&Complete {
        r#type: "run.completed",
        stats: &actual.stats,
        exit_code: 1,
        reviewed_files: 1,
        status: "partial",
    })
    .unwrap();
    compare("protocol/events.ndjson", &sink.into_writer());
    let replay = db
        .list_output_events(ID, OutputEventPage::default())
        .unwrap();
    compare(
        "protocol/replay.json",
        serialize_event_replay(&replay).as_bytes(),
    );
    let lengths: Value = serde_json::from_slice(&fixture("protocol/lengths.json")).unwrap();
    let event: OutputEvent = serde_json::from_value(lengths["event"].clone()).unwrap();
    assert_eq!(
        event.to_json().len() as u64,
        lengths["event_bytes"].as_u64().unwrap()
    );
}

#[test]
fn wire_protocol_final_and_text_modes_record_without_streaming_ndjson() {
    use revu_core::output::wire::OutputFormat;

    for format in [OutputFormat::Json, OutputFormat::Text] {
        let db = StateDb::open(":memory:").unwrap();
        let mut sink = JsonEventSink::for_format(
            format,
            ID,
            || TS.into(),
            Vec::new(),
            |msg| {
                panic!("unexpected diagnostic: {msg}");
            },
        );
        sink.emit(&start()).unwrap();
        sink.attach_state(&db);
        sink.emit(&terminal(&json!({"findings_n": 0}))).unwrap();
        assert!(sink.into_writer().is_empty());
        let rows = db
            .list_output_events(ID, OutputEventPage::default())
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].sequence, 1);
        assert_eq!(
            rows[0].event.kind(),
            revu_engine::output::protocol::EventKind::RunStarted
        );
        assert_eq!(rows[1].sequence, 2);
        assert_eq!(
            rows[1].event.kind(),
            revu_engine::output::protocol::EventKind::RunCompleted
        );
    }
}

#[test]
fn wire_protocol_rejects_invalid_status_task_counts_and_independent_coverage() {
    for (key, bad) in [
        ("status", json!("failed")),
        ("reviewed_files", json!(-1)),
        ("reviewed_files", json!(1.5)),
        ("reviewed_files", json!(9_007_199_254_740_992u64)),
        ("nothing_reviewed", json!("false")),
        ("nothing_reviewed", Value::Null),
        ("documentation", json!({"schema_version": 1})),
    ] {
        let mut f = value(FINAL);
        f[key] = bad;
        let mut stdout = Vec::new();
        assert!(write_final_json(&mut stdout, &f).is_err(), "{key}");
        assert!(stdout.is_empty());
    }
    let mut f = value(FINAL);
    f["reviewed_files"] = json!(2);
    f["nothing_reviewed"] = json!(true);
    assert!(serialize_final_json(&f).is_ok());
    for (planned, completed, successful, failed, valid) in
        [(2, 1, 0, 1, true), (1, 2, 1, 1, false), (3, 2, 2, 1, false)]
    {
        assert_final_and_terminal(
            &json!({"findings_n":0,"task_counts":{
            "planned":planned,"completed":completed,"successful":successful,"failed":failed}}),
            valid,
        );
    }
}

#[test]
fn wire_protocol_completed_stats_apply_runtime_bounds_not_just_schema() {
    let check = json!({"tool":"tool","status":"ok","findings_n":0});
    for n in [100, 101] {
        assert_final_and_terminal(
            &json!({"findings_n":0,"static_checks":vec![check.clone();n]}),
            n == 100,
        );
    }
    let mut checks = vec![json!({"tool":"tool","status":"ok","findings_n":0,"detail":""}); 60];
    let mut budget = 65_536 - serde_json::to_vec(&checks).unwrap().len();
    for check in &mut checks {
        let n = (budget / 3).min(499);
        check["detail"] = json!("界".repeat(n));
        budget -= 3 * n;
    }
    let last = checks.last_mut().unwrap();
    last["detail"] = json!(format!(
        "{}{}",
        last["detail"].as_str().unwrap(),
        "x".repeat(budget)
    ));
    assert_eq!(serde_json::to_vec(&checks).unwrap().len(), 65_536);
    assert_final_and_terminal(&json!({"findings_n":0,"static_checks":checks}), true);
    let last = checks.last_mut().unwrap();
    last["detail"] = json!(format!("{}x", last["detail"].as_str().unwrap()));
    assert_eq!(serde_json::to_vec(&checks).unwrap().len(), 65_537);
    assert_final_and_terminal(&json!({"findings_n":0,"static_checks":checks}), false);

    for (a, b) in [
        ("tasks_reused", "tasks_total"),
        ("prefix_cache_hits", "prefix_cache_measured"),
    ] {
        for (left, right, valid) in [
            (None, None, true),
            (Some(1), None, false),
            (None, Some(1), false),
            (Some(2), Some(1), false),
            (Some(1), Some(1), true),
        ] {
            let mut s = json!({"findings_n":0});
            if let Some(n) = left {
                s[a] = json!(n);
            }
            if let Some(n) = right {
                s[b] = json!(n);
            }
            assert_final_and_terminal(&s, valid);
        }
    }
    for (mode, decision, reason, blocking, valid) in [
        ("shadow", "would_approve", "no_blocking_findings", 0, true),
        ("live", "would_approve", "no_blocking_findings", 0, false),
        ("shadow", "would_approve", "no_blocking_findings", 1, false),
        ("live", "live_blocked", "live_unsupported", 5, true),
        ("live", "live_blocked", "run_failed", 5, false),
        ("shadow", "not_eligible", "blocking_findings", 1, true),
        ("shadow", "not_eligible", "blocking_findings", 0, false),
        ("shadow", "not_eligible", "run_partial", 0, true),
        ("shadow", "not_eligible", "live_unsupported", 1, false),
    ] {
        assert_final_and_terminal(
            &json!({"findings_n":0,"approval":{"mode":mode,"decision":decision,"reason":reason,"blocking":blocking}}),
            valid,
        );
    }
    for (key, bad) in [
        ("usage", json!({"input":1})),
        (
            "cost_components",
            json!({"api":{"cost_usd":-1,"cost_complete":true}}),
        ),
        (
            "stage_attempts",
            json!([{"stage":"review","model":"m","usage":{}}]),
        ),
        ("instances", json!([{"provenance":{"unknown":true}}])),
    ] {
        let mut stats = json!({"findings_n":0});
        stats[key] = bad;
        assert_final_and_terminal(&stats, false);
    }
}

#[test]
fn wire_protocol_lifecycle_rejections_do_not_mutate_stdout_or_persistence() {
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
    sink.attach_state(&db);
    for bad in [
        json!({"type":"unknown"}),
        json!({"type":"heartbeat"}),
        json!({"type":"run.started"}),
    ] {
        assert!(sink.emit(&bad).is_err());
    }
    sink.emit(&start()).unwrap();
    assert!(sink.emit(&start()).is_err());
    for bad in [
        json!({"type":"heartbeat","turns":-1}),
        json!({"type":"heartbeat","max_turns":0}),
        json!({"type":"heartbeat","run_id":"bad\n"}),
        json!({"type":"heartbeat","task_id":"🦊".repeat(128)}),
        json!({"type":"documentation.updated","documentation":{}}),
    ] {
        assert!(sink.emit(&bad).is_err());
    }
    let mut t = task();
    for (k, bad) in [
        ("failed", json!(1)),
        ("reused", json!("true")),
        ("timed_out", json!(0)),
        ("cost_complete", json!(0)),
        ("usage_detail_complete", json!(0)),
        ("completed", json!(2)),
        ("usage", json!({"input":-1})),
        ("cost_components", json!({"unknown":true})),
        ("stage_attempts", json!([{}])),
        ("provenance", json!({"unknown":true})),
    ] {
        t[k] = bad;
        assert!(sink.emit(&t).is_err(), "{k}");
        t = task();
    }
    let id = format!("gate:{}", "f".repeat(64));
    t["failure"] = json!({"stage":"gate","task_id":id,"model":"m","transport_code":"protocol","protocol_origin":"sse-event-type","protocol_event":"missing"});
    assert!(sink.emit(&t).is_err());
    t["failed"] = json!(true);
    t["model"] = json!("m");
    t["task_id"] = json!(id);
    t["classification"] = json!("gate");
    sink.emit(&t).unwrap();
    sink.emit(&json!({"type":"heartbeat","turns":0,"max_turns":1}))
        .unwrap();
    let mut done = terminal(&json!({"findings_n":0}));
    done["status"] = json!("aborted");
    assert!(sink.emit(&done).is_err());
    done.as_object_mut().unwrap().remove("status");
    done["run_id"] = json!("wrong-run");
    assert!(sink.emit(&done).is_err());
    assert!(
        db.list_output_events("wrong-run", Default::default())
            .unwrap()
            .is_empty()
    );
    done.as_object_mut().unwrap().remove("run_id");
    sink.emit(&done).unwrap();
    assert!(sink.emit(&json!({"type":"heartbeat"})).is_err());
    let stdout = String::from_utf8(sink.into_writer()).unwrap();
    let events: Vec<Value> = stdout.lines().map(value).collect();
    let rows = db.list_output_events(ID, Default::default()).unwrap();
    assert_eq!(
        events
            .iter()
            .map(|e| e["type"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [
            "run.started",
            "task.completed",
            "heartbeat",
            "run.completed"
        ]
    );
    assert_eq!(
        rows.iter().map(|e| e.sequence).collect::<Vec<_>>(),
        [1, 2, 3, 4]
    );
    assert!(events.last().unwrap().get("status").is_none());
}

#[test]
fn wire_protocol_replay_uses_same_numbers_as_ndjson() {
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |m: &str| panic!("{m}"));
    sink.attach_state(&db);
    sink.emit(&start()).unwrap();
    let mut task = task();
    task["cost_usd"] = json!(1.9317589319748704e-10_f64);
    sink.emit(&task).unwrap();
    sink.emit(&terminal(&json!({"findings_n":0, "bench_recall":1e-6})))
        .unwrap();
    let stdout = String::from_utf8(sink.into_writer()).unwrap();
    let lines: Vec<_> = stdout.lines().collect();
    assert_eq!(lines.len(), 3);
    assert!(lines[1].contains(r#""cost_usd":1.9317589319748704e-10"#));
    assert!(lines[2].contains(r#""bench_recall":0.000001"#));
    let replay = db.list_output_events(ID, Default::default()).unwrap();
    assert_eq!(
        serialize_event_replay(&replay),
        format!(
            r#"[{{"sequence":1,"event":{}}},{{"sequence":2,"event":{}}},{{"sequence":3,"event":{}}}]"#,
            lines[0], lines[1], lines[2]
        )
    );
}

#[test]
fn wire_protocol_broken_pipe_does_not_advance_lifecycle_or_persist() {
    struct Writer<'a> {
        fail: &'a Cell<bool>,
        bytes: Vec<u8>,
    }
    impl Write for Writer<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            if self.fail.get() {
                return Err(io::ErrorKind::BrokenPipe.into());
            }
            self.bytes.write(bytes)
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let fail = Cell::new(true);
    let db = StateDb::open(":memory:").unwrap();
    let mut sink = JsonEventSink::new(
        ID,
        || TS.into(),
        Writer {
            fail: &fail,
            bytes: Vec::new(),
        },
        |m: &str| panic!("{m}"),
    );
    sink.attach_state(&db);
    let assert_broken_pipe = |result| {
        assert!(matches!(result,
            Err(revu_engine::output::protocol::ProtocolError::Io(e)) if e.kind() == io::ErrorKind::BrokenPipe
        ))
    };
    let rows = || db.list_output_events(ID, Default::default()).unwrap();
    assert_broken_pipe(sink.emit(&start()));
    assert!(rows().is_empty());
    fail.set(false);
    sink.emit(&start()).unwrap();
    let done = terminal(&json!({"findings_n":0}));
    fail.set(true);
    assert_broken_pipe(sink.emit(&done));
    assert_eq!(rows().len(), 1);
    fail.set(false);
    sink.emit(&done).unwrap();
    let stdout = String::from_utf8(sink.into_writer().bytes).unwrap();
    assert_eq!(rows().len(), 2);
    assert_eq!(
        rows().iter().map(|r| r.event.to_json()).collect::<Vec<_>>(),
        stdout.lines().collect::<Vec<_>>()
    );
}

#[test]
fn wire_protocol_progress_and_documentation_use_reference_envelopes() {
    use revu_engine::output::documentation::DocumentationOutput;
    #[derive(Serialize)]
    struct Transition<'a> {
        r#type: &'a str,
        reviewer: &'a str,
        chunk: u64,
        sample: u64,
    }
    #[derive(Serialize)]
    struct Retry<'a> {
        r#type: &'a str,
        reviewer: &'a str,
        attempt: u64,
        reason: &'a str,
    }
    #[derive(Serialize)]
    struct Heartbeat<'a> {
        r#type: &'a str,
        stage: &'a str,
        elapsed_ms: u64,
        turns: u64,
        max_turns: u64,
    }
    #[derive(Serialize)]
    struct FindingAdded<'a> {
        r#type: &'a str,
        finding: Finding,
    }
    #[derive(Serialize)]
    struct Documentation {
        r#type: &'static str,
        documentation: DocumentationOutput,
    }
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
    sink.emit(&start()).unwrap();
    let mut expected = Vec::new();
    for kind in ["task.started", "task.failed", "task.skipped", "task.reused"] {
        sink.emit(&Transition {
            r#type: kind,
            reviewer: "correctness",
            chunk: 0,
            sample: 1,
        })
        .unwrap();
        expected.push(format!(
            r#"{{"type":"{kind}","reviewer":"correctness","chunk":0,"sample":1"#
        ));
    }
    let finding = r#"{"id":"f","source":"correctness","kind":"bug","severity":"high","file":"café.rs","line":2,"title":"Check","body":"Body","confidence":1,"verdict":"real"}"#;
    sink.emit(&FindingAdded {
        r#type: "finding.added",
        finding: serde_json::from_str(finding).unwrap(),
    })
    .unwrap();
    expected.push(format!(r#"{{"type":"finding.added","finding":{finding}"#));
    sink.emit(&Retry {
        r#type: "retry",
        reviewer: "correctness",
        attempt: 1,
        reason: "again",
    })
    .unwrap();
    expected.push(
        r#"{"type":"retry","reviewer":"correctness","attempt":1,"reason":"again""#.to_owned(),
    );
    sink.emit(&Heartbeat {
        r#type: "heartbeat",
        stage: "review",
        elapsed_ms: 100,
        turns: 1,
        max_turns: 2,
    })
    .unwrap();
    expected.push(
        r#"{"type":"heartbeat","stage":"review","elapsed_ms":100,"turns":1,"max_turns":2"#
            .to_owned(),
    );
    let doc = DocumentationOutput::empty(true);
    sink.emit(&Documentation {
        r#type: "documentation.updated",
        documentation: doc,
    })
    .unwrap();
    expected.push(r#"{"type":"documentation.updated","documentation":{"schema_version":1,"enabled":true,"citations":[],"evidence":[],"omitted":{"citations":0,"evidence":0}}"#.to_owned());
    sink.emit(&terminal(&json!({"findings_n":0}))).unwrap();
    let output = String::from_utf8(sink.into_writer()).unwrap();
    let lines: Vec<_> = output.lines().collect();
    assert_eq!(lines.len(), expected.len() + 2);
    for (actual, prefix) in lines[1..lines.len() - 1].iter().zip(expected) {
        assert_eq!(
            *actual,
            format!(r#"{prefix},"ts":"{TS}","run_id":"{ID}"}}"#)
        );
    }
}

#[test]
fn wire_protocol_success_partial_refused_skipped_failed_and_aborted_terminals() {
    let stats = json!({"findings_n":0});
    for (skipped, event) in [
        (false, terminal(&stats)),
        (
            false,
            json!({"type":"run.completed","stats":stats,"status":"partial","exit_code":1}),
        ),
        (
            false,
            json!({"type":"run.completed","stats":{"findings_n":0,"refusal":{"planned":2,"max":1,"reason":"size"}},"exit_code":2}),
        ),
        (true, terminal(&stats)),
        (
            false,
            json!({"type":"run.failed","stats":stats,"error":"failed"}),
        ),
        (
            false,
            json!({"type":"run.failed","stats":{"findings_n":0,"task_counts":{"planned":2,"completed":1,"successful":0,"failed":1}},"status":"aborted","error":"aborted"}),
        ),
    ] {
        let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
        sink.emit(&start()).unwrap();
        if skipped {
            sink.emit(&json!({"type":"run.skipped","reason":"empty"}))
                .unwrap();
        }
        if event["status"] == "aborted" {
            assert!(
                sink.emit(
                    &json!({"type":"run.failed","stats":stats,"status":"aborted","error":"aborted"})
                )
                .is_err()
            );
        }
        sink.emit(&event).unwrap();
        assert!(sink.emit(&terminal(&stats)).is_err());
        let stdout = String::from_utf8(sink.into_writer()).unwrap();
        let output: Vec<_> = stdout.lines().map(value).collect();
        assert_eq!(output.len(), if skipped { 3 } else { 2 });
        assert_eq!(output[0]["type"], "run.started");
        if skipped {
            assert_eq!(output[1]["type"], "run.skipped");
        }
        let mut expected = event;
        expected["run_id"] = json!(ID);
        expected["ts"] = json!(TS);
        assert_eq!(output.last().unwrap(), &expected);
    }
}

#[test]
fn wire_protocol_ask_checks_and_stdout_byte_limit() {
    let base = ask();
    for code in [0, 1, 2, 130, 3] {
        let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
        let mut payload = base.clone();
        payload.exit_code = code;
        assert_eq!(sink.emit_ask(&payload).is_ok(), code != 3);
        if code != 3 {
            assert!(sink.emit(&start()).is_err());
        }
        let stdout = sink.into_writer();
        if code == 3 {
            assert!(stdout.is_empty());
        } else {
            let expected = format!(
                "{}{}{}",
                r#"{"status":"completed","run_id":"wire-run-01","repo":"o/r","pr":1,"answer":"Café 🦊","citations":[{"path":"a.rs","line":2,"end_line":3}],"dropped_citations":0,"uncited":false,"answer_truncated":false,"limitations":[],"usage":{"input":0,"cache_read":0,"cache_write":0,"output":0,"reasoning":0,"turns":0},"cost_usd":0,"cost_complete":true,"exit_code":"#,
                code,
                ",\"type\":\"ask.completed\",\"ts\":\"2025-02-03T04:05:06.789Z\"}\n"
            );
            assert_eq!(stdout, expected.as_bytes());
            let output = value(std::str::from_utf8(&stdout).unwrap());
            assert_eq!(output["type"], "ask.completed");
            assert_eq!(output["exit_code"], code);
        }
    }
    let mut raw = serde_json::to_value(&base).unwrap();
    raw["type"] = json!("ask.completed");
    for (key, bad) in [
        ("answer", json!("🦊".repeat(4001))),
        ("answer", json!("bad\u{7f}")),
        ("citations", json!([{"path":"a\n","line":2}])),
        ("citations", json!([{"path":"a","line":2,"end_line":1}])),
        ("citations", json!([{"path":"a","line":1.5}])),
        ("citations", json!([{"path":"a","line":2,"quote":5}])),
        ("usage", json!({"input":2})),
        ("uncited", json!(0)),
        ("cost_usd", json!(null)),
    ] {
        let mut bad_event = raw.clone();
        bad_event[key] = bad;
        let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
        assert!(sink.emit(&bad_event).is_err(), "{key}");
        assert!(sink.into_writer().is_empty());
    }
    let mut payload = base;
    payload.limitations.push(String::new());
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
    sink.emit_ask(&payload).unwrap();
    let n = MAX_OUTPUT_EVENT_BYTES - (sink.into_writer().len() - 1);
    payload.limitations[0] = format!("{}{}", "é".repeat(n / 2), "x".repeat(n % 2));
    let mut sink = JsonEventSink::new(ID, || TS.into(), Vec::new(), |_: &str| ());
    payload.limitations[0].push('x');
    assert!(sink.emit_ask(&payload).is_err());
    payload.limitations[0].pop();
    sink.emit_ask(&payload).unwrap();
    assert_eq!(sink.into_writer().len(), MAX_OUTPUT_EVENT_BYTES + 1);
}

#[test]
fn wire_protocol_stream_only_and_pending_overflow_keep_streaming() {
    let written = Cell::new(0);
    struct CountLines<'a>(&'a Cell<usize>);
    impl Write for CountLines<'_> {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            self.0
                .set(self.0.get() + bytes.iter().filter(|&&b| b == b'\n').count());
            Ok(bytes.len())
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }
    let progress = json!({"type":"run.skipped","reason":"x".repeat(128 * 1024)});
    let terminal = terminal(&json!({"findings_n":0}));
    let mut stream = JsonEventSink::stream_only(
        ID,
        || TS.into(),
        CountLines(&written),
        |m: &str| panic!("{m}"),
    );
    stream.emit(&start()).unwrap();
    stream.emit(&progress).unwrap();
    stream.set_persistence(|_| -> Result<(), String> { panic!("stream-only persisted") });
    stream.emit(&terminal).unwrap();
    assert_eq!(written.get(), 3);

    let warnings = RefCell::new(Vec::new());
    for progress in [progress, json!({"type":"heartbeat"})] {
        written.set(0);
        warnings.borrow_mut().clear();
        let count = if progress["type"] == "heartbeat" {
            256
        } else {
            8
        };
        let mut pending = JsonEventSink::new(
            ID,
            || TS.into(),
            CountLines(&written),
            |m: &str| warnings.borrow_mut().push(m.to_owned()),
        );
        pending.emit(&start()).unwrap();
        for _ in 0..count {
            pending.emit(&progress).unwrap();
        }
        pending
            .set_persistence(|_| -> Result<(), String> { panic!("incomplete buffer persisted") });
        pending.emit(&terminal).unwrap();
        assert_eq!(written.get(), count + 2);
        assert_eq!(
            warnings.borrow().as_slice(),
            ["warning: event persistence unavailable: pending event buffer limit exceeded"]
        );
    }
}

#[test]
fn wire_protocol_late_persistence_size_and_failure_do_not_interrupt_stdout() {
    let db = StateDb::open(":memory:").unwrap();
    let warnings = RefCell::new(Vec::new());
    let mut sink = JsonEventSink::new(
        ID,
        || TS.into(),
        Vec::new(),
        |m: &str| warnings.borrow_mut().push(m.to_owned()),
    );
    sink.emit(&start()).unwrap();
    let skipped = |reason| json!({"type":"run.skipped","reason":reason});
    let base = OutputEvent::new(TS, ID, &skipped(String::new()))
        .unwrap()
        .to_json()
        .len();
    let n = MAX_OUTPUT_EVENT_BYTES - base;
    let exact = format!("{}{}", "é".repeat(n / 2), "x".repeat(n % 2));
    sink.emit(&skipped(exact.clone())).unwrap();
    sink.emit(&skipped(format!("{exact}x"))).unwrap();
    sink.attach_state(&db);
    sink.emit(&skipped(format!("{exact}x"))).unwrap();
    sink.emit(&terminal(&json!({"findings_n":0}))).unwrap();
    let stdout = String::from_utf8(sink.into_writer()).unwrap();
    let lines: Vec<_> = stdout.lines().collect();
    assert_eq!(lines.len(), 5);
    assert_eq!(lines[1].len(), MAX_OUTPUT_EVENT_BYTES);
    assert_eq!(lines[2].len(), MAX_OUTPUT_EVENT_BYTES + 1);
    assert_eq!(lines[3].len(), MAX_OUTPUT_EVENT_BYTES + 1);
    assert_eq!(warnings.borrow().len(), 1);
    let rows = db.list_output_events(ID, Default::default()).unwrap();
    assert_eq!(
        rows.iter().map(|e| e.sequence).collect::<Vec<_>>(),
        [1, 2, 3]
    );
    assert_eq!(
        rows.iter().map(|r| r.event.to_json()).collect::<Vec<_>>(),
        [lines[0], lines[1], lines[4]]
    );

    let failed = StateDb::open(":memory:").unwrap();
    let warnings = RefCell::new(Vec::new());
    let attempts = RefCell::new(0);
    let mut sink = JsonEventSink::new(
        ID,
        || TS.into(),
        Vec::new(),
        |m: &str| warnings.borrow_mut().push(m.to_owned()),
    );
    sink.emit(&start()).unwrap();
    sink.emit(&json!({"type":"heartbeat"})).unwrap();
    sink.emit(&skipped("not persisted".into())).unwrap();
    sink.set_persistence(|event| {
        *attempts.borrow_mut() += 1;
        if *attempts.borrow() == 2 {
            return Err(format!("failure\n{}", "x".repeat(500)));
        }
        failed
            .append_output_event(event)
            .map(|_| ())
            .map_err(|e| e.to_string())
    });
    sink.set_persistence(|_| -> Result<(), String> { panic!("persistence resurrected") });
    sink.emit(&terminal(&json!({"findings_n":0}))).unwrap();
    let out = String::from_utf8(sink.into_writer()).unwrap();
    assert_eq!(
        out.lines()
            .map(|line| value(line)["type"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        ["run.started", "heartbeat", "run.skipped", "run.completed"]
    );
    assert_eq!(*attempts.borrow(), 2);
    assert_eq!(warnings.borrow().len(), 1);
    assert!(!warnings.borrow()[0].contains('\n'));
    assert!(warnings.borrow()[0].len() < 250);
    assert_eq!(
        failed
            .list_output_events(ID, Default::default())
            .unwrap()
            .len(),
        1
    );
}
