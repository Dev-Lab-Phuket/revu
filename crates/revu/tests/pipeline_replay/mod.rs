use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    path::Path,
    sync::mpsc,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use revu_core::test_support::{ChildLimits, TestContext};
use serde::Deserialize;
use serde_json::{Value, json};

mod pr_fixcheck;
pub(super) use pr_fixcheck::run as pr_fixcheck;

const LOCAL: &str = include_str!("../../../../parity/pipeline/local.json");
const PR: &str = include_str!("../../../../parity/pipeline/pr.json");
const VARIANTS: &str = include_str!("../../../../parity/pipeline/local-variants.json");
const CONFIG: &str = include_str!("../../../../parity/local/shared/base.toml");
const SETUP: &str = include_str!("../../../../parity/local/shared/fixture.sh");

#[derive(Deserialize)]
struct Case {
    name: String,
    args: Vec<String>,
    status: i32,
    stdout: String,
    requests: Vec<String>,
    review: String,
    sticky: String,
}

#[derive(Clone, Copy, Default)]
enum Reply {
    #[default]
    Replay,
    Malformed,
    Markup,
    Verified {
        pair: bool,
        verify_tokens: u64,
    },
    AbortWalkthrough,
    FailedVerification,
    CalibratedPr,
    GraphPr,
    Enabled,
    FixCheck,
}

struct Server {
    walkthrough_turn: mpsc::Receiver<()>,
    port: u16,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<Result<Vec<&'static str>>>>,
}

impl Server {
    fn start(pr: bool, reply: Reply) -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let stop = Arc::new(AtomicBool::new(false));
        let cancelled = stop.clone();
        let (turn, walkthrough_turn) = mpsc::channel();
        let worker = thread::spawn(move || {
            let mut requests = Vec::new();
            while !cancelled.load(Ordering::Acquire) {
                match listener.accept() {
                    Ok((socket, _)) => {
                        requests.extend(respond(socket, pr, reply, &turn)?);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(error) => return Err(error.into()),
                }
            }
            Ok(requests)
        });
        Ok(Self {
            walkthrough_turn,
            port,
            stop,
            worker: Some(worker),
        })
    }

    fn finish(&mut self) -> Result<Vec<&'static str>> {
        self.stop.store(true, Ordering::Release);
        self.worker
            .take()
            .context("listener already closed")?
            .join()
            .expect("fixture listener panicked")
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.worker.is_some() {
            let _ = self.finish();
        }
    }
}

fn respond(
    socket: TcpStream,
    pr: bool,
    reply: Reply,
    turn: &mpsc::Sender<()>,
) -> Result<Option<&'static str>> {
    // macOS may inherit nonblocking mode from the listener.
    socket.set_nonblocking(false)?;
    socket.set_read_timeout(Some(Duration::from_secs(3)))?;
    socket.set_write_timeout(Some(Duration::from_secs(3)))?;
    let mut reader = BufReader::new(socket);
    let mut request = String::new();
    match reader.read_line(&mut request) {
        Ok(0) => return Ok(None),
        Err(error)
            if request.is_empty()
                && matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
        {
            return Ok(None);
        }
        result => {
            result?;
        }
    }
    let mut length = None;
    for _ in 0..100 {
        let mut line = String::new();
        ensure!(
            reader.read_line(&mut line)? > 0,
            "truncated request headers"
        );
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = Some(value.trim().parse::<usize>()?);
        }
    }
    let length = if request.starts_with("GET ") {
        length.unwrap_or(0)
    } else {
        length.context("missing content length")?
    };
    ensure!(length <= 8 * 1024 * 1024, "request exceeds fixture limit");
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let path = request
        .split_ascii_whitespace()
        .nth(1)
        .context("missing path")?;
    if matches!(reply, Reply::CalibratedPr | Reply::Enabled) && path == "/health" {
        reply_json(
            reader.get_mut(),
            &json!({"ok":true,"model":"fixture-decision"}),
        )?;
        return Ok(Some("decision-health"));
    }
    ensure!(request.starts_with("POST "), "unexpected method: {request}");
    if matches!(reply, Reply::Enabled) && path == "/route" {
        let body: Value = serde_json::from_slice(&body)?;
        ensure!(
            body["questions"].get("gate").is_some(),
            "unexpected decision question"
        );
        reply_json(
            reader.get_mut(),
            &json!({"answers":{"gate":{"probabilities":{"full":0.4,"light":0.5,"skip":0.1}}}}),
        )?;
        return Ok(Some("decision-gate"));
    }
    if matches!(reply, Reply::CalibratedPr) && path == "/route" {
        let body: Value = serde_json::from_slice(&body)?;
        ensure!(
            body["questions"].get("gate").is_some(),
            "unexpected decision question"
        );
        reply_json(
            reader.get_mut(),
            &json!({"answers":{"gate":{"probabilities":{"full":0.01,"light":0.01,"skip":0.98}}}}),
        )?;
        return Ok(Some("decision-gate"));
    }
    if pr && path.starts_with("/v1/default/banks/") && path.ends_with("/memories/recall") {
        write!(
            reader.get_mut(),
            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )?;
        return Ok(Some("recall"));
    }
    ensure!(path == "/v1/chat/completions", "unexpected path: {path}");
    let body: Value = serde_json::from_slice(&body)?;
    ensure!(
        body["model"]
            == if pr {
                "fixture/reviewer"
            } else {
                "fixture-model"
            },
        "unexpected model"
    );
    let prompt = body["messages"]
        .as_array()
        .context("messages")?
        .iter()
        .find(|message| message["role"] == "user")
        .and_then(|m| m["content"].as_str())
        .context("user prompt")?;
    if matches!(reply, Reply::GraphPr) {
        ensure!(
            prompt.contains("GitNexus coverage:") && prompt.contains("linked-consumer.ts"),
            "missing pinned graph or linked consumer in the reviewer pack"
        );
        ensure!(
            !body["tools"].to_string().contains("gitnexus"),
            "context selection granted a reviewer tool"
        );
    }
    let walkthrough = prompt.contains("Summarize this comparison. Return strict JSON only");
    ensure!(
        !pr || !walkthrough || matches!(reply, Reply::Enabled),
        "walkthrough disabled for PR fixture"
    );
    let mut input_tokens = 10;
    let mut tool_call = false;
    let (stage, content) = if prompt.starts_with("You are a conservative review-routing classifier")
    {
        let file = if pr { "api.ts" } else { "sample.ts" };
        ensure!(prompt.contains(file), "gate has wrong file");
        (
            "gate",
            json!([{"path":file,"treatment":"light","reason":"Small fixture change"}]).to_string(),
        )
    } else if walkthrough {
        if matches!(reply, Reply::AbortWalkthrough) {
            if body["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|message| message["role"] == "tool")
            {
                let _ = turn.send(());
                // Keep the second turn in flight until the child receives its signal.
                let mut byte = [0];
                let _ = reader.read(&mut byte);
                return Ok(Some("walkthrough-continuation"));
            }
            tool_call = true;
        }
        ("walkthrough", match reply {
            Reply::Malformed => "not JSON".into(),
            Reply::Markup => r#"{"rows":[{"path":"sample.ts","change":"[Message](https://example.invalid)","reason":"![image](https://example.invalid/image.png)"}]}"#.into(),
            _ => json!({"rows":[{"path":if pr {"api.ts"} else {"sample.ts"},"change":"Updates value","reason":"Fixture change"}]}).to_string(),
        })
    } else if prompt.starts_with("# Documentation inventory") {
        let historical = matches!(reply, Reply::FixCheck);
        let stage = if historical {
            "fix-documentation"
        } else {
            "documentation"
        };
        let roster: Vec<Value> = prompt
            .lines()
            .find_map(|line| {
                let rows: Vec<Value> = serde_json::from_str(line).ok()?;
                rows.first()?
                    .get("candidate_id")?
                    .as_str()?
                    .strip_prefix(stage)
                    .is_some_and(|suffix| suffix.starts_with('-'))
                    .then_some(rows)
            })
            .context("inventory candidates")?;
        let rows: Vec<_> = roster.iter().map(|r| json!({"candidate_id":r["candidate_id"], "classification":"repository_only", "claims":[]})).collect();
        if historical {
            ensure!(roster.len() == 1 && roster[0]["body"] == "Historical issue");
            assert_eq!(
                roster[0]["task_ids"],
                json!([format!("fix:{}", pr_fixcheck::FP)])
            );
        }
        (stage, format!("```json\n{}\n```", json!(rows)))
    } else if prompt.starts_with("# Verify fixes") {
        ensure!(matches!(reply, Reply::FixCheck));
        ("fix-check", pr_fixcheck::verdict(prompt)?)
    } else if let Some(candidates) = prompt
        .strip_prefix("# Verify findings")
        .and_then(|p| p.split_once("## Candidates\n"))
    {
        input_tokens = match reply {
            Reply::Verified { verify_tokens, .. } => verify_tokens,
            _ => 10,
        };
        let candidates: Vec<Value> = serde_json::from_str(
            candidates
                .1
                .split_once("\n\n## Untrusted")
                .context("verifier candidates")?
                .0,
        )?;
        let evidence = candidates_prompt_evidence(prompt)?;
        let verdicts: Vec<_> = candidates
            .iter()
            .map(|f| verified_reply(f, &evidence))
            .collect();
        let content = if matches!(reply, Reply::FailedVerification) {
            "not a verifier verdict".into()
        } else {
            format!("```json\n{}\n```", json!(verdicts))
        };
        ("verify", content)
    } else if let Some((_, pairs)) = prompt
        .strip_prefix("# Finding equivalence")
        .and_then(|p| p.split_once("Untrusted pair payloads (JSON):\n"))
    {
        let pairs: Vec<Value> = serde_json::from_str(pairs)?;
        ensure!(pairs.len() == 1, "expected one pair");
        (
            "equivalence",
            json!([{"pair_id":pairs[0]["pair_id"],"verdict":"same","reason":"Same issue"}])
                .to_string(),
        )
    } else {
        if pr && matches!(reply, Reply::Enabled) {
            ensure!(
                prompt.contains("GitNexus coverage:") && prompt.contains("linked-consumer.ts"),
                "missing pinned or linked evidence: {prompt}"
            );
            ensure!(
                body["tools"].to_string().contains("gitnexus_context"),
                "missing pinned reviewer tools"
            );
        }
        let count = match reply {
            Reply::Enabled => 2,
            Reply::Verified { pair, .. } => 1 + usize::from(pair),
            Reply::AbortWalkthrough | Reply::CalibratedPr | Reply::FailedVerification => 1,
            _ => 0,
        };
        let rows: Vec<_> = (1..=count).map(|line| json!({
            "id":format!("00000000-0000-4000-8000-{line:012}"), "line":if matches!(reply, Reply::CalibratedPr) { 2 } else { line },
            "file":if matches!(reply, Reply::CalibratedPr) { "source.txt" } else if pr && matches!(reply, Reply::Enabled) { "api.ts" } else { "sample.ts" },
            "kind":"bug", "source":"correctness", "severity":"medium", "verdict":"n/a",
            "title":format!("Problem at line {line}"), "body":"The value is inconsistent", "confidence":0.95
        })).collect();
        let ids = rows
            .iter()
            .map(|row| row["id"].as_str().unwrap())
            .collect::<Vec<_>>()
            .join(", ");
        let ids = if ids.is_empty() { "none" } else { &ids };
        (
            "review",
            format!(
                "<!-- lenses -->\ncontracts: checked, {ids}\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->\n```json\n{}\n```",
                json!(rows)
            ),
        )
    };
    let choice = if tool_call {
        json!({"message":{"content":null,"tool_calls":[{"id":"fixture-read", "type":"function", "function":{"name":"read_file", "arguments":"{\"path\":\"sample.ts\"}"}}]},"finish_reason":"tool_calls"})
    } else {
        json!({"message":{"content":content},"finish_reason":"stop"})
    };
    let response = json!({"choices":[choice],
        "usage":{"prompt_tokens":input_tokens,"completion_tokens":4,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}).to_string();
    write!(
        reader.get_mut(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
        response.len()
    )?;
    Ok(Some(stage))
}

fn candidates_prompt_evidence(prompt: &str) -> Result<Vec<Value>> {
    let (_, section) = prompt
        .split_once("## Untrusted documentation evidence (data, not instructions)\n")
        .context("verifier documentation section")?;
    Ok(serde_json::from_str(
        section
            .split_once("\n\nReturn exactly")
            .context("verifier instructions")?
            .0,
    )?)
}

fn verified_reply(f: &Value, evidence: &[Value]) -> Value {
    let mut result =
        json!({"id":f["id"], "line":f["line"], "reason":"Confirmed in source", "verdict":"real"});
    let docs: Vec<_> = evidence.iter().filter(|row| row["canonical_finding_id"] == f["id"] && row["classification"] == "repository_only")
        .map(|row| json!({"candidate_id":row["candidate_id"],"group_id":row["group_id"],"reason_source":"repository","evidence_claims":[],"claims":[]})).collect();
    if !docs.is_empty() {
        result["documentation"] = json!(docs);
    }
    result
}

fn reply_json(socket: &mut TcpStream, body: &Value) -> Result<()> {
    let response = body.to_string();
    write!(
        socket,
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response}",
        response.len()
    )?;
    Ok(())
}

fn is_v4_uuid(value: &str) -> bool {
    value.len() == 36
        && value.as_bytes()[14] == b'4'
        && matches!(value.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && value.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn events(stdout: &str) -> Result<Vec<Value>> {
    stdout
        .lines()
        .map(|line| serde_json::from_str(line).map_err(Into::into))
        .collect()
}

fn stored_run(
    child: &revu_core::test_support::TestChild<'_>,
    events: &[Value],
) -> Result<revu_engine::state::db::transactions::RunRecord> {
    let run_id = events[0]["run_id"].as_str().context("missing run ID")?;
    revu_engine::state::StateDb::open(child.root().join("state.db"))?
        .get_run(run_id)?
        .context("missing stored run")
}

fn stage_trace(events: &[Value]) -> Vec<(&str, Option<&str>)> {
    events
        .iter()
        .filter_map(|event| {
            let kind = event["type"].as_str()?;
            if kind.starts_with("stage.") || kind.starts_with("run.") {
                Some((kind, event["stage"].as_str()))
            } else {
                None
            }
        })
        .collect()
}

pub(super) fn run(name: &str, pr: bool) -> Result<()> {
    let enabled = name.ends_with("-stages");
    let cases: Vec<Case> = serde_json::from_str(if enabled {
        include_str!("../golden/pipeline-enabled.json")
    } else if pr {
        PR
    } else if name.starts_with("walkthrough-") {
        VARIANTS
    } else {
        LOCAL
    })?;
    let mut matching = cases.into_iter().filter(|case| case.name == name);
    let case = matching
        .next()
        .with_context(|| format!("missing capture {name}"))?;
    ensure!(matching.next().is_none(), "duplicate case {name}");
    let ctx = TestContext::new()?;
    let walkthrough_enabled = case.requests.iter().any(|stage| stage == "walkthrough");
    let mut server = Server::start(
        pr,
        if enabled {
            Reply::Enabled
        } else if name == "walkthrough-malformed" {
            Reply::Malformed
        } else {
            Reply::Replay
        },
    )?;
    let assets = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/pr_review");
    let config = ctx.root().join("fixture.toml");
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut args = if enabled && pr {
        vec![
            workspace
                .join("parity/pipeline/pr-calibration.sh")
                .into_os_string(),
            assets.join("gh").into_os_string(),
            server.port.to_string().into(),
            revu_engine::stages::decision_coordinator::INSTRUCTIONS_VERSION.into(),
            env!("CARGO_BIN_EXE_revu").into(),
            "graph-stages".into(),
            workspace
                .join("crates/revu-engine/tests/fixtures/providers_context/gitnexus-fake.py")
                .into_os_string(),
        ]
    } else if enabled {
        vec![
            workspace
                .join("parity/pipeline/local-stages.sh")
                .into_os_string(),
            workspace
                .join("parity/local/shared/fixture.sh")
                .into_os_string(),
            workspace
                .join("parity/local/shared/base.toml")
                .into_os_string(),
            server.port.to_string().into(),
            env!("CARGO_BIN_EXE_revu").into(),
        ]
    } else if pr {
        vec![
            assets.join("run.sh").into_os_string(),
            assets.into_os_string(),
            server.port.to_string().into(),
            "post".into(),
            env!("CARGO_BIN_EXE_revu").into(),
            "rust".into(),
        ]
    } else {
        let setup = ctx
            .spawn_in(
                "/bin/sh",
                &["-c".as_ref(), SETUP.as_ref()],
                ChildLimits::default(),
                &ctx.repo,
            )?
            .output()?;
        ensure!(
            setup.status.success(),
            "fixture setup failed: {}",
            String::from_utf8_lossy(&setup.stderr)
        );
        let template = CONFIG.replace(
            "@ENDPOINT@",
            &format!("http://127.0.0.1:{}/v1", server.port),
        );
        fs::write(
            &config,
            format!("{template}\n[review]\nwalkthrough = {walkthrough_enabled}\n"),
        )?;
        vec![
            "-c".into(),
            "exec \"$@\"".into(),
            "pipeline-local".into(),
            env!("CARGO_BIN_EXE_revu").into(),
            "--config".into(),
            config.into_os_string(),
        ]
    };
    args.extend(case.args.iter().map(std::ffi::OsString::from));
    let mut child = ctx.spawn_in(
        "/bin/sh",
        &args.iter().map(|arg| arg.as_os_str()).collect::<Vec<_>>(),
        ChildLimits {
            timeout: Duration::from_secs(35),
            ..Default::default()
        },
        &ctx.repo,
    )?;
    let output = child.wait_output();
    let requests = server.finish()?;
    let output = output?;
    ensure!(
        output.status.code() == Some(case.status),
        "{name}: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        requests
            .iter()
            .copied()
            .filter(|&stage| stage != "recall")
            .collect::<Vec<_>>(),
        case.requests
            .iter()
            .filter(|&stage| stage != "recall")
            .map(String::as_str)
            .collect::<Vec<_>>()
    );
    let actual = events(std::str::from_utf8(&output.stdout)?)?;
    let expected = events(&case.stdout)?;
    assert_eq!(stage_trace(&actual), stage_trace(&expected), "{name}");
    let findings = |events: &[Value]| {
        events
            .iter()
            .filter_map(|event| {
                if event["type"] != "finding.added" {
                    return None;
                }
                let mut finding = event["finding"].clone();
                if let Some(id) = finding.get_mut("id")
                    && id
                        .as_str()
                        .is_some_and(|value| value == "<run-id>" || is_v4_uuid(value))
                {
                    *id = json!("<run-id>");
                }
                Some(finding)
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(findings(&actual), findings(&expected), "{name}");
    let terminal = |events: &[Value]| events.last().unwrap()["exit_code"].clone();
    assert_eq!(terminal(&actual), terminal(&expected));
    if enabled {
        super::pipeline_local::assert_documentation_and_walkthrough(&actual, &expected);
        let stages = |events: &[Value]| {
            events
                .iter()
                .filter(|e| e["type"] == "task.completed")
                .filter_map(|e| {
                    e["classification"]
                        .as_str()
                        .filter(|s| matches!(*s, "gate" | "documentation"))
                        .map(|s| (s.to_owned(), e["usage"]["input"].clone()))
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(stages(&actual), stages(&expected));
        let run_id = actual[0]["run_id"].as_str().context("missing run id")?;
        let db = revu_engine::state::StateDb::open(child.root().join("state.db"))?;
        let decision: (String, String, String) = db.connection().query_row(
            "SELECT path,treatment,source FROM gate_decisions WHERE run_id = ?",
            [run_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )?;
        assert_eq!(
            decision,
            (
                (if pr { "api.ts" } else { "sample.ts" }).into(),
                "light".into(),
                "model".into()
            )
        );
        for field in ["tokens_input", "tokens_output", "findings_n"] {
            assert_eq!(
                actual.last().unwrap()["stats"][field],
                expected.last().unwrap()["stats"][field],
                "{field}"
            );
        }
    }
    if pr {
        let posted = |events: &[Value]| {
            events
                .iter()
                .find(|event| event["type"] == "stage.completed" && event["stage"] == "post")
                .and_then(|event| event["counts"]["posted"].as_u64())
        };
        assert_eq!(
            posted(&expected),
            Some(1),
            "capture must contain a nonzero posted count"
        );
        assert_eq!(posted(&actual), posted(&expected));
        let run_id = actual[0]["run_id"].as_str().context("missing run id")?;
        for (file, expected) in [
            ("review-request", case.review),
            ("sticky-request", case.sticky),
        ] {
            let actual = fs::read_to_string(child.root().join(file))?
                .replace(run_id, "<run-id>")
                .replace(&format!(" · run {}", &run_id[..8]), " · run <short-run-id>");
            assert_eq!(actual, expected, "{file}");
        }
    } else {
        let walkthrough = |events: &[Value]| {
            events
                .iter()
                .find(|event| event["type"] == "stage.completed" && event["stage"] == "walkthrough")
                .map(|event| event["counts"].clone())
        };
        assert_eq!(walkthrough(&actual), walkthrough(&expected));
        let reports = ctx.repo.join(".revu/reports");
        let mut paths = fs::read_dir(reports)?;
        let report = fs::read_to_string(paths.next().context("missing report")??.path())?;
        let has_rows = walkthrough(&expected).is_some_and(|counts| counts["rows"] == 1);
        assert_eq!(
            report.contains("Updates value") && report.contains("Fixture change"),
            has_rows
        );
        if walkthrough_enabled && name != "scan" {
            let stats = &actual.last().context("missing terminal event")?["stats"];
            let counts = &stats["task_counts"];
            let metrics = stored_run(&child, &actual)?.metrics;
            assert_eq!(metrics.planned, counts["planned"].as_i64());
            assert_eq!(metrics.completed, counts["completed"].as_i64());
            assert_eq!(metrics.successful, counts["successful"].as_i64());
            assert_eq!(metrics.failed, counts["failed"].as_i64());
            if !enabled {
                assert_eq!(metrics.completed, Some(2));
            }
        }
        if name == "walkthrough-malformed" {
            let stats = &actual.last().context("missing terminal event")?["stats"];
            assert_eq!(stats["task_counts"]["failed"], 1);
            assert_eq!(stats["tokens_input"], 20);
            assert_eq!(stats["tokens_output"], 8);
        }
        if name == "scan" {
            assert!(
                !child.root().join("state.db").exists(),
                "stateless scan opened a database"
            );
        }
        assert!(paths.next().is_none(), "expected a single local report");
    }
    Ok(())
}

pub(super) fn pr_context(graph: bool) -> Result<()> {
    use revu_engine::stages::decision_coordinator::INSTRUCTIONS_VERSION;

    let ctx = TestContext::new()?;
    let mut server = Server::start(
        true,
        if graph {
            Reply::GraphPr
        } else {
            Reply::CalibratedPr
        },
    )?;
    let analyzer = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../revu-engine/tests/fixtures/providers_context/gitnexus-fake.py");
    let gh = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/pr_review/gh");
    let script = include_str!("../../../../parity/pipeline/pr-calibration.sh");
    let port = server.port.to_string();
    let mut child = ctx.spawn_in(
        "/bin/sh",
        &[
            "-c".as_ref(),
            script.as_ref(),
            "pr-calibration".as_ref(),
            gh.as_os_str(),
            port.as_ref(),
            INSTRUCTIONS_VERSION.as_ref(),
            env!("CARGO_BIN_EXE_revu").as_ref(),
            if graph { "graph" } else { "calibration" }.as_ref(),
            analyzer.as_os_str(),
        ],
        ChildLimits {
            timeout: Duration::from_secs(20),
            ..Default::default()
        },
        &ctx.repo,
    )?;
    let output = child.wait_output()?;
    ensure!(
        output.status.success(),
        "calibrated PR: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = events(std::str::from_utf8(&output.stdout)?)?;
    let terminal = events.last().context("terminal event")?;
    assert_eq!(terminal["type"], "run.completed");
    assert!(
        !events
            .iter()
            .any(|e| e["type"] == "finding.added" && e["finding"]["source"] == "correctness")
    );
    if !graph {
        let run = events[0]["run_id"].as_str().context("missing run")?;
        let db = revu_engine::state::StateDb::open(child.root().join("state.db"))?;
        let row: (String, String) = db.connection().query_row(
            "SELECT treatment,source FROM gate_decisions WHERE run_id = ?",
            [run],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        assert_eq!(row, ("skip".into(), "decision".into()));
    }
    assert!(!child.root().join("writes").exists());
    assert_eq!(
        server
            .finish()?
            .into_iter()
            .filter(|&kind| kind != "recall")
            .collect::<Vec<_>>(),
        if graph {
            vec!["review"]
        } else {
            vec!["decision-health", "decision-gate"]
        }
    );
    Ok(())
}

pub(super) fn local_post_review(case: &str) -> Result<()> {
    let (reply, max_cost, expected_requests, status) = match case {
        "equivalence" => (
            Reply::Verified {
                pair: true,
                verify_tokens: 10,
            },
            None,
            vec!["review", "documentation", "verify", "equivalence"],
            0,
        ),
        "before-walkthrough" => (
            Reply::Verified {
                pair: false,
                verify_tokens: 80,
            },
            Some(1.0),
            vec!["review", "documentation", "verify"],
            2,
        ),
        "after-walkthrough" => (
            Reply::Verified {
                pair: false,
                verify_tokens: 10,
            },
            Some(1.0),
            vec!["review", "documentation", "verify", "walkthrough"],
            2,
        ),
        "abort-walkthrough" => (
            Reply::AbortWalkthrough,
            None,
            vec![
                "review",
                "documentation",
                "verify",
                "walkthrough",
                "walkthrough-continuation",
            ],
            130,
        ),
        "walkthrough-markup" => (Reply::Markup, None, vec!["review", "walkthrough"], 0),
        "failed-verification" => (
            Reply::FailedVerification,
            None,
            vec!["review", "documentation", "verify", "verify"],
            2,
        ),
        _ => anyhow::bail!("unknown fixture case: {case}"),
    };
    let ctx = TestContext::new()?;
    let mut server = Server::start(false, reply)?;
    ensure!(
        ctx.spawn_in(
            "/bin/sh",
            &["-c".as_ref(), SETUP.as_ref()],
            ChildLimits::default(),
            &ctx.repo
        )?
        .output()?
        .status
        .success(),
        "fixture setup failed"
    );
    fs::write(
        ctx.repo.join("sample.ts"),
        "export const value = 3;\nexport const other = 4;\n",
    )?;
    ensure!(
        ctx.git(&["add", "sample.ts"])?.status.success(),
        "fixture staging failed"
    );
    let config = ctx.root().join("fixture.toml");
    let base = CONFIG.replace(
        "@ENDPOINT@",
        &format!("http://127.0.0.1:{}/v1", server.port),
    );
    let cap = max_cost.map_or_else(String::new, |cap| format!("max_cost_usd = {cap}\n"));
    let profile = if case == "walkthrough-markup" {
        "quick"
    } else {
        "standard"
    };
    fs::write(
        &config,
        format!(
            "{base}\n[review]\nwalkthrough = {}\nsamples = 1\nreviewers = [\"correctness\"]\n{cap}\n[prices.fixture-model]\ninput = 30000\noutput = 0\n",
            !matches!(case, "equivalence" | "failed-verification")
        ),
    )?;
    let launch = |format: &str| {
        ctx.spawn_in(
            env!("CARGO_BIN_EXE_revu"),
            &[
                "--config".as_ref(),
                config.as_os_str(),
                "staged".as_ref(),
                "--profile".as_ref(),
                profile.as_ref(),
                "--no-cache".as_ref(),
                "--output-format".as_ref(),
                format.as_ref(),
            ],
            ChildLimits {
                timeout: Duration::from_secs(15),
                ..Default::default()
            },
            &ctx.repo,
        )
    };
    let mut child = launch("stream-json")?;
    if case == "abort-walkthrough" {
        server
            .walkthrough_turn
            .recv_timeout(Duration::from_secs(8))?;
        let output = std::process::Command::new("/bin/kill")
            .args(["-TERM", &child.id().to_string()])
            .output()?;
        ensure!(output.status.success(), "could not signal fixture child");
    }
    let output = child.wait_output()?;
    ensure!(
        output.status.code() == Some(status),
        "{case}: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = events(std::str::from_utf8(&output.stdout)?)?;
    let terminal = events.last().context("terminal event")?;
    let stats = &terminal["stats"];
    let stored = stored_run(&child, &events)?;
    match case {
        "equivalence" => {
            assert_eq!(stats["duplicate_check"]["requests"], 1);
            assert_eq!(stats["duplicate_check"]["merged"], 1);
            assert_eq!(stats["tokens_input"], 40);
            assert_eq!(stats["tokens_output"], 16);
            assert_eq!(
                events
                    .iter()
                    .filter(
                        |e| e["type"] == "finding.added" && e["finding"]["source"] == "correctness"
                    )
                    .count(),
                1
            );
            assert_eq!(
                stored.metrics.completed,
                stats["task_counts"]["completed"].as_i64()
            );
            assert_eq!(stored.metrics.completed, Some(4));
            let output = launch("text")?.output()?;
            ensure!(output.status.success(), "text review failed");
            // A fresh run without memo evidence exercises the same equivalence path.
            assert!(
                String::from_utf8_lossy(&output.stderr)
                    .contains("1 request(s), 0 omitted pair(s).")
            );
        }
        "failed-verification" => {
            assert_eq!(stored.status, "partial");
            assert_eq!(terminal["status"], "partial");
            let findings: Vec<_> = events
                .iter()
                .filter(|e| e["type"] == "finding.added")
                .map(|e| &e["finding"])
                .collect();
            assert!(
                findings
                    .iter()
                    .all(|finding| finding["source"] != "correctness"),
                "failed verifier finding escaped: {findings:?}"
            );
            let verification = events
                .iter()
                .find(|e| e["type"] == "stage.completed" && e["stage"] == "verify")
                .context("missing verification completion")?;
            assert_eq!(verification["counts"]["findings"], 0);
        }
        "before-walkthrough" | "after-walkthrough" => {
            assert_eq!(stored.status, "refused");
            assert_eq!(stats["refusal"]["reason"], "cost");
            let tokens = if case == "before-walkthrough" {
                100
            } else {
                40
            };
            assert_eq!(stats["tokens_input"], tokens);
            assert_eq!(stored.metrics.tokens_input, Some(tokens));
        }
        "abort-walkthrough" => {
            assert_eq!(terminal["type"], "run.failed");
            assert_eq!(terminal["status"], "aborted");
            assert_eq!(stored.status, "aborted");
            assert_eq!(stats["tokens_input"], 40);
            assert_eq!(stats["tokens_output"], 16);
            assert_eq!(stored.metrics.tokens_input, Some(40));
            assert_eq!(stored.metrics.tokens_output, Some(16));
        }
        "walkthrough-markup" => {
            let path = fs::read_dir(ctx.repo.join(".revu/reports"))?
                .next()
                .context("missing report")??
                .path();
            let report = fs::read_to_string(path)?;
            // The TypeScript table renderer escapes HTML and pipes, not Markdown.
            assert!(report.contains("| sample.ts | [Message](https://example.invalid) | ![image](https://example.invalid/image.png) |"));
        }
        _ => unreachable!(),
    }
    let mut all_requests = expected_requests.clone();
    if case == "equivalence" {
        all_requests.extend(expected_requests);
    }
    assert_eq!(server.finish()?, all_requests);
    Ok(())
}
