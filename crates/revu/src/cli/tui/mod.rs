//! Binary composition of the terminal UI and engine services.

mod actions;
mod appearance;
mod event_bridge;
mod interaction;
pub(super) mod repo_context;
mod viewer;

use clap::ArgMatches;

use super::{Outcome, flag};
use viewer::Error;

pub(super) fn dispatch(names: &[&str], args: &ArgMatches, tty: bool) -> Option<Outcome> {
    let result = match names {
        ["tui"] if !tty => return Some(Outcome::error("revu tui requires a TTY")),
        ["tui"] => viewer::standalone(args, &mut interaction::Shortcuts::new(args)),
        ["branch" | "staged" | "commit" | "pr"] if tty && flag(args, "tui") => {
            viewer::review(names[0], args, &mut interaction::Shortcuts::new(args))
        }
        _ => return None,
    };
    Some(result.unwrap_or_else(Outcome::error))
}
