use std::{
    io::{self, IsTerminal},
    time::Duration,
};

use crossterm::{
    event::{self, Event, KeyEventKind, KeyModifiers},
    terminal,
};
use ratatui::{Frame, Terminal, backend::CrosstermBackend};

pub use crossterm::event::{KeyCode, KeyEvent};

pub enum Input {
    Key(KeyEvent),
    Resize,
}

/// Own terminal setup and restoration, including failures during setup.
pub struct TerminalView {
    terminal: Terminal<CrosstermBackend<io::Stdout>>,
    restore: Option<Restore>,
    interrupted: bool,
    theme: Option<crate::theme::Theme>,
    signal: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
}

struct Restore;

impl Restore {
    fn enter() -> io::Result<Self> {
        terminal::enable_raw_mode()?;
        let restore = Self;
        crossterm::execute!(
            io::stdout(),
            terminal::EnterAlternateScreen,
            crossterm::cursor::Hide
        )?;
        Ok(restore)
    }
}

impl Drop for Restore {
    fn drop(&mut self) {
        let _ = crossterm::execute!(
            io::stdout(),
            terminal::LeaveAlternateScreen,
            crossterm::cursor::Show
        );
        let _ = terminal::disable_raw_mode();
    }
}

impl TerminalView {
    pub fn open() -> io::Result<Self> {
        if !io::stdout().is_terminal() {
            return Err(io::Error::other("revu tui requires a TTY"));
        }
        let restore = Restore::enter()?;
        let terminal = Terminal::new(CrosstermBackend::new(io::stdout()))?;
        Ok(Self {
            terminal,
            restore: Some(restore),
            interrupted: false,
            theme: None,
            signal: None,
        })
    }

    pub fn set_theme(&mut self, theme: crate::theme::Theme) {
        self.theme = Some(theme);
    }

    pub fn theme(&self) -> Option<&crate::theme::Theme> {
        self.theme.as_ref()
    }

    pub fn watch_interrupt(&mut self, signal: std::sync::Arc<std::sync::atomic::AtomicBool>) {
        self.signal = Some(signal);
    }

    pub fn record_interrupt(&mut self, key: KeyEvent) {
        self.interrupted |= is_interrupt(key);
    }

    pub fn interrupted(&self) -> bool {
        self.interrupted
            || self
                .signal
                .as_ref()
                .is_some_and(|flag| flag.load(std::sync::atomic::Ordering::Relaxed))
    }

    /// Let an editor use the original terminal modes, then force a fresh frame.
    pub fn with_editor<T>(&mut self, action: impl FnOnce() -> T) -> io::Result<T> {
        drop(self.restore.take());
        let result = action();
        self.restore = Some(Restore::enter()?);
        // A fresh fullscreen buffer forgets the diff from before the editor;
        // clear() queries the cursor and may block on a detached/dumb PTY.
        self.terminal = Terminal::new(CrosstermBackend::new(io::stdout()))?;
        Ok(result)
    }

    pub fn draw(&mut self, draw: impl FnOnce(&mut Frame<'_>)) -> io::Result<()> {
        self.terminal.draw(draw)?;
        Ok(())
    }

    pub fn poll(timeout: Duration) -> io::Result<Option<Input>> {
        // The Unix poll backend can expire a zero timeout before checking the
        // terminal or its parser queue. Always allow one bounded input turn.
        if !event::poll(timeout.max(Duration::from_millis(1)))? {
            return Ok(None);
        }
        Ok(match event::read()? {
            Event::Resize(..) => Some(Input::Resize),
            Event::Key(key) if key.kind != KeyEventKind::Release => Some(Input::Key(key)),
            _ => None,
        })
    }
}

pub fn is_cancel_key(key: KeyEvent) -> bool {
    (plain(key) && key.code == KeyCode::Char('q')) || is_interrupt(key)
}

pub fn interrupt_key() -> KeyEvent {
    KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL)
}

pub fn is_interrupt(key: KeyEvent) -> bool {
    key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL)
}

pub fn plain(key: KeyEvent) -> bool {
    !key.modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
}
