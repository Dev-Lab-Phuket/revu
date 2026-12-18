//! Golden observations captured from the unchanged TypeScript CLI and TUI.

use anyhow::Result;
use portable_pty::PtySize;
use revu_core::test_support::TestContext;
use revu_engine::{output::protocol::OutputEvent, state::StateDb};
use serde_json::Value;
use std::fs;

use crate::tui_support::fixtures::{pty_steps, screen_text};

pub(super) fn vectors() -> Result<Value> {
    Ok(serde_json::from_str(include_str!(
        "../golden/tui/terminal.json"
    ))?)
}

#[test]
fn tui_replay_attach_and_replay_exit_codes_match_typescript() -> Result<()> {
    let reference = vectors()?;
    let context = TestContext::new()?;
    let config = context.root().join("fixture.toml");
    fs::write(
        &config,
        "[context]\nprovider = 'git'\n[memory]\nprovider = 'file'\n",
    )?;
    // Reuse the schema and persisted wire events from TypeScript, with independent
    // runs covering all terminal variants and detaching from an unfinished run.
    fs::write(&context.state, include_bytes!("../golden/tui/history.db"))?;
    let state = StateDb::open(&context.state)?;
    let runs = reference["exitRuns"].as_array().unwrap();
    let exits = reference["exits"].as_array().unwrap();
    assert_eq!(runs.len(), 5);
    assert_eq!(exits.len(), runs.len());
    for (run, expected) in runs.iter().zip(exits) {
        let id = run["id"].as_str().unwrap();
        let status = run["status"].as_str().unwrap();
        assert_eq!(expected["id"], id);
        state.connection().execute(
            "INSERT INTO runs(id,repo,mode,status,started_at,updated_at) VALUES(?1, 'owner/repo', 'branch', ?2, '2026-09-06', '2026-09-06')",
            (id, status),
        )?;
        for event in run["events"].as_array().unwrap() {
            state.append_output_event(&OutputEvent::from_json(&event.to_string())?)?;
        }
        for (flag, key) in [("--run", "replay"), ("--attach", "attach")] {
            let ready = |output: &[u8]| Ok(screen_text(output).contains("revu — progress"));
            let (code, output) = pty_steps(
                &context,
                &["--config", config.to_str().unwrap(), "tui", flag, id],
                PtySize::default(),
                &[(b"q", &ready)],
            )?;
            let text = String::from_utf8_lossy(&output);
            assert_eq!(
                u64::from(code),
                expected[key].as_u64().unwrap(),
                "{status} {flag}: {text}"
            );
            assert!(text.contains("\x1b[?1049l"), "{status} {flag}: {text}");
            let attach: Vec<_> = text
                .lines()
                .filter_map(|line| line.split_once("attach: ").map(|(_, status)| status))
                .collect();
            if flag == "--attach" {
                assert_eq!(
                    serde_json::json!(attach),
                    expected["attachStatus"],
                    "{status}: {text}"
                );
            } else {
                assert!(attach.is_empty(), "{status}: {text}");
            }
        }
    }
    Ok(())
}

#[test]
fn tui_render_typescript_unicode_wrapping_and_theme_contrast() -> Result<()> {
    use revu_tui::{
        theme::{Capability, Resolver, contrast},
        viewer::wrap,
    };
    let reference = vectors()?;
    let wraps = reference["wraps"].as_array().unwrap();
    assert_eq!(wraps.len(), 4);
    for example in wraps {
        let text = example["text"].as_str().unwrap();
        let width = example["width"].as_u64().unwrap() as usize;
        assert_eq!(
            serde_json::json!(wrap(text, width)),
            example["rows"],
            "{text:?} at {width}"
        );
    }
    let expected = &reference["theme"];
    let resolver = Resolver {
        capability: Capability::Truecolor,
        ..Resolver::default()
    };
    assert_eq!(
        serde_json::json!(resolver.names().map_err(anyhow::Error::msg)?),
        expected["names"]
    );
    let theme = resolver
        .load(expected["name"].as_str().unwrap())
        .map_err(anyhow::Error::msg)?;
    let color = |name| {
        let rgb = theme.color(name).nominal().unwrap();
        assert_eq!(
            serde_json::json!({"kind":"rgb", "r":rgb[0], "g":rgb[1], "b":rgb[2]}),
            expected["colors"][name]
        );
        rgb
    };
    let ratio = contrast(color("fg"), color("bg"));
    assert!((ratio - expected["contrast"].as_f64().unwrap()).abs() < 1e-9);
    Ok(())
}

#[test]
fn tui_render_responsive_headless_cells_match_typescript_layout() -> Result<()> {
    use ratatui::{Terminal, backend::TestBackend};
    use revu_tui::viewer::{KeyCode, KeyEvent, Page, ProgressState, Viewer};

    let reference = vectors()?;
    let layouts = reference["layouts"].as_array().unwrap();
    assert_eq!(layouts.len(), 3);
    let mut state = ProgressState::default();
    state.finding(
        serde_json::from_value(serde_json::json!({
            "id":"fixture", "file":"fixture.ts", "line":1, "severity":"low", "source":"correctness",
            "kind":"bug", "verdict":"real", "confidence":1, "title":"Fixture title", "body":"body"
        }))?,
        None,
    );
    let mut viewer = Viewer::default();
    let theme = revu_tui::theme::Resolver {
        capability: revu_tui::theme::Capability::Truecolor,
        ..Default::default()
    }
    .load("nord")
    .unwrap();
    viewer.set_theme(theme.clone());
    viewer.open("fixture".into(), state, false);
    viewer.key(KeyEvent::from(KeyCode::Enter));
    assert_eq!(viewer.page(), Page::Findings);
    for layout in layouts {
        let cols = layout["cols"].as_u64().unwrap() as u16;
        let workspace = layout["workspaceWidth"].as_u64().unwrap() as u16;
        let pane = layout["paneWidth"].as_u64().unwrap() as u16;
        let list_rows = layout["listRows"].as_u64().unwrap() as u16;
        let mut terminal = Terminal::new(TestBackend::new(cols, 29))?;
        terminal.draw(|frame| viewer.render(frame))?;
        let cells = terminal.backend().buffer();
        // Semantic expectations from the pinned reference findings.ts and app.ts.
        assert_eq!(cells[(0, 0)].fg, theme.terminal("heading"));
        assert!(
            cells[(0, 0)]
                .modifier
                .contains(ratatui::style::Modifier::BOLD)
        );
        assert_eq!(cells[(0, 1)].fg, theme.terminal("muted"));
        assert_eq!(cells[(0, 3)].fg, theme.terminal("selection_fg"));
        assert_eq!(cells[(0, 3)].bg, theme.terminal("selection_bg"));
        assert!(
            cells[(0, 2)]
                .modifier
                .contains(ratatui::style::Modifier::BOLD)
        );
        let detail_row = if layout["wide"] == true {
            2
        } else {
            2 + list_rows + 1
        };
        let x = workspace - pane;
        assert_eq!(
            (x..x + 6)
                .map(|x| cells[(x, detail_row)].symbol())
                .collect::<String>(),
            "Detail",
            "{cols} columns"
        );
        assert_eq!(
            (0..10).map(|x| cells[(x, 2)].symbol()).collect::<String>(),
            "▸ Findings",
            "{cols} columns"
        );
        let excerpt_row = detail_row + layout["detailRows"].as_u64().unwrap() as u16 + 1;
        assert_eq!(
            (x..x + 7)
                .map(|x| cells[(x, excerpt_row)].symbol())
                .collect::<String>(),
            "Excerpt",
            "{cols} columns"
        );
    }
    Ok(())
}
