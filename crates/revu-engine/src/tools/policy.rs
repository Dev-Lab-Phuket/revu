//! Immutable worktree and tool capabilities, supplied by the host rather than tool arguments.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use globset::{GlobBuilder, GlobMatcher};
use revu_core::{config::Config, control::js_whitespace};
use serde_json::Value;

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
}

impl GitNexusBinding {
    pub fn from_trusted_repo(repository: &Path) -> Option<Self> {
        let repository = repository.canonicalize().ok()?;
        let launcher = repository.join(".gitnexus/run.cjs");
        let canonical = launcher.canonicalize().ok()?;
        (canonical == launcher && launcher.symlink_metadata().ok()?.is_file()).then_some(Self {
            launcher,
            repository,
        })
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

pub struct Worktree(PathBuf);

impl Worktree {
    pub fn bind(root: &Path) -> Result<Self, ToolPathError> {
        canonical_worktree_root(root).map(Self)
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
        for input in paths {
            let path = self.resolve(input, policy)?;
            if !path.real_path.is_file() {
                return Err(ToolPathError::Unsafe);
            }
            files.insert(input.clone(), path.real_path);
        }
        Ok(WriteScope {
            root: self.0.clone(),
            files,
        })
    }
}

pub struct WriteScope {
    root: PathBuf,
    files: BTreeMap<String, PathBuf>,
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
}

impl<'a> ToolContext<'a> {
    pub(crate) fn new(
        worktree: &'a Worktree,
        policy: &'a ToolPolicy,
        agent: &'a Agent,
        write: Option<&'a WriteScope>,
    ) -> Self {
        Self {
            worktree,
            policy,
            agent,
            write,
        }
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
        let resolved = self.resolve(path)?;
        if self.agent.definition.name != AgentName::Fixer
            || !self.agent.definition.writes
            || !self.write.is_some_and(|scope| {
                scope.belongs_to(self.worktree)
                    && scope.files.get(path) == Some(&resolved.real_path)
            })
        {
            return Err(ToolPathError::Unsafe);
        }
        Ok(resolved)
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

pub trait ToolHandler: Send + Sync {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value>;
}
