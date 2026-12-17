use std::time::Duration;

use ratatui::{
    style::Style,
    widgets::{Paragraph, Wrap},
};
use revu_tui::{
    actions::Question,
    viewer::{Input, KeyCode, KeyEvent, TerminalView, interrupt_key, is_interrupt},
};
use tokio_util::sync::CancellationToken;

use super::{Appearance, Error};

const TICK: Duration = Duration::from_millis(30);

fn draw(terminal: &mut TerminalView, text: &str, scroll: u16, style: Style) -> Result<(), Error> {
    let safe: String = text
        .chars()
        .filter(|ch| *ch == '\n' || !ch.is_control())
        .collect();
    terminal.draw(|frame| {
        frame.render_widget(
            Paragraph::new(safe)
                .style(style)
                .wrap(Wrap { trim: false })
                .scroll((scroll, 0)),
            frame.area(),
        )
    })?;
    Ok(())
}

pub(super) fn paint(terminal: &mut TerminalView, text: &str) -> Result<(), Error> {
    draw(terminal, text, 0, Style::default())
}

pub(super) fn message(terminal: &mut TerminalView, message: &str) -> Result<(), Error> {
    let text = format!("Enter/Esc: close · arrows: scroll\n\n{message}");
    let mut scroll = 0u16;
    loop {
        draw(terminal, &text, scroll, Style::default())?;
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
    let text = format!("Enter: confirm · Esc: cancel\n\n{prompt}");
    let mut scroll = 0u16;
    loop {
        draw(terminal, &text, scroll, Style::default())?;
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
            &format!(
                "{label} (Enter: submit · Esc: cancel)\n\n{}",
                input_text.text()
            ),
            0,
            Style::default(),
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
            let style = Style::default()
                .fg(appearance.theme.terminal("text"))
                .bg(appearance.theme.terminal("bg"));
            let lines = appearance.picker_lines();
            let scroll = lines
                .iter()
                .position(|line| line.starts_with("▸ "))
                .unwrap_or(0)
                .saturating_sub(3) as u16;
            draw(terminal, &lines.join("\n"), scroll, style)?;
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
    draw(terminal, &text, 0, Style::default())?;
    std::thread::scope(|scope| {
        let token = cancel.clone();
        let worker = scope.spawn(move || -> Result<T, String> {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| e.to_string())?;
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
                        "Cancelling…"
                    } else {
                        &text
                    },
                    0,
                    Style::default(),
                )?;
            }
        }
        Ok(worker
            .join()
            .map_err(|_| "terminal action worker panicked")??)
    })
}
