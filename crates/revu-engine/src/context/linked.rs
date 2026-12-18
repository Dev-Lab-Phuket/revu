use super::{
    git::search_row,
    process::{Cancel, capture, check},
};
use crate::{
    diff::parse::safe_source_path,
    input::git::{Git, GitError, GitOptions},
};
use regex::Regex;
use revu_core::{
    child_env::{ChildEnv, sanitized_child_env},
    control::locale_cmp,
    types::ReviewInput,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsStr,
    io,
    path::Path,
    process::Command,
    sync::LazyLock,
    time::Duration,
};

pub const LINKED_MAX_REPOS: usize = 8;
pub const LINKED_MAX_SYMBOLS: usize = 25;
pub const LINKED_MAX_CONSUMERS_PER_REPO: usize = 20;
pub const LINKED_MAX_CONSUMERS: usize = 60;
pub const LINKED_MAX_DIAGNOSTICS: usize = 10;
pub const LINKED_MAX_MATCHES_PER_SYMBOL: usize = 5;
pub const LINKED_RENDER_MAX_BYTES: usize = 8000;
pub const LINKED_SEARCH_MAX_BYTES: usize = 256_000;
pub const LINKED_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LinkedStatus {
    Ok,
    Partial,
    Unavailable,
    Skipped,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedProvenance {
    pub repo: String,
    pub branch: String,
    pub commit: String,
    pub index: String,
    pub dirty: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedConsumer {
    pub repo: String,
    pub symbol: String,
    pub file: String,
    pub line: u64,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkedEvidence {
    pub status: LinkedStatus,
    pub exact: bool,
    pub symbols: Vec<String>,
    pub consumers: Vec<LinkedConsumer>,
    pub provenance: Vec<LinkedProvenance>,
    pub diagnostics: Vec<String>,
    pub truncated: bool,
}

impl LinkedEvidence {
    pub fn empty(status: LinkedStatus) -> Self {
        Self {
            status,
            exact: false,
            symbols: vec![],
            consumers: vec![],
            provenance: vec![],
            diagnostics: vec![],
            truncated: false,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct LinkedTargets {
    pub symbols: Vec<String>,
    pub diagnostics: Vec<String>,
    pub truncated: bool,
}

static EXPORT: LazyLock<[Regex; 4]> = LazyLock::new(|| {
    [
    r"^[ +\-]\s*export\s+(?:(?:declare|default)\s+)?(?:(?:async|abstract)\s+)?(?:function|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b",
    r"^[ +\-]\s*export\s+(?:type\s+)?\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\b",
    r"^[ +\-]\s*export\s+as\s+namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b",
    r"^[ +\-]\s*export\s+(?:declare\s+)?namespace\s+([A-Za-z_$][A-Za-z0-9_$]*)\b",
].map(|p| Regex::new(p).unwrap())
});
static LIST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[ +\-]\s*export\s+(?:type\s+)?\{([^}]+)\}").unwrap());
static SQL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^\s*(?:CREATE|ALTER|DROP)\s+(?:(?:MATERIALIZED\s+)?(?:TABLE|TYPE|VIEW))\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?([^\s]+)").unwrap()
});
static RAILS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:create_table|drop_table|rename_table|add_column|remove_column)\s*\(?\s*(?::([A-Za-z_][A-Za-z0-9_]*)|["']([A-Za-z_][A-Za-z0-9_]*)["'])"#).unwrap()
});
static GRAPHQL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*(?:extend\s+)?(?:type|input|interface|enum|union|scalar)\s+([A-Za-z_][A-Za-z0-9_]*)\b").unwrap()
});
static IDENTIFIER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]{0,63}$").unwrap());
static SCHEMA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]{3,}$").unwrap());
const STOP: &str = "data item items value values name names type types id ids key keys user users event events log logs test tests temp tmp main index config status state count total node edge meta info list table schema record records credential credentials password secret token";

pub fn collect_linked_targets(input: &ReviewInput) -> LinkedTargets {
    // Each category only needs its first 26 distinct names to decide selection and truncation.
    let mut api = BTreeSet::new();
    let mut schema = BTreeSet::new();
    let add = |set: &mut BTreeSet<String>, value: &str| {
        set.insert(value.to_owned());
        if set.len() > LINKED_MAX_SYMBOLS + 1 {
            set.pop_last();
        }
    };
    for hunk in &input.hunks {
        let path = hunk.file.to_ascii_lowercase();
        let sql = path.ends_with(".sql")
            || path
                .split('/')
                .any(|part| matches!(part, "migration" | "migrations" | "migrate"));
        let graphql = path.ends_with(".gql") || path.ends_with(".graphql");
        for row in hunk.text.lines() {
            if !row.starts_with([' ', '+', '-']) {
                continue;
            }
            for regex in &*EXPORT {
                if let Some(m) = regex.captures(row)
                    && IDENTIFIER.is_match(&m[1])
                {
                    add(&mut api, &m[1]);
                }
            }
            if let Some(m) = LIST.captures(row) {
                for part in m[1].split(',') {
                    let mut words = part.split_whitespace().peekable();
                    if words.peek().is_some_and(|w| w.eq_ignore_ascii_case("type")) {
                        words.next();
                    }
                    let first = words.next();
                    let name = if words.any(|word| word.eq_ignore_ascii_case("as")) {
                        words.next()
                    } else {
                        first
                    };
                    if let Some(name) = name
                        && IDENTIFIER.is_match(name)
                    {
                        add(&mut api, name);
                    }
                }
            }
            let mut add_schema = |value: &str| {
                if SCHEMA.is_match(value)
                    && !STOP
                        .split_ascii_whitespace()
                        .any(|word| value.eq_ignore_ascii_case(word))
                {
                    add(&mut schema, value);
                }
            };
            let body = &row[1..];
            if sql {
                if let Some(m) = SQL.captures(body) {
                    add_schema(
                        &m[1]
                            .rsplit('.')
                            .next()
                            .unwrap_or_default()
                            .replace(['"', '`', '[', ']'], ""),
                    );
                }
                if let Some(m) = RAILS.captures(body)
                    && let Some(m) = m.get(1).or_else(|| m.get(2))
                {
                    add_schema(m.as_str());
                }
            }
            if graphql && let Some(m) = GRAPHQL.captures(body) {
                add_schema(&m[1]);
            }
        }
    }
    let truncated = api.union(&schema).count() > LINKED_MAX_SYMBOLS;
    let mut chosen: BTreeSet<_> = api
        .iter()
        .take(13)
        .chain(schema.iter().take(12))
        .cloned()
        .collect();
    for value in api.into_iter().chain(schema) {
        if chosen.len() == LINKED_MAX_SYMBOLS {
            break;
        }
        chosen.insert(value);
    }
    LinkedTargets {
        symbols: chosen.into_iter().collect(),
        diagnostics: if truncated {
            vec![format!("symbol cap reached: {LINKED_MAX_SYMBOLS}")]
        } else {
            vec![]
        },
        truncated,
    }
}

pub struct LinkedOptions<'a> {
    pub git: &'a Git,
    pub rg: &'a OsStr,
    pub env: &'a ChildEnv,
    pub cancelled: Cancel<'a>,
}

/// `linked` contains only host-resolved eligible checkouts. This stage borrows
/// them read-only and never takes ownership of a development checkout.
pub fn linked_consumers(
    input: &ReviewInput,
    linked: &[String],
    opts: LinkedOptions<'_>,
) -> io::Result<LinkedEvidence> {
    check(opts.cancelled)?;
    let targets = collect_linked_targets(input);
    if targets.symbols.is_empty() {
        return Ok(LinkedEvidence::empty(LinkedStatus::Skipped));
    }
    let mut out = LinkedEvidence {
        symbols: targets.symbols,
        diagnostics: targets.diagnostics,
        truncated: targets.truncated,
        ..LinkedEvidence::empty(LinkedStatus::Unavailable)
    };
    if linked.len() > LINKED_MAX_REPOS {
        out.truncated = true;
        out.diagnostics
            .push(format!("repository cap reached: {LINKED_MAX_REPOS}"));
    }
    let env = sanitized_child_env(opts.env);
    let mut degraded = false;
    for repo in linked.iter().take(LINKED_MAX_REPOS) {
        check(opts.cancelled)?;
        let cwd = Path::new(repo);
        let provenance = provenance(repo, &opts);
        check(opts.cancelled)?;
        let Ok(provenance) = provenance else {
            out.diagnostics
                .push(format!("{repo}: {}", provenance.unwrap_err()));
            degraded = true;
            continue;
        };
        let mut command = Command::new(opts.rg);
        command
            .current_dir(cwd)
            .env_clear()
            .envs(&env)
            .env_remove("RIPGREP_CONFIG_PATH")
            .args([
                "--fixed-strings",
                "--word-regexp",
                "--with-filename",
                "--line-number",
                "--no-heading",
            ]);
        for glob in [
            "!.git/**",
            "!node_modules/**",
            "!test/**",
            "!tests/**",
            "!spec/**",
        ] {
            command.args(["--glob", glob]);
        }
        for symbol in &out.symbols {
            command.args(["-e", symbol]);
        }
        let result = capture(
            command.args(["--", "."]),
            LINKED_TIMEOUT,
            LINKED_SEARCH_MAX_BYTES,
            opts.cancelled,
        );
        check(opts.cancelled)?;
        match result {
            Ok((status, stdout, capped)) if matches!(status.code(), Some(0 | 1)) => {
                if provenance.dirty {
                    degraded = true;
                    out.diagnostics
                        .push(format!("{repo}: dirty worktree; lower-bound evidence"));
                }
                out.provenance.push(provenance);
                let capped = capped || stdout.len() >= LINKED_SEARCH_MAX_BYTES;
                if capped {
                    out.truncated = true;
                    out.diagnostics.push(format!(
                        "{repo}: search output truncated; lower-bound evidence"
                    ));
                }
                if status.code() == Some(1) {
                    out.diagnostics.push(format!(
                        "{repo}: no textual match; lower-bound evidence, not proof of no consumer"
                    ));
                } else {
                    let rows = if capped && !stdout.ends_with(b"\n") {
                        stdout
                            .iter()
                            .rposition(|&b| b == b'\n')
                            .map_or(&[][..], |i| &stdout[..=i])
                    } else {
                        &stdout
                    };
                    collect_consumers(repo, &String::from_utf8_lossy(rows), &mut out);
                }
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => return Err(error),
            Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                degraded = true;
                out.diagnostics.push(format!("{repo}: search timed out"));
            }
            _ => {
                degraded = true;
                out.diagnostics.push(format!("{repo}: search unavailable"));
            }
        }
    }
    out.consumers.sort_by(compare);
    out.provenance.sort_by(|a, b| locale_cmp(&a.repo, &b.repo));
    out.diagnostics.sort();
    out.diagnostics.dedup();
    if out.diagnostics.len() > LINKED_MAX_DIAGNOSTICS {
        out.truncated = true;
        let kept = LINKED_MAX_DIAGNOSTICS - 1;
        let more = out.diagnostics.len() - kept;
        out.diagnostics.truncate(kept);
        out.diagnostics.push(format!("{more} more"));
    }
    out.status = if out.provenance.is_empty() {
        LinkedStatus::Unavailable
    } else if degraded || out.truncated {
        LinkedStatus::Partial
    } else {
        LinkedStatus::Ok
    };
    Ok(out)
}

fn provenance(repo: &str, opts: &LinkedOptions<'_>) -> Result<LinkedProvenance, &'static str> {
    let cwd = Path::new(repo);
    if !cwd.is_absolute() {
        return Err("git worktree unavailable");
    }
    let git_options = GitOptions {
        cancelled: opts.cancelled,
        stdout_limit: Some(LINKED_SEARCH_MAX_BYTES),
        stderr_limit: Some(LINKED_SEARCH_MAX_BYTES),
        timeout: Some(LINKED_TIMEOUT),
        ..GitOptions::default()
    };
    let text = |args: &[&str], message| match opts.git.text(cwd, args, git_options) {
        Ok(Some(text)) => Ok(text.trim().to_owned()),
        Err(GitError::Cancelled) => Err("git lookup cancelled"),
        _ => Err(message),
    };
    if text(
        &["rev-parse", "--is-inside-work-tree"],
        "git worktree unavailable",
    )? != "true"
    {
        return Err("git worktree unavailable");
    }
    let commit = text(&["rev-parse", "HEAD"], "git HEAD unavailable")?;
    if commit.len() != 40 || !commit.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("git HEAD unavailable");
    }
    let branch = text(&["branch", "--show-current"], "git branch unavailable")?;
    let dirty = !text(
        &[
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain",
        ],
        "git status unavailable",
    )?
    .is_empty();
    Ok(LinkedProvenance {
        repo: repo.into(),
        branch: if branch == "HEAD" {
            String::new()
        } else {
            branch
        },
        commit,
        index: "git-text".into(),
        dirty,
    })
}

fn collect_consumers(repo: &str, stdout: &str, out: &mut LinkedEvidence) {
    let mut seen = BTreeSet::new();
    let mut selected = Vec::new();
    for (file, line, text) in stdout.lines().filter_map(search_row) {
        // Validate the repository-relative target, but keep rg's spelling in evidence.
        if !safe_source_path(file.strip_prefix("./").unwrap_or(file)) || text.is_empty() {
            let warning = format!("{repo}: dropped unsafe search path");
            if !out.diagnostics.contains(&warning) {
                out.diagnostics.push(warning);
            }
            continue;
        }
        for symbol in &out.symbols {
            let part = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$');
            if text.match_indices(symbol).any(|(start, value)| {
                !start
                    .checked_sub(1)
                    .and_then(|n| text.as_bytes().get(n))
                    .is_some_and(part)
                    && !text.as_bytes().get(start + value.len()).is_some_and(part)
            }) && seen.insert((symbol, file, line))
            {
                selected.push(LinkedConsumer {
                    repo: repo.into(),
                    symbol: symbol.clone(),
                    file: file.into(),
                    line,
                });
            }
        }
    }
    selected.sort_by(compare);
    let mut counts = BTreeMap::new();
    let mut repo_count = out.consumers.iter().filter(|c| c.repo == repo).count();
    for consumer in selected {
        let count = counts.entry(consumer.symbol.clone()).or_insert(0);
        *count += 1;
        if *count == LINKED_MAX_MATCHES_PER_SYMBOL + 1 {
            out.diagnostics.push(format!(
                "{repo}: {} consumer matches capped/truncated; lower-bound evidence",
                consumer.symbol
            ));
        }
        if *count > LINKED_MAX_MATCHES_PER_SYMBOL
            || repo_count >= LINKED_MAX_CONSUMERS_PER_REPO
            || out.consumers.len() >= LINKED_MAX_CONSUMERS
        {
            out.truncated = true;
        } else {
            out.consumers.push(consumer);
            repo_count += 1;
        }
    }
}
fn compare(a: &LinkedConsumer, b: &LinkedConsumer) -> std::cmp::Ordering {
    locale_cmp(&a.repo, &b.repo)
        .then_with(|| locale_cmp(&a.symbol, &b.symbol))
        .then_with(|| locale_cmp(&a.file, &b.file))
        .then(a.line.cmp(&b.line))
}
