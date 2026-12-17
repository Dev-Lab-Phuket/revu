//! Composition of renderer-free review callbacks, state reads, and the viewer.

mod attach;
mod dashboard;
mod excerpt;
mod follow;
mod history;
mod owned;
mod reducer;
mod standalone;

#[cfg(test)]
mod tests;

use std::{path::PathBuf, time::Duration};

use clap::ArgMatches;
use revu_engine::{
    cli::local_repo::local_review_root,
    input::git::{Git, GitOptions},
};
use revu_tui::viewer::{KeyEvent, TerminalView, Viewer};

use super::super as cli;
use super::appearance::Appearance;

pub(super) use follow::replay_run;
pub(super) use history::{Position, visit_history};
pub(super) use owned::review;
pub(super) use standalone::standalone;

pub(crate) type Error = Box<dyn std::error::Error>;
const TICK: Duration = Duration::from_millis(30);

/// An action adapter can use the active run and selected finding, suspend reads
/// around an editor, or invalidate the excerpt to request a fresh source read.
pub(crate) trait Shortcuts {
    fn shortcut(
        &mut self,
        key: KeyEvent,
        viewer: &mut Viewer,
        appearance: &mut Appearance,
        terminal: &mut TerminalView,
    ) -> Result<(), Error>;
}

fn launch(
    settings: &cli::doctor::Configured,
    args: &ArgMatches,
    root: PathBuf,
) -> Result<Appearance, Error> {
    let path = args
        .try_get_one::<std::ffi::OsString>("config")
        .ok()
        .flatten()
        .map_or_else(
            || settings.config_dir.join("config.toml"),
            |path| {
                revu_core::path::expand_path(
                    &path.to_string_lossy(),
                    settings.home.as_deref(),
                    &settings.cwd,
                )
            },
        );
    let root = local_review_root(
        &Git::default(),
        &root,
        GitOptions {
            timeout: Some(Duration::from_secs(1)),
            ..Default::default()
        },
    )
    .unwrap_or(root);
    Ok(Appearance::launch(
        &settings.config,
        &path,
        &root,
        cli::value(args, "theme"),
        cli::flag(args, "strict_theme"),
        |key| std::env::var(key).ok(),
        &mut |line| eprintln!("{line}"),
    )?)
}
