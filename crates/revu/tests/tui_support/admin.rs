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

use super::fixtures::{
    complete_styled_screen, pty_steps, pty_steps_with_colors, pty_steps_with_resize, screen_text,
};

fn frame_contains(out: &[u8], size: PtySize, needle: &str) -> bool {
    complete_styled_screen(out, size).is_some_and(|cells| {
        (0..size.rows).any(|y| {
            (0..size.cols)
                .map(|x| cells[(x, y)].symbol())
                .collect::<String>()
                .contains(needle)
        })
    })
}

#[test]
fn tui_render_binary_dashboard_live_filter() -> Result<()> {
    let context = TestContext::new()?;
    let mut db = StateDb::open(&context.state)?;
    for (id, repo) in [
        ("match-id", "owner/clarix"),
        ("other-id", "owner/unrelated"),
    ] {
        db.start_run(StartRun {
            id,
            repo,
            pr: None,
            mode: "branch",
            started_at: None,
            pid: None,
            metrics: Default::default(),
        })?;
        db.finish_run(
            id,
            FinishRun {
                status: RunStatus::Completed,
                ..Default::default()
            },
        )?;
    }
    drop(db);
    let size = PtySize {
        cols: 130,
        rows: 16,
        ..PtySize::default()
    };
    let (code, output) = pty_steps(
        &context,
        &["tui"],
        size,
        &[
            (b"/", &|out| {
                Ok(frame_contains(out, size, "owner/clarix")
                    && frame_contains(out, size, "owner/unrelated"))
            }),
            (b"cLaRiX", &|out| {
                Ok(frame_contains(out, size, "filter: / (2 of 2)"))
            }),
            (b"\r", &|out| {
                Ok(frame_contains(out, size, "filter: /cLaRiX (1 of 2)")
                    && frame_contains(out, size, "owner/clarix")
                    && !frame_contains(out, size, "owner/unrelated"))
            }),
            (b"q", &|out| {
                Ok(frame_contains(out, size, "filter: cLaRiX (1 of 2)")
                    && frame_contains(out, size, "match-id")
                    && !frame_contains(out, size, "other-id"))
            }),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&output));
    Ok(())
}

#[test]
fn tui_render_binary_dashboard_learnings_use_repo_fallback() -> Result<()> {
    let context = TestContext::new()?;
    context.git(&["init", "-b", "main"])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/fallback.git",
    ])?;
    let size = PtySize {
        cols: 130,
        rows: 16,
        ..PtySize::default()
    };
    let shown = |out: &[u8], text| frame_contains(out, size, text);
    let learnings = |out: &[u8]| Ok(shown(out, "Learnings · owner/fallback"));
    let mut db = StateDb::open(&context.state)?;
    let (code, out) = pty_steps(
        &context,
        &["tui"],
        size,
        &[
            (b"l", &|out| Ok(shown(out, "No runs yet"))),
            (b"qq", &learnings),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&out));

    db.start_run(StartRun {
        id: "hidden",
        repo: "owner/hidden",
        pr: None,
        mode: "branch",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })?;
    db.finish_run(
        "hidden",
        FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    )?;
    drop(db);
    let (code, out) = pty_steps(
        &context,
        &["tui"],
        size,
        &[
            (b"/", &|out| Ok(shown(out, "▸ completed hidden"))),
            (b"unmatched\r", &|out| Ok(shown(out, "filter: / (1 of 1)"))),
            (b"\rl", &|out| {
                Ok(shown(out, "filter: unmatched (0 of 1)") && shown(out, "No runs match"))
            }),
            (b"qq", &learnings),
        ],
    )?;
    assert_eq!(code, 0, "{}", screen_text(&out));
    Ok(())
}

#[test]
fn tui_render_binary_dashboard_learnings_use_selected_repo_after_narrowing() -> Result<()> {
    let context = TestContext::new()?;
    context.git(&["init", "-b", "main"])?;
    context.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/owner/launch.git",
    ])?;
    context.git(&["init", "-b", "main", "selected"])?;
    context.git(&[
        "-C",
        "selected",
        "remote",
        "add",
        "origin",
        "https://github.com/owner/selected.git",
    ])?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        format!("[[repos]]\npath = {:?}\n", context.repo.join("selected")),
    )?;
    let mut db = StateDb::open(&context.state)?;
    db.start_run(StartRun {
        id: "sel-run",
        repo: "owner/selected",
        pr: None,
        mode: "branch",
        started_at: None,
        pid: None,
        metrics: Default::default(),
    })?;
    db.finish_run(
        "sel-run",
        FinishRun {
            status: RunStatus::Completed,
            ..Default::default()
        },
    )?;
    drop(db);

    let wide = PtySize {
        cols: 130,
        rows: 16,
        ..PtySize::default()
    };
    let narrow = PtySize { cols: 59, ..wide };
    let (code, out) = pty_steps_with_resize(
        &context,
        &["--config", config.to_str().unwrap(), "tui"],
        wide,
        &[
            (b"/selected\r", &|out| {
                Ok(frame_contains(out, wide, "▸ completed sel-run"))
            }),
            (b"", &|out| {
                Ok(frame_contains(out, wide, "filter: selected (1 of 1)"))
            }),
            (b"l", &|out| {
                Ok(frame_contains(out, narrow, "Terminal too narrow"))
            }),
            (b"qq", &|out| {
                Ok(frame_contains(out, narrow, "Learnings · owner/selected"))
            }),
        ],
        1,
        narrow,
    )?;
    assert_eq!(code, 0, "{}", screen_text(&out));
    Ok(())
}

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
    let long_pattern = format!("sample/{}pattern-end.ts", "p".repeat(162));
    for (thread, pattern, statement) in [
        (
            "first",
            long_pattern.as_str(),
            format!("{} trailing detail", "a".repeat(284)),
        ),
        ("second", "sample.ts", "Second learning".to_owned()),
    ] {
        store.add(AddLearning {
            kind: LearningKind::Rule,
            scope: LearningScope::File,
            pattern: pattern.into(),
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
    for cols in [80, 200] {
        for colors in [&[][..], &[("NO_COLOR", "1")][..]] {
            let size = PtySize {
                cols,
                rows: 4,
                ..PtySize::default()
            };
            let shown = |out: &[u8], needle: &str| frame_contains(out, size, needle);
            let first_selected = |out: &[u8]| {
                shown(out, "▸ File")
                    && shown(out, "[sample/")
                    && !shown(out, "▸ File [sample.ts]")
                    && shown(out, "d details")
            };
            let (code, out) = pty_steps_with_colors(
                &context,
                &["--config", config.to_str().unwrap(), "tui"],
                size,
                &[
                    (b"l", &|out| Ok(shown(out, "▸ completed"))),
                    (b"d", &|out| {
                        Ok(first_selected(out) && !shown(out, "trailing detail"))
                    }),
                    (b"jjjj", &|out| {
                        Ok(shown(out, "Learning details") && shown(out, "Scope: File"))
                    }),
                    (b"jjjjjjjjjj", &|out| {
                        Ok(shown(out, "Pattern:") && shown(out, "pattern-end.ts"))
                    }),
                    (b"\x1b", &|out| Ok(shown(out, "trailing detail"))),
                    (b"j", &|out| Ok(first_selected(out))),
                    (b"k", &|out| {
                        Ok(shown(out, "▸ File [sample.ts] Second learning")
                            && shown(out, "d details"))
                    }),
                    (b"qq", &|out| Ok(first_selected(out))),
                ],
                colors,
            )?;
            assert_eq!(code, 0, "{}", screen_text(&out));
            assert_eq!(fs::read(store.path())?, before);
        }
    }
    Ok(())
}

#[test]
fn tui_render_learning_load_diagnostics_reachable_without_mutation() -> Result<()> {
    use revu_core::types::{LearningKind, LearningScope, LearningSource};
    use revu_engine::memory::learnings::{AddLearning, LearningStore};
    use revu_tui::theme::{Capability, Resolver};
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
            "[[repos]]\npath = {:?}\nlearnings = 'repo'\n[tui]\ntheme = 'catppuccin'\n",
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
        statement: "Valid rule".into(),
        source: LearningSource {
            pr: 7,
            thread: "valid".into(),
            author: "Fixture".into(),
            origin: None,
        },
    })?;
    drop(seed_pr(&context, "learning-diagnostics")?);
    let valid = fs::read_to_string(store.path())?;
    let size = PtySize {
        cols: 80,
        rows: 4,
        ..PtySize::default()
    };
    let shown = |out: &[u8], needle: &str| frame_contains(out, size, needle);
    for (prefix, selected) in [
        (valid.as_str(), "▸ File [sample.ts] Valid rule"),
        ("", "No learnings"),
    ] {
        let before = format!("{prefix}- bad\n- bad\n- bad\n- bad\n- bad\n- bad\n");
        fs::write(store.path(), &before)?;
        let loaded = store.load();
        assert_eq!(loaded.learnings.len(), usize::from(!prefix.is_empty()));
        assert_eq!(loaded.diagnostics.len(), 6);
        let final_diagnostic = loaded.diagnostics.last().unwrap();
        for (capability, colors) in [
            (Capability::Ansi256, &[][..]),
            (Capability::Monochrome, &[("NO_COLOR", "1")][..]),
        ] {
            let theme = Resolver {
                capability,
                no_color: capability == Capability::Monochrome,
                ..Default::default()
            }
            .load("catppuccin")
            .unwrap();
            let list_ready = |out: &[u8]| {
                shown(out, selected)
                    && complete_styled_screen(out, size).is_some_and(|cells| {
                        (0..size.rows).any(|y| {
                            let row = (0..size.cols)
                                .map(|x| cells[(x, y)].symbol())
                                .collect::<String>();
                            row.starts_with("Incomplete · d details")
                                && cells[(0, y)].fg == theme.terminal("warning")
                        })
                    })
            };
            let (code, out) = pty_steps_with_colors(
                &context,
                &["--config", config.to_str().unwrap(), "tui"],
                size,
                &[
                    (b"l", &|out| Ok(shown(out, "▸ completed"))),
                    (b"d", &|out| Ok(list_ready(out))),
                    (b"jjjjjjjjjjjjjjjj", &|out| {
                        Ok(shown(out, "Learning details") && shown(out, "close · arrows: scroll"))
                    }),
                    (b"\x1b", &|out| Ok(shown(out, final_diagnostic))),
                    (b"qq", &|out| Ok(list_ready(out))),
                ],
                colors,
            )?;
            assert_eq!(code, 0, "{}", screen_text(&out));
            assert_eq!(fs::read(store.path())?, before.as_bytes());
        }
    }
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
