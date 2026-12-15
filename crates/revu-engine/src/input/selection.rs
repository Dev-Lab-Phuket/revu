//! File selection against the pinned base, and conservative trivial-change probes.

use super::git::{Git, GitError};
use super::reviewed_source::{BaseTreeReader, REVIEWED_SOURCE_BYTES};
use crate::rules::config::{
    ConfigCache, PathGlob, collapse_diagnostic, git_options, js_sort, missing_base_file,
    parse_yaml, read_base_file, shadowed,
};
use regex::Regex;
use revu_core::input::repo_contracts::BaseTreeReadOutcome;
use revu_core::input::{ReviewInput, ReviewMode};
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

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
        Err(GitError::Exit { code: 1, .. }) => {
            if source.mode == TrivialMode::RevisionPair
                && dependency_version_only(git, input, args[3], args[4])
            {
                result.reason = Some(TrivialReason::DependencyVersionOnly);
            }
        }
        _ => result
            .diagnostics
            .push("Selection diagnostic: git diff -w failed".into()),
    }
    result
}

// Prefer ordinary review for ranges or specifiers outside this conservative subset.
static DEPENDENCY_VERSION: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A[~^]?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\z").unwrap()
});

fn dependency_version_only(git: &Git, input: &ReviewInput, base: &str, head: &str) -> bool {
    let mut lockfile = false;
    let mut manifests = BTreeSet::new();
    for path in &input.changed_files {
        match basename(path) {
            name if LOCKFILES.contains(&name) => lockfile = true,
            "package.json" => {
                manifests.insert(path);
            }
            // No fast path without a format-aware comparison.
            _ => return false,
        }
    }
    if !lockfile || manifests.is_empty() {
        return false;
    }
    let cwd = Path::new(&input.cwd);
    let before = BaseTreeReader {
        git,
        cwd,
        tree: base,
    };
    let after = BaseTreeReader {
        git,
        cwd,
        tree: head,
    };
    manifests.into_iter().all(|path| {
        let Some(old) = read_package(&before, path) else {
            return false;
        };
        let Some(new) = read_package(&after, path) else {
            return false;
        };
        package_versions_only(old, new)
    })
}

fn read_package(reader: &BaseTreeReader<'_>, path: &str) -> Option<Value> {
    let BaseTreeReadOutcome::Blob { bytes, .. } = reader
        .read(path, REVIEWED_SOURCE_BYTES, Duration::from_secs(10), None)
        .ok()?
    else {
        return None;
    };
    serde_json::from_slice::<UniqueJson>(&bytes)
        .ok()
        .map(|json| json.0)
}

fn package_versions_only(mut old: Value, mut new: Value) -> bool {
    let (Some(old), Some(new)) = (old.as_object_mut(), new.as_object_mut()) else {
        return false;
    };
    let mut changed = false;
    for section in [
        "dependencies",
        "devDependencies",
        "peerDependencies",
        "optionalDependencies",
    ] {
        let (before, after) = match (old.remove(section), new.remove(section)) {
            (Some(before), Some(after)) => (before, after),
            (None, None) => continue,
            _ => return false,
        };
        if before == after {
            continue;
        }
        let (Some(before), Some(after)) = (before.as_object(), after.as_object()) else {
            return false;
        };
        if before.len() != after.len()
            || !before.iter().all(|(name, prior)| {
                after.get(name).is_some_and(|next| {
                    prior == next
                        || [prior, next].into_iter().all(|value| {
                            value
                                .as_str()
                                .is_some_and(|v| DEPENDENCY_VERSION.is_match(v))
                        })
                })
            })
        {
            return false;
        }
        changed = true;
    }
    changed && old == new
}

// Do not compare a lossy view of an ambiguous manifest: a duplicate key in an
// unrelated section must not disappear when the rest of the manifest is compared.
struct UniqueJson(Value);

impl<'de> Deserialize<'de> for UniqueJson {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct UniqueVisitor;

        impl<'de> Visitor<'de> for UniqueVisitor {
            type Value = UniqueJson;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a JSON value with unique object keys")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut object = serde_json::Map::new();
                while let Some((key, UniqueJson(value))) = map.next_entry::<String, UniqueJson>()? {
                    if object.insert(key, value).is_some() {
                        return Err(de::Error::custom("duplicate manifest key"));
                    }
                }
                Ok(UniqueJson(Value::Object(object)))
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                let mut array = Vec::new();
                while let Some(UniqueJson(value)) = seq.next_element()? {
                    array.push(value);
                }
                Ok(UniqueJson(Value::Array(array)))
            }

            fn visit_bool<E: de::Error>(self, value: bool) -> Result<Self::Value, E> {
                Ok(UniqueJson(value.into()))
            }

            fn visit_i64<E: de::Error>(self, value: i64) -> Result<Self::Value, E> {
                Ok(UniqueJson(value.into()))
            }

            fn visit_u64<E: de::Error>(self, value: u64) -> Result<Self::Value, E> {
                Ok(UniqueJson(value.into()))
            }

            fn visit_f64<E: de::Error>(self, value: f64) -> Result<Self::Value, E> {
                Ok(UniqueJson(value.into()))
            }

            fn visit_str<E: de::Error>(self, value: &str) -> Result<Self::Value, E> {
                Ok(UniqueJson(value.into()))
            }

            fn visit_unit<E: de::Error>(self) -> Result<Self::Value, E> {
                Ok(UniqueJson(Value::Null))
            }
        }

        deserializer.deserialize_any(UniqueVisitor)
    }
}
