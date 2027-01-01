//! Shared lookup adapters for the reviewed checkout and the pinned base.

pub use revu_core::rules::config::{
    REPO_CONFIG_FILES, RepoConfig, RepoConfigSource, resolve_repo_config,
};

use crate::{
    diff::parse::safe_tree_path,
    input::git::{Git, GitError, git_options, is_git_object_id, tree_fields},
    tools::path::open_read_nofollow,
};
use globset::{GlobBuilder, GlobMatcher};
use revu_core::control::{js_whitespace, utf16_prefix};
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{self, Read};
use std::path::Path;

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
        let bytes = read_open_config(open_read_nofollow(&real)?)?;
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

pub(crate) fn read_open_config(file: File) -> io::Result<Vec<u8>> {
    let limit = CONFIG_BYTES as u64;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > limit {
        return Err(io::Error::other(
            "configuration is not a bounded regular file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() > CONFIG_BYTES {
        return Err(io::Error::other("configuration exceeds the read limit"));
    }
    Ok(bytes)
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

fn read_regular_base_file(
    git: &Git,
    root: &Path,
    base: &str,
    path: &str,
) -> Result<Option<String>, GitError> {
    if !is_git_object_id(base) {
        return Err(GitError::InvalidObjectId);
    }
    if !safe_tree_path(path) {
        return Err(GitError::Policy("invalid rule path"));
    }
    let listing = git
        .text(
            root,
            &[
                "ls-tree",
                "--full-tree",
                "-z",
                base,
                "--",
                &format!(":(literal){path}"),
            ],
            git_options(8_192),
        )?
        .ok_or(GitError::Policy("rule tree lookup exceeds the read limit"))?;
    if listing.is_empty() {
        return Ok(None);
    }
    let (mode, kind, _, _) = listing
        .strip_suffix('\0')
        .and_then(tree_fields)
        .filter(|(_, _, _, found)| *found == path)
        .ok_or(GitError::Policy("unexpected rule tree entry"))?;
    match (mode, kind) {
        ("100644" | "100755", "blob") => read_base_file(git, root, base, path).map(Some),
        ("120000", "blob") => Ok(None),
        _ => Err(GitError::Policy("rule entry is not a regular file")),
    }
}

pub(crate) fn read_base_rule(
    git: &Git,
    root: &Path,
    base: &str,
    path: &str,
    diagnostics: &mut Vec<String>,
) -> Option<String> {
    match read_regular_base_file(git, root, base, path) {
        Ok(text) => text,
        Err(error) => {
            push_base_rule_diagnostic(
                diagnostics,
                &format!("base rule {path} failed open: {error}"),
            );
            None
        }
    }
}

pub(crate) fn push_base_rule_diagnostic(diagnostics: &mut Vec<String>, note: &str) {
    if diagnostics.len() < 10 {
        let safe = note.replace(|c: char| c.is_control() && !js_whitespace(c), "�");
        let note = collapse_diagnostic(&safe);
        if !diagnostics.contains(&note) {
            diagnostics.push(note);
        }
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
    paths.sort_by(|a, b| crate::input::chunk::js_cmp(a, b));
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
    use super::{PathGlob, push_base_rule_diagnostic};
    use serde::Deserialize;

    #[test]
    fn repo_rules_base_diagnostics_share_one_count_and_length_budget() {
        let mut diagnostics = Vec::new();
        let note = "base rule bell\u{7}/.revu.yaml failed open";
        push_base_rule_diagnostic(&mut diagnostics, note);
        push_base_rule_diagnostic(&mut diagnostics, note);
        let dir = format!("{}/{}", "a".repeat(200), "b".repeat(200));
        for package in 0..150 {
            for alias in [".revu.yml", ".coderabbit.yaml", ".coderabbit.yml"] {
                push_base_rule_diagnostic(
                    &mut diagnostics,
                    &format!("{package}/{dir}/.revu.yaml: ignored {package}/{dir}/{alias}"),
                );
            }
        }
        assert_eq!(diagnostics.len(), 10);
        assert_eq!(diagnostics[0], "base rule bell�/.revu.yaml failed open");
        assert_eq!(diagnostics[1].encode_utf16().count(), 500);
        assert!(
            diagnostics
                .iter()
                .all(|note| note.encode_utf16().count() <= 500)
        );
    }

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
