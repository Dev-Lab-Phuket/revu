use std::time::Duration;

use ratatui::{
    style::Style,
    widgets::{Block, Paragraph},
};
use revu_tui::{
    actions::Question,
    viewer::{
        Input, KeyCode, KeyEvent, StyledLine, TerminalView, interrupt_key, is_interrupt,
        styled_rows,
    },
};
use tokio_util::sync::CancellationToken;

use super::{Appearance, Error};

const TICK: Duration = Duration::from_millis(30);

#[cfg(test)]
#[test]
fn tui_render_modal_receipts_inputs_and_palette_reset() {
    use super::receipt_text;
    use ratatui::{Terminal, backend::TestBackend, style::Modifier};
    use revu_tui::{
        actions::Receipt,
        theme::{Capability, Resolver},
    };
    let rows = [
        StyledLine::from("Theme").fg("heading").bold(true),
        StyledLine::from("▸ selected").selected(),
        StyledLine::from("+ add").fg("diff_add"),
        StyledLine::from("- remove").fg("diff_del"),
        receipt_text(
            Receipt::Committed {
                value: (),
                refresh: None,
            },
            |_| "saved".into(),
        ),
        receipt_text(Receipt::<()>::Pending, |_| unreachable!()),
        receipt_text(Receipt::<()>::Failed("failed".into()), |_| unreachable!()),
        StyledLine::from("input").fg("accent"),
        StyledLine::from("esc cancel").fg("muted"),
    ];
    let mut terminal = Terminal::new(TestBackend::new(80, 12)).unwrap();
    for capability in [
        Capability::Truecolor,
        Capability::Monochrome,
        Capability::Truecolor,
    ] {
        let theme = Resolver {
            capability,
            ..Default::default()
        }
        .load("catppuccin")
        .unwrap();
        let buffer = terminal
            .draw(|frame| {
                render(frame, &rows, Scroll::Offset(0), Some(&theme));
            })
            .unwrap()
            .buffer;
        for (y, token) in [
            "heading",
            "selection_fg",
            "diff_add",
            "diff_del",
            "success",
            "warning",
            "error",
            "accent",
            "muted",
        ]
        .into_iter()
        .enumerate()
        {
            assert_eq!(buffer[(0, y as u16)].fg, theme.terminal(token));
            assert_eq!(
                buffer[(79, y as u16)].bg,
                theme.terminal(if y == 1 { "selection_bg" } else { "bg" })
            );
        }
        assert!(buffer[(0, 0)].modifier.contains(Modifier::BOLD));
        assert!(buffer[(0, 4)].modifier.contains(Modifier::BOLD));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::{Terminal, backend::TestBackend, buffer::Buffer};
    use revu_tui::theme::{Capability, Resolver, Theme};

    fn test_theme() -> Theme {
        Resolver {
            capability: Capability::Truecolor,
            ..Default::default()
        }
        .load("catppuccin")
        .unwrap()
    }

    fn frame(
        terminal: &mut Terminal<TestBackend>,
        lines: &[StyledLine],
        scroll: Scroll,
        theme: &Theme,
    ) -> (usize, Buffer) {
        let mut offset = 0;
        let buffer = terminal
            .draw(|frame| offset = render(frame, lines, scroll, Some(theme)))
            .unwrap()
            .buffer
            .clone();
        (offset, buffer)
    }

    fn row(buffer: &Buffer, y: u16) -> String {
        (0..buffer.area.width)
            .map(|x| buffer[(x, y)].symbol())
            .collect()
    }

    #[test]
    fn tui_render_modal_ask_preserves_indented_answer_and_quote() {
        use revu_core::output::wire::{AskCitation, AskResult, AskStatus};
        let answer = format!("{}    y", "a".repeat(80));
        let quote = format!("b.rs:2\n{}    y\n    z\n界中文👩‍💻", "q".repeat(78));
        let result = AskResult {
            status: AskStatus::Completed,
            repo: None,
            pr: None,
            model: None,
            base_sha: None,
            head_sha: None,
            answer: answer.clone(),
            citations: vec![AskCitation {
                path: "a.rs".into(),
                line: 1,
                end_line: None,
                quote: Some(quote.clone()),
            }],
            dropped_citations: 0,
            uncited: false,
            answer_truncated: false,
            limitations: vec![],
            usage: Default::default(),
            usage_detail_complete: Some(true),
            cost_usd: 0.,
            cost_complete: true,
            message: None,
            exit_code: 0,
        };
        let lines = revu_tui::actions::ask_lines(&result, true);
        for capability in [Capability::Truecolor, Capability::Monochrome] {
            let theme = Resolver {
                capability,
                ..Default::default()
            }
            .load("catppuccin")
            .unwrap();
            let mut terminal = Terminal::new(TestBackend::new(80, 20)).unwrap();
            let (_, buffer) = frame(&mut terminal, &lines, Scroll::Offset(0), &theme);
            let actual: Vec<_> = (0..20)
                .map(|y| row(&buffer, y).trim_end().to_owned())
                .collect();
            let location = actual.iter().position(|r| r == "a.rs:1").unwrap();
            assert_eq!(
                &actual[location + 1..location + 5],
                &[
                    "> b.rs:2".to_owned(),
                    format!("> {}", "q".repeat(78)),
                    ">     y".into(),
                    ">     z".into(),
                ]
            );
            assert!(!actual.iter().any(|r| r == "b.rs:2"));
            for y in location + 1..location + 5 {
                let len = actual[y].len() as u16;
                assert!((0..len).all(|x| buffer[(x, y as u16)].fg == theme.terminal("muted")));
            }
            let answer_start = actual.iter().position(|r| r == &"a".repeat(80)).unwrap();
            assert_eq!(actual[answer_start + 1], "    y");

            // Scroll the actual wrapped modal, not just the logical citation.
            let expected = ["界", "中", "文", "👩‍💻"];
            let mut narrow = Terminal::new(TestBackend::new(2, 1)).unwrap();
            let mut seen = Vec::new();
            let mut offset = 0;
            for requested in 0..=styled_rows(&lines, 2).len() {
                let (actual, buffer) =
                    frame(&mut narrow, &lines, Scroll::Offset(requested), &theme);
                offset = actual;
                if actual != requested {
                    break;
                }
                let cell = &buffer[(0, 0)];
                if expected.contains(&cell.symbol()) {
                    assert_eq!(cell.fg, theme.terminal("muted"));
                    seen.push(cell.symbol().to_owned());
                }
            }
            assert_eq!(seen, expected);

            // The stored narrow scroll offset must clamp after resizing, and
            // the same complete quote must remain visible and styled.
            let (offset, resized) = frame(&mut terminal, &lines, Scroll::Offset(offset), &theme);
            assert_eq!(offset, 0);
            let quote_row = location as u16 + 5;
            for (i, symbol) in expected.iter().enumerate() {
                let cell = &resized[(2 + i as u16 * 2, quote_row)];
                assert_eq!(cell.symbol(), *symbol);
                assert_eq!(cell.fg, theme.terminal("muted"));
            }
        }
        // Promotion diff rows use the same preserving wrapper.
        let mut terminal = Terminal::new(TestBackend::new(80, 2)).unwrap();
        let theme = test_theme();
        let (_, buffer) = frame(
            &mut terminal,
            &[StyledLine::from(format!("+{}    y", "x".repeat(79)))
                .preserve_whitespace()
                .fg("diff_add")],
            Scroll::Offset(0),
            &theme,
        );
        assert_eq!(row(&buffer, 1).trim_end(), "    y");
        assert!((0..5).all(|x| buffer[(x, 1)].fg == theme.terminal("diff_add")));
    }

    #[test]
    fn tui_render_conflict_report_style_matches_load_completeness() {
        use revu_engine::memory::{learning_conflicts::unclassified, learnings::LearningStore};
        let temp = tempfile::tempdir().unwrap();
        let store = LearningStore::new(&temp.path().join("learnings.yaml")).unwrap();
        let theme = test_theme();
        for (contents, status, token) in [("[", "unknown", "warning"), ("[]", "ok", "success")] {
            std::fs::write(store.path(), contents).unwrap();
            let report = unclassified(&store, Ok((vec![], false)));
            let lines = [super::super::admin::conflict_line(&report).unwrap()];
            let mut terminal = Terminal::new(TestBackend::new(80, 12)).unwrap();
            let (_, buffer) = frame(&mut terminal, &lines, Scroll::Offset(0), &theme);
            let status_row = (0..12)
                .find(|&y| row(&buffer, y).contains(&format!(r#""status": "{status}""#)))
                .unwrap();
            assert_eq!(buffer[(2, status_row)].fg, theme.terminal(token));
        }
    }

    #[test]
    fn tui_render_picker_keeps_wrapped_selection_visible_after_navigation_and_resize() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        let config =
            revu_core::config::parse_config("[tui]\ntheme = 'default'", None, temp.path()).unwrap();
        let dir = temp.path().join("themes");
        std::fs::create_dir(&dir).unwrap();
        for i in 0..10 {
            let name = format!("zz{i}{}", "x".repeat(167));
            std::fs::write(
                dir.join(format!("{name}.json")),
                r##"{"theme":{"text":"#ffffff"}}"##,
            )
            .unwrap();
        }
        let mut appearance = Appearance::launch(
            &config,
            &path,
            temp.path(),
            None,
            false,
            |key| (key == "COLORTERM").then(|| "truecolor".into()),
            &mut |_| {},
        )
        .unwrap();
        appearance.begin_picker();
        preview(&mut appearance, 0).unwrap();
        let mut offset = 0;
        for (delta, width, height) in [
            (100, 200, 10),
            (-1, 200, 10),
            (0, 80, 6),
            (-1, 80, 2),
            (0, 200, 10),
        ] {
            preview(&mut appearance, delta).unwrap();
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let buffer = terminal
                .draw(|frame| {
                    offset = render_picker(frame, &appearance, offset);
                })
                .unwrap()
                .buffer
                .clone();
            let name = &appearance.theme.name;
            let x = (width - width.min(160)) / 2;
            let first = (0..height)
                .find(|&y| row(&buffer, y).trim_start().starts_with('▸'))
                .expect("selected marker in viewport");
            let selected = StyledLine::from(format!("▸ {name} (active)"))
                .preserve_whitespace()
                .selected();
            let expected = selected.wrap(usize::from(width.min(160)));
            let visible = if expected.len() > usize::from(height) && height > 1 {
                1
            } else {
                expected.len().min(usize::from(height))
            };
            assert!(first + visible as u16 <= height);
            for (i, expected) in expected.iter().take(visible).enumerate() {
                let y = first + i as u16;
                assert!(
                    row(&buffer, y)
                        .trim_start()
                        .starts_with(expected.text.trim_start())
                );
                assert!(
                    (x..x + width.min(160))
                        .all(|x| buffer[(x, y)].bg == appearance.theme.terminal("selection_bg"))
                );
            }
        }
    }

    #[test]
    fn tui_render_picker_diagnostics_and_instructions_are_reachable() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        let config = revu_core::config::parse_config("", None, temp.path()).unwrap();
        let dir = temp.path().join("themes");
        std::fs::create_dir(&dir).unwrap();
        std::fs::write(
            dir.join("zz-contrast.json"),
            r##"{"theme":{"text":"#000000","background":"#000000"}}"##,
        )
        .unwrap();
        let mut appearance = Appearance::launch(
            &config,
            &path,
            temp.path(),
            None,
            false,
            |key| (key == "COLORTERM").then(|| "truecolor".into()),
            &mut |_| {},
        )
        .unwrap();
        appearance.begin_picker();
        preview(&mut appearance, 100).unwrap();
        assert_eq!(appearance.theme.name, "zz-contrast");
        assert!(
            appearance
                .theme
                .diagnostics
                .iter()
                .any(|d| d.message == "theme fg adjusted for contrast")
        );
        let mut offset = 0;
        for (width, height) in [(80, 10), (40, 5), (80, 10)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let buffer = terminal
                .draw(|frame| offset = render_picker(frame, &appearance, offset))
                .unwrap()
                .buffer;
            assert!((0..height).any(|y| row(buffer, y).contains("▸ zz-contrast (active)")));
            assert!((0..height).any(|y| row(buffer, y).contains("d details")));
            if width == 80 {
                assert!(
                    (0..height).any(
                        |y| row(buffer, y).contains("adjusted: theme fg adjusted for contrast")
                    )
                );
                assert!((0..height).any(|y| row(buffer, y).contains("enter apply  esc cancel")));
            }
        }
        // A narrow viewport wraps the known contrast warning. Exercise the
        // same independently scrollable message used by the details command.
        let status = appearance.picker_status_lines(true);
        assert_eq!(status.len(), appearance.theme.diagnostics.len() + 2);
        let mut terminal = Terminal::new(TestBackend::new(20, 2)).unwrap();
        let mut seen = std::collections::BTreeSet::new();
        let mut step = 0;
        let expected = styled_rows(&status, 20);
        assert!(expected.len() > status.len());
        scroll_rows(
            &mut terminal,
            &status,
            false,
            |terminal, lines, scroll| {
                let (offset, buffer) = frame(terminal, lines, scroll, &appearance.theme);
                for y in 0..2 {
                    seen.insert(row(&buffer, y).trim_end().to_owned());
                }
                Ok(offset)
            },
            |_| {
                step += 1;
                Ok(Some(KeyEvent::from(if step <= expected.len() + 5 {
                    KeyCode::Down
                } else {
                    KeyCode::Esc
                })))
            },
        )
        .unwrap();
        for line in expected {
            assert!(
                seen.contains(line.text.trim_end()),
                "missing detail row: {}",
                line.text
            );
        }
        assert_eq!(appearance.theme.name, "zz-contrast");
        assert!(!path.exists());
    }

    #[test]
    fn tui_render_picker_details_reveal_full_selection_even_without_colour() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("config.toml");
        let config = revu_core::config::parse_config("", None, temp.path()).unwrap();
        let dir = temp.path().join("themes");
        std::fs::create_dir(&dir).unwrap();
        let prefix = format!("zz-{}", "x".repeat(175));
        let names = [format!("{prefix}-first"), format!("{prefix}-second")];
        for name in &names {
            std::fs::write(
                dir.join(format!("{name}.json")),
                r##"{"theme":{"text":"#ffffff"}}"##,
            )
            .unwrap();
        }
        for no_color in [false, true] {
            if path.exists() {
                std::fs::remove_file(&path).unwrap();
            }
            let mut appearance = Appearance::launch(
                &config,
                &path,
                temp.path(),
                None,
                false,
                |key| match key {
                    "NO_COLOR" if no_color => Some("1".into()),
                    "COLORTERM" => Some("truecolor".into()),
                    _ => None,
                },
                &mut |_| {},
            )
            .unwrap();
            appearance.begin_picker();
            preview(&mut appearance, 100).unwrap();
            preview(&mut appearance, -1).unwrap();
            let mut picker_offset = 0;
            for (index, name) in names.iter().enumerate() {
                if index == 1 {
                    preview(&mut appearance, 1).unwrap();
                }
                for height in [2, 3] {
                    let mut terminal = Terminal::new(TestBackend::new(80, height)).unwrap();
                    let buffer = terminal
                        .draw(|frame| {
                            picker_offset = render_picker(frame, &appearance, picker_offset)
                        })
                        .unwrap()
                        .buffer;
                    assert!(
                        row(buffer, 0).starts_with("▸ zz-"),
                        "{}; names={:?}; no_color={no_color}",
                        row(buffer, 0),
                        appearance.names
                    );
                    assert!(
                        row(buffer, height - 1).contains("d details"),
                        "height={height}"
                    );
                }
                let mut terminal = Terminal::new(TestBackend::new(80, 2)).unwrap();
                let status = appearance.picker_status_lines(true);
                let preview_name = appearance.theme.name.clone();
                let seen = std::cell::Cell::new(false);
                let steps = std::cell::Cell::new(0);
                let suffix = if index == 0 { "-first" } else { "-second" };
                let other = if index == 0 { "-second" } else { "-first" };
                let scroll_to_end = styled_rows(&status, 80).len() + 5;
                scroll_rows(
                    &mut terminal,
                    &status,
                    false,
                    |terminal, lines, scroll| {
                        let (offset, buffer) = frame(terminal, lines, scroll, &appearance.theme);
                        let display: String =
                            (0..buffer.area.height).map(|y| row(&buffer, y)).collect();
                        assert!(!display.contains(other));
                        seen.set(seen.get() || display.contains(suffix));
                        if buffer.area.width == 100 {
                            assert!(display.contains(suffix));
                        }
                        Ok(offset)
                    },
                    |terminal| {
                        steps.set(steps.get() + 1);
                        if steps.get() == scroll_to_end + 1 {
                            *terminal = Terminal::new(TestBackend::new(100, 2)).unwrap();
                            Ok(None)
                        } else {
                            Ok(Some(KeyEvent::from(if steps.get() <= scroll_to_end {
                                KeyCode::Down
                            } else {
                                KeyCode::Esc
                            })))
                        }
                    },
                )
                .unwrap();
                assert!(seen.get(), "missing selected suffix {suffix}");
                assert_eq!(
                    appearance.picker_status_lines(true).last().unwrap().text,
                    format!("Selected theme: {name}")
                );
                let buffer = terminal
                    .draw(|frame| picker_offset = render_picker(frame, &appearance, picker_offset))
                    .unwrap()
                    .buffer;
                assert!(
                    row(buffer, 0).starts_with("▸ zz-"),
                    "{}; names={:?}; no_color={no_color}",
                    row(buffer, 0),
                    appearance.names
                );
                assert_eq!(appearance.theme.name, preview_name);
                assert!(!path.exists());
            }
            let generation = appearance.picker.confirm().unwrap();
            assert!(appearance.save_preview(generation).unwrap());
            assert_eq!(
                std::fs::read_to_string(&path).unwrap(),
                format!("[tui]\ntheme = \"{}\"\n", names[1])
            );
        }
    }

    #[test]
    fn tui_render_learning_selection_visible_after_wrapping_and_resize() {
        let theme = test_theme();
        let shortcuts = "j/k move · e edit · x remove · p promote · c conflicts · Esc back";
        let statement = format!("{} trailing detail", "a".repeat(284));
        let scroll = Scroll::Selection {
            offset: 0,
            footer_lines: 1,
        };
        for (width, height) in [(200, 5), (80, 4)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            for selected in [0, 1] {
                let entries = [
                    format!("File [sample.ts] {statement}"),
                    "File [sample.ts] second learning".into(),
                ];
                let mut lines = vec!["Learnings".into(), "".into()];
                lines.extend(entries.iter().enumerate().map(|(i, entry)| {
                    if selected == i {
                        StyledLine::from(format!("▸ {entry}")).selected().bold(true)
                    } else {
                        StyledLine::from(format!("  {entry}"))
                    }
                }));
                lines.push(StyledLine::from(shortcuts).fg("muted"));
                let (_, buffer) = frame(&mut terminal, &lines, scroll, &theme);
                let marker = if selected == 0 {
                    "▸ File [sample.ts]"
                } else {
                    "▸ File [sample.ts] second learning"
                };
                let y = (0..height)
                    .find(|&y| row(&buffer, y).contains(marker))
                    .unwrap();
                let x = (width - width.min(160)) / 2;
                assert_eq!(buffer[(x, y)].fg, theme.terminal("selection_fg"));
                assert!(
                    (x..x + width.min(160))
                        .all(|x| buffer[(x, y)].bg == theme.terminal("selection_bg"))
                );
                assert!((0..height).any(|y| row(&buffer, y).contains(shortcuts)));
            }
        }
    }

    #[test]
    fn tui_render_text_input_visible_while_editing_and_resizing() {
        let theme = test_theme();
        let mut terminal = Terminal::new(TestBackend::new(80, 3)).unwrap();
        let mut step = 0;
        let last = std::cell::RefCell::new(None);
        let submitted = text_rows(
            &mut terminal,
            "Ask a question",
            "why",
            |terminal, lines, scroll| {
                let (offset, buffer) = frame(terminal, lines, scroll, &theme);
                last.replace(Some(buffer));
                Ok(offset)
            },
            |terminal| {
                // The input callback observes the frame immediately following each edit.
                let (expected, key) = match step {
                    0 => ("why", Some(KeyCode::Char('?'))),
                    1 => ("why?", Some(KeyCode::Char('x'))),
                    2 => ("why?x", Some(KeyCode::Backspace)),
                    3 => ("why?", None),
                    4 => ("y?", Some(KeyCode::Char('!'))),
                    5 => ("!", Some(KeyCode::Enter)),
                    _ => unreachable!(),
                };
                let last = last.borrow();
                let buffer = last.as_ref().unwrap();
                assert!(
                    (0..buffer.area.height).any(|y| row(buffer, y).trim_end() == expected
                        && buffer[(0, y)].fg == theme.terminal("accent")),
                    "expected input {expected:?}"
                );
                if step == 3 {
                    *terminal = Terminal::new(TestBackend::new(2, 1)).unwrap();
                }
                step += 1;
                Ok(key.map(KeyEvent::from))
            },
        )
        .unwrap();
        assert_eq!(submitted.as_deref(), Some("why?!"));
    }

    #[test]
    fn tui_render_long_prefilled_input_navigation_edit_and_cancel() {
        let initial = format!("PREFIX{}MIDDLE{}SUFFIX", "x".repeat(134), "y".repeat(148));
        assert_eq!(initial.len(), 300);
        let theme = test_theme();
        // First browse every physical row, including the middle and tail, then
        // resize while at the tail. Test submit, editing, and cancellation separately.
        for ending in [
            KeyCode::Enter,
            KeyCode::Esc,
            KeyCode::Char('!'),
            KeyCode::Backspace,
        ] {
            let mut terminal = Terminal::new(TestBackend::new(40, 5)).unwrap();
            let last = std::cell::RefCell::new(None);
            let mut seen = std::collections::BTreeSet::new();
            let mut step = 0;
            let submitted = text_rows(
                &mut terminal,
                "Review proposed learning statement",
                &initial,
                |terminal, lines, scroll| {
                    let (offset, buffer) = frame(terminal, lines, scroll, &theme);
                    last.replace(Some(buffer));
                    Ok(offset)
                },
                |terminal| {
                    let last = last.borrow();
                    let buffer = last.as_ref().unwrap();
                    let displayed: String =
                        (0..buffer.area.height).map(|y| row(buffer, y)).collect();
                    for marker in ["PREFIX", "MIDDLE", "SUFFIX"] {
                        if displayed.contains(marker) {
                            seen.insert(marker);
                        }
                    }
                    if buffer.area.width == 40 {
                        assert!(displayed.contains("Review proposed learning statement"));
                        assert!(displayed.contains("Enter: submit"));
                    }
                    let key = match step {
                        0 => {
                            assert!(displayed.contains("PREFIX"));
                            Some(KeyCode::Down)
                        }
                        1..=9 => Some(KeyCode::Down),
                        10 => {
                            assert_eq!(seen.len(), 3);
                            *terminal = Terminal::new(TestBackend::new(100, 5)).unwrap();
                            None
                        }
                        11 => {
                            assert!(displayed.contains("SUFFIX"));
                            Some(KeyCode::Up)
                        }
                        12 => {
                            assert!(displayed.contains("PREFIX"));
                            Some(KeyCode::Up)
                        }
                        13 => {
                            *terminal = Terminal::new(TestBackend::new(40, 5)).unwrap();
                            None
                        }
                        14 => {
                            assert!(displayed.contains("PREFIX"));
                            Some(ending)
                        }
                        15 => {
                            let suffix = if ending == KeyCode::Backspace {
                                "SUFFI"
                            } else {
                                "SUFFIX!"
                            };
                            assert!(displayed.contains(suffix));
                            Some(KeyCode::Enter)
                        }
                        _ => unreachable!(),
                    };
                    step += 1;
                    Ok(key.map(KeyEvent::from))
                },
            )
            .unwrap();
            let expected = match ending {
                KeyCode::Enter => Some(initial.clone()),
                KeyCode::Esc => None,
                KeyCode::Char('!') => Some(format!("{initial}!")),
                KeyCode::Backspace => Some(initial[..initial.len() - 1].to_owned()),
                _ => unreachable!(),
            };
            assert_eq!(submitted, expected);
        }
    }

    #[test]
    fn tui_render_modal_scroll_clamps_stored_offset_on_down_and_resize() {
        use std::cell::RefCell;
        let lines: Vec<_> = (0..8)
            .map(|i| StyledLine::from(format!("row {i}")))
            .collect();
        let theme = test_theme();
        for confirm in [false, true] {
            let mut terminal = Terminal::new(TestBackend::new(80, 5)).unwrap();
            let step = std::cell::Cell::new(0);
            let last = RefCell::new(None);
            let accepted = scroll_rows(
                &mut terminal,
                &lines,
                confirm,
                |terminal, lines, scroll| {
                    let (offset, buffer) = frame(terminal, lines, scroll, &theme);
                    last.replace(Some(buffer));
                    Ok(offset)
                },
                |terminal| {
                    let i = step.get();
                    step.set(i + 1);
                    let last = last.borrow();
                    let buffer = last.as_ref().unwrap();
                    let (height, key) = match i {
                        0..=19 => (5, Some(KeyCode::Down)),
                        20 => {
                            assert!(row(buffer, 4).starts_with("row 7"));
                            (5, Some(KeyCode::Up))
                        }
                        21 => {
                            assert!(row(buffer, 4).starts_with("row 6"));
                            (5, Some(KeyCode::Down))
                        }
                        22 => {
                            assert!(row(buffer, 4).starts_with("row 7"));
                            (7, None)
                        }
                        23 => {
                            assert!(row(buffer, 6).starts_with("row 7"));
                            (7, Some(KeyCode::Up))
                        }
                        24 => {
                            assert!(row(buffer, 6).starts_with("row 6"));
                            (7, Some(KeyCode::Enter))
                        }
                        _ => unreachable!(),
                    };
                    if key.is_none() {
                        *terminal = Terminal::new(TestBackend::new(80, height)).unwrap();
                    }
                    Ok(key.map(KeyEvent::from))
                },
            )
            .unwrap();
            assert!(accepted);
            assert_eq!(step.get(), 25);
        }
    }
}

#[derive(Clone, Copy)]
enum Scroll {
    Offset(usize),
    Selection { offset: usize, footer_lines: usize },
    Body { offset: usize, header_lines: usize },
}

fn draw(terminal: &mut TerminalView, lines: &[StyledLine], scroll: Scroll) -> Result<usize, Error> {
    let theme = terminal.theme().cloned();
    let mut offset = 0;
    terminal.draw(|frame| offset = render(frame, lines, scroll, theme.as_ref()))?;
    Ok(offset)
}

fn render(
    frame: &mut ratatui::Frame<'_>,
    lines: &[StyledLine],
    scroll: Scroll,
    theme: Option<&revu_tui::theme::Theme>,
) -> usize {
    let width = frame.area().width.min(160).into();
    let height = usize::from(frame.area().height);
    let (header, body, footer) = match scroll {
        Scroll::Body { header_lines, .. } => {
            (&lines[..header_lines], &lines[header_lines..], &[][..])
        }
        Scroll::Selection { footer_lines, .. } => {
            let (body, footer) = lines.split_at(lines.len().saturating_sub(footer_lines));
            (&[][..], body, footer)
        }
        _ => (&[][..], lines, &[][..]),
    };
    let mut rows = styled_rows(header, width);
    // Always leave at least one row for the editable or selected body when space is tight.
    rows.truncate(height.saturating_sub(1));
    let mut footer = styled_rows(footer, width);
    footer.truncate(height.saturating_sub(rows.len() + 1));
    let body = styled_rows(body, width);
    let (offset, visible) = physical_window(&body, height - rows.len() - footer.len(), scroll);
    rows.extend_from_slice(visible);
    rows.extend(footer);
    render_physical(frame, &rows, theme);
    offset
}

fn physical_window(rows: &[StyledLine], height: usize, scroll: Scroll) -> (usize, &[StyledLine]) {
    let offset = visible_offset(rows, height, scroll);
    (offset, &rows[offset..rows.len().min(offset + height)])
}

fn visible_offset(rows: &[StyledLine], height: usize, scroll: Scroll) -> usize {
    let offset = match scroll {
        Scroll::Offset(offset) | Scroll::Body { offset, .. } => offset,
        Scroll::Selection { offset, .. } => match selected_bounds(rows) {
            Some((start, end)) => offset.max(end.saturating_sub(height)).min(start),
            None => offset,
        },
    };
    offset.min(rows.len().saturating_sub(height))
}

// Every continuation of a selected entry retains its background.
fn selected_bounds(rows: &[StyledLine]) -> Option<(usize, usize)> {
    let selected = |line: &StyledLine| line.bg == Some("selection_bg");
    Some((
        rows.iter().position(selected)?,
        rows.iter().rposition(selected)? + 1,
    ))
}

fn render_physical(
    frame: &mut ratatui::Frame<'_>,
    rows: &[StyledLine],
    theme: Option<&revu_tui::theme::Theme>,
) {
    let full = frame.area();
    let style = theme.map_or(Style::default(), |theme| {
        Style::default()
            .fg(theme.terminal("fg"))
            .bg(theme.terminal("bg"))
    });
    frame.render_widget(Block::default().style(style), full);
    let width = full.width.min(160);
    let area = ratatui::layout::Rect {
        x: full.x + (full.width - width) / 2,
        width,
        ..full
    };
    let rows = &rows[..rows.len().min(usize::from(area.height))];
    let rendered = rows
        .iter()
        .map(|line| line.render(theme, width.into()))
        .collect::<Vec<_>>();
    frame.render_widget(Paragraph::new(rendered), area);
    if let Some(theme) = theme {
        for (y, line) in rows.iter().enumerate() {
            frame.buffer_mut().set_style(
                ratatui::layout::Rect {
                    y: area.y + y as u16,
                    height: 1,
                    ..area
                },
                Style::default().bg(theme.terminal(line.bg.unwrap_or("bg"))),
            );
        }
    }
}

pub(super) fn paint_selection(
    terminal: &mut TerminalView,
    lines: &[StyledLine],
) -> Result<(), Error> {
    draw(
        terminal,
        lines,
        Scroll::Selection {
            offset: 0,
            footer_lines: 1,
        },
    )?;
    Ok(())
}

fn render_picker(frame: &mut ratatui::Frame<'_>, appearance: &Appearance, offset: usize) -> usize {
    let width = usize::from(frame.area().width.min(160));
    let height = usize::from(frame.area().height);
    let names = styled_rows(&appearance.picker_lines(), width);
    let status = styled_rows(&appearance.picker_status_lines(false), width);
    // Keep one shortcut row whenever possible, even if the selection alone
    // fills the viewport. The details modal can reveal the rest of its name.
    let selected = selected_bounds(&names).map_or(1, |(start, end)| end - start);
    let status_budget = height
        .saturating_sub(selected)
        .max(usize::from(height >= 2));
    let status_height = status.len().min(status_budget);
    let name_height = height - status_height;
    let (offset, visible) = physical_window(
        &names,
        name_height,
        Scroll::Selection {
            offset,
            footer_lines: 0,
        },
    );
    let mut rows = visible.to_vec();
    rows.extend_from_slice(&status[..status_height]);
    render_physical(frame, &rows, Some(&appearance.theme));
    offset
}

pub(super) fn message(terminal: &mut TerminalView, message: &str) -> Result<(), Error> {
    message_rows(
        terminal,
        &[StyledLine::from(message).fg("error").bold(true)],
    )
}

pub(super) fn message_rows(
    terminal: &mut TerminalView,
    message: &[StyledLine],
) -> Result<(), Error> {
    scroll_rows(terminal, message, false, draw, input).map(|_| ())
}

pub(super) fn confirm(terminal: &mut TerminalView, prompt: &str) -> Result<bool, Error> {
    confirm_rows(terminal, &[StyledLine::from(prompt).fg("warning")])
}

pub(super) fn confirm_rows(
    terminal: &mut TerminalView,
    prompt: &[StyledLine],
) -> Result<bool, Error> {
    scroll_rows(terminal, prompt, true, draw, input)
}

// The shared loop stores the physical offset returned by each draw, including
// redraws following a resize. Inject the terminal operations for headless tests.
fn scroll_rows<T>(
    terminal: &mut T,
    content: &[StyledLine],
    confirm: bool,
    mut draw: impl FnMut(&mut T, &[StyledLine], Scroll) -> Result<usize, Error>,
    mut input: impl FnMut(&mut T) -> Result<Option<KeyEvent>, Error>,
) -> Result<bool, Error> {
    let heading = if confirm {
        "Enter: confirm · Esc: cancel"
    } else {
        "Enter/Esc: close · arrows: scroll"
    };
    let mut text = vec![StyledLine::from(heading).fg("muted"), "".into()];
    text.extend_from_slice(content);
    let mut scroll = 0;
    loop {
        scroll = draw(terminal, &text, Scroll::Offset(scroll))?;
        match input(terminal)? {
            Some(key)
                if is_interrupt(key)
                    || matches!(key.code, KeyCode::Esc | KeyCode::Char('q'))
                    || (confirm && key.code == KeyCode::Char('n')) =>
            {
                return Ok(false);
            }
            Some(KeyEvent {
                code: KeyCode::Enter,
                ..
            }) => return Ok(true),
            Some(KeyEvent {
                code: KeyCode::Down | KeyCode::Char('j'),
                ..
            }) => scroll = scroll_step(scroll, KeyCode::Down),
            Some(KeyEvent {
                code: KeyCode::Up | KeyCode::Char('k'),
                ..
            }) => scroll = scroll_step(scroll, KeyCode::Up),
            _ => (),
        }
    }
}

fn scroll_step(offset: usize, key: KeyCode) -> usize {
    match key {
        KeyCode::Up => offset.saturating_sub(1),
        KeyCode::Down => offset.saturating_add(1),
        _ => offset,
    }
}

pub(super) fn text(
    terminal: &mut TerminalView,
    label: &str,
    initial: &str,
) -> Result<Option<String>, Error> {
    text_rows(terminal, label, initial, draw, input)
}

fn text_rows<T>(
    terminal: &mut T,
    label: &str,
    initial: &str,
    mut draw: impl FnMut(&mut T, &[StyledLine], Scroll) -> Result<usize, Error>,
    mut input: impl FnMut(&mut T) -> Result<Option<KeyEvent>, Error>,
) -> Result<Option<String>, Error> {
    let mut input_text = Question::default();
    for ch in initial.chars() {
        input_text.push(ch);
    }
    let mut offset = 0;
    let mut follow_tail = initial.is_empty();
    loop {
        offset = draw(
            terminal,
            &[
                StyledLine::from(label).fg("heading").bold(true),
                StyledLine::from("Enter: submit · Esc: cancel · ↑/↓ scroll").fg("muted"),
                StyledLine::from(input_text.text())
                    .preserve_whitespace()
                    .fg("accent"),
            ],
            Scroll::Body {
                offset: if follow_tail { usize::MAX } else { offset },
                header_lines: 2,
            },
        )?;
        let Some(key) = input(terminal)? else {
            continue;
        };
        if is_interrupt(key) || key.code == KeyCode::Esc {
            return Ok(None);
        }
        match key.code {
            KeyCode::Enter => {
                if let Ok(value) = input_text.submit() {
                    return Ok(Some(value.to_owned()));
                }
            }
            KeyCode::Up | KeyCode::Down => {
                follow_tail = false;
                offset = scroll_step(offset, key.code);
            }
            KeyCode::Backspace => {
                input_text.backspace();
                follow_tail = true;
            }
            KeyCode::Char(ch) if !ch.is_control() => {
                input_text.push(ch);
                follow_tail = true;
            }
            _ => (),
        }
    }
}

pub(super) fn pick_theme(
    terminal: &mut TerminalView,
    appearance: &mut Appearance,
) -> Result<(), Error> {
    appearance.begin_picker();
    let result: Result<(), Error> = (|| {
        preview(appearance, 0)?;
        let mut scroll = 0;
        while appearance.picker.is_open() {
            terminal.set_theme(appearance.theme.clone());
            terminal.draw(|frame| scroll = render_picker(frame, appearance, scroll))?;
            let Some(key) = input(terminal)? else {
                continue;
            };
            if is_interrupt(key) || matches!(key.code, KeyCode::Esc | KeyCode::Char('q')) {
                break;
            }
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => preview(appearance, -1)?,
                KeyCode::Down | KeyCode::Char('j') => preview(appearance, 1)?,
                KeyCode::Char('d') => {
                    message_rows(terminal, &appearance.picker_status_lines(true))?;
                }
                KeyCode::Enter => {
                    if let Some(generation) = appearance.picker.confirm() {
                        appearance.save_preview(generation)?;
                    }
                }
                _ => (),
            }
        }
        Ok(())
    })();
    if appearance.picker.is_open() {
        appearance.cancel_picker();
    }
    terminal.set_theme(appearance.theme.clone());
    match result {
        Ok(()) => Ok(()),
        Err(error) if !terminal.interrupted() => message(terminal, &error.to_string()),
        Err(error) => Err(error),
    }
}

fn preview(appearance: &mut Appearance, delta: isize) -> Result<(), Error> {
    if let Some((generation, name)) = appearance.move_picker(delta) {
        let theme = appearance.resolve_preview(&name);
        appearance.settle_preview(generation, theme)?;
    }
    Ok(())
}

pub(super) fn input(terminal: &mut TerminalView) -> Result<Option<KeyEvent>, Error> {
    loop {
        if terminal.interrupted() {
            return Ok(Some(interrupt_key()));
        }
        match TerminalView::poll(TICK)? {
            Some(Input::Key(key)) if is_interrupt(key) || revu_tui::viewer::plain(key) => {
                terminal.record_interrupt(key);
                return Ok(Some(key));
            }
            Some(Input::Key(_)) => (),
            Some(Input::Resize) => return Ok(None),
            None => (),
        }
    }
}

pub(super) fn run<T: Send, F: Future<Output = Result<T, Error>>>(
    terminal: &mut TerminalView,
    label: &str,
    cancellable: bool,
    run: impl FnOnce(CancellationToken) -> F + Send,
) -> Result<T, Error> {
    let cancel = CancellationToken::new();
    if cancellable && terminal.interrupted() {
        cancel.cancel();
    }
    let text = if cancellable {
        format!("{label}\n\nEsc/Ctrl-C: cancel")
    } else {
        label.to_owned()
    };
    let rows = [StyledLine::from(text).fg("info").bold(true)];
    let cancelling = [StyledLine::from("Cancelling…").fg("muted")];
    draw(terminal, &rows, Scroll::Offset(0))?;
    std::thread::scope(|scope| {
        let token = cancel.clone();
        let worker = scope.spawn(move || -> Result<T, String> {
            let runtime = crate::cli::doctor::runtime().map_err(|e| e.to_string())?;
            runtime.block_on(run(token)).map_err(|e| e.to_string())
        });
        let _cancel_on_error = cancellable.then(|| cancel.clone().drop_guard());
        while !worker.is_finished() {
            let input = TerminalView::poll(TICK)?;
            if let Some(Input::Key(key)) = input {
                terminal.record_interrupt(key);
                if cancellable
                    && revu_tui::viewer::plain(key)
                    && matches!(key.code, KeyCode::Esc | KeyCode::Char('q'))
                {
                    cancel.cancel();
                }
            }
            if cancellable && terminal.interrupted() {
                cancel.cancel();
            }
            if matches!(input, Some(Input::Resize)) || cancel.is_cancelled() {
                draw(
                    terminal,
                    if cancel.is_cancelled() {
                        &cancelling
                    } else {
                        &rows
                    },
                    Scroll::Offset(0),
                )?;
            }
        }
        Ok(worker
            .join()
            .map_err(|_| "terminal action worker panicked")??)
    })
}
