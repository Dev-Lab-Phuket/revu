//! File selection against the pinned base, and conservative trivial-change probes.

use super::git::{Git, GitError, git_options};
use crate::rules::config::{
    ConfigCache, PathGlob, collapse_diagnostic, js_sort, missing_base_file, parse_yaml,
    read_base_file, read_base_rule, shadowed,
};
use regex::Regex;
use revu_core::control::js_whitespace;
use revu_core::input::{ReviewInput, ReviewMode};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::LazyLock;

const LOCKFILES: &[&str] = &[
    "bun.lock",
    "bun.lockb",
    "package-lock.json",
    "yarn.lock",
    "pnpm-lock.yaml",
    "Gemfile.lock",
    "Cargo.lock",
    "go.sum",
    "composer.lock",
    "Pipfile.lock",
];
const MANIFESTS: &[&str] = &[
    "package.json",
    "Gemfile",
    "Cargo.toml",
    "go.mod",
    "composer.json",
    "pyproject.toml",
];
const GENERATED: &[&str] = &[
    "**/*.generated.*",
    "**/generated/**",
    "**/migrations/.snapshot-?*.json",
];
pub const DEFAULT_REVIEW_IGNORE: &[&str] = &[
    "**/*.lock",
    "**/bun.lockb",
    "**/package-lock.json",
    "**/yarn.lock",
    "**/pnpm-lock.yaml",
    "**/Gemfile.lock",
    "**/*.min.*",
    "**/*.map",
    "**/__snapshots__/**",
    "**/*.snap",
    GENERATED[0],
    GENERATED[1],
    GENERATED[2],
    "**/*.{png,jpg,jpeg,gif,webp,svg,ico,pdf,woff,woff2}",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileClassification {
    Source,
    Test,
    Docs,
    Config,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathExclusion {
    pub file: String,
    pub source: String,
}

#[derive(Default)]
pub struct SelectionOptions<'a> {
    pub review_ignore: Option<&'a [String]>,
    pub repo_ignore: &'a [String],
    pub full_hunks: &'a [String],
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
pub struct SelectionResult {
    pub input: ReviewInput,
    pub excluded: Vec<PathExclusion>,
    pub classifications: BTreeMap<String, FileClassification>,
    pub full_hunks: Vec<String>,
    pub diagnostics: Vec<String>,
    #[serde(rename = "originalFileCount")]
    pub original_file_count: usize,
}

pub fn effective_review_ignore(options: &SelectionOptions<'_>) -> Vec<String> {
    review_ignore(options)
        .chain(options.repo_ignore.iter().map(String::as_str))
        .map(str::to_owned)
        .collect()
}

fn review_ignore<'a>(options: &'a SelectionOptions<'_>) -> impl Iterator<Item = &'a str> {
    options
        .review_ignore
        .map(|values| values.iter().map(String::as_str))
        .into_iter()
        .flatten()
        .chain(
            DEFAULT_REVIEW_IGNORE
                .iter()
                .copied()
                .filter(|_| options.review_ignore.is_none()),
        )
}

pub fn select_review_input(
    git: &Git,
    input: &ReviewInput,
    options: SelectionOptions<'_>,
) -> SelectionResult {
    let mut files: Vec<_> = input
        .changed_files
        .iter()
        .map(|file| normalize_path(file))
        .collect();
    js_sort(&mut files);
    files.dedup();
    let original_file_count = files.len();
    let classifications = files
        .iter()
        .map(|file| (file.clone(), classify_file(file)))
        .collect();
    let mut diagnostics = Vec::new();
    let mut excluded = BTreeMap::new();
    for (source, patterns) in [
        ("review.ignore", review_ignore(&options).collect::<Vec<_>>()),
        (
            "repo.ignore",
            options.repo_ignore.iter().map(String::as_str).collect(),
        ),
    ] {
        let matchers: Vec<_> = patterns
            .into_iter()
            .filter_map(|pattern| matcher(pattern, source, &mut diagnostics))
            .collect();
        for file in &files {
            if matchers.iter().any(|m| m.matches(file)) {
                excluded.insert(file.clone(), source.to_owned());
            }
        }
    }
    let mut cache = ConfigCache::default();
    let mut filter_cache = BTreeMap::new();
    for file in &files {
        let cfg = cache
            .resolve(file, |path| {
                if input.mode == ReviewMode::Pr {
                    return Ok(read_base_rule(
                        git,
                        Path::new(&input.cwd),
                        &input.base_sha,
                        path,
                        &mut diagnostics,
                    ));
                }
                Ok(
                    match read_base_file(git, Path::new(&input.cwd), &input.base_sha, path) {
                        Ok(text) => Some(text),
                        Err(error) => {
                            if !missing_base_file(&error) {
                                add_diagnostic(
                                    &mut diagnostics,
                                    &format!("git show {path} failed open: {error}"),
                                );
                            }
                            None
                        }
                    },
                )
            })
            .expect("pinned config reader fails open");
        let Some(cfg) = cfg else { continue };
        let filters = filter_cache.entry(cfg.path.clone()).or_insert_with(|| {
            for note in shadowed(&cfg) {
                add_diagnostic(&mut diagnostics, &note);
            }
            parse_path_filters(&cfg.path, &cfg.text, &mut diagnostics)
        });
        let Some((source, includes, excludes)) = filters else {
            continue;
        };
        let relative = file
            .strip_prefix(&cfg.dir)
            .and_then(|suffix| suffix.strip_prefix('/'))
            .unwrap_or(file);
        if excludes.iter().any(|m| m.matches(relative))
            || (!includes.is_empty() && !includes.iter().any(|m| m.matches(relative)))
        {
            excluded.insert(file.clone(), source.clone());
        }
    }
    let mut input = input.clone();
    input.changed_files = files
        .into_iter()
        .filter(|file| !excluded.contains_key(file))
        .collect();
    input
        .hunks
        .retain(|hunk| !excluded.contains_key(&normalize_path(&hunk.file)));
    let mut excluded: Vec<_> = excluded
        .into_iter()
        .map(|(file, source)| PathExclusion { file, source })
        .collect();
    // The reference sorts exclusion reporting case-insensitively, with lowercase first on ties.
    excluded.sort_by(|a, b| {
        a.file
            .to_lowercase()
            .cmp(&b.file.to_lowercase())
            .then_with(|| b.file.cmp(&a.file))
    });
    let mut full_hunks = options
        .full_hunks
        .iter()
        .map(|file| normalize_path(file))
        .collect::<Vec<_>>();
    js_sort(&mut full_hunks);
    SelectionResult {
        input,
        excluded,
        classifications,
        full_hunks,
        diagnostics,
        original_file_count,
    }
}

type PathFilters = (String, Vec<PathGlob>, Vec<PathGlob>);

fn parse_path_filters(
    path: &str,
    text: &str,
    diagnostics: &mut Vec<String>,
) -> Option<PathFilters> {
    let parsed = match parse_yaml(text) {
        Ok(parsed) => parsed,
        Err(error) => {
            add_diagnostic(
                diagnostics,
                &format!("{path}: invalid YAML; path_filters ignored: {error}"),
            );
            return None;
        }
    };
    let raw = parsed["reviews"].get("path_filters")?;
    let Some(patterns) = raw
        .as_array()
        .filter(|items| items.iter().all(|item| item.is_string()))
    else {
        add_diagnostic(
            diagnostics,
            &format!("{path}: reviews.path_filters must be string[]; ignored"),
        );
        return None;
    };
    let source = format!("{path} reviews.path_filters");
    let includes = patterns
        .iter()
        .filter_map(|item| item.as_str())
        .filter(|p| !p.starts_with('!'))
        .filter_map(|p| matcher(p, &source, diagnostics))
        .collect();
    let excludes = patterns
        .iter()
        .filter_map(|item| item.as_str())
        .filter_map(|p| p.strip_prefix('!'))
        .filter_map(|p| matcher(p, &source, diagnostics))
        .collect();
    Some((source, includes, excludes))
}

fn matcher(pattern: &str, source: &str, diagnostics: &mut Vec<String>) -> Option<PathGlob> {
    let normalized = normalize_path(pattern);
    if normalized.is_empty() || pattern.contains("..") {
        add_diagnostic(
            diagnostics,
            &format!("{source}: ignored unsafe pattern {pattern}"),
        );
        return None;
    }
    match PathGlob::new(&normalized) {
        Ok(glob) => Some(glob),
        Err(error) => {
            add_diagnostic(
                diagnostics,
                &format!("{source}: ignored malformed pattern {pattern}: {error}"),
            );
            None
        }
    }
}

fn add_diagnostic(diagnostics: &mut Vec<String>, value: &str) {
    if diagnostics.len() < 10 {
        let value = collapse_diagnostic(value);
        if !diagnostics.contains(&value) {
            diagnostics.push(value);
        }
    }
}

fn normalize_path(path: &str) -> String {
    path.replace('\\', "/")
        .split('/')
        .filter(|part| !matches!(*part, "" | "." | ".."))
        .collect::<Vec<_>>()
        .join("/")
}

static GENERATED_MATCHERS: LazyLock<Vec<PathGlob>> = LazyLock::new(|| {
    GENERATED
        .iter()
        .map(|pattern| PathGlob::new(pattern).unwrap())
        .collect()
});
static MOCKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^mockups?(?:[._-]|$)").unwrap());
static TEST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|[._-])(test|spec)\.[^.]+$").unwrap());
static CONFIG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|/).?(github|gitlab-ci|circleci|dependabot)\.ya?ml$").unwrap());

pub fn is_generated_artifact(path: &str) -> bool {
    let path = normalize_path(path);
    GENERATED_MATCHERS.iter().any(|glob| glob.matches(&path))
}

pub fn classify_file(path: &str) -> FileClassification {
    use FileClassification::*;
    let file = normalize_path(path);
    let name = basename(&file);
    if LOCKFILES.contains(&name) || name.ends_with(".lock") || is_generated_artifact(&file) {
        return Config;
    }
    if MANIFESTS.contains(&name) {
        return Source;
    }
    if (name.ends_with(".html") || name.ends_with(".htm"))
        && file.split('/').any(|part| MOCKUP.is_match(part))
    {
        return Docs;
    }
    if file
        .split('/')
        .any(|part| matches!(part, "test" | "tests" | "spec" | "__tests__"))
        || TEST.is_match(name)
    {
        return Test;
    }
    if file.starts_with("docs/")
        || name.ends_with(".md")
        || name.ends_with(".mdx")
        || file
            .strip_prefix("themes/")
            .is_some_and(|p| !p.contains('/') && p.ends_with(".json"))
    {
        return Docs;
    }
    if file.starts_with(".github/workflows/") || CONFIG.is_match(&file) {
        return Config;
    }
    Source
}

fn basename(file: &str) -> &str {
    file.rsplit('/').next().unwrap_or_default()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum TrivialReason {
    WhitespaceOnly,
    DependencyVersionOnly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrivialMode {
    Changes,
    Staged,
    Scan,
    RevisionPair,
}

pub struct TrivialChangeSource<'a> {
    pub mode: TrivialMode,
    pub base_sha: Option<&'a str>,
    pub head_sha: Option<&'a str>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrivialChange {
    pub reason: Option<TrivialReason>,
    pub diagnostics: Vec<String>,
}

pub fn detect_trivial_change(
    git: &Git,
    input: &ReviewInput,
    source: Option<TrivialChangeSource<'_>>,
) -> TrivialChange {
    let source = source.unwrap_or(TrivialChangeSource {
        mode: match input.mode {
            ReviewMode::Staged => TrivialMode::Staged,
            ReviewMode::Scan => TrivialMode::Scan,
            _ => TrivialMode::RevisionPair,
        },
        base_sha: None,
        head_sha: None,
    });
    let mut result = TrivialChange {
        reason: None,
        diagnostics: Vec::new(),
    };
    let args: &[&str] = match source.mode {
        TrivialMode::Scan => return result,
        TrivialMode::Changes => &["diff", "HEAD", "-w", "--quiet"],
        TrivialMode::Staged => &["diff", "-w", "--quiet", "--cached"],
        TrivialMode::RevisionPair => &[
            "diff",
            "-w",
            "--quiet",
            source.base_sha.unwrap_or(&input.base_sha),
            source.head_sha.unwrap_or(&input.head_sha),
        ],
    };
    let probe = if source.mode == TrivialMode::RevisionPair
        && args[3..].iter().any(|rev| rev.starts_with('-'))
    {
        Err(GitError::InvalidObjectId)
    } else {
        git.bytes(Path::new(&input.cwd), args, git_options(4096))
    };
    match probe {
        Ok(Some(_)) => {
            result.reason = Some(TrivialReason::WhitespaceOnly);
            return result;
        }
        Err(GitError::Exit { code: 1, .. }) => {}
        _ => result
            .diagnostics
            .push("Selection diagnostic: git diff -w failed".into()),
    }
    if dependency_version_only(input) {
        result.reason = Some(TrivialReason::DependencyVersionOnly);
    }
    result
}

fn dependency_version_only(input: &ReviewInput) -> bool {
    static VERSION_LINE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r#"^(?:"[^"]+"|[A-Za-z0-9_.-]+)\s*[:=]\s*["^~><=]*[0-9]"#,
            r"|^(?:version|dependencies|devDependencies|peerDependencies)(?-u:\b)"
        ))
        .unwrap()
    });
    let is_manifest = |path: &str| MANIFESTS.contains(&basename(&normalize_path(path)));
    let mut has_lockfile = false;
    let mut has_manifest = false;
    for path in &input.changed_files {
        match basename(&normalize_path(path)) {
            name if LOCKFILES.contains(&name) => has_lockfile = true,
            name if MANIFESTS.contains(&name) => has_manifest = true,
            _ => return false,
        }
    }
    if !has_lockfile || !has_manifest {
        return false;
    }
    let mut hunks = input
        .hunks
        .iter()
        .filter(|hunk| is_manifest(&hunk.file))
        .peekable();
    hunks.peek().is_some()
        && hunks.all(|hunk| {
            let mut lines = hunk
                .text
                .lines()
                .filter_map(|line| {
                    let line = line.strip_prefix(['+', '-'])?;
                    (!line.starts_with(['+', '-'])).then(|| line.trim_matches(js_whitespace))
                })
                .peekable();
            lines.peek().is_some() && lines.all(|line| VERSION_LINE.is_match(line))
        })
}
