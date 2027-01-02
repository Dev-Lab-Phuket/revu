use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;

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

pub fn allowlisted_git_env(value: impl FnMut(&str) -> Option<OsString>) -> ChildEnv {
    allowlisted_env(value, &["XDG_CONFIG_HOME"])
        .into_iter()
        .map(|(key, value)| (key.into(), value))
        .collect()
}

fn owning_checkout_root(cwd: &Path) -> Option<&Path> {
    cwd.ancestors()
        .find(|p| p.join(".git").symlink_metadata().is_ok())
}

/// Exclude the owning checkout even when the child runs from a subdirectory.
pub fn checkout_root(cwd: &Path) -> PathBuf {
    let cwd = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    owning_checkout_root(&cwd).unwrap_or(&cwd).to_owned()
}

pub fn checkout_command(program: &OsStr, env: &ChildEnv, cwd: &Path) -> Option<Command> {
    let child_path = env.get(OsStr::new("PATH"));
    let path = child_path.map_or(OsStr::new("/usr/bin:/bin"), OsString::as_os_str);
    let canonical = cwd.canonicalize().unwrap_or_else(|_| cwd.to_owned());
    let root = owning_checkout_root(&canonical);
    let excluded = root.as_slice();
    let executable = Path::new(program);
    let name = executable.file_name()?;
    let (bin, path) = if executable.is_absolute() {
        let dir = std::env::join_paths([executable.parent()?]).ok()?;
        let (bin, dir) = resolve_trusted_program(name, &dir, excluded)?;
        (bin, trusted_path(path, excluded).unwrap_or(dir))
    } else {
        (name == program).then(|| resolve_trusted_program(name, path, excluded))??
    };
    let mut child = Command::new(bin);
    child.env_clear().envs(env).current_dir(cwd);
    child.envs(child_path.map(|_| ("PATH", path)));
    Some(child)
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

pub fn without_model_credentials(env: &ChildEnv, config: &crate::config::Config) -> ChildEnv {
    let mut env = sanitized_child_env(env);
    let endpoints = config["engine"]["direct"]["endpoints"].as_object();
    for endpoint in endpoints
        .into_iter()
        .flat_map(|endpoints| endpoints.values())
    {
        if let Some(name) = endpoint["api_key_env"].as_str() {
            env.remove(OsStr::new(name));
        }
    }
    env
}

pub fn sanitized_git_env(env: &ChildEnv) -> ChildEnv {
    let mut env = sanitized_child_env(env);
    env.retain(|key, _| !key.as_encoded_bytes().starts_with(b"GIT_"));
    env
}
