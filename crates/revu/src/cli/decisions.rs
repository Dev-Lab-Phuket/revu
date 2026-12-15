mod export;

use clap::ArgMatches;

use super::Outcome;

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["decisions", "export"] => Some(export::run(args)),
        _ => None,
    }
}
