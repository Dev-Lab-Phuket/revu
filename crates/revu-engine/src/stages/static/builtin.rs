//! Bounded checks of handwritten configuration and added secret material.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{ErrorKind, Read},
    path::Path,
    sync::LazyLock,
};

use regex::Regex;
use revu_core::{
    control::locale_cmp,
    path::is_repo_relative_path,
    types::{
        Finding, FindingKind, FindingSource, ReviewInput, Severity, StaticResult, StaticStatus,
        Verdict,
    },
};
use serde::Deserialize;

use super::builtin_result;
use crate::{input::selection::is_generated_artifact, tools::path::open_absolute_nofollow};

pub(super) const FILE_LIMIT: usize = 2 * 1024 * 1024;
pub(super) const TOTAL_LIMIT: usize = 16 * 1024 * 1024;
const SECRET_LIMIT: usize = 8 * 1024 * 1024;
const SECRET_ROW_LIMIT: usize = 128 * 1024;
const FILES_LIMIT: usize = 200;
pub(super) const FINDING_LIMIT: usize = 500;
const CONFIG: &str = "config-syntax";
const SECRETS: &str = "secrets";

pub fn run_builtin_static_checks(
    input: &ReviewInput,
    syntax: bool,
    secrets: bool,
) -> [StaticResult; 2] {
    [config_syntax(input, syntax), scan_secrets(input, secrets)]
}

pub(super) fn deleted(input: &ReviewInput, path: &str) -> bool {
    input.source_snapshot.as_ref().is_some_and(|snapshot| {
        snapshot
            .entries
            .iter()
            .any(|entry| entry.path == path && entry.deleted)
    })
}

pub(super) fn relative_path(path: &str) -> bool {
    is_repo_relative_path(path) && !path.contains('\0')
}

/// Read through a no-follow descriptor chain after resolving the parent inside
/// the reviewed root. Never read an unvalidated path or block on a special file.
pub(super) fn safe_read(
    root: &Path,
    path: &str,
    cap: usize,
) -> Result<Option<(String, usize)>, &'static str> {
    if !relative_path(path) {
        return Err("path escapes snapshot");
    }
    let root = root.canonicalize().map_err(|_| "snapshot unavailable")?;
    let target = root.join(path);
    let parent = match target
        .parent()
        .ok_or("path escapes snapshot")?
        .canonicalize()
    {
        Ok(parent) => parent,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("unreadable file"),
    };
    if !parent.starts_with(&root) {
        return Err("path escapes snapshot");
    }
    let leaf = target.file_name().ok_or("path escapes snapshot")?;
    let file = match open_absolute_nofollow(&parent.join(leaf)) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("unreadable file"),
    };
    let stat = file.metadata().map_err(|_| "unreadable file")?;
    if !stat.is_file() {
        return Err("nonregular file");
    }
    if stat.len() > cap as u64 {
        return Err("read limit exceeded");
    }
    let mut data = Vec::new();
    file.take(cap as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|_| "unreadable file")?;
    let len = data.len();
    if len > cap {
        return Err("read limit exceeded");
    }
    let mut text = String::from_utf8(data).map_err(|_| "invalid utf-8")?;
    if text.starts_with('\u{feff}') {
        text.drain(..'\u{feff}'.len_utf8());
    }
    Ok(Some((text, len)))
}

pub(super) fn peer_exists(root: &Path, path: &str) -> Result<bool, ()> {
    if !relative_path(path) {
        return Err(());
    }
    let target = root.join(path);
    match fs::symlink_metadata(&target) {
        Ok(stat) if stat.is_file() && target.canonicalize().is_ok_and(|p| p.starts_with(root)) => {
            Ok(true)
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        _ => Err(()),
    }
}

fn counts(values: &BTreeMap<&str, usize>, order: &[&str]) -> String {
    order
        .iter()
        .map(|&reason| format!("{reason}={}", values[reason]))
        .collect::<Vec<_>>()
        .join(", ")
}

fn increment<'a>(values: &mut BTreeMap<&'a str, usize>, order: &mut Vec<&'a str>, key: &'a str) {
    let count = values.entry(key).or_insert_with(|| {
        order.push(key);
        0
    });
    *count += 1;
}

fn config_syntax(input: &ReviewInput, enabled: bool) -> StaticResult {
    if !enabled {
        return skipped(CONFIG, "disabled");
    }
    let mut paths: Vec<_> = input.changed_files.iter().map(String::as_str).collect();
    paths.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    paths.dedup();
    let (mut exclusions, mut exclusion_order) = (BTreeMap::new(), Vec::new());
    let mut eligible = Vec::new();
    for path in paths {
        let name = path.rsplit('/').next().unwrap_or(path);
        let (base, suffix) = name
            .rsplit_once('.')
            .filter(|(base, _)| !base.is_empty())
            .unwrap_or((name, ""));
        let suffix = suffix.to_ascii_lowercase();
        let base = base.to_ascii_lowercase();
        let exclusion = if relative_path(path) && is_generated_artifact(path) {
            Some("generated")
        } else if suffix == "jsonc" {
            Some("jsonc")
        } else if suffix != "json" {
            None
        } else if base.starts_with("tsconfig") || base.starts_with("jsconfig") {
            Some("tsconfig/jsconfig json")
        } else if matches!(name, "biome.json" | "deno.json") {
            Some("tool json")
        } else if path.rsplit(['/', '\\']).nth(1) == Some(".vscode") {
            Some("vscode json")
        } else {
            None
        };
        if let Some(reason) = exclusion {
            increment(&mut exclusions, &mut exclusion_order, reason);
            continue;
        }
        let format = match suffix.as_str() {
            "json" => "json",
            "toml" => "toml",
            "yaml" | "yml" => "yaml",
            _ => continue,
        };
        if !deleted(input, path) {
            eligible.push((path, format));
        }
    }
    let excluded = if exclusions.is_empty() {
        String::new()
    } else {
        format!(
            "; coverage exclusions: {}",
            counts(&exclusions, &exclusion_order)
        )
    };
    if eligible.is_empty() {
        return skipped(CONFIG, &format!("no supported changed files{excluded}"));
    }
    let (mut failures, mut failure_order) = (BTreeMap::new(), Vec::new());
    let mut total = 0;
    let mut findings = Vec::new();
    for (index, (file, format)) in eligible.into_iter().enumerate() {
        if index == FILES_LIMIT || total == TOTAL_LIMIT {
            if !failures.contains_key("read limit exceeded") {
                failure_order.push("read limit exceeded");
            }
            failures.insert("read limit exceeded", 1);
            break;
        }
        match safe_read(
            Path::new(&input.cwd),
            file,
            FILE_LIMIT.min(TOTAL_LIMIT - total),
        ) {
            Ok(Some((text, len))) => {
                total += len;
                if let Some(line) = syntax_line(&text, format) {
                    findings.push(finding(
                        file,
                        line,
                        format!("static:config-syntax:{format}"),
                        (
                            "Configuration syntax is invalid",
                            "Configuration syntax could not be parsed.",
                        ),
                        FindingKind::Lint,
                        Severity::High,
                        1.0,
                    ));
                }
            }
            Ok(None) => {}
            Err(reason) => increment(&mut failures, &mut failure_order, reason),
        }
    }
    if failures.is_empty() {
        builtin_result(
            CONFIG,
            StaticStatus::Ok,
            (!excluded.is_empty()).then_some(&excluded),
            findings,
        )
    } else {
        builtin_result(
            CONFIG,
            StaticStatus::Failed,
            Some(&format!(
                "incomplete config coverage: {}{excluded}",
                counts(&failures, &failure_order)
            )),
            findings,
        )
    }
}

fn syntax_line(text: &str, format: &str) -> Option<u64> {
    let final_line = text.split_terminator('\n').count().max(1);
    let line = match format {
        "json" => serde_json::from_str::<serde_json::Value>(text)
            .err()
            .map(|e| e.line()),
        "toml" => text.parse::<toml::Table>().err().map(|e| {
            // The oracle reports the next line when an unfinished array reaches a newline at EOF.
            if text.ends_with('\n')
                && e.message().contains("array")
                && e.span()
                    .is_some_and(|span| span.end >= text.trim_end().len())
            {
                return final_line + 1;
            }
            e.span().map_or(1, |span| {
                text.as_bytes()[..span.start.min(text.len())]
                    .iter()
                    .filter(|b| **b == b'\n')
                    .count()
                    + 1
            })
        }),
        _ => serde_yaml_ng::Deserializer::from_str(text)
            .find_map(|doc| serde_yaml_ng::Value::deserialize(doc).err())
            .map(|e| e.location().map_or(1, |loc| loc.line())),
    }?;
    Some(if format == "toml" {
        line.max(1)
    } else {
        line.clamp(1, final_line)
    } as u64)
}

#[derive(Clone, Copy)]
struct HunkLine<'a> {
    n: u64,
    text: &'a str,
    added: bool,
}

fn scan_secrets(input: &ReviewInput, enabled: bool) -> StaticResult {
    if !enabled {
        return skipped(SECRETS, "disabled");
    }
    // Account for raw input before indexing anything, including duplicate/context
    // rows. Short or empty lines still consume index space, so cap rows separately.
    let (mut bytes_left, mut rows_left) = (SECRET_LIMIT, SECRET_ROW_LIMIT);
    for hunk in &input.hunks {
        let Some(bytes) = bytes_left.checked_sub(hunk.text.len()) else {
            return builtin_result(
                SECRETS,
                StaticStatus::Failed,
                Some("scan limit exceeded"),
                vec![],
            );
        };
        bytes_left = bytes;
        let rows = hunk.text.split('\n').take(rows_left + 1).count();
        let Some(remaining) = rows_left.checked_sub(rows.max(hunk.added_lines.len())) else {
            return builtin_result(
                SECRETS,
                StaticStatus::Failed,
                Some("scan limit exceeded"),
                vec![],
            );
        };
        rows_left = remaining;
    }

    let mut files: BTreeMap<&str, BTreeMap<u64, HunkLine<'_>>> = BTreeMap::new();
    for hunk in &input.hunks {
        let added: BTreeSet<_> = hunk.added_lines.iter().copied().collect();
        let mut line = hunk.new_start;
        let mut parsed = Vec::new();
        for raw in hunk.text.split('\n') {
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            if raw.starts_with("@@") || raw.starts_with(['-', '\\']) {
                continue;
            }
            let text = raw.strip_prefix(['+', ' ']).unwrap_or(raw);
            parsed.push(HunkLine {
                n: line,
                text,
                added: raw.starts_with('+') && added.contains(&line),
            });
            line = line.saturating_add(1);
        }
        if parsed.iter().any(|row| row.added) {
            let file = files.entry(&hunk.file).or_default();
            for row in parsed {
                file.entry(row.n)
                    .and_modify(|old| old.added |= row.added)
                    .or_insert(row);
            }
        }
    }
    if files.is_empty() {
        return skipped(SECRETS, "no added text");
    }
    let mut files: Vec<_> = files.into_iter().collect();
    files.sort_by(|(a, _), (b, _)| locale_cmp(a, b));
    let (mut findings, mut emitted) = (Vec::new(), BTreeSet::new());
    for (file, lines) in files {
        let lines: Vec<_> = lines.into_values().collect();
        for range in lines.chunk_by(|left, right| left.n.checked_add(1) == Some(right.n)) {
            let mut add = |family, line| {
                if emitted.contains(&(file, line, family)) {
                    return true;
                }
                if findings.len() >= FINDING_LIMIT {
                    return false;
                }
                emitted.insert((file, line, family));
                findings.push(finding(
                    file,
                    line,
                    format!("static:secrets:{family}"),
                    (
                        "Potential secret added",
                        "Potential secret detected in added text.",
                    ),
                    FindingKind::Security,
                    Severity::High,
                    0.95,
                ));
                true
            };
            for row in range.iter().filter(|row| row.added) {
                for family in token_hits(row.text) {
                    if !add(family, row.n) {
                        return builtin_result(
                            SECRETS,
                            StaticStatus::Failed,
                            Some("finding limit exceeded"),
                            findings,
                        );
                    }
                }
            }
            for line in pem_hits(range) {
                if !add("pem", line) {
                    return builtin_result(
                        SECRETS,
                        StaticStatus::Failed,
                        Some("finding limit exceeded"),
                        findings,
                    );
                }
            }
        }
    }
    builtin_result(SECRETS, StaticStatus::Ok, None, findings)
}

static TOKEN_PATTERNS: LazyLock<Vec<(&str, Regex)>> = LazyLock::new(|| {
    [
        ("github", r"(?:ghp|gho|ghu|ghs|ghr)_([A-Za-z0-9]{36})"),
        (
            "github-pat",
            r"github_pat_([A-Za-z0-9]{22})_([A-Za-z0-9]{59})",
        ),
        ("stripe-secret", r"sk_live_([A-Za-z0-9]{24,256})"),
        ("stripe-restricted", r"rk_live_([A-Za-z0-9]{24,256})"),
    ]
    .into_iter()
    .map(|(family, re)| (family, Regex::new(re).expect("secret regex")))
    .collect()
});

fn token_hits(text: &str) -> impl Iterator<Item = &'static str> + '_ {
    let word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
    TOKEN_PATTERNS.iter().flat_map(move |(family, pattern)| {
        pattern.captures_iter(text).filter_map(move |captures| {
            let m = captures.get(0)?;
            let bytes = text.as_bytes();
            if m.start()
                .checked_sub(1)
                .and_then(|i| bytes.get(i))
                .is_some_and(word)
                || bytes.get(m.end()).is_some_and(word)
            {
                return None;
            }
            let count = captures
                .iter()
                .skip(1)
                .flatten()
                .flat_map(|m| m.as_str().bytes())
                .collect::<BTreeSet<_>>()
                .len();
            (count >= 8).then_some(*family)
        })
    })
}

static PEM_MARKER: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
    fancy_regex::Regex::new(
        r"(?s)-----BEGIN (PRIVATE KEY|RSA PRIVATE KEY|EC PRIVATE KEY)-----.*?-----END \1-----",
    )
    .expect("PEM regex")
});

fn pem_hits(lines: &[HunkLine<'_>]) -> Vec<u64> {
    if !lines.iter().any(|row| row.text.contains("-----BEGIN ")) {
        return vec![];
    }
    let mut text = String::new();
    let mut offsets = Vec::new();
    for (i, row) in lines.iter().enumerate() {
        if i > 0 {
            text.push('\n');
        }
        offsets.push(text.len());
        text.push_str(row.text);
    }
    PEM_MARKER
        .find_iter(&text)
        .filter_map(Result::ok)
        .filter_map(|m| {
            if m.as_str().len() > 16 * 1024 {
                return None;
            }
            let first = offsets.partition_point(|&pos| pos <= m.start()) - 1;
            let last = offsets.partition_point(|&pos| pos < m.end());
            let line = lines[first..last].iter().find(|r| r.added)?.n;
            (line > 0 && valid_private_key(m.as_str())).then_some(line)
        })
        .collect()
}

fn valid_private_key(pem: &str) -> bool {
    use jsonwebtoken::{Algorithm, EncodingKey, Header};
    let bytes = pem.as_bytes();
    [
        (EncodingKey::from_rsa_pem(bytes), Algorithm::RS256),
        (EncodingKey::from_ec_pem(bytes), Algorithm::ES256),
        (EncodingKey::from_ed_pem(bytes), Algorithm::EdDSA),
    ]
    .into_iter()
    .any(|(key, alg)| {
        key.is_ok_and(|key| {
            jsonwebtoken::encode(&Header::new(alg), &serde_json::json!({}), &key).is_ok()
        })
    })
}

pub(super) fn finding(
    file: &str,
    line: u64,
    rule_id: String,
    (title, body): (&str, &str),
    kind: FindingKind,
    severity: Severity,
    confidence: f64,
) -> Finding {
    Finding {
        id: uuid::Uuid::new_v4().to_string(),
        source: FindingSource::Static,
        kind,
        severity,
        file: file.into(),
        line,
        end_line: None,
        rule_id: Some(rule_id),
        title: title.into(),
        body: body.into(),
        suggestion: None,
        suggestion_base: None,
        confidence,
        fingerprint: None,
        custom_agent_name: None,
        verdict: Verdict::NA,
        seen_in: None,
        verifier_reason: None,
    }
}

fn skipped(tool: &str, detail: &str) -> StaticResult {
    builtin_result(tool, StaticStatus::Skipped, Some(detail), vec![])
}
