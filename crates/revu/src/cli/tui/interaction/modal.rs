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
        let answer = format!("    {}", "a".repeat(80));
        let quote = format!("    {}", "q".repeat(80));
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
        let lines = revu_tui::actions::ask_lines(&result);
        let theme = test_theme();
        for width in [80, 84] {
            let mut terminal = Terminal::new(TestBackend::new(width, 20)).unwrap();
            let (_, buffer) = frame(&mut terminal, &lines, Scroll::Offset(0), &theme);
            let count = if width == 80 { 2 } else { 1 };
            for (ch, text, token) in [('a', &answer, "fg"), ('q', &quote, "muted")] {
                let y = (0..20)
                    .find(|&y| row(&buffer, y).starts_with(&format!("    {ch}")))
                    .expect("indented first row");
                let actual: String = (y..y + count)
                    .map(|y| row(&buffer, y).trim_end().to_owned())
                    .collect();
                assert_eq!(&actual, text);
                for i in 0..count {
                    let len = if i == 0 { width } else { 4 };
                    assert!((0..len).all(|x| buffer[(x, y + i)].fg == theme.terminal(token)));
                }
            }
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
            let selected = StyledLine::from(format!("▸ {name} (active)")).selected();
            let expected = selected.wrap(usize::from(width.min(160)));
            let visible = expected.len().min(usize::from(height));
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
        assert_eq!(status.len(), appearance.theme.diagnostics.len() + 1);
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
    fn tui_render_learning_selection_visible_after_wrapping_and_resize() {
        let theme = test_theme();
        let mut lines = vec![
            "Learnings".into(),
            "j/k move · e edit".into(),
            "".into(),
            StyledLine::from(format!("  {}", "a".repeat(178))),
            StyledLine::from("▸ second learning").selected().bold(true),
        ];
        for (width, height) in [(200, 5), (80, 4)] {
            let mut terminal = Terminal::new(TestBackend::new(width, height)).unwrap();
            let (_, buffer) = frame(&mut terminal, &lines, Scroll::Selection(0), &theme);
            let y = (0..height)
                .find(|&y| row(&buffer, y).contains("▸ second learning"))
                .unwrap();
            let x = (width - width.min(160)) / 2;
            assert_eq!(buffer[(x, y)].fg, theme.terminal("selection_fg"));
            assert!(
                (x..x + width.min(160))
                    .all(|x| buffer[(x, y)].bg == theme.terminal("selection_bg"))
            );
        }
        lines[3] = lines[3].clone().selected();
        lines[4] = "  second learning".into();
        let mut terminal = Terminal::new(TestBackend::new(80, 4)).unwrap();
        let (_, buffer) = frame(&mut terminal, &lines, Scroll::Selection(0), &theme);
        assert!((0..4).any(|y| buffer[(0, y)].bg == theme.terminal("selection_bg")));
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
    Selection(usize),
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
    let rows = styled_rows(lines, frame.area().width.min(160).into());
    let height = usize::from(frame.area().height);
    let offset = visible_offset(&rows, height, scroll);
    render_physical(frame, &rows[offset..rows.len().min(offset + height)], theme);
    offset
}

fn visible_offset(rows: &[StyledLine], height: usize, scroll: Scroll) -> usize {
    let offset = match scroll {
        Scroll::Offset(offset) => offset,
        Scroll::Selection(offset) => match selected_bounds(rows) {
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
    draw(terminal, lines, Scroll::Selection(0))?;
    Ok(())
}

fn render_picker(frame: &mut ratatui::Frame<'_>, appearance: &Appearance, offset: usize) -> usize {
    let width = usize::from(frame.area().width.min(160));
    let height = usize::from(frame.area().height);
    let names = styled_rows(&appearance.picker_lines(), width);
    let status = styled_rows(&appearance.picker_status_lines(false), width);
    // Reserve the whole selected entry when possible, then use spare rows for
    // preview status. The separate details modal stays usable even when there
    // is no room for status alongside the selected name.
    let selected = selected_bounds(&names).map_or(1, |(start, end)| end - start);
    let status_height = status.len().min(height.saturating_sub(selected));
    let name_height = height - status_height;
    let offset = visible_offset(&names, name_height, Scroll::Selection(offset));
    let mut rows = names[offset..names.len().min(offset + name_height)].to_vec();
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
            }) => scroll = scroll.saturating_add(1),
            Some(KeyEvent {
                code: KeyCode::Up | KeyCode::Char('k'),
                ..
            }) => scroll = scroll.saturating_sub(1),
            _ => (),
        }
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
    loop {
        draw(
            terminal,
            &[
                StyledLine::from(label).fg("heading").bold(true),
                StyledLine::from("Enter: submit · Esc: cancel").fg("muted"),
                StyledLine::from(input_text.text()).fg("accent"),
            ],
            Scroll::Offset(usize::MAX),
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
            KeyCode::Backspace => input_text.backspace(),
            KeyCode::Char(ch) if !ch.is_control() => {
                input_text.push(ch);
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
