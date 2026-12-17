//! Binary dispatch for service commands, after argument-only validation.

use clap::ArgMatches;

use super::{Outcome, feedback, poll, webhook};

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["feedback"] => Some(feedback::run(args)),
        ["poll"] => Some(poll::run(args)),
        _ => webhook::dispatch(path, args),
    }
}
