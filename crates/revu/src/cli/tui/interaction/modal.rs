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
            .draw(|frame| render(frame, &rows, 0, Some(&theme)))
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

fn draw(terminal: &mut TerminalView, lines: &[StyledLine], scroll: u16) -> Result<(), Error> {
    let theme = terminal.theme().cloned();
    terminal.draw(|frame| render(frame, lines, scroll, theme.as_ref()))?;
    Ok(())
}

fn render(
    frame: &mut ratatui::Frame<'_>,
    lines: &[StyledLine],
    scroll: u16,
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
    let rows = styled_rows(lines, width.into());
    let scroll = usize::from(scroll).min(rows.len().saturating_sub(area.height.into()));
    let rows = &rows[scroll..rows.len().min(scroll + usize::from(area.height))];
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

pub(super) fn paint(terminal: &mut TerminalView, lines: &[StyledLine]) -> Result<(), Error> {
    draw(terminal, lines, 0)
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
    let mut text = vec![
        StyledLine::from("Enter/Esc: close · arrows: scroll").fg("muted"),
        "".into(),
    ];
    text.extend_from_slice(message);
    let mut scroll = 0u16;
    loop {
        draw(terminal, &text, scroll)?;
        match input(terminal)? {
            None => (),
            Some(key)
                if is_interrupt(key)
                    || matches!(key.code, KeyCode::Esc | KeyCode::Enter | KeyCode::Char('q')) =>
            {
                return Ok(());
            }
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

pub(super) fn confirm(terminal: &mut TerminalView, prompt: &str) -> Result<bool, Error> {
    confirm_rows(terminal, &[StyledLine::from(prompt).fg("warning")])
}

pub(super) fn confirm_rows(
    terminal: &mut TerminalView,
    prompt: &[StyledLine],
) -> Result<bool, Error> {
    let mut text = vec![
        StyledLine::from("Enter: confirm · Esc: cancel").fg("muted"),
        "".into(),
    ];
    text.extend_from_slice(prompt);
    let mut scroll = 0u16;
    loop {
        draw(terminal, &text, scroll)?;
        match input(terminal)? {
            Some(key)
                if is_interrupt(key)
                    || matches!(key.code, KeyCode::Esc | KeyCode::Char('q' | 'n')) =>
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
            0,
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
        while appearance.picker.is_open() {
            terminal.set_theme(appearance.theme.clone());
            let lines = appearance.picker_lines();
            let scroll = lines
                .iter()
                .position(|line| line.bg == Some("selection_bg"))
                .unwrap_or(0)
                .saturating_sub(3) as u16;
            draw(terminal, &lines, scroll)?;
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
    draw(terminal, &rows, 0)?;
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
                    0,
                )?;
            }
        }
        Ok(worker
            .join()
            .map_err(|_| "terminal action worker panicked")??)
    })
}
