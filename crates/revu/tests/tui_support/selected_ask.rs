use std::{ffi::OsStr, fs};

use serde_json::json;

use super::{
    fixtures::{pty_steps, screen_text},
    model,
};
use revu_engine::state::StateDb;

#[test]
fn tui_actions_selected_ask_uses_the_stored_pr_and_finding() -> anyhow::Result<()> {
    use revu_core::test_support::{ChildLimits, TestContext};
    use revu_engine::{
        output::protocol::OutputEvent,
        state::db::transactions::{FinishRun, RunStatus, StartRun},
    };

    let context = TestContext::new()?;
    let parity = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull");
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[
                parity.join("ask_offline/fixture.sh").as_os_str(),
                parity.join("support").as_os_str(),
                context.repo.as_os_str(),
                context.root().as_os_str(),
                OsStr::new("normal"),
            ],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    anyhow::ensure!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let gh = context.root().join("bin/gh");
    let script =
        fs::read_to_string(&gh)?.replace("printf 'pr view\\n'", "printf 'pr view %s\\n' \"$3\"");
    fs::remove_file(&gh)?;
    revu_core::test_support::shell_fixture(&gh, script)?;
    let metadata_path = context.root().join("pr.json");
    let mut metadata: serde_json::Value = serde_json::from_slice(&fs::read(&metadata_path)?)?;
    metadata["number"] = json!(9);
    fs::write(metadata_path, metadata.to_string())?;
    let mut db = StateDb::open(&context.state)?;
    for (id, pr, title) in [
        ("wrong-run", 7, "Wrong finding"),
        ("selected-run", 9, "Selected finding title"),
    ] {
        db.start_run(StartRun {
            id,
            repo: "owner/repo",
            pr: Some(pr),
            mode: "pr",
            started_at: None,
            pid: None,
            metrics: Default::default(),
        })?;
        for payload in [
            json!({"type":"run.started", "mode":"pr", "repo":"owner/repo", "profile":"quick", "reason":"fixture", "plan":{"chunks":1,"reviewers":["correctness"],"samples":{"correctness":1},"review_runs":1}}),
            json!({"type":"finding.added", "finding":{"id":"shared-finding","source":"correctness","kind":"bug","severity":"high","file":"source.txt","line":2,"title":title,"body":"Fixture evidence","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}),
            json!({"type":"run.completed", "exit_code":0, "stats":{"findings_n":1}}),
        ] {
            db.append_output_event(&OutputEvent::new("2026-09-06T00:00:00.000Z", id, &payload)?)?;
        }
        db.finish_run(
            id,
            FinishRun {
                status: RunStatus::Completed,
                ..Default::default()
            },
        )?;
    }
    drop(db);
    let reference = crate::tui_reference::vectors()?;
    let expected = &reference["ask"];
    let answer = expected["result"]["answer"].as_str().unwrap();
    let mut model = model::FakeModel::with_response(expected["response"].to_string())?;
    let config_path = context.root().join("config.toml");
    fs::write(
        &config_path,
        include_str!("../../../../parity/local/shared/base.toml")
            .replace("@ENDPOINT@", &format!("http://127.0.0.1:{}/v1", model.port)),
    )?;
    let args = [
        "--config",
        config_path.to_str().unwrap(),
        "tui",
        "--run",
        "selected-run",
    ];
    let (code, output) = pty_steps(
        &context,
        &args,
        portable_pty::PtySize::default(),
        &[
            (b"\r", &|out| {
                Ok(String::from_utf8_lossy(out).contains("enter findings"))
            }),
            (b"A", &|out| {
                Ok(String::from_utf8_lossy(out).contains("Fixture evidence"))
            }),
            (b"What changed?\r", &|out| {
                Ok(String::from_utf8_lossy(out).contains("Ask about the selected finding"))
            }),
            (b"\rqq", &|out| Ok(screen_text(out).contains(answer))),
        ],
    )?;
    assert_eq!(code, 0, "{}", String::from_utf8_lossy(&output));
    assert!(screen_text(&output).contains(answer));
    let requests = model.finish()?;
    assert_eq!(
        requests.len() as u64,
        expected["requests"].as_u64().unwrap()
    );
    assert_eq!(requests[0]["model"], expected["model"]);
    let state = StateDb::open(&context.state)?;
    let ask = state
        .admin_runs("", None)?
        .into_iter()
        .find(|row| row.summary["mode"] == "ask")
        .expect("Ask persisted an authoritative run receipt");
    let id = ask.summary["id"].as_str().unwrap();
    let receipt = serde_json::to_value(state.get_run(id)?.expect("stored Ask receipt"))?;
    assert_eq!(receipt["status"], expected["result"]["status"]);
    for field in ["input", "cache_read", "cache_write", "output", "reasoning"] {
        assert_eq!(
            receipt[format!("tokens_{field}")],
            expected["result"]["usage"][field],
            "{field}"
        );
    }
    let prompt = requests[0]["messages"].to_string();
    assert!(prompt.contains("Selected finding title"));
    assert!(!prompt.contains("Wrong finding"));
    assert_eq!(
        fs::read_to_string(context.root().join("reads"))?,
        "pr view 9\n"
    );
    Ok(())
}
