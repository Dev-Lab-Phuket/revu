//! Resolve storage ownership separately from Git-root-relative promotion coordinates.

use std::path::{Path, PathBuf};
use std::time::Duration;

use revu_core::{
    config::{Config, resolve_repo_runtime_config},
    input::repo_identity::repo_key,
    path::canonical_path,
};

use super::learnings::{LearningError, LearningStore};
use crate::input::git::{Git, GitOptions};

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
    let read_git = |cwd: &Path, args: &[&str]| {
        git.text(
            cwd,
            args,
            GitOptions {
                timeout: Some(Duration::from_secs(1)),
                stdout_limit: Some(16_384),
                ..Default::default()
            },
        )
        .ok()
        .flatten()
    };
    let git_root = read_git(&invoked_path, &["rev-parse", "--show-toplevel"]).and_then(|text| {
        text.strip_suffix('\n')
            .map(|root| canonical_path(root, None, &invoked_path))
    });
    let key = |cwd: &Path| {
        repo_key(
            cwd,
            read_git(cwd, &["config", "--get", "remote.origin.url"]).as_deref(),
        )
    };
    let repo_path = git_root
        .as_ref()
        .filter(|root| {
            options.canonical
                && options
                    .repo_key
                    .is_none_or(|requested| key(root) == requested)
        })
        .unwrap_or(&invoked_path)
        .clone();
    let policy_path = repo_path.clone();
    let repo_key = options
        .repo_key
        .map_or_else(|| key(&repo_path), str::to_owned);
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
