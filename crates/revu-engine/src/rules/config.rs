//! Shared lookup adapters for the reviewed checkout and the pinned base.

pub use revu_core::rules::config::{
    REPO_CONFIG_FILES, RepoConfig, RepoConfigSource, resolve_repo_config,
};

use crate::input::git::{Git, GitError, GitOptions};
use globset::{GlobBuilder, GlobMatcher};
use revu_core::control::js_whitespace;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::Duration;

pub(crate) const CONFIG_BYTES: usize = 1024 * 1024;

#[derive(Default)]
pub(crate) struct ConfigCache(HashMap<String, Option<String>>);

impl ConfigCache {
    pub(crate) fn resolve(
        &mut self,
        file: &str,
        mut read: impl FnMut(&str) -> io::Result<Option<String>>,
    ) -> io::Result<Option<RepoConfig>> {
        resolve_repo_config(file, |path| {
            if let Some(text) = self.0.get(path) {
                return Ok(text.clone());
            }
            let text = read(path)?;
            self.0.insert(path.to_owned(), text.clone());
            Ok(text)
        })
    }
}

pub(crate) fn read_checkout_config(root: &Path, path: &str) -> io::Result<Option<String>> {
    let file = root.join(path);
    let result = (|| {
        let real = file.canonicalize()?;
        if !real.starts_with(root) {
            return Err(io::Error::other("configuration escapes reviewed root"));
        }
        let limit = CONFIG_BYTES as u64;
        let handle = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(real)?;
        let metadata = handle.metadata()?;
        if !metadata.is_file() || metadata.len() > limit {
            return Err(io::Error::other(
                "configuration is not a bounded regular file",
            ));
        }
        let mut bytes = Vec::new();
        handle.take(limit + 1).read_to_end(&mut bytes)?;
        if bytes.len() > CONFIG_BYTES {
            return Err(io::Error::other("configuration exceeds the read limit"));
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })();
    match result {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(io::Error::new(
            error.kind(),
            format!("{}: {error}", file.display()),
        )),
    }
}

pub(crate) fn read_base_file(
    git: &Git,
    root: &Path,
    base: &str,
    path: &str,
) -> Result<String, GitError> {
    if base.is_empty() || base.starts_with('-') || base.contains(':') {
        return Err(GitError::InvalidObjectId);
    }
    git.text(
        root,
        &["show", &format!("{base}:{path}")],
        git_options(CONFIG_BYTES),
    )?
    .ok_or_else(|| GitError::Io(io::Error::other("configuration exceeds the read limit")))
}

pub(crate) fn git_options(stdout_limit: usize) -> GitOptions<'static> {
    GitOptions {
        stdout_limit: Some(stdout_limit),
        timeout: Some(Duration::from_secs(10)),
        ..GitOptions::default()
    }
}

pub(crate) fn missing_base_file(error: &GitError) -> bool {
    matches!(error, GitError::Exit { stderr, .. } if stderr.contains("exists on disk, but not in") || stderr.contains("does not exist"))
}

pub(crate) fn shadowed(config: &RepoConfig) -> impl Iterator<Item = String> + '_ {
    config
        .ignored
        .iter()
        .map(|path| format!("{}: ignored {path}", config.path))
}

pub(crate) fn parse_yaml(text: &str) -> Result<Value, serde_yaml_ng::Error> {
    serde_yaml_ng::from_str(text)
}

pub(crate) fn js_sort(paths: &mut [String]) {
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
}

pub(crate) fn utf16_prefix(text: &str, limit: usize) -> String {
    String::from_utf16_lossy(&text.encode_utf16().take(limit).collect::<Vec<_>>())
}

/// Path matchers are anchored, slash-sensitive and allow dotfiles.
#[derive(Debug)]
pub(crate) struct PathGlob {
    inner: PathMatcher,
    literal: String,
    negated: bool,
}

#[derive(Debug)]
enum PathMatcher {
    Glob {
        inner: Box<GlobMatcher>,
        directory: Option<Box<GlobMatcher>>,
    },
    Extglob(fancy_regex::Regex),
}

impl PathGlob {
    pub(crate) fn new(pattern: &str) -> Result<Self, String> {
        const MAX_LEN: usize = 65_536;
        let len = pattern.encode_utf16().count();
        if len > MAX_LEN {
            return Err(format!(
                "Input length: {len}, exceeds maximum allowed length: {MAX_LEN}"
            ));
        }
        if pattern.is_empty() {
            return Err("Expected pattern to be a non-empty string".into());
        }
        let pattern = pattern.strip_prefix("./").unwrap_or(pattern);
        let prefix = pattern.bytes().take_while(|&b| b == b'!').count();
        let (prefix, negated) = if pattern[prefix..].starts_with('(') {
            (prefix.saturating_sub(1), prefix > 0 && prefix % 2 == 0)
        } else {
            (prefix, prefix % 2 == 1)
        };
        let text = &pattern[prefix..];
        let inner = match super::extglob::compile(text) {
            Some(regex) => PathMatcher::Extglob(regex?),
            None => Self::build_glob(text)?,
        };
        Ok(Self {
            inner,
            literal: pattern.into(),
            negated,
        })
    }

    fn build_glob(text: &str) -> Result<PathMatcher, String> {
        let build = |p: &str| {
            GlobBuilder::new(p)
                .literal_separator(true)
                .backslash_escape(true)
                .build()
        };
        // Like picomatch's default, unclosed bracket/brace text can be literal.
        let glob = build(text)
            .or_else(|_| {
                let escaped: String = text
                    .chars()
                    .flat_map(|c| {
                        match c {
                            '[' | ']' | '{' | '}' => [Some('\\'), Some(c)],
                            _ => [Some(c), None],
                        }
                        .into_iter()
                        .flatten()
                    })
                    .collect();
                build(&escaped)
            })
            .map_err(|error| error.to_string())?;
        Ok(PathMatcher::Glob {
            inner: Box::new(glob.compile_matcher()),
            directory: text
                .strip_suffix("/**")
                .and_then(|p| build(p).ok())
                .map(|g| Box::new(g.compile_matcher())),
        })
    }

    pub(crate) fn matches(&self, path: &str) -> bool {
        if path.is_empty() || path == self.literal {
            return !path.is_empty();
        }
        let matched = match &self.inner {
            PathMatcher::Glob { inner, directory } => {
                inner.is_match(path) || directory.as_ref().is_some_and(|glob| glob.is_match(path))
            }
            PathMatcher::Extglob(regex) => match regex.is_match(path) {
                Ok(matched) => matched,
                Err(_) => return false,
            },
        };
        matched != self.negated
    }
}

pub(crate) fn collapse_diagnostic(text: &str) -> String {
    let mut out = String::new();
    let mut in_space = false;
    for c in text.chars() {
        if js_whitespace(c) {
            if !in_space {
                out.push(' ');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    utf16_prefix(&out, 500)
}

#[cfg(test)]
mod tests {
    use super::PathGlob;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Capture {
        extglobs: Vec<Vector>,
    }

    #[derive(Deserialize)]
    struct Vector {
        pattern: String,
        paths: Vec<String>,
        matches: Vec<bool>,
    }

    #[test]
    fn repo_rules_extglob_picomatch_vectors() {
        let capture: Capture = serde_json::from_str(include_str!(
            "../../../revu/tests/golden/repo_rules/vectors.json"
        ))
        .unwrap();
        for vector in capture.extglobs {
            let glob = PathGlob::new(&vector.pattern).unwrap();
            assert_eq!(vector.paths.len(), vector.matches.len());
            for (path, expected) in vector.paths.iter().zip(vector.matches) {
                assert_eq!(
                    glob.matches(path),
                    expected,
                    "{:?} vs {path:?}",
                    vector.pattern
                );
            }
        }
    }
}
