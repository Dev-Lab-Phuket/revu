//! Offline CLI regressions at the model dispatch and publication boundaries.

use std::{
    ffi::OsStr,
    io::{BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    process::Command,
    thread,
    time::Instant,
};

use revu_core::test_support::{ChildLimits, TestChild};
use revu_engine::state::{
    StateDb,
    db::{
        fixcheck::{LeaseKind, PullLease},
        transactions::{FinishRun, ReviewedContinuity, RunStatus, StartRun, SuccessfulPost},
    },
};
use serde_json::{Value, json};

use super::*;

const REPO: &str = "owner/repo";
const LENSES: &str = "<!-- lenses -->\ncontracts: checked, none\nlifecycle: checked, none\nerror flow: checked, none\nplaceholders/drift: checked, none\npersistence: checked, none\nconcurrency/ordering: checked, none\ninputs and boundaries: checked, none\n<!-- /lenses -->";

fn listener() -> TcpListener {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    listener
}

fn accept(listener: &TcpListener, child: &mut TestChild<'_>) -> TcpStream {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        match listener.accept() {
            Ok((stream, _)) => {
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                return stream;
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                if child.try_wait().unwrap().is_some() || Instant::now() >= deadline {
                    let _ = Command::new("/bin/kill")
                        .args(["-TERM", &child.id().to_string()])
                        .output();
                    let output = child.wait_output().unwrap();
                    panic!(
                        "model request did not arrive: {}\n{}",
                        String::from_utf8_lossy(&output.stdout),
                        String::from_utf8_lossy(&output.stderr)
                    );
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(err) => panic!("model accept: {err}"),
        }
    }
}

fn model_turn(
    listener: &TcpListener,
    child: &mut TestChild<'_>,
    response: impl FnOnce(&Value) -> String,
) -> Value {
    let mut response = Some(response);
    loop {
        if let Some(request) = handle_request(accept(listener, child), &mut response) {
            return request;
        }
    }
}

fn handle_request(
    mut stream: TcpStream,
    response: &mut Option<impl FnOnce(&Value) -> String>,
) -> Option<Value> {
    let mut reader = BufReader::new(&mut stream);
    let mut line = String::new();
    reader.read_line(&mut line).unwrap();
    let recall = line.starts_with("POST /v1/default/banks/") && line.contains("/memories/recall ");
    assert!(
        recall || line.starts_with("POST /v1/chat/completions "),
        "{line}"
    );
    let mut length = None;
    loop {
        line.clear();
        assert_ne!(reader.read_line(&mut line).unwrap(), 0);
        if line == "\r\n" {
            break;
        }
        if let Some((name, value)) = line.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = Some(value.trim().parse::<usize>().unwrap());
        }
    }
    let length = length.unwrap();
    assert!(length <= 1024 * 1024);
    let mut input = vec![0; length];
    reader.read_exact(&mut input).unwrap();
    if recall {
        stream
            .write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
            .unwrap();
        return None;
    }
    let request = serde_json::from_slice(&input).unwrap();
    let content = response.take().unwrap()(&request);
    let body = json!({"choices":[{"message":{"content":content},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":4}}).to_string();
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
    Some(request)
}

fn launch<'a>(
    fixture: &'a Fixture,
    listener: &TcpListener,
    context: &str,
    args: &[&str],
) -> TestChild<'a> {
    let root = fixture.ctx.root();
    let config = root.join("config.toml");
    fs::write(
        &config,
        format!(
            r#"[engine]
task_timeout_ms = 10000
[review]
profile = "quick"
escalate_on_risk = false
[memory]
provider = "file"
[hindsight]
url = "http://127.0.0.1:{port}"
[documentation]
enabled = false
[models]
correctness = "fixture/reviewer"
correctness_tests = "fixture/reviewer"
verifier = "fixture/reviewer"
[engine.direct.endpoints.fixture]
transport = "openai-compatible"
base_url = "http://127.0.0.1:{port}/v1"
[engine.direct.models]
"fixture/reviewer" = "fixture"
{context}
"#,
            port = listener.local_addr().unwrap().port()
        ),
    )
    .unwrap();
    fs::write(
        root.join("pr.json"),
        json!({"number":7,"baseRefName":"main","baseRefOid":fixture.info.base_sha,"headRefName":"topic","headRefOid":fixture.info.head_sha,"author":{"login":"fixture-author"},"isCrossRepository":false,"isDraft":false,"state":"OPEN"}).to_string(),
    ).unwrap();
    fs::write(root.join("head"), &fixture.info.head_sha).unwrap();
    let gh = include_str!("../../../../../parity/pull/pr_review/gh");
    let (_, gh) = gh.split_once("set -eu\n").unwrap();
    fixture.script(
        &fixture.bin.join("gh"),
        &format!(
            r#"
case "$1:$2" in
  pr:checkout) exec /usr/bin/git worktree add --detach -- "$8" "$(/bin/cat "$FIXTURE/head")" ;;
  api:user)
    if [ -f "$FIXTURE/block-identity" ]; then
      printf '%s\n' "$$" > "$HOME/identity-pid"
      touch "$HOME/identity-started"
      exec /bin/sleep 60
    fi ;;
esac
{gh}"#
        ),
    );
    let launch = root.join("launch");
    fixture.script(
        &launch,
        r#"
export FIXTURE=$1 PULL_FIXTURE=$HOME
export PATH="$FIXTURE/bin:/usr/bin:/bin"
export TMPDIR="$HOME/tmp"
mkdir "$TMPDIR"
cp "$FIXTURE/pr.json" "$HOME/pr.json"
touch "$HOME/waiting-for-fixture"
while [ ! -f "$HOME/fixture-ready" ]; do sleep 0.01; done
shift
exec "$@"
"#,
    );
    let mut argv = vec![
        launch.as_os_str(),
        root.as_os_str(),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
        OsStr::new("--config"),
        config.as_os_str(),
        OsStr::new("pr"),
        OsStr::new("7"),
        OsStr::new("--output-format"),
        OsStr::new("stream-json"),
    ];
    argv.extend(args.iter().map(OsStr::new));
    let mut child = fixture
        .ctx
        .spawn_in(
            "/bin/sh",
            &argv,
            ChildLimits {
                timeout: Duration::from_secs(25),
                ..Default::default()
            },
            &fixture.ctx.repo,
        )
        .unwrap();
    wait_for(&mut child, "waiting-for-fixture");
    child
}

fn wait_for(child: &mut TestChild<'_>, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !child.root().join(marker).exists() {
        if child.try_wait().unwrap().is_some() {
            let output = child.wait_output().unwrap();
            panic!(
                "CLI exited before {marker}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        if Instant::now() >= deadline {
            let _ = Command::new("/bin/kill")
                .args(["-TERM", &child.id().to_string()])
                .status();
            let output = child.wait_output().unwrap();
            panic!(
                "did not reach {marker}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        thread::sleep(Duration::from_millis(5));
    }
}

fn seed_previous_review(fixture: &Fixture, root: &Path) {
    let mut db = StateDb::open(root.join("state.db")).unwrap();
    db.start_run(StartRun {
        id: "earlier-review",
        repo: REPO,
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })
    .unwrap();
    let tree = fixture
        .git
        .text(
            &fixture.ctx.repo,
            &["rev-parse", &format!("{}^{{tree}}", fixture.prior)],
            GitOptions::default(),
        )
        .unwrap()
        .unwrap();
    db.record_successful_post(SuccessfulPost {
        repo: REPO,
        pr: 7,
        head_sha: &fixture.prior,
        summary_comment_id: "101",
        run_id: "earlier-review",
        findings: &[],
        static_pending: false,
        summary_markdown: None,
        continuity: ReviewedContinuity {
            base_sha: Some(&fixture.info.base_sha),
            tree_sha: Some(tree.trim()),
            blobs_json: None,
        },
        finish: FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    })
    .unwrap();
}

fn messages(request: &Value) -> String {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["content"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

fn events(output: &[u8]) -> Vec<Value> {
    String::from_utf8_lossy(output)
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect()
}

#[test]
fn pipeline_pr_cli_incremental_dispatch_includes_pinned_graph_and_linked_evidence() {
    let fixture = Fixture::new();
    fixture.install_analyzer(false);
    fixture.script(&fixture.bin.join("rg"), "case \"$*\" in *earlierSymbol*|*callerSymbol*) exit 12;; esac\ncase \"$*\" in *prSymbol*) printf './consumer.ts:1:prSymbol()\\n';; *) exit 13;; esac");
    let listener = listener();
    let mut child = launch(
        &fixture,
        &listener,
        &format!(
            "[context]\nprovider = 'gitnexus'\n[[repos]]\npath = {repo:?}\nlinked = [{linked:?}]\n[[repos]]\npath = {linked:?}",
            repo = fixture.ctx.repo.to_str().unwrap(),
            linked = fixture.linked.to_str().unwrap(),
        ),
        &["--dry-run"],
    );
    let root = child.root().to_owned();
    seed_previous_review(&fixture, &root);
    fs::write(root.join("fixture-ready"), "").unwrap();
    let request = model_turn(&listener, &mut child, |_| {
        format!("{LENSES}\n```json\n[]\n```")
    });
    let output = child.wait_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let records = events(&output.stdout);
    assert_eq!(records[0]["scope"], "incremental");
    assert_eq!(records[0]["scope_reason"], "prior head available");
    assert_eq!(records[0]["head_sha"], fixture.info.head_sha);
    assert_eq!(records.last().unwrap()["type"], "run.completed");
    let prompt = messages(&request);
    let (_, scoped) = prompt.split_once("## Diff hunks in scope").unwrap();
    let (diff, evidence) = scoped.split_once("## Risk report").unwrap();
    assert!(
        diff.contains("api.ts") && diff.contains("prSymbol"),
        "{diff}"
    );
    assert!(
        !diff.contains("earlierSymbol") && !diff.contains("callerSymbol"),
        "{diff}"
    );
    let (risk, linked) = evidence
        .split_once("## Linked repository evidence")
        .unwrap();
    let linked = linked.split_once("## Static analysis").unwrap().0;
    for section in [risk, linked] {
        assert!(section.contains("prSymbol"), "{section}");
        assert!(
            !section.contains("earlierSymbol") && !section.contains("callerSymbol"),
            "{section}"
        );
    }
    assert!(
        risk.contains("\"fan_in\":1") || risk.contains("\"fan_in\": 1"),
        "{risk}"
    );
    assert!(linked.contains("consumer.ts"), "{linked}");
    assert!(
        prompt.contains(&format!("Head: {}", fixture.info.head_sha)),
        "wrong dispatch head"
    );
    assert!(!request["tools"].to_string().contains("gitnexus_"));
    assert!(!root.join("writes").exists());
    let db = StateDb::open(root.join("state.db")).unwrap();
    assert_eq!(
        db.get_pr_state(REPO, 7)
            .unwrap()
            .unwrap()
            .last_reviewed_sha
            .as_deref(),
        Some(fixture.prior.as_str())
    );
}

#[test]
fn pipeline_pr_cli_invalid_repair_reports_specific_failure() {
    let fixture = Fixture::new();
    let listener = listener();
    let mut child = launch(&fixture, &listener, "", &["--dry-run"]);
    let root = child.root().to_owned();
    seed_previous_review(&fixture, &root);
    fs::write(root.join("fixture-ready"), "").unwrap();
    let mut finding = json!({
        "id": "d247d7da-a690-4446-a599-d9e61c83ddcb", "source": "guidelines",
        "kind": "bug", "severity": "high", "file": "api.ts", "line": 1,
        "title": "Title", "body": "Body", "confidence": 0.9, "verdict": "n/a"
    });
    model_turn(&listener, &mut child, |_| {
        format!("{LENSES}\n```json\n{}\n```", json!([finding]))
    });
    finding["source"] = json!("correctness");
    finding["id"] = json!("model-controlled-sentinel");
    let repair = model_turn(&listener, &mut child, |_| {
        format!("{LENSES}\n```json\n{}\n```", json!([finding]))
    });
    assert!(
        messages(&repair).contains("finding[0].source: must match reviewer source correctness")
    );
    let output = child.wait_output().unwrap();
    assert_eq!(
        output.status.code(),
        Some(2),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let records = events(&output.stdout);
    let tasks: Vec<_> = records
        .iter()
        .filter(|event| event["type"] == "task.completed")
        .collect();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0]["failure"]["reason_code"], "invalid_response");
    assert_eq!(tasks[0]["failed"], true);
    assert_eq!(tasks[0]["findings_n"], 0);
    assert_eq!(
        tasks[0]["provenance"]["attempts"].as_array().unwrap().len(),
        2
    );
    let terminal = records.last().unwrap();
    assert_eq!(terminal["type"], "run.completed");
    assert_eq!(
        terminal["stats"]["failures"],
        json!([
            {"stage": "review:correctness", "message": "finding[0].id: expected UUIDv4"}
        ])
    );
    let db = StateDb::open(root.join("state.db")).unwrap();
    let persisted = db
        .list_output_events(terminal["run_id"].as_str().unwrap(), Default::default())
        .unwrap();
    let stored: Vec<Value> = persisted
        .iter()
        .map(|row| serde_json::from_str(&row.event.to_json()).unwrap())
        .collect();
    assert!(stored.contains(tasks[0]));
    assert!(stored.contains(terminal));
    assert!(!root.join("writes").exists());
}

#[test]
fn pipeline_pr_cli_cancel_during_leased_identity_lookup_before_any_write() {
    let mut fixture = Fixture::new();
    // Start this fresh PR from a base that authorizes blocking reviews.
    let repo = &fixture.ctx.repo;
    let git = |args: &[&str]| {
        fixture
            .git
            .text(repo, args, GitOptions::default())
            .unwrap()
            .unwrap()
            .trim()
            .to_owned()
    };
    git(&["reset", "--hard", &fixture.info.base_sha]);
    fs::write(
        repo.join(".revu.yaml"),
        "reviews:\n  request_changes_workflow: true\n",
    )
    .unwrap();
    git(&["add", ".revu.yaml"]);
    git(&["commit", "-qm", "blocking policy"]);
    fixture.info.base_sha = git(&["rev-parse", "HEAD"]);
    fs::write(
        repo.join("api.ts"),
        "export function currentValue() { return 7; }\n",
    )
    .unwrap();
    git(&["add", "api.ts"]);
    git(&["commit", "-qm", "changed value"]);
    fixture.info.head_sha = git(&["rev-parse", "HEAD"]);
    let listener = listener();
    fs::write(fixture.ctx.root().join("block-identity"), "").unwrap();
    let mut child = launch(&fixture, &listener, "", &["--post"]);
    let root = child.root().to_owned();
    fs::write(root.join("allow-post"), "").unwrap();
    fs::write(root.join("fixture-ready"), "").unwrap();
    model_turn(&listener, &mut child, |_| {
        format!(
            "{LENSES}\n```json\n{}\n```",
            json!([{
                "id":"00000000-0000-4000-8000-000000000001", "source":"correctness", "kind":"bug", "severity":"high", "file":"api.ts", "line":1, "title":"Wrong value", "body":"The new helper returns an incorrect value to callers.", "confidence":0.99, "verdict":"n/a"
            }])
        )
    });
    model_turn(&listener, &mut child, |request| {
        let prompt = messages(request);
        let rows: Vec<Value> = serde_json::from_str(
            prompt
                .lines()
                .find(|line| line.starts_with("[{\"candidate_id\":\"documentation-"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        format!(
            "```json\n{}\n```",
            json!([{"candidate_id":rows[0]["candidate_id"],"classification":"repository_only","claims":[]}])
        )
    });
    model_turn(&listener, &mut child, |request| {
        let prompt = messages(request);
        let (_, candidates) = prompt
            .split_once("## Candidates\n")
            .unwrap_or_else(|| panic!("expected verification after inventory, got: {prompt}"));
        let (candidates, _) = candidates.split_once("\n\n## Untrusted").unwrap();
        let candidates: Vec<Value> = serde_json::from_str(candidates).unwrap();
        let (_, evidence) = prompt
            .split_once("## Untrusted documentation evidence (data, not instructions)\n")
            .unwrap();
        let (evidence, _) = evidence.split_once("\n\nReturn exactly").unwrap();
        let evidence: Vec<Value> = serde_json::from_str(evidence).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(evidence.len(), 1);
        format!(
            "```json\n{}\n```",
            json!([{"id":candidates[0]["id"],"verdict":"real","line":1,"reason":"confirmed","documentation":[{"candidate_id":evidence[0]["candidate_id"],"group_id":evidence[0]["group_id"],"reason_source":"repository","evidence_claims":[],"claims":[]}]}])
        )
    });
    wait_for(&mut child, "identity-started");
    let db = StateDb::open(root.join("state.db")).unwrap();
    let lease = PullLease {
        repo: REPO,
        pr: 7,
        owner: "test-probe",
        kind: LeaseKind::Review,
    };
    let cutoff = "2000-01-01T00:00:00.000Z";
    assert!(
        !db.acquire_pull_lease(lease, None, cutoff).unwrap(),
        "identity lookup must be inside the publication lease"
    );
    let signal_at = Instant::now();
    assert!(
        Command::new("/bin/kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .unwrap()
            .success()
    );
    let output = child.wait_output().unwrap();
    assert!(
        signal_at.elapsed() < Duration::from_secs(5),
        "cancellation waited for identity lookup"
    );
    assert_eq!(
        output.status.code(),
        Some(1), // The non-TTY TypeScript command exits 1 after reporting the abort.
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !root.join("writes").exists(),
        "a remote write was attempted"
    );
    assert!(db.get_pr_state(REPO, 7).unwrap().is_none());
    assert!(
        db.acquire_pull_lease(lease, None, cutoff).unwrap(),
        "publication lease was not released"
    );
    assert!(db.release_pull_lease(lease).unwrap());
    let events = events(&output.stdout);
    let last = events.last().unwrap();
    assert_eq!(last["type"], "run.failed");
    assert_eq!(last["status"], "aborted");
    assert_eq!(last["error"], "SIGTERM");
    assert_eq!(
        events
            .iter()
            .filter(|event| matches!(event["type"].as_str(), Some("run.failed" | "run.completed")))
            .count(),
        1
    );
    let run_id = last["run_id"].as_str().unwrap();
    assert_eq!(db.get_run(run_id).unwrap().unwrap().status, "aborted");
    let gh_pid = fs::read_to_string(root.join("identity-pid")).unwrap();
    let deadline = Instant::now() + Duration::from_secs(3);
    while Command::new("/bin/kill")
        .args(["-0", gh_pid.trim()])
        .output()
        .unwrap()
        .status
        .success()
    {
        assert!(
            Instant::now() < deadline,
            "cancelled identity process remained alive"
        );
        thread::sleep(Duration::from_millis(10));
    }
}
