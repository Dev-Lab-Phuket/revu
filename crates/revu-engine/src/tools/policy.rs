//! Immutable worktree and tool capabilities, supplied by the host rather than tool arguments.

use std::{
    collections::BTreeMap,
    fs::{Metadata, Permissions},
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

use globset::{GlobBuilder, GlobMatcher};
use revu_core::{config::Config, control::js_whitespace};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::path::{SafeToolPath, ToolPathError, canonical_worktree_root, resolve};
use crate::runner::{
    contracts::BoxFuture,
    registry::{Agent, AgentName},
};

pub const TOOL_LAYER_VERSION: &str = "1";

pub struct ToolPolicy {
    ignores: Vec<String>,
    matchers: Vec<GlobMatcher>,
    gitnexus: Option<GitNexusBinding>,
}

#[derive(Clone)]
pub struct GitNexusBinding {
    launcher: PathBuf,
    repository: PathBuf,
    restrict_results: bool,
    dispatch_failed: Arc<AtomicBool>,
}

impl GitNexusBinding {
    pub fn from_trusted_repo(repository: &Path) -> Option<Self> {
        let repository = repository.canonicalize().ok()?;
        let launcher = repository.join(".gitnexus/run.cjs");
        let canonical = launcher.canonicalize().ok()?;
        (canonical == launcher && launcher.symlink_metadata().ok()?.is_file()).then_some(Self {
            launcher,
            repository,
            restrict_results: false,
            dispatch_failed: Arc::default(),
        })
    }

    /// Extend a listed repository's grant to one of its linked worktrees. The
    /// launcher still belongs to the listed checkout, never to the worktree.
    pub(crate) fn for_linked_worktree(mut self, worktree: PathBuf) -> Self {
        self.repository = worktree;
        self
    }

    pub(crate) fn with_review_ignores(mut self) -> Self {
        self.restrict_results = true;
        self
    }

    pub(super) fn restrict_results(&self) -> bool {
        self.restrict_results
    }

    fn is_current(&self) -> bool {
        self.launcher
            .canonicalize()
            .is_ok_and(|path| path == self.launcher)
            && self
                .launcher
                .symlink_metadata()
                .is_ok_and(|metadata| metadata.is_file())
    }

    pub(super) fn authorize_dispatch(&self, worktree: &Path) -> bool {
        let authorized = self.is_current()
            && !self.launcher.starts_with(worktree)
            && !self.repository.starts_with(worktree);
        if !authorized {
            self.mark_dispatch_failed();
        }
        authorized
    }

    pub(super) fn mark_dispatch_failed(&self) {
        self.dispatch_failed.store(true, Ordering::Release);
    }

    pub(crate) fn cache_authorized(&self) -> bool {
        !self.dispatch_failed.load(Ordering::Acquire) && self.is_current()
    }

    pub fn launcher(&self) -> &Path {
        &self.launcher
    }
    pub fn repository(&self) -> &Path {
        &self.repository
    }
}

impl ToolPolicy {
    pub fn new(ignore: &[String], gitnexus: Option<GitNexusBinding>) -> Self {
        let mut patterns = BTreeMap::new();
        for raw in ignore {
            let trimmed = raw.trim_matches(js_whitespace);
            if trimmed.is_empty() || trimmed.starts_with('!') {
                continue;
            }
            let normalized = trimmed.replace('\\', "/");
            let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
            if normalized.starts_with('/')
                || matches!(normalized.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
                || normalized.split('/').any(|part| part == "..")
            {
                continue;
            }
            let pattern = if normalized.ends_with('/') {
                format!("{normalized}**")
            } else {
                normalized.to_owned()
            };
            if let Ok(glob) = GlobBuilder::new(&pattern).literal_separator(true).build() {
                patterns.insert(pattern, glob.compile_matcher());
            }
        }
        let (ignores, matchers) = patterns.into_iter().unzip();
        Self {
            ignores,
            matchers,
            gitnexus,
        }
    }

    pub fn from_config(config: &Config) -> Self {
        Self::from_review_sources(config, &[], None)
    }

    /// The host supplies ignore patterns from the already-selected repository rules.
    pub fn from_review_sources(
        config: &Config,
        repo_ignore: &[String],
        gitnexus: Option<GitNexusBinding>,
    ) -> Self {
        let mut ignore = config["review"]["ignore"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        ignore.extend_from_slice(repo_ignore);
        Self::new(&ignore, gitnexus)
    }

    pub fn ignores(&self) -> &[String] {
        &self.ignores
    }

    pub fn is_ignored(&self, path: &str) -> bool {
        self.matchers.iter().any(|pattern| pattern.is_match(path))
    }

    pub fn offered_tools<'a>(&self, agent: &'a Agent, write_allowed: bool) -> Vec<&'a str> {
        let mut tools = Vec::new();
        for tool in &agent.definition.tools {
            match tool.as_str() {
                "gitnexus" if self.gitnexus.is_some() => {
                    for name in ["gitnexus_impact", "gitnexus_context"] {
                        if !tools.contains(&name) {
                            tools.push(name);
                        }
                    }
                }
                "edit_file"
                    if write_allowed
                        && agent.definition.writes
                        && agent.definition.name == AgentName::Fixer =>
                {
                    if !tools.contains(&"edit_file") {
                        tools.push("edit_file");
                    }
                }
                "read_file" | "read_signatures" | "grep" | "glob" | "list" | "git"
                    if !tools.contains(&tool.as_str()) =>
                {
                    tools.push(tool);
                }
                _ => {}
            }
        }
        tools
    }
}

pub struct Worktree(PathBuf, Option<PrGitScope>);

pub(super) struct PrGitScope {
    pub git: crate::input::git::Git,
    pub head: String,
    pub base: String,
}

impl Worktree {
    pub fn bind(root: &Path) -> Result<Self, ToolPathError> {
        canonical_worktree_root(root).map(|root| Self(root, None))
    }

    /// Bind the host-verified head and advertised base to every tool session.
    pub(crate) fn bind_pr(
        root: &Path,
        git: &crate::input::git::Git,
        head: &str,
        base: &str,
    ) -> Result<Self, ToolPathError> {
        use crate::input::git::is_git_object_id;
        if !git.is_pull_request() || !is_git_object_id(head) || !is_git_object_id(base) {
            return Err(ToolPathError::Unsafe);
        }
        let mut tree = Self::bind(root)?;
        tree.1 = Some(PrGitScope {
            git: git.clone(),
            head: head.into(),
            base: base.into(),
        });
        Ok(tree)
    }

    pub(super) fn pr_git(&self) -> Option<&PrGitScope> {
        self.1.as_ref()
    }

    pub fn root(&self) -> &Path {
        &self.0
    }

    pub fn resolve(&self, input: &str, policy: &ToolPolicy) -> Result<SafeToolPath, ToolPathError> {
        resolve(&self.0, input, policy)
    }

    pub fn mint_write_scope(
        &self,
        paths: &[String],
        policy: &ToolPolicy,
    ) -> Result<WriteScope, ToolPathError> {
        let mut files = BTreeMap::new();
        if paths.is_empty() {
            return Err(ToolPathError::Unsafe);
        }
        for input in paths {
            let path = self.resolve(input, policy)?;
            if path.path != *input {
                return Err(ToolPathError::Unsafe);
            }
            let metadata = path
                .real_path
                .symlink_metadata()
                .map_err(|_| ToolPathError::Unavailable)?;
            if !metadata.is_file() || !ordinary_mode(&metadata) || files.contains_key(input) {
                return Err(ToolPathError::Unsafe);
            }
            files.insert(input.clone(), metadata.permissions());
        }
        Ok(WriteScope {
            root: self.0.clone(),
            files,
        })
    }
}

pub struct WriteScope {
    root: PathBuf,
    files: BTreeMap<String, Permissions>,
}

impl WriteScope {
    pub fn belongs_to(&self, worktree: &Worktree) -> bool {
        self.root == worktree.0
    }
}

pub struct ToolContext<'a> {
    worktree: &'a Worktree,
    policy: &'a ToolPolicy,
    agent: &'a Agent,
    write: Option<&'a WriteScope>,
    cancel: &'a CancellationToken,
}

impl<'a> ToolContext<'a> {
    pub(crate) fn new(
        worktree: &'a Worktree,
        policy: &'a ToolPolicy,
        agent: &'a Agent,
        write: Option<&'a WriteScope>,
        cancel: &'a CancellationToken,
    ) -> Self {
        Self {
            worktree,
            policy,
            agent,
            write,
            cancel,
        }
    }

    pub fn cancellation(&self) -> &CancellationToken {
        self.cancel
    }

    pub fn worktree(&self) -> &Worktree {
        self.worktree
    }
    pub fn policy(&self) -> &ToolPolicy {
        self.policy
    }

    pub fn resolve(&self, path: &str) -> Result<SafeToolPath, ToolPathError> {
        self.worktree.resolve(path, self.policy)
    }

    pub fn resolve_edit(&self, path: &str) -> Result<SafeToolPath, ToolPathError> {
        if self.agent.definition.name != AgentName::Fixer || !self.agent.definition.writes {
            return Err(ToolPathError::Unsafe);
        }
        let permissions = self
            .write
            .filter(|scope| scope.belongs_to(self.worktree))
            .and_then(|scope| scope.files.get(path))
            .ok_or(ToolPathError::Unsafe)?;
        let resolved = self.resolve(path)?;
        if resolved.path != path {
            return Err(ToolPathError::Unsafe);
        }
        let metadata = resolved
            .real_path
            .symlink_metadata()
            .map_err(|_| ToolPathError::Unavailable)?;
        if !metadata.is_file()
            || !ordinary_mode(&metadata)
            || &metadata.permissions() != permissions
        {
            return Err(ToolPathError::Unsafe);
        }
        Ok(resolved)
    }

    pub(super) fn allows_tool(&self, name: &str) -> bool {
        self.policy
            .offered_tools(self.agent, self.write.is_some())
            .contains(&name)
    }

    pub fn allows_git(&self, command: &str) -> bool {
        matches!(command, "diff" | "show" | "log" | "blame" | "status")
            && self
                .agent
                .definition
                .git_allow
                .iter()
                .any(|name| name == command)
    }

    pub fn gitnexus(&self) -> Option<&GitNexusBinding> {
        self.policy.gitnexus.as_ref()
    }
}

pub(super) fn ordinary_mode(metadata: &Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o7000 == 0
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        true
    }
}

pub trait ToolHandler: Send + Sync {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn gitnexus_dispatch_denial_survives_launcher_restoration_for_cache() {
        let checkout = tempfile::tempdir().unwrap();
        let review = tempfile::tempdir().unwrap();
        let launcher = checkout.path().join(".gitnexus/run.cjs");
        fs::create_dir(launcher.parent().unwrap()).unwrap();
        fs::write(&launcher, "").unwrap();
        let original = GitNexusBinding::from_trusted_repo(checkout.path()).unwrap();
        let dispatch = original.clone();
        assert!(original.cache_authorized());
        assert!(dispatch.authorize_dispatch(review.path()));
        fs::remove_file(&launcher).unwrap();
        assert!(!original.cache_authorized());
        assert!(!dispatch.authorize_dispatch(review.path()));
        fs::write(&launcher, "").unwrap();
        assert!(dispatch.authorize_dispatch(review.path()));
        assert!(!original.cache_authorized());
        assert!(
            GitNexusBinding::from_trusted_repo(checkout.path())
                .unwrap()
                .cache_authorized()
        );
    }
}
