use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

pub type ChildEnv = BTreeMap<OsString, OsString>;

const BASE_ENV_KEYS: &[&str] = &["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

pub fn allowlisted_env(
    mut value: impl FnMut(&str) -> Option<OsString>,
    extra: &[&'static str],
) -> BTreeMap<&'static str, OsString> {
    BASE_ENV_KEYS
        .iter()
        .chain(extra)
        .filter_map(|&key| value(key).map(|value| (key, value)))
        .collect()
}

/// Exclude the owning checkout even when the child runs from a subdirectory.
pub fn checkout_root(cwd: &Path) -> PathBuf {
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    cwd.ancestors()
        .find(|dir| dir.join(".git").exists())
        .map_or_else(|| cwd.clone(), Path::to_owned)
}

pub fn trusted_path(path: &OsStr, excluded: &[&Path]) -> Result<OsString, &'static str> {
    let roots: Vec<_> = excluded.iter().flat_map(std::fs::canonicalize).collect();
    let dirs: Vec<_> = std::env::split_paths(path)
        .filter(|p| p.is_absolute())
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.is_dir() && !roots.iter().any(|r| p.starts_with(r)))
        .collect();
    if dirs.is_empty() {
        return Err("trusted PATH unavailable");
    }
    std::env::join_paths(dirs).map_err(|_| "trusted PATH unavailable")
}

/// Launch a trusted executable by its installed name, not its symlink target.
pub fn resolve_trusted_program(
    program: &OsStr,
    path: &OsStr,
    excluded: &[&Path],
) -> Option<(PathBuf, OsString)> {
    let path = trusted_path(path, excluded).ok()?;
    let roots: Vec<_> = excluded.iter().flat_map(std::fs::canonicalize).collect();
    let executable = std::env::split_paths(&path).find_map(|dir| {
        let file = dir.join(program);
        let target = file.canonicalize().ok()?;
        let meta = target.metadata().ok()?;
        (meta.is_file()
            && meta.permissions().mode() & 0o111 != 0
            && !roots.iter().any(|root| target.starts_with(root)))
        .then_some(file)
    })?;
    Some((executable, path))
}

pub fn sanitized_child_env(env: &ChildEnv) -> ChildEnv {
    env.iter()
        .filter(|(key, _)| *key != "CONTEXT7_API_KEY")
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect()
}

pub fn sanitized_git_env(env: &ChildEnv) -> ChildEnv {
    let mut env = sanitized_child_env(env);
    env.retain(|key, _| !key.as_encoded_bytes().starts_with(b"GIT_"));
    env
}
