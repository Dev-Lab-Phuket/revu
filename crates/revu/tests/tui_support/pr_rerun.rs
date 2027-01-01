use std::{ffi::OsStr, fs};

use anyhow::{Result, ensure};
use portable_pty::PtySize;
use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::{
    output::protocol::OutputEvent,
    state::{StateDb, db::events::OutputEventPage},
};
use serde_json::{Value, json};

use super::{
    fixtures::{pty_steps, run_finished_on_screen, screen_text},
    model::FakeModel,
};

#[test]
fn tui_actions_pr_rerun_keeps_the_pinned_comparison_and_never_posts() -> Result<()> {
    let context = TestContext::new()?;
    let mut source_model = FakeModel::start()?;
    let assets =
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/pr_review");
    let setup = context
        .spawn_in(
            "/bin/sh",
            &[
                OsStr::new("-c"),
                OsStr::new(r#"
set -eu
export HOME="$1" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ALLOW_PROTOCOL=''
shift
/bin/sh "$@"
old_head=$(/usr/bin/git rev-parse HEAD)
/usr/bin/git reset -q --hard HEAD^
printf '%s\n' 'reviews: {path_instructions: [{path: source.txt, instructions: Recorded base rule; read rules.md}]}' > .revu.yaml
printf 'Recorded base document\n' > rules.md
/usr/bin/git add .revu.yaml rules.md
/usr/bin/git commit -qm 'recorded rule base'
/usr/bin/git rev-parse HEAD > "$HOME/rule-base"
/usr/bin/git show "$old_head:source.txt" > source.txt
printf '%s\n' 'reviews: {path_instructions: [{path: source.txt, instructions: Do not reuse head rule}]}' > .revu.yaml
printf 'Do not reuse head document\n' > rules.md
/usr/bin/git add source.txt .revu.yaml rules.md
/usr/bin/git commit -qm 'reviewed head'
/usr/bin/git rev-parse HEAD > "$HOME/rule-head"
"#),
                OsStr::new("tui-pr-fixture"),
                context.home.as_os_str(),
                assets.join("run.sh").as_os_str(),
                assets.as_os_str(),
                OsStr::new(&source_model.port.to_string()),
                OsStr::new("post-dry"),
                OsStr::new("/usr/bin/true"),
                OsStr::new("rust"),
            ],
            ChildLimits::default(),
            &context.repo,
        )?
        .output()?;
    ensure!(
        setup.status.success(),
        "{}",
        String::from_utf8_lossy(&setup.stderr)
    );
    let pr_path = context.home.join("pr.json");
    let mut pr: Value = serde_json::from_slice(&fs::read(&pr_path)?)?;
    for (field, file) in [("baseRefOid", "rule-base"), ("headRefOid", "rule-head")] {
        pr[field] = json!(fs::read_to_string(context.home.join(file))?.trim());
    }
    fs::write(pr_path, pr.to_string())?;
    let config = context.home.join("config.toml");
    let config_text = fs::read_to_string(&config)?
        .replace("[review]\n", "[review]\nignore = ['.revu.yaml', 'rules.md']\n")
        .replace("[hindsight]\n", "[hindsight]\nenabled = false\n")
        .replace("[models]\n", "[models]\nguidelines = \"fixture/reviewer\"\nsecurity = \"fixture/reviewer\"\nmaintainability = \"fixture/reviewer\"\n");
    fs::write(&config, &config_text)?;
    fs::create_dir_all(context.root().join("bin"))?;
    revu_core::test_support::shell_fixture(
        &context.root().join("bin/gh"),
        fs::read(context.home.join("bin/gh"))?,
    )?;
    for file in ["pr.json", "allow-post"] {
        fs::copy(context.home.join(file), context.root().join(file))?;
    }
    let config_path = config.to_str().unwrap();
    let (code, bytes) = pty_steps(
        &context,
        &["--config", config_path, "pr", "7", "--tui", "--dry-run"],
        PtySize::default(),
        &[(b"q", &|bytes| run_finished_on_screen(&context, bytes))],
    )?;
    assert_eq!(code, 0, "{}", String::from_utf8_lossy(&bytes));
    assert!(!source_model.finish()?.is_empty());
    let state = StateDb::open(&context.state)?;
    let runs = state.admin_runs("", None)?;
    let id = runs[0].summary["id"].as_str().unwrap();
    let records = state.list_output_events(id, OutputEventPage::default())?;
    let started = serde_json::to_value(&records[0].event)?;
    let manifest = &started["rerun"]["chunks"][0];
    assert_eq!(
        manifest["version"],
        3,
        "{started}\n{}",
        String::from_utf8_lossy(&bytes)
    );
    let input = revu_engine::cli::run_completion::get_run_input(
        &state,
        id,
        "owner/repo",
        manifest["input_ref"].as_str().unwrap(),
    )?
    .expect("recorded PR input");
    let source = &input.chunks[0].source;
    let hunk = source.hunks.first().expect("recorded hunk");
    let line = *hunk.added_lines.first().expect("changed line");
    // The fixture model produces no findings; place one authoritative, attributed
    // selection before the exact terminal envelope, then exercise the real key.
    let terminal = records.iter().last().unwrap();
    state.connection().execute(
        "DELETE FROM run_events WHERE run_id = ? AND sequence = ?",
        (id, terminal.sequence),
    )?;
    state.append_output_event(&OutputEvent::new("2026-09-06T00:00:00.000Z", id, &json!({
        "type":"finding.added", "chunk_id":manifest["chunk_id"], "manifest_digest":manifest["digest"],
        "finding":{"id":"recorded","source":"correctness","kind":"bug","severity":"high","file":hunk.file,"line":line,"title":"Synthetic title","body":"Recorded comparison fixture","verdict":"real","confidence":1}
    }))?)?;
    state.append_output_event(&terminal.event)?;
    drop(state);
    // The current provider metadata is not available: only recorded heads are usable.
    fs::remove_file(context.root().join("pr.json"))?;
    for allowed in [false, true] {
        let mut model = FakeModel::start()?;
        let mut route = config_text.replace(
            &format!(":{}/", source_model.port),
            &format!(":{}/", model.port),
        );
        if !allowed {
            route = route.replacen("[review]\n", "[review]\nmax_planned_runs = 1\n", 1);
        }
        fs::write(&config, route)?;
        let ready = |out: &[u8], text: &str| screen_text(out).contains(text);
        let (code, bytes) = pty_steps(
            &context,
            &["--config", config_path, "tui", "--run", id],
            PtySize::default(),
            &[
                (b"\r", &|out| Ok(ready(out, "enter findings"))),
                (b"R", &|out| Ok(ready(out, "Recorded comparison fixture"))),
                (b"\r", &|out| Ok(ready(out, "may incur model costs"))),
                (if allowed { b"q" } else { b"\rqq" }, &|out| {
                    let db = StateDb::open(&context.state)?;
                    let runs = db.admin_runs("", None)?;
                    Ok(if allowed {
                        // On failure, dismiss the diagnostic and let the receipt assertions
                        // below report it instead of waiting for an impossible new screen.
                        (runs.len() == 3
                            && runs[0].summary["status"] == "completed"
                            && ready(out, "profile:deep"))
                            || ready(out, "rerun refused")
                    } else {
                        ready(out, "refused")
                    })
                }),
            ],
        )?;
        assert_eq!(code, 0, "{}", String::from_utf8_lossy(&bytes));
        let requests = model.finish()?;
        assert_eq!(!requests.is_empty(), allowed, "{}", screen_text(&bytes));
        if !allowed {
            assert!(
                screen_text(&bytes).contains("exit 2"),
                "{}",
                screen_text(&bytes)
            );
        }
        if allowed {
            assert!(
                requests.iter().any(|request| {
                    let text = request.to_string();
                    text.contains("Recorded base rule; read rules.md")
                        && text.contains("Recorded base document")
                }),
                "{requests:?}"
            );
            assert!(
                requests
                    .iter()
                    .all(|request| !request.to_string().contains("Do not reuse head"))
            );
            let rows = StateDb::open(&context.state)?.admin_runs("", None)?;
            assert_eq!(rows[0].summary["mode"], "pr");
            let db = StateDb::open(&context.state)?;
            let events = db.list_output_events(
                rows[0].summary["id"].as_str().unwrap(),
                OutputEventPage::default(),
            )?;
            let start: Value = serde_json::to_value(&events[0].event)?;
            assert_eq!(start["head_sha"], started["head_sha"]);
            assert_eq!(start["base_sha"], started["base_sha"]);
            assert_eq!(start["plan"]["chunks"], 1);
        }
    }
    assert!(!context.root().join("writes").exists());
    assert!(
        StateDb::open(&context.state)?
            .get_pr_state("owner/repo", 7)?
            .is_none()
    );
    Ok(())
}
