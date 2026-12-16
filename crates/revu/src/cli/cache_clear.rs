//! Scope persisted chunk-result deletion using the existing repository identity.

use std::{env, path::Path};

use clap::ArgMatches;
use revu_core::{control::js_whitespace, path::canonical_path};
use revu_engine::{
    cli::local_repo::safe_repo_key,
    input::git::{Git, GitOptions},
};

use super::{Outcome, database_maintenance::open_state, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let result = || -> Result<usize, Box<dyn std::error::Error>> {
        let repo = if let Some(path) = value(args, "repo") {
            if path.trim_matches(js_whitespace).is_empty() {
                return Err("--repo must not be empty".into());
            }
            let root = canonical_path(
                path,
                env::var_os("HOME").as_deref().map(Path::new),
                &env::current_dir()?,
            );
            Some(safe_repo_key(
                &Git::default(),
                &root,
                GitOptions {
                    stdout_limit: Some(4096),
                    timeout: Some(std::time::Duration::from_secs(1)),
                    ..GitOptions::default()
                },
            )?)
        } else {
            None
        };
        Ok(open_state()?.clear_chunk_results(repo.as_deref())?)
    };
    match result() {
        Ok(n) => Outcome::stdout(
            format!(
                "cleared {n} cached result{}\n",
                if n == 1 { "" } else { "s" }
            ),
            0,
        ),
        Err(err) => Outcome::error(err),
    }
}
