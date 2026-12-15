//! Resolve model-supplied paths only within the host's canonical worktree.

use std::path::{Path, PathBuf};

use revu_core::{control::has_ascii_control, path::is_repo_relative_path};

use super::policy::ToolPolicy;

#[derive(Debug, thiserror::Error)]
pub enum ToolPathError {
    #[error("worktree root is unavailable")]
    Root,
    #[error("unsafe tool path")]
    Unsafe,
    #[error("ignored tool path")]
    Ignored,
    #[error("tool path is unavailable")]
    Unavailable,
}

#[derive(Debug)]
pub struct SafeToolPath {
    pub path: String,
    pub real_path: PathBuf,
}

pub(super) fn canonical_worktree_root(root: &Path) -> Result<PathBuf, ToolPathError> {
    let real = root.canonicalize().map_err(|_| ToolPathError::Root)?;
    if real.is_dir() {
        Ok(real)
    } else {
        Err(ToolPathError::Root)
    }
}

pub(super) fn validate_relative(path: &str) -> Result<(), ToolPathError> {
    if !is_repo_relative_path(path)
        || path.contains('\\')
        || has_ascii_control(path)
        || path
            .split('/')
            .any(|part| part.eq_ignore_ascii_case(".git"))
    {
        return Err(ToolPathError::Unsafe);
    }
    Ok(())
}

pub(super) fn resolve(
    root: &Path,
    input: &str,
    policy: &ToolPolicy,
) -> Result<SafeToolPath, ToolPathError> {
    validate_relative(input)?;
    if policy.is_ignored(input) {
        return Err(ToolPathError::Ignored);
    }
    let real_path = root
        .join(input)
        .canonicalize()
        .map_err(|_| ToolPathError::Unavailable)?;
    let path = real_path
        .strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .ok_or(ToolPathError::Unsafe)?;
    validate_relative(path)?;
    if policy.is_ignored(path) {
        return Err(ToolPathError::Ignored);
    }
    Ok(SafeToolPath {
        path: path.to_owned(),
        real_path,
    })
}
