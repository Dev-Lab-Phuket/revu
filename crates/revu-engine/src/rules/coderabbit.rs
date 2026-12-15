//! Review-checkout YAML instructions and pinned-base convention rules.

use super::config::{
    CONFIG_BYTES, ConfigCache, PathGlob, js_sort, parse_yaml, read_base_file, read_checkout_config,
    shadowed,
};
use crate::input::git::Git;
use regex::Regex;
use revu_core::control::{js_whitespace, utf16_prefix};
use revu_core::path::is_repo_relative_path;
pub use revu_core::rules::coderabbit::rule_id;
use revu_core::types::{MatchedRule, RuleDoc};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;
use thiserror::Error;

pub const DEFAULT_DOC_TOKEN_BUDGET: usize = 4_000;

#[derive(Default)]
pub struct MatchRulesOptions<'a> {
    pub base_sha: Option<&'a str>,
    pub agents_md_rules: Option<bool>,
}

#[derive(Debug, Default, PartialEq)]
pub struct MatchedRules {
    pub rules: BTreeMap<String, Vec<MatchedRule>>,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Error)]
pub enum RuleError {
    #[error(transparent)]
    Read(#[from] io::Error),
    #[error("{0}")]
    Invalid(String),
}

struct RuleEntry {
    path: String,
    instructions: String,
    matcher: PathGlob,
}

pub fn match_rules(
    git: &Git,
    reviewed_root: &Path,
    files: &[String],
    doc_token_budget: usize,
    options: MatchRulesOptions<'_>,
) -> Result<BTreeMap<String, Vec<MatchedRule>>, RuleError> {
    Ok(match_rules_with_diagnostics(git, reviewed_root, files, doc_token_budget, options)?.rules)
}

pub fn match_rules_with_diagnostics(
    git: &Git,
    reviewed_root: &Path,
    files: &[String],
    doc_token_budget: usize,
    options: MatchRulesOptions<'_>,
) -> Result<MatchedRules, RuleError> {
    let root = reviewed_root.canonicalize()?;
    let mut config = ConfigCache::default();
    let mut docs = HashMap::new();
    let mut conventions = HashMap::new();
    let mut files: Vec<_> = files.iter().map(|file| file.replace('\\', "/")).collect();
    js_sort(&mut files);
    files.dedup();
    let mut result = MatchedRules::default();
    let budget = doc_token_budget.saturating_mul(4);
    for file in files {
        if !is_repo_relative_path(&file) || file.contains('\0') {
            continue;
        }
        let mut matched = Vec::new();
        if let Some(cfg) = config.resolve(&file, |path| read_checkout_config(&root, path))? {
            for note in shadowed(&cfg) {
                if !result.diagnostics.contains(&note) {
                    result.diagnostics.push(note);
                }
            }
            let config_path = root.join(&cfg.path);
            let relative = relative_path(&file, &cfg.dir);
            for entry in parse_entries(&config_path, &cfg.text)? {
                if entry.matcher.matches(&relative) {
                    matched.push(MatchedRule {
                        rule_id: rule_id(cfg.source, &entry.path, &entry.instructions),
                        path: entry.path,
                        source: config_path.to_string_lossy().into_owned(),
                        docs: docs_for(
                            &root,
                            &root.join(&cfg.dir),
                            &entry.instructions,
                            budget,
                            &mut docs,
                        ),
                        instructions: entry.instructions,
                    });
                }
            }
        }
        if options.agents_md_rules != Some(false)
            && let Some(base) = options.base_sha
        {
            append_conventions(
                git,
                &root,
                &file,
                base,
                budget,
                &mut conventions,
                &mut matched,
            );
        }
        result.rules.insert(file, matched);
    }
    Ok(result)
}

fn relative_path(file: &str, directory: &str) -> String {
    let file = normalized_relative(file);
    let directory = normalized_relative(directory);
    file.strip_prefix(&directory)
        .unwrap_or(&file)
        .to_string_lossy()
        .replace('\\', "/")
}

fn normalized_relative(path: &str) -> PathBuf {
    Path::new(path)
        .components()
        .filter_map(|c| match c {
            Component::Normal(p) => Some(p),
            _ => None,
        })
        .collect()
}

fn parse_entries(path: &Path, text: &str) -> Result<Vec<RuleEntry>, RuleError> {
    let invalid = |detail: String| RuleError::Invalid(format!("{}: {detail}", path.display()));
    let parsed = parse_yaml(text).map_err(|err| invalid(format!("invalid YAML: {err}")))?;
    let Some(raw) = parsed["reviews"].get("path_instructions") else {
        return Ok(Vec::new());
    };
    raw.as_array()
        .ok_or_else(|| invalid("reviews.path_instructions must be an array".into()))?
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let (pattern, instructions) = item["path"]
                .as_str()
                .zip(item["instructions"].as_str())
                .ok_or_else(|| {
                    invalid(format!(
                        "reviews.path_instructions[{index}] needs path and instructions strings"
                    ))
                })?;
            let pattern = pattern.replace('\\', "/");
            let matcher = PathGlob::new(&pattern)
                .map_err(|error| invalid(format!("reviews.path_instructions[{index}]: {error}")))?;
            Ok(RuleEntry {
                path: pattern,
                instructions: instructions.to_owned(),
                matcher,
            })
        })
        .collect()
}

pub fn coderabbit_nitpicks(reviewed_root: &Path) -> Option<bool> {
    let root = reviewed_root.canonicalize().ok()?;
    let cfg =
        super::config::resolve_repo_config(".revu.yaml", |path| read_checkout_config(&root, path))
            .ok()??;
    // Both YAML families may set reviews.profile; no shadowed file may do so.
    match parse_yaml(&cfg.text).ok()?["reviews"]["profile"].as_str()? {
        "chill" => Some(false),
        "assertive" => Some(true),
        _ => None,
    }
}

pub fn effective_nitpicks(explicit: Option<bool>, reviewed_root: &Path, default: bool) -> bool {
    explicit
        .or_else(|| coderabbit_nitpicks(reviewed_root))
        .unwrap_or(default)
}

static DOC: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|[\s(])([A-Za-z0-9_./-]+\.md)\b").unwrap());

fn docs_for(
    root: &Path,
    base: &Path,
    instructions: &str,
    budget: usize,
    cache: &mut HashMap<PathBuf, Option<RuleDoc>>,
) -> Vec<RuleDoc> {
    let Ok(base) = base.canonicalize() else {
        return Vec::new();
    };
    let mut seen = HashSet::new();
    DOC.captures_iter(instructions)
        .filter_map(|capture| {
            let raw = capture.get(1)?.as_str();
            if !seen.insert(raw) {
                return None;
            }
            let absolute = safe_doc(root, &base, raw)?;
            cache
                .entry(absolute.clone())
                .or_insert_with(|| read_doc(root, &absolute, budget))
                .clone()
        })
        .collect()
}

fn safe_doc(root: &Path, base: &Path, raw: &str) -> Option<PathBuf> {
    if Path::new(raw).is_absolute() || !base.starts_with(root) {
        return None;
    }
    let mut candidate = base.to_path_buf();
    for c in Path::new(raw).components() {
        match c {
            Component::ParentDir => {
                candidate.pop();
            }
            Component::Normal(p) => candidate.push(p),
            Component::CurDir => {}
            _ => return None,
        }
    }
    if !candidate.starts_with(base) || !fs::symlink_metadata(&candidate).ok()?.is_file() {
        return None;
    }
    let candidate = candidate.canonicalize().ok()?;
    (candidate != base && candidate.starts_with(base)).then_some(candidate)
}

fn read_doc(root: &Path, path: &Path, budget: usize) -> Option<RuleDoc> {
    let reader = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = reader.metadata().ok()?;
    if !meta.is_file() || meta.len() > CONFIG_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    reader
        .take(CONFIG_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > CONFIG_BYTES {
        return None;
    }
    Some(RuleDoc {
        path: path
            .strip_prefix(root)
            .ok()?
            .to_string_lossy()
            .replace('\\', "/"),
        text: utf16_prefix(&String::from_utf8_lossy(&bytes), budget),
    })
}

fn append_conventions(
    git: &Git,
    root: &Path,
    file: &str,
    base: &str,
    budget: usize,
    cache: &mut HashMap<String, Option<MatchedRule>>,
    rules: &mut Vec<MatchedRule>,
) {
    let mut directory = String::new();
    let parent = Path::new(file)
        .parent()
        .and_then(Path::to_str)
        .unwrap_or_default();
    for segment in
        std::iter::once("").chain(parent.split('/').filter(|p| !p.is_empty() && *p != "."))
    {
        if !segment.is_empty() {
            if !directory.is_empty() {
                directory.push('/');
            }
            directory.push_str(segment);
        }
        for filename in ["AGENTS.md", "CLAUDE.md"] {
            let relative = if directory.is_empty() {
                filename.to_owned()
            } else {
                format!("{directory}/{filename}")
            };
            let rule = cache.entry(relative.clone()).or_insert_with(|| {
                let text = read_base_file(git, root, base, &relative).ok()?;
                let instructions = utf16_prefix(
                    &strip_tool_blocks(text.strip_prefix('\u{feff}').unwrap_or(&text)),
                    budget,
                );
                if instructions.trim_matches(js_whitespace).is_empty() {
                    return None;
                }
                Some(MatchedRule {
                    rule_id: format!("agents:{relative}"),
                    path: if directory.is_empty() {
                        "**".into()
                    } else {
                        format!("{directory}/**")
                    },
                    source: format!("{}/{relative}@{base}", root.display()),
                    instructions,
                    docs: Vec::new(),
                })
            });
            if let Some(rule) = rule
                && !rules.iter().any(|old| old.rule_id == rule.rule_id)
            {
                rules.push(rule.clone());
            }
        }
    }
}

static TOOL_START: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<!--\s*([A-Za-z0-9_.-]+):start\s*-->").unwrap());
static TOOL_END: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"<!--\s*([A-Za-z0-9_.-]+):end\s*-->").unwrap());

fn strip_tool_blocks(text: &str) -> String {
    let mut remaining = text;
    let mut out = String::new();
    while let Some(start) = TOOL_START.captures(remaining) {
        let marker = start.get(0).unwrap();
        out.push_str(&remaining[..marker.start()]);
        remaining = &remaining[marker.end()..];
        if let Some(end) = TOOL_END
            .captures_iter(remaining)
            .find(|end| end[1] == start[1])
        {
            remaining = &remaining[end.get(0).unwrap().end()..];
        } else {
            out.push_str(marker.as_str());
        }
    }
    out.push_str(remaining);
    out.trim_matches(js_whitespace).to_owned()
}
