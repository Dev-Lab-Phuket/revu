mod export;
mod setup;

use clap::ArgMatches;

use super::Outcome;

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["decisions", "export"] => Some(export::run(args)),
        ["decisions", "setup"] => Some(setup::run(args)),
        _ => None,
    }
}
