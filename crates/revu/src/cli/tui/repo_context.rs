//! Trusted repository and state context for terminal entry points.

use std::{
    env,
    path::{Path, PathBuf},
};

use clap::ArgMatches;
use revu_core::path::canonical_path;
use revu_engine::state::state_path;

use super::super::{doctor::Configured, value};

pub(in crate::cli) fn root(args: &ArgMatches, settings: &Configured) -> PathBuf {
    value(args, "repo").map_or_else(
        || settings.cwd.clone(),
        |repo| canonical_path(repo, settings.home.as_deref(), &settings.cwd),
    )
}

pub(in crate::cli) fn database_path(
    settings: &Configured,
) -> Result<PathBuf, revu_engine::state::StateError> {
    state_path(
        settings.home.as_deref().unwrap_or(Path::new("/")),
        env::var_os("REVU_STATE_PATH").as_deref(),
    )
}
