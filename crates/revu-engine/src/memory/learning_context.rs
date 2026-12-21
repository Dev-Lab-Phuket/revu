//! Resolve storage ownership separately from Git-root-relative promotion coordinates.

use std::path::{Path, PathBuf};

use revu_core::{
    config::{Config, resolve_repo_runtime_config},
    path::canonical_path,
};

use super::learnings::{LearningError, LearningStore};
use crate::{
    cli::local_repo::{optional_review_root, safe_repo_key},
    input::git::{Git, git_options},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LearningMode {
    User,
    Repo,
}

#[derive(Debug)]
pub struct LearningContext {
    pub store: LearningStore,
    pub repo_key: String,
    pub invoked_path: PathBuf,
    pub repo_path: PathBuf,
    pub policy_path: PathBuf,
    pub git_root: Option<PathBuf>,
    pub learning_mode: LearningMode,
    pub promotion_root: PathBuf,
}

pub struct LearningContextOptions<'a> {
    pub cwd: &'a Path,
    pub config_home: &'a Path,
    pub repo_key: Option<&'a str>,
    pub canonical: bool,
    pub git_root_patterns: bool,
}

pub fn resolve_learning_context(
    config: &Config,
    git: &Git,
    options: LearningContextOptions<'_>,
) -> Result<LearningContext, LearningError> {
    let invoked_path = canonical_path(
        &options.cwd.to_string_lossy(),
        None,
        &std::env::current_dir()?,
    );
    let git_options = git_options(16_384);
    let git_root =
        optional_review_root(git, &invoked_path, git_options).map_err(std::io::Error::other)?;
    let key = |cwd: &Path| safe_repo_key(git, cwd, git_options).map_err(std::io::Error::other);
    let repo_path = match (options.canonical, git_root.as_ref(), options.repo_key) {
        (true, Some(root), None) => root.clone(),
        (true, Some(root), Some(requested)) if key(root)? == requested => root.clone(),
        _ => invoked_path.clone(),
    };
    let policy_path = repo_path.clone();
    let repo_key = match options.repo_key {
        Some(requested) => requested.to_owned(),
        None => key(&repo_path)?,
    };
    let configured = config["repos"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|item| {
            item["path"]
                .as_str()
                .is_some_and(|p| canonical_path(p, None, &invoked_path) == policy_path)
        });
    let (runtime, _) = resolve_repo_runtime_config(config, configured, &policy_path)?;
    let learning_mode = if runtime
        .as_ref()
        .is_some_and(|repo| repo["learnings"] == "repo")
    {
        LearningMode::Repo
    } else {
        LearningMode::User
    };
    let promotion_root = git_root
        .as_ref()
        .filter(|_| options.git_root_patterns)
        .unwrap_or(&repo_path)
        .clone();
    let store = LearningStore::for_repo(learning_mode, &repo_key, &repo_path, options.config_home)?;
    Ok(LearningContext {
        store,
        repo_key,
        invoked_path,
        repo_path,
        policy_path,
        git_root,
        learning_mode,
        promotion_root,
    })
}
