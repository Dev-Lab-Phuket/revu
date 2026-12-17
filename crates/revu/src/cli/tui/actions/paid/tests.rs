use super::*;
use revu_core::{child_env::ChildEnv, output::wire::AskStatus, test_support::TestContext};
use revu_engine::{
    cli::run_completion::put_run_input,
    input::{
        recorded_input::parse_recorded_run_input,
        rerun::{chunk_rerun_manifest_v3, inline_manifest_digest},
    },
    output::protocol::OutputEvent,
    state::db::transactions::StartRun,
};
use serde_json::json;
use std::net::{Ipv4Addr, TcpListener};
use tokio_util::sync::CancellationToken;

const STAMP: &str = "2026-01-01T00:00:00.000Z";
const REPO: &str = "fixture/repo";
const BASE: &str = "1111111111111111111111111111111111111111";
const HEAD: &str = "2222222222222222222222222222222222222222";

fn append(state: &StateDb, id: &str, event: &Value) {
    state
        .append_output_event(&OutputEvent::new(STAMP, id, event).unwrap())
        .unwrap();
}
fn start(state: &mut StateDb, id: &str, pr: Option<i64>) {
    state
        .start_run(StartRun {
            id,
            repo: REPO,
            pr,
            mode: "branch",
            started_at: Some(STAMP),
            pid: None,
            metrics: Default::default(),
        })
        .unwrap();
}
fn started(manifests: Vec<Value>) -> Value {
    json!({"type":"run.started","mode":"branch","repo":REPO,"profile":"standard","reason":"fixture","plan":{"chunks":1,"reviewers":[],"samples":{},"review_runs":0}, "rerun":{"chunks":manifests}})
}
fn finding(id: &str) -> Value {
    json!({"id":id,"source":"correctness","kind":"bug","severity":"high","file":"a.rs","line":1,"title":"Guard","body":"Fixture finding","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"})
}
fn finding_event(id: &str, chunk: &str, digest: &str) -> Value {
    json!({"type":"finding.added","finding":finding(id),"chunk_id":chunk,"manifest_digest":digest})
}
fn completed() -> Value {
    json!({"type":"run.completed","stats":{"findings_n":1},"exit_code":0})
}
fn reference(run_id: &str) -> FindingRef {
    FindingRef {
        run_id: run_id.into(),
        finding_id: "one".into(),
    }
}
fn source() -> Value {
    json!({"mode":"branch","base_sha":BASE,"head_sha":HEAD,"changed_files":["a.rs"],"hunks":[{"file":"a.rs","new_start":1,"new_lines":1,"text":"@@ -1 +1 @@\n-old\n+new\n","added_lines":[1]}]})
}
fn chunk() -> Value {
    json!({"id":"chunk-0","index":0,"total":1,"files":["a.rs"],"other_files":[]})
}

#[test]
fn tui_actions_exact_recorded_v2_v3_selection_and_unavailable_histories() {
    let context = TestContext::new().unwrap();
    let mut state = StateDb::open(&context.state).unwrap();
    let mut v2_source = source();
    v2_source["repo"] = json!(REPO);
    v2_source["snapshot"] = json!("0".repeat(64));
    let mut v2: RerunManifestV2 = serde_json::from_value(json!({"version":2,"source":v2_source,"chunk":chunk(),"rerun":{"profile":"deep","post":false}})).unwrap();
    v2.source.digest = inline_manifest_digest(&v2);
    let v2_wire = serde_json::to_value(&v2).unwrap();
    let payload =
        json!({"version":1,"repo":REPO,"chunks":[{"source":source(),"chunk":chunk()}]}).to_string();
    let v3_input = parse_recorded_run_input(payload.as_bytes()).unwrap();
    let v3 = chunk_rerun_manifest_v3(&v3_input, "chunk-0").unwrap();
    for (id, manifests, digest, end, valid) in [
        (
            "v2",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            true,
        ),
        (
            "v3",
            vec![serde_json::to_value(&v3).unwrap()],
            v3.digest.as_str(),
            true,
            true,
        ),
        (
            "duplicate-finding",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            true,
        ),
        (
            "conflicting-finding",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
        (
            "wrong",
            vec![v2_wire.clone()],
            v3.digest.as_str(),
            true,
            false,
        ),
        (
            "ambiguous",
            vec![v2_wire.clone(), v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
        (
            "incomplete",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            false,
            false,
        ),
        (
            "gap",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
        (
            "foreign",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
        (
            "duplicate-terminal",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
        (
            "without-start",
            vec![v2_wire.clone()],
            v2.source.digest.as_str(),
            true,
            false,
        ),
    ] {
        start(&mut state, id, None);
        if id == "v3" {
            assert_eq!(
                put_run_input(&mut state, id, &v3_input).unwrap(),
                v3.input_ref
            );
        }
        if id != "without-start" {
            append(&state, id, &started(manifests));
        }
        let finding = finding_event("one", "chunk-0", digest);
        append(&state, id, &finding);
        match id {
            "duplicate-finding" => {
                append(&state, id, &finding);
                assert!(selection(&state, &reference(id)).is_ok());
            }
            "conflicting-finding" => {
                let mut other = finding;
                other["finding"]["title"] = json!("conflicting identity");
                append(&state, id, &other);
                assert!(selection(&state, &reference(id)).is_err());
            }
            _ => (),
        }
        if end {
            append(&state, id, &completed());
        }
        if id == "gap" {
            state
                .connection()
                .execute(
                    "UPDATE run_events SET sequence = 10 WHERE run_id = ?1 AND sequence = 3",
                    [id],
                )
                .unwrap();
        }
        if id == "foreign" {
            let foreign = OutputEvent::new(STAMP, "other", &completed())
                .unwrap()
                .to_json();
            state
                .connection()
                .execute(
                    "UPDATE run_events SET event_json = ?1 WHERE run_id = ?2 AND sequence = 3",
                    [foreign.as_str(), id],
                )
                .unwrap();
        }
        if id == "duplicate-terminal" {
            append(&state, id, &completed());
        }
        std::fs::write(
            context.repo.join("a.rs"),
            "working copy no longer matches the reviewed input",
        )
        .unwrap();
        let selected = recorded_chunk(&state, &reference(id), &context.repo);
        assert_eq!(selected.is_ok(), valid, "{id}: {selected:?}");
        if let Ok(selected) = selected {
            assert_eq!(selected.chunk.wire.id, "chunk-0");
            assert_eq!(selected.input.head_sha, HEAD);
            assert!(selected.input.hunks[0].text.contains("+new"));
        }
    }
}

#[tokio::test]
async fn tui_actions_rerun_planned_limit_and_startup_cancel_make_zero_requests() {
    use revu_core::test_support::ChildLimits;
    use std::ffi::OsStr;
    let context = TestContext::new().unwrap();
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[
                OsStr::new("-c"),
                OsStr::new(include_str!(
                    "../../../../../../../parity/local/shared/fixture.sh"
                )),
            ],
            ChildLimits::default(),
            &context.repo,
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let env = ChildEnv::from([
        ("HOME".into(), context.home.clone().into_os_string()),
        ("PATH".into(), "/usr/bin:/bin".into()),
    ]);
    let git = Git::new(&env);
    let revision = |spec| {
        git.resolve_commit(&context.repo, spec, GitOptions::default())
            .unwrap()
    };
    let base = revision("main");
    let head = revision("HEAD");
    let repo = "fixture/local-review";
    let mut state = StateDb::open(&context.state).unwrap();
    state
        .start_run(StartRun {
            id: "source",
            repo,
            pr: None,
            mode: "branch",
            started_at: Some(STAMP),
            pid: None,
            metrics: Default::default(),
        })
        .unwrap();
    let payload = json!({"version":1,"repo":repo,"chunks":[{
        "source":{"mode":"branch","base_sha":base,"head_sha":head,"changed_files":["sample.ts"],"hunks":[{"file":"sample.ts","new_start":1,"new_lines":1,"text":"@@ -1 +1 @@\n-export const value = 1;\n+export const value = 2;\n","added_lines":[1]}]},
        "chunk":{"id":"chunk-0","index":0,"total":1,"files":["sample.ts"],"other_files":[]}
    }]}).to_string();
    let input = parse_recorded_run_input(payload.as_bytes()).unwrap();
    let manifest = chunk_rerun_manifest_v3(&input, "chunk-0").unwrap();
    put_run_input(&mut state, "source", &input).unwrap();
    let mut event = started(vec![serde_json::to_value(&manifest).unwrap()]);
    event["repo"] = json!(repo);
    append(&state, "source", &event);
    let mut event = finding_event("one", "chunk-0", &manifest.digest);
    event["finding"]["file"] = json!("sample.ts");
    append(&state, "source", &event);
    append(&state, "source", &completed());
    let endpoint = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    endpoint.set_nonblocking(true).unwrap();
    let config = revu_core::config::parse_config(
        &format!(
            "{}\n[review]\nmax_planned_runs = 1\n",
            include_str!("../../../../../../../parity/local/shared/base.toml").replace(
                "@ENDPOINT@",
                &format!("http://{}/v1", endpoint.local_addr().unwrap())
            )
        ),
        Some(&context.home),
        &context.repo,
    )
    .unwrap();
    let token = CancellationToken::new();
    let options = Options {
        mode: Mode::Branch(Some("main")),
        repo: &context.repo,
        git: &git,
        tmp: context.root(),
        env: &env,
        config: &config,
        config_home: &context.xdg_config,
        profile: Some("quick"),
        prompt: None,
        model_overrides: &Default::default(),
        format: OutputFormat::StreamJson,
        fail_on: None,
        force: true,
        fresh: false,
        no_cache: false,
        fix_prompt: true,
        quiet: true,
    };
    let receipt = rerun_finding(
        &options,
        &context.state,
        CallbackInput {
            run_id: "refused",
            state: Some(&mut state),
            cancel: &token,
        },
        &reference("source"),
        &mut io::sink(),
        &|_| {},
    )
    .await;
    assert!(matches!(receipt,Receipt::Failed(message) if message == "rerun refused (exit 2)"));
    token.cancel();
    let receipt = rerun_finding(
        &options,
        &context.state,
        CallbackInput {
            run_id: "cancelled",
            state: None,
            cancel: &token,
        },
        &reference("source"),
        &mut io::sink(),
        &|_| {},
    )
    .await;
    assert!(matches!(receipt, Receipt::Aborted(_)));
    assert_eq!(
        endpoint.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
}

#[tokio::test]
async fn tui_actions_ask_over_limit_missing_local_and_cancelled_never_dispatch() {
    let context = TestContext::new().unwrap();
    let mut state = StateDb::open(&context.state).unwrap();
    for (id, pr) in [("local", None), ("stored-pr", Some(9))] {
        start(&mut state, id, pr);
        append(&state, id, &started(vec![]));
        append(
            &state,
            id,
            &json!({"type":"finding.added","finding":finding("one")}),
        );
    }
    let endpoint = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    endpoint.set_nonblocking(true).unwrap();
    let config = revu_core::config::parse_config(
        &include_str!("../../../../../../../parity/local/shared/base.toml").replace(
            "@ENDPOINT@",
            &format!("http://{}/v1", endpoint.local_addr().unwrap()),
        ),
        Some(&context.home),
        &context.repo,
    )
    .unwrap();
    let cancel = CancellationToken::new();
    let env = ChildEnv::new();
    let overrides = Default::default();
    let run = |number, question| AskOptions {
        number,
        question,
        config: &config,
        model_overrides: &overrides,
        cwd: &context.repo,
        home: Some(&context.home),
        tmp: context.root(),
        env: &env,
        cancel: &cancel,
        diagnostic: &|_| {},
    };
    assert!(
        matches!(ask_finding(&state,&reference("missing"),run(1,"Question")).await,AskReply::Failed(message) if message == "finding not found for run")
    );
    assert!(matches!(
        ask_finding(&state, &reference("local"), run(1, "Question")).await,
        AskReply::Refused("ask needs a PR")
    ));
    let overlong = "🦀".repeat(2001);
    assert!(
        matches!(ask_finding(&state,&reference("stored-pr"),run(1,&overlong)).await,AskReply::Service(answer) if matches!(answer.result.status,AskStatus::Refused))
    );
    cancel.cancel();
    assert!(
        matches!(ask_finding(&state,&reference("stored-pr"),run(1,"Question")).await,AskReply::Service(answer) if matches!(answer.result.status,AskStatus::Aborted))
    );
    assert_eq!(
        endpoint.accept().unwrap_err().kind(),
        io::ErrorKind::WouldBlock
    );
}
