use crate::child_env::{ChildEnv, allowlisted_git_env, checkout_command};
use crate::control::js_whitespace;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use thiserror::Error;

pub fn is_repo_relative_path(value: &str) -> bool {
    let drive = matches!(value.as_bytes(), [letter, b':', ..] if letter.is_ascii_alphabetic());
    !value.is_empty()
        && !value.starts_with(['~', '/', '\\'])
        && !drive
        && !value.split(['/', '\\']).any(|part| part == "..")
}

pub fn lexical_absolute(path: &Path, cwd: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    let joined = cwd.join(path);
    for component in joined.components() {
        match component {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(name) => out.push(name),
            _ => (),
        }
    }
    out
}

pub fn expand_path(value: &str, home: Option<&Path>, cwd: &Path) -> PathBuf {
    if value == "~" {
        return home.unwrap_or(Path::new("~")).to_owned();
    }
    if let Some(suffix) = value.strip_prefix("~/") {
        // Node's path.resolve ignores the home component for absolute suffixes.
        return lexical_absolute(Path::new(suffix), &cwd.join(home.unwrap_or(Path::new("."))));
    }
    lexical_absolute(Path::new(value), cwd)
}

pub fn canonical_path(value: &str, home: Option<&Path>, cwd: &Path) -> PathBuf {
    let expanded = expand_path(value, home, cwd);
    expanded.canonicalize().unwrap_or(expanded)
}

#[derive(Debug, Error)]
#[error("unsupported GitHub origin: {0}")]
pub struct UnsupportedOrigin(String);

pub fn parse_github_origin(value: &str) -> Result<String, UnsupportedOrigin> {
    let fail = || UnsupportedOrigin(value.to_owned());
    let value = value.trim_matches(js_whitespace);
    let path = [
        "https://github.com/",
        "ssh://git@github.com/",
        "git@github.com:",
    ]
    .into_iter()
    .find_map(|prefix| value.strip_prefix(prefix))
    .ok_or_else(fail)?;
    let (owner, repo) = path
        .strip_suffix('/')
        .unwrap_or(path)
        .split_once('/')
        .ok_or_else(fail)?;
    if owner.len() > 39
        || !owner
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !owner
            .as_bytes()
            .last()
            .is_some_and(u8::is_ascii_alphanumeric)
        || !owner
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err(fail());
    }
    // The TypeScript regexp takes a greedy capture, with an optional .git
    // suffix. Its lookahead can see the suffix (or a trailing slash).
    let identity_char = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-');
    if !repo.bytes().any(identity_char) || !repo.bytes().all(|b| identity_char(b) || b == b'.') {
        return Err(fail());
    }
    let capture = if repo.len() > 100 {
        repo.strip_suffix(".git")
            .filter(|s| s.len() <= 100)
            .ok_or_else(fail)?
    } else {
        repo
    };
    let lowered = capture.to_ascii_lowercase();
    let name = lowered.strip_suffix(".git").unwrap_or(&lowered);
    if name.is_empty() {
        return Err(fail());
    }
    Ok(format!("{}/{name}", owner.to_ascii_lowercase()))
}

pub fn canonical_repo_paths(
    paths: &[String],
    home: Option<&Path>,
    cwd: &Path,
    env: &ChildEnv,
) -> BTreeMap<String, PathBuf> {
    let mut aliases = BTreeMap::new();
    let env = allowlisted_git_env(|key| env.get::<std::ffi::OsStr>(key.as_ref()).cloned());
    for path in paths {
        let expanded = expand_path(path, home, cwd);
        let canonical = canonical_path(&expanded.to_string_lossy(), home, cwd);
        if let Some(mut git) = checkout_command("git".as_ref(), &env, &canonical)
            && let Ok(out) = git
                .args(["config", "--get", "remote.origin.url"])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
            && out.status.success()
            && let Ok(origin) = parse_github_origin(&String::from_utf8_lossy(&out.stdout))
        {
            aliases.insert(origin, canonical.clone());
        }
        aliases.insert(expanded.to_string_lossy().into_owned(), canonical);
    }
    aliases
}
