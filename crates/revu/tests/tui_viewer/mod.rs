//! Headless regressions shared by the binary parity test registry.
use ratatui::{Terminal, backend::TestBackend};
use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};
use revu_tui::viewer::{
    Command, KeyCode, KeyEvent, Page, Progress, ProgressState, RunRow, RunStart, Viewer, clip, wrap,
};

fn key(viewer: &mut Viewer, code: KeyCode) -> Command {
    viewer.key(KeyEvent::from(code))
}

fn finding(id: &str, file: &str, severity: Severity) -> Finding {
    Finding {
        id: id.into(),
        file: file.into(),
        severity,
        line: 2,
        end_line: Some(3),
        source: FindingSource::Correctness,
        kind: FindingKind::Bug,
        title: format!("Finding {id} 界 e\u{301} 👩‍💻"),
        body: "detail text".into(),
        rule_id: None,
        suggestion: Some("replacement".into()),
        suggestion_base: None,
        confidence: 0.9,
        verdict: Verdict::Real,
        fingerprint: None,
        custom_agent_name: None,
        seen_in: None,
        verifier_reason: Some("verified source".into()),
    }
}

fn frame(viewer: &mut Viewer, width: u16, height: u16) -> String {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    terminal.draw(|frame| viewer.render(frame)).unwrap();
    (0..height)
        .map(|y| {
            (0..width)
                .map(|x| terminal.backend().buffer()[(x, y)].symbol())
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn styled_frame(viewer: &mut Viewer, width: u16, height: u16) -> ratatui::buffer::Buffer {
    let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
    // CompletedFrame is the actual renderer buffer. TestBackend's terminal
    // diff intentionally omits hidden cells of wide graphemes.
    terminal
        .draw(|frame| viewer.render(frame))
        .unwrap()
        .buffer
        .clone()
}

#[test]
fn tui_render_dashboard_semantic_cells() {
    use ratatui::style::Modifier;
    use revu_tui::theme::{Capability, Resolver};
    for name in ["catppuccin", "default"] {
        let theme = Resolver {
            capability: Capability::Truecolor,
            ..Default::default()
        }
        .load(name)
        .unwrap();
        let mut viewer = Viewer::default();
        viewer.set_theme(theme.clone());
        let statuses = [
            ("running", "warning"),
            ("partial", "warning"),
            ("completed", "success"),
            ("failed", "error"),
            ("aborted", "warning"),
            ("refused", "warning"),
        ];
        viewer.replace_runs(
            statuses
                .iter()
                .map(|(status, _)| RunRow {
                    status: (*status).into(),
                    id: (*status).into(),
                    ..Default::default()
                })
                .collect(),
        );
        for width in [70, 100] {
            let buffer = styled_frame(&mut viewer, width, 20);
            assert_eq!(buffer[(0, 0)].fg, theme.terminal("heading"));
            assert!(buffer[(0, 0)].modifier.contains(Modifier::BOLD));
            assert_eq!(buffer[(0, 1)].fg, theme.terminal("muted"));
            for (i, (_, token)) in statuses.iter().enumerate() {
                let y = 4 + i as u16;
                for x in 2..10 {
                    assert_eq!(
                        buffer[(x, y)].fg,
                        theme.terminal(if i == 0 { "selection_fg" } else { token })
                    );
                }
            }
            assert_eq!(buffer[(width - 1, 4)].bg, theme.terminal("selection_bg"));
            key(&mut viewer, KeyCode::Down);
            let buffer = styled_frame(&mut viewer, width, 20);
            assert_eq!(buffer[(2, 4)].fg, theme.terminal("warning"));
            assert_eq!(buffer[(2, 4)].bg, theme.terminal("bg"));
            assert_eq!(buffer[(width - 1, 5)].bg, theme.terminal("selection_bg"));
            key(&mut viewer, KeyCode::Up);
        }
    }
}

fn run_row(id: &str, repo: &str) -> RunRow {
    RunRow {
        id: id.into(),
        repo: repo.into(),
        status: "completed".into(),
        ..Default::default()
    }
}

fn type_run_query(viewer: &mut Viewer, input: &str) {
    for ch in input.chars() {
        assert_eq!(key(viewer, KeyCode::Char(ch)), Command::None);
    }
}

#[test]
fn tui_render_dashboard_filter_captures_text_and_keeps_selection() {
    use revu_tui::viewer::interrupt_key;

    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![
        run_row("first", "owner/Clarix.One"),
        run_row("other", "owner/unrelated"),
        run_row("last", "owner/Clarix.Two"),
    ]);
    key(&mut viewer, KeyCode::Down);
    key(&mut viewer, KeyCode::Down);
    assert_eq!(viewer.selected_run().unwrap().id, "last");
    frame(&mut viewer, 80, 10);

    type_run_query(&mut viewer, "/");
    assert_eq!(key(&mut viewer, KeyCode::Backspace), Command::None);
    type_run_query(&mut viewer, "CLARIX");
    assert_eq!(viewer.selected_run().unwrap().id, "last");
    type_run_query(&mut viewer, "qtl?j/a");
    assert!(viewer.selected_run().is_none());
    assert!(frame(&mut viewer, 80, 10).contains("filter: /CLARIXqtl?j/a (0 of 3)"));
    for _ in "qtl?j/a".chars() {
        assert_eq!(key(&mut viewer, KeyCode::Backspace), Command::None);
    }
    assert_eq!(viewer.selected_run().unwrap().id, "first");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert_eq!(viewer.page(), Page::Dashboard);
    assert!(frame(&mut viewer, 80, 10).contains("▸ completed first"));
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("first".into())
    );
    assert_eq!(key(&mut viewer, KeyCode::Char('j')), Command::None);
    assert!(frame(&mut viewer, 80, 10).contains("▸ completed last"));
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("last".into())
    );

    type_run_query(&mut viewer, "/.One");
    assert_eq!(viewer.selected_run().unwrap().id, "first");
    assert!(frame(&mut viewer, 80, 10).contains("filter: /CLARIX.One (1 of 3)"));
    assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
    assert!(!frame(&mut viewer, 80, 10).contains("filter:"));
    type_run_query(&mut viewer, "/unrelated");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert_eq!(viewer.selected_run().unwrap().id, "other");
    assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
    assert_eq!(viewer.selected_run().unwrap().id, "other");
    assert_eq!(key(&mut viewer, KeyCode::Down), Command::None);
    assert_eq!(viewer.selected_run().unwrap().id, "last");
    type_run_query(&mut viewer, "/");
    assert_eq!(viewer.key(interrupt_key()), Command::Quit);
}

#[test]
fn tui_render_dashboard_filter_searches_unclipped_columns() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![
        run_row("other", "owner/unrelated"),
        RunRow {
            pr: Some(843),
            mode: "incremental".into(),
            profile: "unabridged-profile".into(),
            status: "running-long-status".into(),
            findings: 857,
            tokens: 7250,
            cost: Some(3.57),
            progress: Some(Progress {
                completed: 7,
                planned: 13,
            }),
            counts: Some(revu_core::types::TaskCounts {
                completed: 8,
                planned: 14,
                failed: 3,
                successful: 5,
            }),
            ..run_row("selected-full-id", "owner/Café.full-repo")
        },
    ]);
    let narrow = frame(&mut viewer, 70, 10);
    for hidden in [
        "Café.full-repo",
        "#843",
        "-full-id",
        "incremental",
        "-profile",
    ] {
        assert!(!narrow.contains(hidden), "{hidden}");
    }
    for query in [
        "OWNER/CAFÉ.full-repo",
        "CAFÉ.full-repo#843",
        "#843",
        "43",
        "-full-id",
        "INCREMENTAL",
        "-profile",
        "-long-status",
    ] {
        type_run_query(&mut viewer, "/");
        type_run_query(&mut viewer, query);
        assert_eq!(
            viewer.selected_run().map(|row| row.id.as_str()),
            Some("selected-full-id"),
            "{query}"
        );
        assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
    }
    for query in [
        "857",
        "7250",
        "7.2k",
        "$3.57*",
        "7/13",
        "done 8/14 failed 3",
    ] {
        type_run_query(&mut viewer, "/");
        type_run_query(&mut viewer, query);
        assert!(viewer.selected_run().is_none(), "{query}");
        assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
    }
}

#[test]
fn tui_render_dashboard_filter_matches_all_sigma_forms() {
    let profile = RunRow {
        profile: "Build-ΟΣ".into(),
        ..run_row("match", "owner/project")
    };
    let pr = RunRow {
        pr: Some(843),
        ..run_row("match", "owner/ΟΣ")
    };
    for (row, suffix) in [(profile, ""), (pr, "#843")] {
        let mut viewer = Viewer::default();
        viewer.replace_runs(vec![run_row("other", "owner/unrelated"), row]);
        frame(&mut viewer, 80, 10);
        for sigma in ['Σ', 'σ', 'ς'] {
            let query = format!("/{sigma}{suffix}");
            type_run_query(&mut viewer, &query);
            assert_eq!(
                viewer.selected_run().map(|row| row.id.as_str()),
                Some("match"),
                "{query}"
            );
            assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
        }
    }
}

#[test]
fn tui_render_dashboard_filter_narrow_footer_reflects_editing_keys() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![run_row("match", "owner/query")]);
    assert!(frame(&mut viewer, 80, 10).contains("/ filter"));
    type_run_query(&mut viewer, "/");

    let narrow = frame(&mut viewer, 59, 10);
    assert!(narrow.starts_with("filter: / (1 of 1)"));
    let footer = narrow.lines().last().unwrap().trim();
    assert_eq!(footer, "ctrl-c quit  enter keep  esc clear");
    let narrower = frame(&mut viewer, 24, 10);
    assert_eq!(
        narrower.lines().last().unwrap().trim(),
        "esc clear  enter keep"
    );
    type_run_query(&mut viewer, "q");
    assert!(frame(&mut viewer, 80, 10).contains("filter: /q (1 of 1)"));

    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    let narrow = frame(&mut viewer, 59, 10);
    assert!(narrow.starts_with("Terminal too narrow"));
    assert_eq!(narrow.lines().last().unwrap().trim(), "q quit");
}

#[test]
fn tui_render_dashboard_filter_cells_in_short_and_monochrome_terminals() {
    use revu_tui::theme::{Capability, Resolver};
    for no_color in [false, true] {
        let theme = Resolver {
            capability: Capability::Truecolor,
            no_color,
            ..Default::default()
        }
        .load("default")
        .unwrap();
        let mut viewer = Viewer::default();
        viewer.set_theme(theme.clone());
        viewer.replace_runs(vec![
            run_row("match-a", "owner/clarix-a"),
            run_row("other", "owner/unrelated"),
            run_row("match-c", "owner/clarix-c"),
        ]);
        frame(&mut viewer, 70, 20);
        type_run_query(&mut viewer, "/clarix");
        let screen = frame(&mut viewer, 70, 20);
        assert!(screen.contains("filter: /clarix (2 of 3)"));
        assert!(screen.contains("match-a"));
        assert!(screen.contains("match-c"));
        assert!(!screen.contains("other"));
        assert_eq!(
            styled_frame(&mut viewer, 70, 20)[(0, 0)].fg,
            theme.terminal("accent")
        );
        key(&mut viewer, KeyCode::Enter);
        key(&mut viewer, KeyCode::Down);
        let short = frame(&mut viewer, 70, 4);
        assert!(short.contains("filter: clarix (2 of 3)"));
        assert!(short.contains("▸ completed match-c"));
        assert!(!short.contains("match-a"));
        assert_eq!(
            styled_frame(&mut viewer, 70, 4)[(0, 1)].fg,
            theme.terminal("muted")
        );
        type_run_query(&mut viewer, "/*");
        let empty = frame(&mut viewer, 70, 4);
        assert!(empty.contains("filter: /clarix* (0 of 3)"));
        assert!(empty.contains("No runs match"));
        assert!(!empty.contains("match-c"));
    }
}

#[test]
fn tui_render_dashboard_runs_fill_the_body_without_a_learnings_footer() {
    let mut viewer = Viewer::default();
    assert!(!frame(&mut viewer, 80, 12).contains("Learnings by repo"));
    viewer.replace_runs(
        (0..20)
            .map(|i| run_row(&format!("run-{i}"), &format!("owner/repo-{i}")))
            .collect(),
    );
    viewer.dashboard.learning_counts = (0..20).map(|i| (format!("owner/repo-{i}"), i)).collect();
    let screen = frame(&mut viewer, 80, 12);
    assert!(!screen.contains("Learnings by repo"));
    assert!(screen.lines().nth(10).unwrap().contains("completed run-6"));
}

#[test]
fn tui_render_dashboard_learning_count_tracks_navigation_and_filtering() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![
        run_row("first", "owner/alpha"),
        run_row("second", "owner/beta"),
        run_row("third", "owner/gamma"),
    ]);
    viewer
        .dashboard
        .learning_counts
        .insert("owner/alpha".into(), 12);
    viewer
        .dashboard
        .learning_counts
        .insert("owner/beta".into(), 0);
    assert!(frame(&mut viewer, 80, 12).contains("q quit  l learnings (12)"));
    key(&mut viewer, KeyCode::Down);
    assert!(frame(&mut viewer, 80, 12).contains("l learnings (0)"));
    key(&mut viewer, KeyCode::Down);
    assert!(
        frame(&mut viewer, 80, 12)
            .trim_end()
            .ends_with("l learnings")
    );
    type_run_query(&mut viewer, "/alpha");
    key(&mut viewer, KeyCode::Enter);
    let screen = frame(&mut viewer, 80, 12);
    let hint = screen.lines().last().unwrap();
    for label in [
        "/ edit",
        "esc clear",
        "j/k move",
        "enter open",
        "? help",
        "t theme",
        "q quit",
        "l learnings (12)",
    ] {
        assert!(hint.contains(label), "{hint}");
    }
}

#[test]
fn tui_render_dashboard_learnings_use_the_filtered_selection() {
    let mut viewer = Viewer::default();
    let learnings = KeyEvent::from(KeyCode::Char('l'));
    assert!(frame(&mut viewer, 80, 10).contains("l learnings"));
    assert_eq!(viewer.key(learnings), Command::Shortcut(learnings));
    assert!(viewer.selected_run().is_none());
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);

    viewer.replace_runs(vec![run_row("match", "other/repo")]);
    frame(&mut viewer, 80, 10);
    assert_eq!(viewer.key(learnings), Command::Shortcut(learnings));
    assert_eq!(viewer.selected_run().unwrap().repo, "other/repo");
    type_run_query(&mut viewer, "/unmatched");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert_eq!(viewer.key(learnings), Command::Shortcut(learnings));
    assert!(viewer.selected_run().is_none());
    let screen = frame(&mut viewer, 80, 10);
    assert!(screen.contains("No runs match"));
    assert!(screen.contains("l learnings"));
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
}

#[test]
fn tui_render_dashboard_filter_reserves_the_first_body_row_while_editing() {
    use ratatui::backend::Backend;

    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![run_row("match", "owner/query")]);
    viewer.diagnostic = Some("cannot open run".into());
    let expected = [
        "filter: /q (1 of 1)",
        "Dashboard error: cannot open run",
        "▸ completed match",
    ];
    for height in 2..=4 {
        frame(&mut viewer, 60, height);
        type_run_query(&mut viewer, "/q");
        let mut terminal = Terminal::new(TestBackend::new(60, height)).unwrap();
        terminal.draw(|frame| viewer.render(frame)).unwrap();
        let cursor = terminal.backend_mut().get_cursor_position().unwrap();
        assert_eq!((cursor.x, cursor.y), ("filter: /q".len() as u16, 0));
        for (y, &prefix) in expected.iter().take(usize::from(height - 1)).enumerate() {
            let row: String = (0..60)
                .map(|x| terminal.backend().buffer()[(x, y as u16)].symbol())
                .collect();
            assert!(row.starts_with(prefix), "row {y}: {row}");
        }
        assert_eq!(key(&mut viewer, KeyCode::Esc), Command::None);
    }
}

#[test]
fn tui_render_dashboard_filter_keeps_editing_through_a_one_row_resize() {
    use ratatui::backend::Backend;

    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![
        run_row("first", "owner/queryq-a"),
        run_row("selected", "owner/queryq-b"),
    ]);
    frame(&mut viewer, 80, 10);
    assert_eq!(key(&mut viewer, KeyCode::Down), Command::None);
    type_run_query(&mut viewer, "/query");
    assert!(frame(&mut viewer, 80, 10).starts_with("filter: /query (2 of 2)"));

    let mut one_row = Terminal::new(TestBackend::new(60, 1)).unwrap();
    one_row.draw(|frame| viewer.render(frame)).unwrap();
    type_run_query(&mut viewer, "q");
    one_row.draw(|frame| viewer.render(frame)).unwrap();
    let row: String = (0..60)
        .map(|x| one_row.backend().buffer()[(x, 0)].symbol())
        .collect();
    assert!(row.starts_with("filter: /queryq (2 of 2)"), "{row}");
    let cursor = one_row.backend_mut().get_cursor_position().unwrap();
    assert_eq!((cursor.x, cursor.y), ("filter: /queryq".len() as u16, 0));
    assert_eq!(viewer.selected_run().unwrap().id, "selected");

    assert!(frame(&mut viewer, 80, 10).starts_with("filter: /queryq (2 of 2)"));
    type_run_query(&mut viewer, "-b");
    assert!(frame(&mut viewer, 80, 10).starts_with("filter: /queryq-b (1 of 2)"));
    assert_eq!(viewer.selected_run().unwrap().id, "selected");
}

#[test]
fn tui_render_dashboard_filter_can_start_in_a_one_row_terminal() {
    let mut viewer = Viewer::default();
    assert!(frame(&mut viewer, 60, 1).contains("/ filter"));
    type_run_query(&mut viewer, "/q");
    assert!(frame(&mut viewer, 60, 1).starts_with("filter: /q (0 of 0)"));
    // Even the smallest nonempty terminal has a visible input cell.
    assert!(frame(&mut viewer, 1, 1).starts_with('/'));
}

#[test]
fn tui_render_dashboard_filter_keeps_the_editing_tail_visible() {
    use ratatui::backend::Backend;

    let mut viewer = Viewer::default();
    frame(&mut viewer, 60, 10);
    type_run_query(&mut viewer, &format!("/{}e\u{301}界q", "👩‍💻".repeat(32)));
    assert!(frame(&mut viewer, 60, 10).contains("filter: /…"));
    assert!(frame(&mut viewer, 60, 10).contains("界 q "));
    assert_eq!(key(&mut viewer, KeyCode::Backspace), Command::None);

    let mut terminal = Terminal::new(TestBackend::new(60, 10)).unwrap();
    terminal.draw(|frame| viewer.render(frame)).unwrap();
    let cursor = terminal.backend_mut().get_cursor_position().unwrap();
    assert_eq!(
        terminal.backend().buffer()[(cursor.x, cursor.y)].symbol(),
        " "
    );
    assert_eq!(
        terminal.backend().buffer()[(cursor.x - 2, cursor.y)].symbol(),
        "界"
    );
    assert!(!frame(&mut viewer, 60, 10).contains("(0 of 0)"));
}

#[test]
fn tui_render_dashboard_filter_prioritizes_query_and_cursor_at_20_columns() {
    use ratatui::backend::Backend;

    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![run_row("match", "owner/ab")]);
    let mut terminal = Terminal::new(TestBackend::new(20, 4)).unwrap();
    terminal.draw(|frame| viewer.render(frame)).unwrap();
    type_run_query(&mut viewer, "/ab");
    terminal.draw(|frame| viewer.render(frame)).unwrap();
    let row: String = (0..20)
        .map(|x| terminal.backend().buffer()[(x, 0)].symbol())
        .collect();
    assert_eq!(row.trim_end(), "filter: /ab");
    let cursor = terminal.backend_mut().get_cursor_position().unwrap();
    assert_eq!((cursor.x, cursor.y), (11, 0));

    assert!(frame(&mut viewer, 80, 10).starts_with("filter: /ab (1 of 1)"));
}

#[test]
fn tui_render_dashboard_filter_clamps_selection_after_rows_are_truncated() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![
        run_row("first", "owner/query-a"),
        run_row("remaining", "owner/query-b"),
        run_row("unrelated", "owner/other"),
        run_row("removed", "owner/query-c"),
    ]);
    type_run_query(&mut viewer, "/query");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    key(&mut viewer, KeyCode::Down);
    key(&mut viewer, KeyCode::Down);
    assert_eq!(viewer.selected_run().unwrap().id, "removed");

    viewer.dashboard.rows.truncate(3);
    assert_eq!(
        viewer.selected_run().map(|row| row.id.as_str()),
        Some("remaining")
    );
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("remaining".into())
    );
    assert!(frame(&mut viewer, 80, 10).contains("▸ completed remainin "));
    key(&mut viewer, KeyCode::Up);
    assert_eq!(viewer.selected_run().unwrap().id, "first");
}

#[test]
fn tui_render_dashboard_filter_opens_a_match_regardless_of_terminal_size() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![run_row("match", "owner/query")]);
    frame(&mut viewer, 60, 2);
    type_run_query(&mut viewer, "/query");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert!(frame(&mut viewer, 60, 2).contains("▸ completed match"));
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("match".into())
    );
    for (width, height) in [(60, 1), (59, 10)] {
        let screen = frame(&mut viewer, width, height);
        assert!(!screen.contains("▸ completed match"));
        if width < 60 {
            assert!(screen.contains("Terminal too narrow"));
        }
        assert_eq!(
            key(&mut viewer, KeyCode::Enter),
            Command::Open("match".into())
        );
    }

    frame(&mut viewer, 60, 2);
    type_run_query(&mut viewer, "/*");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert!(frame(&mut viewer, 60, 2).contains("No runs match"));
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
}

#[test]
fn tui_render_dashboard_filter_keeps_open_errors_visible() {
    let mut viewer = Viewer::default();
    viewer.replace_runs(vec![run_row("match", "owner/query")]);
    frame(&mut viewer, 60, 2);
    type_run_query(&mut viewer, "/query");
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    viewer.diagnostic = Some("cannot open run".into());
    let tiny = frame(&mut viewer, 60, 2);
    assert!(tiny.contains("Dashboard error: cannot open run"));
    assert!(!tiny.contains("▸ completed match"));
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("match".into())
    );

    let short = frame(&mut viewer, 60, 3);
    assert!(short.contains("Dashboard error: cannot open run"));
    assert!(short.contains("▸ completed match"));
    assert!(!short.contains("filter: query"));
    assert_eq!(
        key(&mut viewer, KeyCode::Enter),
        Command::Open("match".into())
    );

    let taller = frame(&mut viewer, 60, 4);
    assert!(taller.contains("Dashboard error: cannot open run"));
    assert!(taller.contains("▸ completed match"));
    assert!(taller.contains("filter: query"));
}

fn wait_for_syntax(mut ready: impl FnMut() -> bool, timeout: std::time::Duration) -> bool {
    let deadline = std::time::Instant::now() + timeout;
    loop {
        if ready() {
            return true;
        }
        if std::time::Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
}

#[test]
fn tui_render_syntax_wait_is_bounded() {
    assert!(!wait_for_syntax(
        || false,
        std::time::Duration::from_millis(20)
    ));
}

#[test]
fn tui_render_excerpt_marked_cells_and_syntax() {
    use ratatui::style::Modifier;
    use revu_tui::{
        syntax::{Grammar, Loaded, Session},
        theme::{Capability, Resolver},
        viewer::Excerpt,
    };
    fn delayed_loader(grammar: &Grammar) -> Result<Loaded, String> {
        std::thread::sleep(std::time::Duration::from_millis(1200));
        Loaded::new(grammar)
    }
    for capability in [
        Capability::Truecolor,
        Capability::Ansi256,
        Capability::Ansi16,
        Capability::Monochrome,
    ] {
        let theme = Resolver {
            capability,
            ..Default::default()
        }
        .load("catppuccin")
        .unwrap();
        let mut viewer = if capability == Capability::Truecolor {
            Viewer::with_syntax(Session::with_loader(delayed_loader))
        } else {
            Viewer::default()
        };
        viewer.set_theme(theme.clone());
        let mut f = finding("range", "a.rs", Severity::High);
        f.line = 95;
        f.end_line = Some(97);
        let mut progress = ProgressState::default();
        progress.finding(f, None);
        viewer.open("run".into(), progress, false);
        key(&mut viewer, KeyCode::Enter);
        assert!(viewer.apply_excerpt(
            viewer.detail_request().unwrap(),
            Ok(Some(Excerpt {
                start_line: 94,
                text: format!(
                    "// before\nlet x = \"a\"; // comment\n\n// 界{}\n// after",
                    "wrapped ".repeat(24)
                )
            }))
        ));
        // Trigger lazy loading, then require successful readiness before making
        // syntax-style assertions (the first render can only be plaintext).
        styled_frame(&mut viewer, 145, 42);
        assert!(
            wait_for_syntax(
                || viewer.poll_syntax(),
                revu_core::test_support::TEST_WATCHDOG
            ),
            "packaged parser did not become ready"
        );
        let buffer = styled_frame(&mut viewer, 145, 42);
        let row = |n: u16| {
            (46..145)
                .map(|x| buffer[(x, n)].symbol())
                .collect::<String>()
        };
        let before = (0..42).find(|&y| row(y).starts_with("94")).unwrap();
        let after = (before + 1..42)
            .find(|&y| row(y).starts_with("98"))
            .unwrap();
        assert!(after > before + 4, "expected wrapped range");
        for y in before..=after {
            let marked = y > before && y < after;
            for x in 46..145 {
                assert_eq!(
                    buffer[(x, y)].bg,
                    theme.terminal(if marked { "finding_bg" } else { "bg" }),
                    "cell {x},{y}"
                );
            }
            assert_eq!(row(y).contains('▸'), theme.range_cue() && marked);
        }
        assert_eq!(buffer[(52, before + 1)].fg, theme.terminal("accent"));
        assert!(buffer[(52, before + 1)].modifier.contains(Modifier::BOLD));
        assert_eq!(buffer[(60, before + 1)].fg, theme.terminal("success"));
        assert!(buffer[(65, before + 1)].modifier.contains(Modifier::ITALIC));
        assert_eq!(buffer[(65, before + 1)].fg, theme.terminal("muted"));
        assert_eq!(buffer[(56, before + 1)].fg, theme.terminal("fg"));
        assert_eq!(buffer[(46, before + 1)].fg, theme.terminal("muted"));
    }
}

#[test]
fn tui_render_plaintext_range_survives_wrap_resize_and_scroll() {
    use revu_tui::{
        theme::{Capability, Resolver, Variant},
        viewer::Excerpt,
    };
    for (variant, capability) in [
        (Variant::Dark, Capability::Truecolor),
        (Variant::Light, Capability::Truecolor),
        (Variant::Dark, Capability::Monochrome),
    ] {
        let theme = Resolver {
            variant,
            capability,
            ..Default::default()
        }
        .load("default")
        .unwrap();
        let mut viewer = Viewer::default();
        viewer.set_theme(theme.clone());
        let mut progress = ProgressState::default();
        progress.finding(finding("plain", "data.unknown", Severity::High), None);
        viewer.open("run".into(), progress, false);
        key(&mut viewer, KeyCode::Enter);
        assert!(viewer.apply_excerpt(
            viewer.detail_request().unwrap(),
            Ok(Some(Excerpt {
                start_line: 1,
                text: format!("before\n{}\n\nafter", "界 plain ".repeat(150))
            }))
        ));
        key(&mut viewer, KeyCode::Tab);
        key(&mut viewer, KeyCode::Tab);
        for width in [145, 70] {
            let x = if width >= 140 { 46 } else { 0 };
            let buffer = styled_frame(&mut viewer, width, 30);
            let row = |y| {
                (x..width)
                    .map(|col| buffer[(col, y)].symbol())
                    .collect::<String>()
            };
            let marked = (0..30).find(|&y| row(y).starts_with("2    ")).unwrap();
            assert!(row(marked - 1).starts_with("1    "));
            assert!(!row(marked - 1).contains('▸'));
            for y in marked..marked + 2 {
                assert_eq!(row(y).contains('▸'), theme.range_cue());
                assert!((x..width).all(|col| buffer[(col, y)].bg == theme.terminal("finding_bg")));
            }
            key(&mut viewer, KeyCode::Down);
            let scrolled = styled_frame(&mut viewer, width, 30);
            let scrolled_row = |y| {
                (x..width)
                    .map(|col| scrolled[(col, y)].symbol())
                    .collect::<String>()
            };
            assert!(scrolled_row(marked - 1).starts_with("2    "));
            assert!(!(0..30).any(|y| scrolled_row(y).starts_with("1    ")));
            for y in marked - 1..=marked + 1 {
                assert!(
                    (x..width).all(|col| scrolled[(col, y)].bg == theme.terminal("finding_bg"))
                );
            }
            key(&mut viewer, KeyCode::Up);
            assert_eq!(styled_frame(&mut viewer, width, 30), buffer);

            // Scroll until the first marked source row is offscreen. The
            // continuation and adjacent unmarked row must remain distinct.
            for _ in 0..100 {
                key(&mut viewer, KeyCode::Down);
            }
            let end = styled_frame(&mut viewer, width, 30);
            let end_row = |y| {
                (x..width)
                    .map(|col| end[(col, y)].symbol())
                    .collect::<String>()
            };
            assert!(!(0..30).any(|y| end_row(y).starts_with("2    ")));
            let after = (0..30).find(|&y| end_row(y).starts_with("4    ")).unwrap();
            assert!(!end_row(after).contains('▸'));
            assert!(end_row(after - 1).starts_with("3    "));
            assert!(end_row(after - 2).contains("plain"));
            for y in [after - 2, after - 1] {
                assert_eq!(end_row(y).contains('▸'), theme.range_cue());
                assert!((x..width).all(|col| end[(col, y)].bg == theme.terminal("finding_bg")));
            }
            for _ in 0..100 {
                key(&mut viewer, KeyCode::Up);
            }
        }
    }
}

#[test]
fn tui_render_findings_severity_filter_and_detail_styles() {
    use ratatui::style::Modifier;
    let theme = revu_tui::theme::Resolver {
        capability: revu_tui::theme::Capability::Truecolor,
        ..Default::default()
    }
    .load("catppuccin")
    .unwrap();
    let mut viewer = Viewer::default();
    viewer.set_theme(theme.clone());
    let mut progress = ProgressState::default();
    for severity in [
        Severity::Critical,
        Severity::High,
        Severity::Medium,
        Severity::Low,
    ] {
        progress.finding(
            finding(&format!("{severity:?}"), "a.rs", severity),
            Some("rule explanation".into()),
        );
    }
    viewer.open("run".into(), progress, false);
    key(&mut viewer, KeyCode::Enter);
    let cells = styled_frame(&mut viewer, 145, 42);
    for (row, token) in [(3, "selection_fg"), (4, "high"), (5, "medium"), (6, "low")] {
        assert_eq!(cells[(2, row)].fg, theme.terminal(token));
        assert_eq!(cells[(2, row)].modifier.contains(Modifier::BOLD), row <= 4);
    }
    assert_eq!(cells[(43, 3)].bg, theme.terminal("selection_bg"));
    assert_eq!(cells[(46, 4)].fg, theme.terminal("critical"));
    assert!(cells[(46, 3)].modifier.contains(Modifier::BOLD));
    let text = frame(&mut viewer, 145, 42);
    for (needle, token) in [
        ("rule explanation", "muted"),
        ("+ replacement", "diff_add"),
        ("Verifier: verified source", "info"),
        ("Loading excerpt", "muted"),
    ] {
        let row = text.lines().position(|line| line.contains(needle)).unwrap() as u16;
        let column = if needle == "rule explanation" { 48 } else { 46 };
        assert_eq!(cells[(column, row)].fg, theme.terminal(token));
    }
    key(&mut viewer, KeyCode::Char('/'));
    assert_eq!(
        styled_frame(&mut viewer, 145, 42)[(0, 1)].fg,
        theme.terminal("accent")
    );
    key(&mut viewer, KeyCode::Esc);
    key(&mut viewer, KeyCode::Char('?'));
    let cells = styled_frame(&mut viewer, 145, 42);
    assert_eq!(cells[(0, 0)].fg, theme.terminal("heading"));
    assert!(cells[(0, 0)].modifier.contains(Modifier::BOLD));
}

#[test]
fn tui_render_suggestion_wrap_preserves_boundary_spaces() {
    let theme = revu_tui::theme::Resolver {
        capability: revu_tui::theme::Capability::Truecolor,
        ..Default::default()
    }
    .load("catppuccin")
    .unwrap();
    let mut viewer = Viewer::default();
    viewer.set_theme(theme.clone());
    let mut progress = ProgressState::default();
    let mut item = finding("one", "a.rs", Severity::High);
    let code = "x".repeat(58);
    item.suggestion = Some(format!("{code}    sentinel"));
    progress.finding(item, None);
    viewer.open("run".into(), progress, false);
    key(&mut viewer, KeyCode::Enter);
    // The stacked layout uses the full 60-column width for detail rows.
    let cells = styled_frame(&mut viewer, 60, 42);
    let row = |y| (0..60).map(|x| cells[(x, y)].symbol()).collect::<String>();
    let first = (0..41).find(|&y| row(y) == format!("+ {code}")).unwrap();
    assert!(row(first + 1).starts_with("    sentinel"));
    for (y, end) in [(first, 60), (first + 1, 12)] {
        assert!((0..end).all(|x| cells[(x, y)].fg == theme.terminal("diff_add")));
    }
}

#[test]
fn tui_render_findings_keys_keep_selection_and_scope_late_details() {
    let mut viewer = Viewer::default();
    assert_eq!(key(&mut viewer, KeyCode::Enter), Command::None);
    assert!(frame(&mut viewer, 60, 12).contains("No runs yet."));
    key(&mut viewer, KeyCode::Char('?'));
    assert!(frame(&mut viewer, 60, 12).contains("revu — help"));
    key(&mut viewer, KeyCode::Esc);
    let mut state = ProgressState::default();
    state.finding(finding("low", "b.rs", Severity::Low), None);
    state.finding(
        finding("same", "a.rs", Severity::High),
        Some("run A rule".into()),
    );
    state.finding(finding("tie", "a.rs", Severity::High), None);
    viewer.open("a".into(), state, true);
    key(&mut viewer, KeyCode::Enter);
    assert_eq!(viewer.page(), Page::Findings);
    assert_eq!(viewer.selected_finding().unwrap().id, "same");
    let late = viewer.detail_request().unwrap();
    key(&mut viewer, KeyCode::Down);
    assert_eq!(viewer.selected_finding().unwrap().id, "tie");
    key(&mut viewer, KeyCode::Char('k'));
    assert_eq!(viewer.selected_finding().unwrap().id, "same");
    assert!(!viewer.apply_excerpt(late.clone(), Err("stale".into())));
    key(&mut viewer, KeyCode::Tab);
    key(&mut viewer, KeyCode::Char('j'));
    assert_eq!(viewer.selected_finding().unwrap().id, "same");
    key(&mut viewer, KeyCode::Tab);
    assert!(frame(&mut viewer, 60, 10).contains("▸ Excerpt"));
    key(&mut viewer, KeyCode::Char('/'));
    for ch in "severity:low source:correctness verdict:real file:b.rs".chars() {
        key(&mut viewer, KeyCode::Char(ch));
    }
    key(&mut viewer, KeyCode::Enter);
    assert_eq!(viewer.selected_finding().unwrap().id, "low");
    assert!(frame(&mut viewer, 145, 30).contains("Finding low"));
    for width in 0..5 {
        frame(&mut viewer, width, 3);
    }
    key(&mut viewer, KeyCode::Char('q'));
    assert_eq!(viewer.page(), Page::Progress);
    assert_eq!(key(&mut viewer, KeyCode::Char('q')), Command::Detach);
    let mut state = ProgressState::default();
    state.finding(
        finding("same", "c.rs", Severity::High),
        Some("run B rule".into()),
    );
    viewer.open("b".into(), state, false);
    key(&mut viewer, KeyCode::Enter);
    assert!(!viewer.apply_excerpt(late, Err("stale run".into())));
    let text = frame(&mut viewer, 145, 30);
    assert!(text.contains("run B rule"));
    assert!(!text.contains("run A rule"));
    key(&mut viewer, KeyCode::Char('q'));
    assert_eq!(key(&mut viewer, KeyCode::Char('q')), Command::Quit);
    assert!(!viewer.destroy());
}

#[test]
fn tui_render_findings_refresh_order_after_append_and_filter() {
    let mut viewer = Viewer::default();
    let mut state = ProgressState::default();
    state.finding(finding("low", "b.rs", Severity::Low), None);
    viewer.open("a".into(), state, false);
    key(&mut viewer, KeyCode::Enter);
    let before = viewer.detail_request().unwrap();
    assert_eq!(before.finding_id, "low");
    assert_eq!(viewer.detail_request().unwrap(), before);

    viewer
        .progress
        .finding(finding("high", "a.rs", Severity::High), None);
    assert_eq!(viewer.detail_request().unwrap().finding_id, "high");
    assert!(!viewer.apply_excerpt(before, Ok(None)));
    assert!(frame(&mut viewer, 145, 30).contains("1/2"));
    key(&mut viewer, KeyCode::Down);
    assert_eq!(viewer.selected_finding().unwrap().id, "low");

    key(&mut viewer, KeyCode::Char('/'));
    for ch in "severity:medium".chars() {
        key(&mut viewer, KeyCode::Char(ch));
    }
    key(&mut viewer, KeyCode::Enter);
    assert!(viewer.detail_request().is_none());
    assert!(frame(&mut viewer, 145, 30).contains("No findings match."));
    viewer
        .progress
        .finding(finding("medium", "c.rs", Severity::Medium), None);
    assert_eq!(viewer.detail_request().unwrap().finding_id, "medium");
    assert!(frame(&mut viewer, 145, 30).contains("1/1"));
}

#[test]
fn tui_render_unicode_keeps_graphemes_whole() {
    assert_eq!(wrap("界e\u{301}👩‍💻", 1), ["e\u{301}"]);
    assert_eq!(wrap("界e\u{301}\r\n👩‍💻\r", 2), ["界", "e\u{301}", "👩‍💻", ""]);
    assert_eq!(clip("e\u{301}界", 2, true), "e\u{301}…");
    assert_eq!(clip("👩‍💻", 1, false), "");
}

#[test]
fn tui_render_run_statuses_and_clipped_terminal_counts() {
    use revu_core::types::TaskCounts;
    use revu_tui::viewer::{Outcome, Refusal, Task, TerminalEvent};
    let mut state = ProgressState::default();
    state.start(RunStart {
        id: "run".into(),
        repo: "owner/repo".into(),
        mode: "branch".into(),
        profile: "standard".into(),
        reason: "selected".into(),
        chunks: 1,
        reviewers: vec!["correctness".into()],
        planned: 3,
        head: None,
    });
    state.task(Task {
        reviewer: "correctness".into(),
        duration_ms: 1200,
        eta_ms: 3000,
        progress: Progress {
            completed: 1,
            planned: 3,
        },
        tokens: 12,
        cost: Some(0.25),
        ..Task::default()
    });
    state.task(Task {
        reviewer: "correctness".into(),
        chunk: 1,
        duration_ms: 800,
        eta_ms: 2000,
        progress: Progress {
            completed: 2,
            planned: 3,
        },
        tokens: 10,
        ..Task::default()
    });
    let mut viewer = Viewer::default();
    viewer.open("run".into(), state, false);
    key(&mut viewer, KeyCode::Enter);
    assert_eq!(viewer.page(), Page::Progress);
    let theme = revu_tui::theme::Resolver {
        capability: revu_tui::theme::Capability::Truecolor,
        ..Default::default()
    }
    .load("catppuccin")
    .unwrap();
    viewer.set_theme(theme.clone());
    viewer.progress.stage(
        "done".into(),
        revu_tui::viewer::Stage {
            done: true,
            ..Default::default()
        },
    );
    viewer.progress.stage("active".into(), Default::default());
    let cells = styled_frame(&mut viewer, 110, 30);
    assert_eq!(cells[(2, 5)].fg, theme.terminal("success"));
    assert_eq!(cells[(2, 6)].fg, theme.terminal("warning"));
    let lines = frame(&mut viewer, 110, 30);
    assert!(lines.contains("mean task time: 1.0s   ETA: 2.0s"));
    assert!(lines.contains("tokens: 22   cost: $0.2500 (partial, some task costs unavailable)"));
    for (outcome, skip, status, counts, tasks_token) in [
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            None,
            "completed",
            TaskCounts {
                planned: 3,
                completed: 3,
                successful: 3,
                failed: 0,
            },
            "success",
        ),
        (
            // A guard refusal is terminal but did not run the planned review.
            Outcome::Completed {
                partial: false,
                code: 2,
            },
            None,
            "refused (cost)",
            TaskCounts {
                planned: 3,
                completed: 0,
                successful: 0,
                failed: 0,
            },
            "warning",
        ),
        (
            Outcome::Completed {
                partial: false,
                code: 2,
            },
            None,
            "refused (cost)",
            TaskCounts {
                planned: 3,
                completed: 2,
                successful: 1,
                failed: 1,
            },
            "error",
        ),
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            None,
            "completed",
            TaskCounts {
                planned: 3,
                completed: 2,
                successful: 2,
                failed: 0,
            },
            "warning",
        ),
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            None,
            "completed",
            TaskCounts {
                planned: 3,
                completed: 3,
                successful: 2,
                failed: 1,
            },
            "error",
        ),
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            Some("small change"),
            "skipped: small change",
            TaskCounts {
                planned: 0,
                completed: 0,
                successful: 0,
                failed: 0,
            },
            "warning",
        ),
        (
            Outcome::Completed {
                partial: true,
                code: 0,
            },
            None,
            "partial",
            TaskCounts {
                planned: 3,
                completed: 2,
                successful: 2,
                failed: 0,
            },
            "warning",
        ),
        (
            Outcome::Failed {
                aborted: false,
                error: "bad route".into(),
            },
            None,
            "failed: bad route",
            TaskCounts {
                planned: 3,
                completed: 2,
                successful: 1,
                failed: 1,
            },
            "error",
        ),
        (
            Outcome::Failed {
                aborted: true,
                error: "cancelled".into(),
            },
            None,
            "aborted: cancelled",
            TaskCounts {
                planned: 3,
                completed: 1,
                successful: 1,
                failed: 0,
            },
            "warning",
        ),
    ] {
        let tasks = format!(
            "tasks: planned {}  completed {}  successful {}  failed {}",
            counts.planned, counts.completed, counts.successful, counts.failed
        );
        viewer.progress.terminal = Some(TerminalEvent {
            outcome,
            refusal: (status == "refused (cost)").then(|| Refusal {
                reason: Some("cost".into()),
            }),
            counts: Some(counts),
            cache: Some("local cache: off (fixture)".into()),
            cache_status: Some(revu_core::types::CacheStatus::Off),
            tokens: Some(22),
            cost: Some(0.25),
        });
        viewer.progress.skipped = skip.map(str::to_owned);
        let lines = frame(&mut viewer, 110, 30);
        assert!(lines.contains(&format!("status: {status}")));
        assert!(lines.contains(&tasks));
        assert!(lines.contains("local cache: off (fixture)"));
        let cells = styled_frame(&mut viewer, 110, 30);
        let status_row = lines
            .lines()
            .position(|line| line.starts_with("status: "))
            .unwrap() as u16;
        let expected = match status {
            "completed" => "success",
            "refused (cost)" | "partial" | "skipped: small change" => "warning",
            _ => "error",
        };
        assert_eq!(cells[(0, status_row)].fg, theme.terminal(expected));
        let tasks_row = lines
            .lines()
            .position(|line| line.starts_with(&tasks))
            .unwrap() as u16;
        assert!(
            (0..tasks.len() as u16)
                .all(|x| cells[(x, tasks_row)].fg == theme.terminal(tasks_token)),
            "{status}: {tasks}"
        );
        assert!(
            cells[(0, status_row)]
                .modifier
                .contains(ratatui::style::Modifier::BOLD)
        );
        let cache_row = lines
            .lines()
            .position(|line| line.starts_with("local cache: "))
            .unwrap() as u16;
        assert_eq!(cells[(0, cache_row)].fg, theme.terminal("warning"));
        viewer.progress.terminal.as_mut().unwrap().cache_status =
            Some(revu_core::types::CacheStatus::Written);
        let cells = styled_frame(&mut viewer, 110, 30);
        assert_eq!(cells[(0, cache_row)].fg, theme.terminal("success"));
        let clipped = frame(&mut viewer, 60, 8);
        assert!(clipped.contains(&format!("status: {status}")));
        let clipped_status_row = clipped
            .lines()
            .position(|line| line.starts_with("status: "))
            .unwrap() as u16;
        let cells = styled_frame(&mut viewer, 60, 8);
        assert_eq!(cells[(0, clipped_status_row)].fg, theme.terminal(expected));
        assert!(!clipped.contains("local cache: off"));
    }
}
