use std::{env, path::Path};

use clap::ArgMatches;
use revu_core::state::normalize_repo;
use revu_engine::{
    cli::local_repo::{optional_review_root, safe_repo_key},
    input::git::{Git, GitOptions, is_git_object_id},
    state::db::run_results,
};
use serde_json::json;

use super::{Outcome, database_maintenance::configured_state_path, value};

pub(super) fn find(args: &ArgMatches, repo: Option<&str>) -> Outcome {
    let lookup = || -> Result<String, Box<dyn std::error::Error>> {
        let mode = value(args, "mode").unwrap_or_default();
        if !matches!(mode, "branch" | "commit") {
            return Err("--mode must be branch or commit".into());
        }
        let base = value(args, "base").unwrap_or_default();
        let head = value(args, "head").unwrap_or_default();
        for (flag, oid) in [("--base", base), ("--head", head)] {
            if !is_git_object_id(oid) {
                return Err(format!("{flag} must be a full Git object ID").into());
            }
        }
        let repo = match repo {
            Some(repo) => normalize_repo(repo)?,
            None => {
                let git = Git::default();
                let cwd = env::current_dir()?;
                let options = GitOptions::default();
                let root = optional_review_root(&git, &cwd, options)?.unwrap_or(cwd);
                safe_repo_key(&git, &root, options)?
            }
        };
        let home = env::var_os("HOME");
        let path = configured_state_path(home.as_deref().map(Path::new))?;
        let run = run_results::find(&path, &repo, mode, base, head)?;
        Ok(format!("{}\n", json!({"run": run})))
    };
    match lookup() {
        Ok(document) => Outcome::stdout(document, 0),
        Err(error) => Outcome::error(error),
    }
}

pub(super) fn result(args: &ArgMatches) -> Outcome {
    let lookup = || -> Result<String, Box<dyn std::error::Error>> {
        let id = value(args, "run_id").unwrap_or_default();
        let home = env::var_os("HOME");
        let path = configured_state_path(home.as_deref().map(Path::new))?;
        run_results::result(&path, id)?
            .ok_or_else(|| format!("no saved result for run {id:?}").into())
    };
    match lookup() {
        Ok(document) => Outcome::stdout(document, 0),
        Err(error) => Outcome::error(error),
    }
}
