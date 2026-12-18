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
            let (next, buffer) = frame(
                &mut terminal,
                &appearance.picker_lines(),
                Scroll::Selection(offset),
                &appearance.theme,
            );
            offset = next;
            let name = &appearance.theme.name;
            let x = (width - width.min(160)) / 2;
            let first = (0..height)
                .find(|&y| row(&buffer, y).trim_start().starts_with('▸'))
                .expect("selected marker in viewport");
            let selected = StyledLine::from(format!("▸ {name} (active)")).selected();
            let expected = selected.wrap(usize::from(width.min(160)));
            assert!(first + (expected.len() as u16).min(height) <= height);
            for (i, expected) in expected.iter().take(usize::from(height)).enumerate() {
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
    let rows = styled_rows(lines, width.into());
    let height = usize::from(area.height);
    let offset = match scroll {
        Scroll::Offset(offset) => offset,
        Scroll::Selection(offset) => {
            // Every continuation of a selected entry retains its background.
            let selected = |line: &StyledLine| line.bg == Some("selection_bg");
            match (
                rows.iter().position(selected),
                rows.iter().rposition(selected),
            ) {
                (Some(start), Some(end)) => offset.max((end + 1).saturating_sub(height)).min(start),
                _ => offset,
            }
        }
    }
    .min(rows.len().saturating_sub(height));
    let rows = &rows[offset..rows.len().min(offset + height)];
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
    offset
}

pub(super) fn paint(terminal: &mut TerminalView, lines: &[StyledLine]) -> Result<(), Error> {
    draw(terminal, lines, Scroll::Offset(0))?;
    Ok(())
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
                "".into(),
                StyledLine::from(input_text.text()).fg("accent"),
            ],
            Scroll::Offset(0),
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
            let lines = appearance.picker_lines();
            scroll = draw(terminal, &lines, Scroll::Selection(scroll))?;
            let Some(key) = input(terminal)? else {
                continue;
            };
            if is_interrupt(key) || matches!(key.code, KeyCode::Esc | KeyCode::Char('q')) {
                break;
            }
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => preview(appearance, -1)?,
                KeyCode::Down | KeyCode::Char('j') => preview(appearance, 1)?,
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
