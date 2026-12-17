//! Headless regressions shared by the binary parity test registry.
use ratatui::{Terminal, backend::TestBackend};
use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};
use revu_tui::viewer::{
    Command, KeyCode, KeyEvent, Page, Progress, ProgressState, RunStart, Viewer, clip, wrap,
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
    use revu_tui::viewer::{Outcome, Task, TerminalEvent};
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
    let lines = frame(&mut viewer, 110, 30);
    assert!(lines.contains("mean task time: 1.0s   ETA: 2.0s"));
    assert!(lines.contains("tokens: 22   cost: $0.2500 (partial, unpriced model present)"));
    for (outcome, skip, status) in [
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            None,
            "completed",
        ),
        (
            Outcome::Completed {
                partial: false,
                code: 0,
            },
            Some("small change"),
            "skipped: small change",
        ),
        (
            Outcome::Completed {
                partial: true,
                code: 0,
            },
            None,
            "partial",
        ),
        (
            Outcome::Failed {
                aborted: false,
                error: "bad route".into(),
            },
            None,
            "failed: bad route",
        ),
        (
            Outcome::Failed {
                aborted: true,
                error: "cancelled".into(),
            },
            None,
            "aborted: cancelled",
        ),
    ] {
        viewer.progress.terminal = Some(TerminalEvent {
            outcome,
            counts: Some(TaskCounts {
                planned: 3,
                completed: 2,
                successful: 1,
                failed: 1,
            }),
            cache: Some("local cache: off (fixture)".into()),
            tokens: Some(22),
            cost: Some(0.25),
        });
        viewer.progress.skipped = skip.map(str::to_owned);
        let lines = frame(&mut viewer, 110, 30);
        assert!(lines.contains(&format!("status: {status}")));
        assert!(lines.contains("tasks: planned 3  completed 2  successful 1  failed 1"));
        assert!(lines.contains("local cache: off (fixture)"));
        let clipped = frame(&mut viewer, 60, 8);
        assert!(clipped.contains(&format!("status: {status}")));
        assert!(!clipped.contains("local cache: off"));
    }
}
