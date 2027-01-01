use super::{
    PROVIDER_READ_CAP_BYTES,
    git::search_row,
    process::{Cancel, capture, check},
};
use crate::{
    diff::parse::safe_source_path,
    input::git::{Git, GitError, GitOptions},
    output::suggestion_source::read_source_with_budget,
};
use regex::Regex;
use revu_core::{
    child_env::{ChildEnv, allowlisted_env, checkout_root, resolve_trusted_program},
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
    time::{Duration, Instant},
};

mod discovery;
mod status;

use status::{LinkedPartialReason, LinkedRepoOutcome, LinkedUnavailableReason};
pub(crate) use status::{LinkedSkipReason, render_linked_status};

pub const LINKED_MAX_REPOS: usize = 8;
pub const LINKED_MAX_SYMBOLS: usize = 25;
pub const LINKED_MAX_CONSUMERS_PER_REPO: usize = 20;
pub const LINKED_MAX_CONSUMERS: usize = 60;
pub const LINKED_MAX_DIAGNOSTICS: usize = 10;
pub const LINKED_MAX_MATCHES_PER_SYMBOL: usize = 5;
pub const LINKED_RENDER_MAX_BYTES: usize = 8000;
pub(crate) use discovery::MAX_HTTP_PATH_BYTES as LINKED_MAX_HTTP_PATH_BYTES;
// Search rows arrive in no fixed order; stopping a normal search early would
// make the retained evidence depend on timing, before sorting can stabilize it.
pub const LINKED_SEARCH_MAX_BYTES: usize = 16 * 1024 * 1024;
pub const LINKED_TIMEOUT: Duration = Duration::from_secs(30);
const LINKED_GIT_MAX_BYTES: usize = 256_000;
const LINKED_GIT_TIMEOUT: Duration = Duration::from_secs(5);
const LINKED_MAX_HTTP_SOURCE_FILES: usize = 256;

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

pub(crate) struct LinkedCollection {
    pub(crate) evidence: LinkedEvidence,
    // Human-only outcomes, in bounded configuration order.
    outcomes: Vec<LinkedRepoOutcome>,
}

impl LinkedCollection {
    pub(crate) fn without_outcomes(evidence: LinkedEvidence) -> Self {
        Self {
            evidence,
            outcomes: Vec::new(),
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
    collect_targets(input, None).expect("uncancellable target discovery")
}

pub(crate) fn collect_targets(
    input: &ReviewInput,
    cancel: Cancel<'_>,
) -> io::Result<LinkedTargets> {
    // Each category only needs its first 26 distinct names to decide selection and truncation.
    let mut api = BTreeSet::new();
    let mut routes = BTreeSet::new();
    let mut schema = BTreeSet::new();
    let add = |set: &mut BTreeSet<String>, value: &str| {
        set.insert(value.to_owned());
        if set.len() > LINKED_MAX_SYMBOLS + 1 {
            set.pop_last();
        }
    };
    let mut graphql_hunks = BTreeMap::<_, Vec<_>>::new();
    for hunk in &input.hunks {
        check(cancel)?;
        let path = hunk.file.to_ascii_lowercase();
        let sql = path.ends_with(".sql")
            || path
                .split('/')
                .any(|part| matches!(part, "migration" | "migrations" | "migrate"));
        let graphql = path.ends_with(".gql") || path.ends_with(".graphql");
        if graphql {
            graphql_hunks
                .entry(hunk.file.as_str())
                .or_default()
                .push(hunk);
        } else if discovery::is_script(&path) {
            discovery::changed_targets(&[hunk], &path, false, cancel, |target| {
                add(
                    if target.starts_with('/') {
                        &mut routes
                    } else {
                        &mut api
                    },
                    target,
                )
            })?;
        }
        for row in hunk.text.lines() {
            check(cancel)?;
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
    for (file, hunks) in &mut graphql_hunks {
        hunks.sort_by_key(|hunk| hunk.new_start);
        discovery::changed_targets(hunks, file, true, cancel, |target| add(&mut api, target))?;
    }
    let truncated = api.union(&schema).count() + routes.len() > LINKED_MAX_SYMBOLS;
    // Give API identifiers priority over routes without changing the schema share.
    let mut chosen: BTreeSet<_> = api
        .iter()
        .chain(&routes)
        .take(13)
        .chain(schema.iter().take(12))
        .cloned()
        .collect();
    for value in api.into_iter().chain(routes).chain(schema) {
        if chosen.len() == LINKED_MAX_SYMBOLS {
            break;
        }
        chosen.insert(value);
    }
    Ok(LinkedTargets {
        symbols: chosen.into_iter().collect(),
        diagnostics: if truncated {
            vec![format!("symbol cap reached: {LINKED_MAX_SYMBOLS}")]
        } else {
            vec![]
        },
        truncated,
    })
}

pub struct LinkedOptions<'a> {
    pub git: &'a Git,
    pub rg: &'a OsStr,
    pub env: &'a ChildEnv,
    pub search_timeout: Duration,
    pub cancelled: Cancel<'a>,
}

/// `linked` contains only host-resolved eligible checkouts. This stage borrows
/// them read-only and never takes ownership of a development checkout.
pub fn linked_consumers(
    input: &ReviewInput,
    linked: &[String],
    opts: LinkedOptions<'_>,
) -> io::Result<LinkedEvidence> {
    collect_with_outcomes(input, linked, opts).map(|result| result.evidence)
}

pub(crate) fn collect_with_outcomes(
    input: &ReviewInput,
    linked: &[String],
    opts: LinkedOptions<'_>,
) -> io::Result<LinkedCollection> {
    check(opts.cancelled)?;
    let targets = collect_targets(input, opts.cancelled)?;
    if targets.symbols.is_empty() {
        let mut evidence = LinkedEvidence::empty(LinkedStatus::Skipped);
        evidence.truncated = linked.len() > LINKED_MAX_REPOS;
        return Ok(LinkedCollection::without_outcomes(evidence));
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
    let env = allowlisted_env(|key| opts.env.get(OsStr::new(key)).cloned(), &[]);
    let reviewed = checkout_root(Path::new(&input.cwd));
    let input_repo = Path::new(&input.repo);
    let mut degraded = false;
    let mut outcomes = Vec::new();
    let mut seen = BTreeSet::new();
    for repo in linked.iter().take(LINKED_MAX_REPOS) {
        check(opts.cancelled)?;
        let cwd = Path::new(repo);
        // Canonicalize only for duplicate detection, not to authorize a search
        // or change the configured path used for provenance and status.
        if cwd.is_absolute() && !seen.insert(cwd.canonicalize().unwrap_or_else(|_| cwd.into())) {
            outcomes.push(LinkedRepoOutcome::Skipped(
                LinkedSkipReason::DuplicateCheckout,
            ));
            continue;
        }
        let provenance = provenance(repo, &opts);
        check(opts.cancelled)?;
        let Ok(provenance) = provenance else {
            out.diagnostics
                .push(format!("{repo}: {}", provenance.unwrap_err()));
            degraded = true;
            outcomes.push(LinkedRepoOutcome::Unavailable(
                LinkedUnavailableReason::Checkout,
            ));
            continue;
        };
        let roots = [&*checkout_root(cwd), &reviewed, input_repo];
        let launch = env
            .get("PATH")
            .and_then(|path| resolve_trusted_program(opts.rg, path, &roots));
        let command = || {
            let (rg, path) = launch.as_ref().ok_or(io::ErrorKind::NotFound)?;
            let mut command = Command::new(rg);
            command
                .current_dir(cwd)
                .env_clear()
                .envs(&env)
                .env("PATH", path)
                .args(["--with-filename", "--line-number", "--no-heading"]);
            for glob in [
                "!.git/**",
                "!node_modules/**",
                "!test/**",
                "!tests/**",
                "!spec/**",
            ] {
                command.args(["--glob", glob]);
            }
            Ok(command)
        };
        let result = search_candidates(command, &out.symbols, opts.search_timeout, opts.cancelled);
        check(opts.cancelled)?;
        match result {
            Ok(SearchCandidates {
                rows,
                capped,
                failed,
            }) => {
                if let Some(error) = failed {
                    let reason = if error == io::ErrorKind::TimedOut {
                        "search pass timed out"
                    } else {
                        "search pass failed"
                    };
                    out.diagnostics
                        .push(format!("{repo}: {reason}; lower-bound evidence"));
                }
                let dirty = provenance.dirty;
                if dirty {
                    degraded = true;
                    out.diagnostics
                        .push(format!("{repo}: dirty worktree; lower-bound evidence"));
                }
                out.provenance.push(provenance);
                if capped {
                    out.truncated = true;
                    out.diagnostics.push(format!(
                        "{repo}: search output truncated; lower-bound evidence"
                    ));
                }
                let before = out.consumers.len();
                let reduced = collect_consumers(repo, &rows, &mut out, opts.cancelled)?;
                let retained = out.consumers.len() - before;
                if retained == 0 && !reduced && !capped && failed.is_none() {
                    out.diagnostics.push(format!(
                        "{repo}: no textual match; lower-bound evidence, not proof of no consumer"
                    ));
                }
                // Report the most actionable cause when several apply.
                let partial = match failed {
                    Some(io::ErrorKind::TimedOut) => Some(LinkedPartialReason::SearchTimedOut),
                    Some(_) => Some(LinkedPartialReason::Search),
                    None if capped || reduced || targets.truncated => {
                        Some(LinkedPartialReason::Limit)
                    }
                    None => dirty.then_some(LinkedPartialReason::Dirty),
                };
                degraded |= partial.is_some();
                let outcome = partial.map_or(LinkedRepoOutcome::Searched { retained }, |reason| {
                    LinkedRepoOutcome::Partial { retained, reason }
                });
                outcomes.push(outcome);
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => return Err(error),
            Err(error) if error.kind() == io::ErrorKind::TimedOut => {
                degraded = true;
                out.diagnostics.push(format!("{repo}: search timed out"));
                outcomes.push(LinkedRepoOutcome::Unavailable(
                    LinkedUnavailableReason::SearchTimedOut,
                ));
            }
            _ => {
                degraded = true;
                out.diagnostics.push(format!("{repo}: search unavailable"));
                outcomes.push(LinkedRepoOutcome::Unavailable(
                    LinkedUnavailableReason::Search,
                ));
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
    Ok(LinkedCollection {
        evidence: out,
        outcomes,
    })
}

#[derive(Default)]
struct SearchCandidates {
    rows: [String; 2],
    capped: bool,
    failed: Option<io::ErrorKind>,
}

fn search_candidates(
    command: impl Fn() -> io::Result<Command>,
    symbols: &[String],
    timeout: Duration,
    cancel: Cancel<'_>,
) -> io::Result<SearchCandidates> {
    let start = Instant::now();
    let mut result = SearchCandidates::default();
    let mut completed = false;
    let mut remaining = LINKED_SEARCH_MAX_BYTES;
    let has_http = symbols.iter().any(|symbol| symbol.starts_with('/'));
    let has_identifiers = symbols.iter().any(|symbol| !symbol.starts_with('/'));
    // Separate searches keep HTTP candidates out of non-script files. Reserve
    // half the shared budget for identifiers, which can also use any surplus.
    for http in [true, false] {
        let mut targets = symbols
            .iter()
            .filter(|symbol| symbol.starts_with('/') == http)
            .peekable();
        if targets.peek().is_none() {
            continue;
        }
        let mut command = command()?;
        if http {
            // A file type intersects the exclusion globs instead of overriding
            // normal ignore rules with a positive glob.
            let extensions: Vec<String> = discovery::SCRIPT_EXTENSIONS
                .iter()
                .map(|ext| {
                    ext.chars()
                        .map(|c| format!("[{c}{}]", c.to_ascii_uppercase()))
                        .collect()
                })
                .collect();
            command.args([
                "--type-add",
                &format!("revuapiscript:*.{{{}}}", extensions.join(",")),
                "--type",
                "revuapiscript",
            ]);
        } else if !has_http {
            command.args(["--fixed-strings", "--word-regexp"]);
        }
        for symbol in targets {
            if http {
                let escaped = regex::escape(symbol);
                command.args(["-e", &format!(r##"{escaped}[?'"`#]"##)]);
            } else if has_http {
                let escaped = regex::escape(symbol);
                command.args([
                    "-e",
                    &format!(r"(^|[^A-Za-z0-9_$]){escaped}($|[^A-Za-z0-9_$])"),
                ]);
            } else {
                command.args(["-e", symbol]);
            }
        }
        let reserve = http && has_identifiers;
        let limit = if reserve { remaining / 2 } else { remaining };
        let mut time = timeout.saturating_sub(start.elapsed());
        if reserve {
            time = time.min(timeout / 2);
        }
        let captured = capture(command.args(["--", "."]), time, limit, cancel).and_then(
            |(status, stdout, capped)| {
                if matches!(status.code(), Some(0 | 1)) {
                    Ok((status, stdout, capped))
                } else {
                    Err(io::Error::other("linked search failed"))
                }
            },
        );
        let (status, stdout, capped) = match captured {
            Ok(output) => output,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => return Err(error),
            Err(error) => {
                result.failed = Some(error.kind());
                // A failed capture does not report how much output it read.
                remaining -= limit;
                continue;
            }
        };
        completed = true;
        remaining -= stdout.len();
        let capped = capped || stdout.len() == limit;
        result.capped |= capped;
        if status.code() == Some(0) {
            let end = if capped && !stdout.ends_with(b"\n") {
                stdout
                    .iter()
                    .rposition(|&b| b == b'\n')
                    .map_or(0, |i| i + 1)
            } else {
                stdout.len()
            };
            result.rows[usize::from(!http)] = String::from_utf8_lossy(&stdout[..end]).into_owned();
        }
    }
    if let Some(error) = result.failed.filter(|_| !completed) {
        return Err(io::Error::from(error));
    }
    Ok(result)
}

fn provenance(repo: &str, opts: &LinkedOptions<'_>) -> Result<LinkedProvenance, &'static str> {
    let cwd = Path::new(repo);
    if !cwd.is_absolute() {
        return Err("git worktree unavailable");
    }
    let git_options = GitOptions {
        cancelled: opts.cancelled,
        stdout_limit: Some(LINKED_GIT_MAX_BYTES),
        stderr_limit: Some(LINKED_GIT_MAX_BYTES),
        timeout: Some(LINKED_GIT_TIMEOUT),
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

fn collect_consumers(
    repo: &str,
    [http_rows, symbol_rows]: &[String; 2],
    out: &mut LinkedEvidence,
    cancel: Cancel<'_>,
) -> io::Result<bool> {
    let mut selected = BTreeSet::new();
    let mut reduced = false;
    let mut unsafe_path = false;
    let mut http_hits = BTreeMap::<_, BTreeMap<_, _>>::new();
    for (http, rows) in [(true, http_rows), (false, symbol_rows)] {
        for (file, line, text) in rows.lines().filter_map(search_row) {
            check(cancel)?;
            let path = file.strip_prefix("./").unwrap_or(file);
            if !safe_source_path(path) || text.is_empty() {
                unsafe_path = true;
                continue;
            }
            if http {
                if discovery::is_script(path) {
                    http_hits.entry(file).or_default().insert(line, text);
                } else {
                    // This pass only searches scripts, so the path was not parsed correctly.
                    reduced = true;
                }
                continue;
            }
            for symbol in out.symbols.iter().filter(|s| !s.starts_with('/')) {
                let part = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'$');
                if text.match_indices(symbol).any(|(start, value)| {
                    !start
                        .checked_sub(1)
                        .and_then(|n| text.as_bytes().get(n))
                        .is_some_and(part)
                        && !text.as_bytes().get(start + value.len()).is_some_and(part)
                }) {
                    selected.insert((symbol.as_str(), file, line));
                }
            }
        }
    }
    if unsafe_path {
        out.diagnostics
            .push(format!("{repo}: dropped unsafe search path"));
        reduced = true;
    }
    // The byte limit also covers failed decoding; separately bound opens of
    // empty, missing or unsafe candidates that do not spend that budget.
    let mut remaining = PROVIDER_READ_CAP_BYTES;
    for (index, (file, hits)) in http_hits.into_iter().enumerate() {
        if index == LINKED_MAX_HTTP_SOURCE_FILES || remaining == 0 {
            reduced = true;
            out.truncated = true;
            out.diagnostics.push(format!(
                "{repo}: HTTP source limit reached; lower-bound evidence"
            ));
            break;
        }
        check(cancel)?;
        let path = file.strip_prefix("./").unwrap_or(file);
        let Some(source) = read_source_with_budget(Path::new(repo), path, &mut remaining) else {
            reduced = true;
            continue;
        };
        // Keep only hits that still agree with the source being scanned.
        let mut hits = hits.into_iter().peekable();
        let mut offset = 0;
        let mut candidate_lines = BTreeMap::new();
        for (i, row) in source.split_inclusive('\n').enumerate() {
            let line = i as u64 + 1;
            if let Some((_, text)) = hits.next_if(|(n, _)| *n == line) {
                if row.lines().next() == Some(text) {
                    candidate_lines.insert(offset, (offset + row.len(), line));
                } else {
                    reduced = true;
                }
            }
            offset += row.len();
            if hits.peek().is_none() {
                break;
            }
        }
        reduced |= hits.peek().is_some();
        if !candidate_lines.is_empty() {
            // Use the verified search row for identity. The bounded source is
            // needed for lexical context and may close the call on a later line.
            discovery::script_targets(&source, path, cancel, false, |path, _, argument| {
                if let Some((_, &(end, line))) = candidate_lines.range(..=argument).next_back()
                    && argument < end
                    && let Ok(index) = out
                        .symbols
                        .binary_search_by(|symbol| symbol.as_str().cmp(path))
                {
                    selected.insert((out.symbols[index].as_str(), file, line));
                }
            })?;
        }
    }
    let mut selected: Vec<_> = selected
        .into_iter()
        .map(|(symbol, file, line)| LinkedConsumer {
            repo: repo.into(),
            symbol: symbol.into(),
            file: file.into(),
            line,
        })
        .collect();
    selected.sort_by(compare);
    let mut counts = BTreeMap::new();
    selected.retain(|consumer| {
        let count = counts.entry(consumer.symbol.clone()).or_insert(0);
        *count += 1;
        if *count == LINKED_MAX_MATCHES_PER_SYMBOL + 1 {
            out.diagnostics.push(format!(
                "{repo}: {} consumer matches capped/truncated; lower-bound evidence",
                consumer.symbol
            ));
        }
        if *count > LINKED_MAX_MATCHES_PER_SYMBOL {
            out.truncated = true;
            reduced = true;
            false
        } else {
            true
        }
    });

    // Reserve half of the available checkout slots for each kind, lending
    // any unused slots to the other kind after applying the per-target cap.
    let limit = LINKED_MAX_CONSUMERS_PER_REPO.min(LINKED_MAX_CONSUMERS - out.consumers.len());
    let identifiers = selected
        .iter()
        .filter(|row| !row.symbol.starts_with('/'))
        .count();
    let routes = selected.len() - identifiers;
    let mut route_slots = routes.min(limit - identifiers.min(limit / 2));
    let mut identifier_slots = limit - route_slots;
    for consumer in selected {
        let slots = if consumer.symbol.starts_with('/') {
            &mut route_slots
        } else {
            &mut identifier_slots
        };
        if *slots == 0 {
            out.truncated = true;
            reduced = true;
        } else {
            *slots -= 1;
            out.consumers.push(consumer);
        }
    }
    Ok(reduced)
}
fn compare(a: &LinkedConsumer, b: &LinkedConsumer) -> std::cmp::Ordering {
    locale_cmp(&a.repo, &b.repo)
        .then_with(|| locale_cmp(&a.symbol, &b.symbol))
        .then_with(|| locale_cmp(&a.file, &b.file))
        .then(a.line.cmp(&b.line))
}
