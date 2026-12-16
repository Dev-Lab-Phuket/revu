//! Pinned CODEOWNERS and blame, with conservative fallbacks.

use std::{path::Path, sync::LazyLock};

use regex::Regex;
use revu_core::control::js_whitespace;

use crate::{
    diff::parse::safe_source_path,
    input::git::{Git, GitError, GitOptions, git_options, is_git_object_id},
};

use super::tree::{ScanTree, read_blob};

const MAX_BYTES: usize = 3 * 1024 * 1024;
const MAX_LINES: usize = 10_000;
const MAX_RULES: usize = 5_000;
const MAX_OWNERS: usize = 100;
const MAX_PARSE_DIAGNOSTICS: usize = 100;
const MAX_LOOKUP_DIAGNOSTICS: usize = 20;
const BLAME_BYTES: usize = 1024 * 1024;
static HANDLE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A@[A-Za-z0-9][A-Za-z0-9-]*(?:/[A-Za-z0-9][A-Za-z0-9_-]*)?\z").unwrap()
});
static LOGIN: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\z").unwrap());

#[derive(Debug, Default)]
pub struct Codeowners {
    rules: Vec<Rule>,
    pub diagnostics: Vec<String>,
}

#[derive(Debug)]
struct Rule {
    pattern: Regex,
    owners: Vec<String>,
}

impl Codeowners {
    pub fn read(git: &Git, root: &Path, tree: &ScanTree, cancelled: &dyn Fn() -> bool) -> Self {
        for path in [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] {
            let Some(oid) = tree.paths.get(path) else {
                continue;
            };
            return match read_blob(git, root, oid, MAX_BYTES, cancelled) {
                Some(text) if text.len() >= MAX_BYTES => {
                    Self::unavailable(format!("{path}: exceeds {MAX_BYTES} byte limit"))
                }
                Some(text) => Self::parse(&text, path),
                None => Self::unavailable(format!("{path}: unavailable")),
            };
        }
        Self::default()
    }

    fn unavailable(message: String) -> Self {
        Self {
            diagnostics: vec![message],
            ..Self::default()
        }
    }

    pub fn parse(text: &str, source: &str) -> Self {
        let mut result = Self::default();
        if text.split('\n').count() > MAX_LINES {
            result.push(format!("{source}: line limit reached"));
        }
        for (index, line) in text.split('\n').take(MAX_LINES).enumerate() {
            let line = line.trim_matches(js_whitespace);
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            let mut words = line.split(js_whitespace).filter(|word| !word.is_empty());
            let raw = words.next().unwrap_or_default();
            if raw.encode_utf16().count() > 1024
                || raw.starts_with('!')
                || raw.contains(['[', ']', '\\', '\0'])
                || raw.split('/').any(|part| part == "..")
            {
                result.push(format!("{source}:{}: invalid pattern", index + 1));
                continue;
            }
            let owners: Vec<_> = words.take(MAX_OWNERS + 1).collect();
            if owners.is_empty()
                || owners.len() > MAX_OWNERS
                || !owners.iter().all(|owner| valid_owner(owner))
            {
                result.push(format!("{source}:{}: invalid owners", index + 1));
                continue;
            }
            if result.rules.len() == MAX_RULES {
                result.push(format!("{source}: rule limit reached"));
                break;
            }
            if let Some(pattern) = compile(raw) {
                result.rules.push(Rule {
                    pattern,
                    owners: owners.iter().map(ToString::to_string).collect(),
                });
            }
        }
        result
    }

    pub fn owners(&self, file: &str) -> Option<&[String]> {
        if !safe_source_path(file) {
            return None;
        }
        self.rules
            .iter()
            .rev()
            .find(|rule| rule.pattern.is_match(file))
            .map(|rule| rule.owners.as_slice())
    }

    fn push(&mut self, message: String) {
        if self.diagnostics.len() < MAX_PARSE_DIAGNOSTICS {
            self.diagnostics.push(message);
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Attribution {
    pub owner: Option<String>,
    pub source: &'static str,
    pub diagnostics: Vec<String>,
}

pub struct Ownership<'a> {
    pub git: &'a Git,
    pub root: &'a Path,
    pub head: &'a str,
    pub codeowners: &'a Codeowners,
    pub fallback: Option<&'a str>,
    pub cancelled: &'a dyn Fn() -> bool,
}

impl Ownership<'_> {
    pub fn resolve(&self, path: &str, line: u64) -> Attribution {
        let mut result = Attribution {
            owner: None,
            source: "none",
            diagnostics: vec![],
        };
        if let Some(fallback) = self.fallback.filter(|value| !value.is_empty()) {
            if valid_owner(fallback) || LOGIN.is_match(fallback) {
                result.owner = Some(if fallback.contains('@') {
                    fallback.to_owned()
                } else {
                    format!("@{fallback}")
                });
                result.source = "fallback";
            } else {
                result.diagnostics.push("invalid fallback owner".into());
            }
        }
        if !safe_source_path(path) || !(1..=9_007_199_254_740_991).contains(&line) {
            result.diagnostics.push("invalid finding location".into());
            return result;
        }
        result.diagnostics.extend(
            self.codeowners
                .diagnostics
                .iter()
                .take(MAX_LOOKUP_DIAGNOSTICS - result.diagnostics.len())
                .cloned(),
        );
        if let Some(owner) = self
            .codeowners
            .owners(path)
            .and_then(|owners| owners.first())
        {
            result.source = "codeowners";
            result.owner = Some(owner.clone());
            return result;
        }
        let options = GitOptions {
            cancelled: Some(self.cancelled),
            stderr_limit: Some(BLAME_BYTES),
            ..git_options(BLAME_BYTES)
        };
        let blame = if is_git_object_id(self.head) {
            self.git.text(
                self.root,
                &[
                    "blame",
                    "--line-porcelain",
                    "-L",
                    &format!("{line},{line}"),
                    self.head,
                    "--",
                    path,
                ],
                options,
            )
        } else {
            Err(GitError::InvalidObjectId)
        };
        let diagnostic = match blame {
            Ok(Some(output)) => match parse_blame_owner(&output) {
                Some(owner) => {
                    result.source = "blame";
                    result.owner = Some(owner.into());
                    return result;
                }
                None => "git blame returned no valid author-mail",
            },
            Err(GitError::Exit { .. }) => "git blame failed",
            _ => "git blame unavailable",
        };
        if result.diagnostics.len() < MAX_LOOKUP_DIAGNOSTICS {
            result.diagnostics.push(diagnostic.into());
        }
        result
    }
}

pub fn parse_blame_owner(output: &str) -> Option<&str> {
    let line = output
        .lines()
        .take_while(|line| !line.starts_with('\t'))
        .find_map(|line| line.strip_prefix("author-mail "))?;
    let address = line
        .trim_matches(js_whitespace)
        .strip_prefix('<')?
        .strip_suffix('>')?;
    (!address.starts_with('@') && valid_owner(address)).then_some(address)
}

fn valid_owner(value: &str) -> bool {
    if value.encode_utf16().count() > 255 || revu_core::control::has_ascii_control(value) {
        return false;
    }
    if HANDLE.is_match(value) {
        return true;
    }
    if value
        .chars()
        .any(|ch| js_whitespace(ch) || matches!(ch, '<' | '>'))
    {
        return false;
    }
    let Some((local, host)) = value.split_once('@') else {
        return false;
    };
    !local.is_empty()
        && !host.contains('@')
        && host
            .char_indices()
            .any(|(i, ch)| ch == '.' && i > 0 && i + 1 < host.len())
}

fn compile(raw: &str) -> Option<Regex> {
    let body = raw.trim_matches('/');
    if body.is_empty() {
        return None;
    }
    let mut pattern = r"\A".to_owned();
    if !raw.starts_with('/') && !body.contains('/') {
        pattern.push_str("(?:.*/)?");
    }
    let mut chars = body.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '*' if chars.peek() == Some(&'*') => {
                while chars.next_if_eq(&'*').is_some() {}
                if chars.next_if_eq(&'/').is_some() {
                    pattern.push_str("(?:[^/]+/)*");
                } else {
                    pattern.push_str(".*");
                }
            }
            '*' => pattern.push_str("[^/]*"),
            '?' => pattern.push_str("[^/]"),
            ch => pattern.push_str(&regex::escape(&ch.to_string())),
        }
    }
    if raw.ends_with('/') {
        pattern.push_str("(?:/.*)?");
    }
    pattern.push_str(r"\z");
    Regex::new(&pattern).ok()
}
