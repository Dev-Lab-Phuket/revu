//! PR review command entry point.

use clap::ArgMatches;

use super::Outcome;

pub(super) fn run(_args: &ArgMatches) -> Outcome {
    Outcome::error("revu pr: not yet implemented in the Rust port")
}
