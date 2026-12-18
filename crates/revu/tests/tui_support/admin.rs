use std::{fs, path::Path};

use anyhow::Result;
use portable_pty::PtySize;
use revu_core::test_support::TestContext;
use revu_engine::{
    output::protocol::OutputEvent,
    state::{
        StateDb,
        db::transactions::{FinishRun, RunStatus, StartRun},
    },
};
use serde_json::json;

use super::fixtures::{pty_steps, screen_text};

#[test]
fn tui_actions_triage_undo_and_learning_promotion_follow_authoritative_receipts() -> Result<()> {
    use revu_core::types::{LearningKind, LearningScope, LearningSource, Outcome};
    use revu_engine::memory::learnings::{AddLearning, LearningStore};
    let context = TestContext::new()?;
    context.git(&["init", "-b", "main"])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
    ])?;
    let id = "triage-pty";
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        format!(
            "[[repos]]\npath = {:?}\nlearnings = 'repo'\n",
            context.repo.to_str().unwrap()
        ),
    )?;
    let store = LearningStore::new(&context.repo.join(".revu/learnings.yaml"))?;
    store.add(AddLearning {
        kind: LearningKind::Rule,
        scope: LearningScope::File,
        pattern: "sample.ts".into(),
        rule_id: None,
        aliases: None,
        statement: "Preserve the verified fixture rule".into(),
        source: LearningSource {
            pr: 7,
            thread: "fixture-learning".into(),
            author: "Fixture".into(),
            origin: None,
        },
    })?;
    let db = seed_pr(&context, id)?;
    drop(db);
    let saved = || -> Result<_> {
        Ok(StateDb::open(&context.state)?.read_tui_finding("owner/repo", id, "one")?)
    };
    let rule = context.repo.join(".revu.yaml");
    let shown = |out: &[u8], needle: &str| screen_text(out).contains(needle);
    let (code, output) = pty_steps(
        &context,
        &["--config", config.to_str().unwrap(), "tui", "--run", id],
        PtySize::default(),
        &[
            (b"\r", &|out| Ok(shown(out, "enter findings"))),
            (b"a", &|out| {
                assert_eq!(saved()?.revision, 0);
                Ok(shown(out, "Fixture evidence"))
            }),
            (b"\ru", &|out| {
                let row = saved()?;
                Ok(row.revision == 1
                    && row.outcome == Some(Outcome::Accepted)
                    && shown(out, "Triage: Accepted"))
            }),
            (b"\rl", &|out| {
                let row = saved()?;
                Ok(row.revision == 2 && row.outcome.is_none() && shown(out, "Triage: open"))
            }),
            (b"p", &|out| {
                Ok(shown(out, "Preserve the verified fixture rule"))
            }),
            (b"\r", &|out| {
                assert!(!rule.exists());
                Ok(shown(out, "Promote learning to .revu.yaml"))
            }),
            (b"\rqqq", &|out| {
                Ok(rule.exists() && shown(out, "Learning saved"))
            }),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&output));
    assert!(fs::read_to_string(rule)?.contains("Preserve the verified fixture rule"));
    Ok(())
}

fn seed_pr(context: &TestContext, id: &str) -> Result<StateDb> {
    let mut db = StateDb::open(&context.state)?;
    db.start_run(StartRun {
        id,
        repo: "owner/repo",
        pr: Some(7),
        mode: "pr",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })?;
    for event in [
        json!({"type":"run.started","mode":"pr","repo":"owner/repo","profile":"quick","reason":"fixture","plan":{"chunks":1,"reviewers":[],"samples":{},"review_runs":0}}),
        json!({"type":"finding.added","finding":{"id":"one","source":"correctness","kind":"bug","severity":"high","file":"sample.ts","line":1,"title":"Fixture title","body":"Fixture evidence","confidence":1,"verdict":"real","fingerprint":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}}),
        json!({"type":"run.completed","stats":{"findings_n":1},"exit_code":0}),
    ] {
        db.append_output_event(&OutputEvent::new("2026-09-06T00:00:00.000Z", id, &event)?)?;
    }
    db.finish_run(
        id,
        FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    )?;
    Ok(db)
}

#[test]
fn tui_render_learning_list_follows_selection_in_short_wide_terminal() -> Result<()> {
    use revu_core::types::{LearningKind, LearningScope, LearningSource};
    use revu_engine::memory::learnings::{AddLearning, LearningStore};
    let context = TestContext::new()?;
    context.git(&["init", "-b", "main"])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/repo.git",
    ])?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        format!(
            "[[repos]]\npath = {:?}\nlearnings = 'repo'\n",
            context.repo.to_str().unwrap()
        ),
    )?;
    let store = LearningStore::new(&context.repo.join(".revu/learnings.yaml"))?;
    for (thread, statement) in [
        ("first", format!("{} trailing detail", "a".repeat(284))),
        ("second", "Second learning".to_owned()),
    ] {
        store.add(AddLearning {
            kind: LearningKind::Rule,
            scope: LearningScope::File,
            pattern: "sample.ts".into(),
            rule_id: None,
            aliases: None,
            statement,
            source: LearningSource {
                pr: 7,
                thread: thread.into(),
                author: "Fixture".into(),
                origin: None,
            },
        })?;
    }
    drop(seed_pr(&context, "learning-viewport")?);
    let before = fs::read(store.path())?;
    let size = PtySize {
        cols: 80,
        rows: 4,
        ..PtySize::default()
    };
    let shown = |out: &[u8], needle: &str| {
        super::fixtures::complete_styled_screen(out, size).is_some_and(|cells| {
            (0..size.rows).any(|y| {
                (0..size.cols)
                    .map(|x| cells[(x, y)].symbol())
                    .collect::<String>()
                    .contains(needle)
            })
        })
    };
    let (code, out) = pty_steps(
        &context,
        &["--config", config.to_str().unwrap(), "tui"],
        size,
        &[
            (b"l", &|out| Ok(shown(out, "revu — dashboard"))),
            (b"e", &|out| {
                Ok(shown(out, "▸ File [sample.ts]") && shown(out, "e edit · x remove"))
            }),
            (b"\x1b[B\x1b[B", &|out| {
                Ok(shown(out, "Learning statement") && !shown(out, "trailing detail"))
            }),
            (b"\x1b", &|out| Ok(shown(out, "trailing detail"))),
            (b"j", &|out| {
                Ok(shown(out, "▸ File [sample.ts]") && shown(out, "e edit · x remove"))
            }),
            (b"qq", &|out| {
                Ok(shown(out, "▸ File [sample.ts] Second learning")
                    && shown(out, "e edit · x remove"))
            }),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&out));
    assert_eq!(fs::read(store.path())?, before);
    Ok(())
}

#[test]
fn tui_render_picker_details_scroll_without_changing_preview() -> Result<()> {
    let context = TestContext::new()?;
    let config = context.root().join("fixture.toml");
    fs::write(&config, "[tui]\ntheme = 'default'\n")?;
    let themes = context.root().join("themes");
    fs::create_dir(&themes)?;
    fs::write(
        themes.join("zz-contrast.json"),
        r##"{"theme":{"text":"#000000","background":"#000000"}}"##,
    )?;
    let size = PtySize {
        cols: 80,
        rows: 3,
        ..PtySize::default()
    };
    let shown = |out: &[u8], needle: &str| {
        super::fixtures::complete_styled_screen(out, size).is_some_and(|cells| {
            (0..size.rows).any(|y| {
                (0..size.cols)
                    .map(|x| cells[(x, y)].symbol())
                    .collect::<String>()
                    .contains(needle)
            })
        })
    };
    let (code, out) = pty_steps(
        &context,
        &["--config", config.to_str().unwrap(), "tui"],
        size,
        &[
            (b"t", &|out| Ok(shown(out, "revu — dashboard"))),
            (b"jjjjjjjjjj", &|out| Ok(shown(out, "d details"))),
            (b"d", &|out| Ok(shown(out, "▸ zz-contrast"))),
            (b"j", &|out| Ok(shown(out, "close · arrows: scroll"))),
            (b"\x1b", &|out| {
                Ok(shown(out, "theme fg requantized for contrast"))
            }),
            (b"qq", &|out| Ok(shown(out, "▸ zz-contrast"))),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&out));
    assert_eq!(fs::read_to_string(&config)?, "[tui]\ntheme = 'default'\n");
    Ok(())
}

#[test]
fn tui_render_picker_persists_only_after_confirmation_and_ctrl_c_restores() -> Result<()> {
    let context = TestContext::new()?;
    let config = context.root().join("fixture.toml");
    let original = "[tui]\ntheme = \"default\"\n";
    fs::write(&config, original)?;
    let args = ["--config", config.to_str().unwrap(), "tui"];
    let (code, _) = pty_steps(
        &context,
        &args,
        PtySize::default(),
        &[
            (b"t", &|out| {
                Ok(screen_text(out).contains("revu — dashboard"))
            }),
            (
                b"j\x03",
                &|out| Ok(screen_text(out).contains("enter apply")),
            ),
        ],
    )?;
    assert_eq!(code, 0);
    assert_eq!(fs::read_to_string(&config)?, original);
    let (code, output) = pty_steps(
        &context,
        &args,
        PtySize::default(),
        &[
            (b"t", &|out| {
                Ok(screen_text(out).contains("revu — dashboard"))
            }),
            (b"j\r", &|out| Ok(screen_text(out).contains("enter apply"))),
            (b"q", &|_| Ok(fs::read_to_string(&config)? != original)),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&output));
    assert!(output.windows(8).any(|bytes| bytes == b"\x1b[?1049l"));
    let selected: toml::Value = toml::from_str(&fs::read_to_string(&config)?)?;
    assert_eq!(selected["tui"]["theme"].as_str(), Some("dracula"));
    assert!(
        !Path::new(&context.home)
            .join(".cache/revu/parsers")
            .exists()
    );
    Ok(())
}
