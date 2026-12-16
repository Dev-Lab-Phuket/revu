//! Read-only Ask command entry point.

use clap::ArgMatches;

use super::Outcome;

pub(super) fn run(_args: &ArgMatches) -> Outcome {
    Outcome::error("revu ask: not yet implemented in the Rust port")
}
