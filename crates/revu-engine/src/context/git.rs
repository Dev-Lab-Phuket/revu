mod caller_rows;

use self::caller_rows::caller_rows;
use super::{
    Availability, ContextProvider, PROVIDER_READ_CAP_BYTES, bound_provider_text, process,
    unavailable,
};
use crate::{
    diff::parse::safe_source_path,
    input::{
        chunk::{CallerStatus, ChunkWork},
        git::{
            Git, GitError, GitOptions,
            callers::{CallerEvidence, EXPORT, EvidenceRequest},
            git_options, is_git_object_id,
        },
        pack::{PackCallerSite, PackCallerSymbol},
        pr_provider::ProviderError,
    },
    output::suggestion_source::read_suggestion_source,
};
use regex::Regex;
use revu_core::{
    child_env::{ChildEnv, sanitized_child_env},
    control::locale_cmp,
    types::{DiffHunk, HasTest, ReviewInput, RiskEntry, RiskPriority, RiskReport, Status},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    ffi::OsString,
    io,
    path::Path,
    process::Command,
    sync::{LazyLock, Mutex, TryLockError},
    time::Duration,
};

static DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[+ ](?:export\s+)?(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap()
});
static EXPORT_ANY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\+\s*export\b").unwrap());
static TEST: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(^|/)(test|tests|spec)(/|$)|[._-](test|spec)\.").unwrap());
static TEST_SUFFIX: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[._-](test|spec)\.").unwrap());
static IDENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z_$][A-Za-z0-9_$]*$").unwrap());
const MAX_ENTRIES: usize = 100;

type RiskSearch = (RiskPriority, Option<String>);

#[derive(Default)]
struct RiskWork {
    availability: Option<Availability>,
    tests: Option<io::Result<Vec<String>>>,
    searches: BTreeMap<(String, String), RiskSearch>,
}

struct FallbackRisk {
    input: ReviewInput,
    work: RiskWork,
    comparison_report: Option<RiskReport>,
}

pub struct GitContextProvider {
    git: Git,
    env: ChildEnv,
    rg: OsString,
    // Review pipelines create a provider per run and share it across packing passes.
    fallback_risk: Mutex<Option<FallbackRisk>>,
}

impl Default for GitContextProvider {
    fn default() -> Self {
        Self::new(&std::env::vars_os().collect())
    }
}

impl GitContextProvider {
    pub fn new(env: &ChildEnv) -> Self {
        Self {
            git: Git::new(env),
            env: sanitized_child_env(env),
            rg: "rg".into(),
            fallback_risk: Mutex::new(None),
        }
    }
    pub fn with_executables(mut self, git: impl Into<OsString>, rg: impl Into<OsString>) -> Self {
        self.git = self.git.with_executable(git);
        self.rg = rg.into();
        self.fallback_risk = Mutex::new(None);
        self
    }

    fn rg(
        &self,
        cwd: &Path,
        args: &[&str],
        cancelled: process::Cancel<'_>,
    ) -> io::Result<(std::process::ExitStatus, Vec<u8>, bool)> {
        process::capture(
            Command::new(&self.rg)
                .args(args)
                .env_clear()
                .envs(&self.env)
                .env_remove("RIPGREP_CONFIG_PATH")
                .current_dir(cwd),
            Duration::from_secs(5),
            PROVIDER_READ_CAP_BYTES,
            cancelled,
        )
    }

    fn risk_report_cancellable(
        &self,
        input: &ReviewInput,
        cancelled: process::Cancel<'_>,
    ) -> Result<RiskReport, ProviderError> {
        self.collect_risk(input, &mut RiskWork::default(), cancelled)
    }

    fn fallback_risk_report(
        &self,
        comparison: &ReviewInput,
        scoped: &ReviewInput,
        cancelled: process::Cancel<'_>,
    ) -> Result<RiskReport, ProviderError> {
        let mut cache = loop {
            process::check(cancelled)?;
            match self.fallback_risk.try_lock() {
                Ok(guard) => break guard,
                Err(TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(5)),
                Err(TryLockError::Poisoned(_)) => {
                    return Err("Git fallback cache unavailable".into());
                }
            }
        };
        if cache
            .as_ref()
            .is_some_and(|cached| &cached.input != comparison)
        {
            *cache = None;
        }
        let cached = cache.get_or_insert_with(|| FallbackRisk {
            input: comparison.clone(),
            work: RiskWork::default(),
            comparison_report: None,
        });
        // The large/unknown-file-list path keeps its existing per-scope cap,
        // but still shares traversal and repeated (path, symbol) searches.
        let comparison_wide = std::ptr::eq(comparison, scoped);
        let report = match &cached.comparison_report {
            Some(report) if comparison_wide => Ok(report.clone()),
            _ => self
                .collect_risk(scoped, &mut cached.work, cancelled)
                .inspect(|report| {
                    if comparison_wide && report.status != Status::Unavailable {
                        cached.comparison_report = Some(report.clone());
                    }
                }),
        };
        let report = report.and_then(|report| {
            process::check(cancelled)?;
            Ok(report)
        });
        if report.is_err() {
            *cache = None;
        }
        report
    }

    fn collect_risk(
        &self,
        input: &ReviewInput,
        work: &mut RiskWork,
        cancelled: process::Cancel<'_>,
    ) -> Result<RiskReport, ProviderError> {
        process::check(cancelled)?;
        let cwd = Path::new(&input.cwd);
        if !cwd.is_absolute() {
            return Ok(unavailable(
                "git context unavailable",
                "git worktree must be absolute",
            ));
        }
        let availability = match &work.availability {
            Some(availability) => availability,
            None => work
                .availability
                .insert(self.check_cancellable(cwd, cancelled)?),
        };
        let options = GitOptions {
            cancelled,
            ..git_options(PROVIDER_READ_CAP_BYTES)
        };
        let mut files = clean_files(input.changed_files.iter().map(String::as_str));
        let mut notes = Vec::new();
        // Known changed files need only local search and test discovery, not Git.
        if !availability.ok {
            notes.push(availability.detail.into());
        }
        if files.is_empty()
            && input.changed_files.is_empty()
            && is_git_object_id(&input.base_sha)
            && is_git_object_id(&input.head_sha)
        {
            match self.git.text(
                cwd,
                &[
                    "diff",
                    "--name-only",
                    "-z",
                    &input.base_sha,
                    &input.head_sha,
                    "--",
                ],
                options,
            ) {
                Ok(Some(found)) => files = clean_files(found.split('\0')),
                Err(err) if err.is_cancelled() => return Err(err.into()),
                _ => notes.push("git diff unavailable".into()),
            }
        }
        if files.len() > MAX_ENTRIES {
            notes.push("changed file limit reached".into());
        }
        let tests = work
            .tests
            .get_or_insert_with(|| discover_tests(cwd, cancelled));
        process::check(cancelled)?;
        if tests.is_err() {
            notes.push("test files unavailable".into());
        }
        let mut entries = Vec::new();
        for file in files.into_iter().take(MAX_ENTRIES) {
            process::check(cancelled)?;
            let symbol = risk_symbol(&file, &input.hunks).0.to_owned();
            let key = (file, symbol);
            let (priority, note) = match work.searches.get(&key) {
                Some(found) => found.clone(),
                None => {
                    let found = self.risk_search(cwd, &key.0, &key.1, cancelled)?;
                    work.searches.insert(key.clone(), found.clone());
                    found
                }
            };
            notes.extend(note);
            let (file, symbol) = key;
            let has_test = match tests {
                Ok(tests) if has_named_test(&file, tests) => HasTest::Yes,
                Ok(_) => HasTest::No,
                Err(_) => HasTest::Unknown,
            };
            entries.push(RiskEntry {
                file,
                symbol,
                fan_in: -1,
                flows: Vec::new(),
                has_test,
                priority,
            });
        }
        entries.sort_by(|a, b| {
            locale_cmp(&a.file, &b.file).then_with(|| locale_cmp(&a.symbol, &b.symbol))
        });
        notes.push("priorities are grep heuristics; escalation not eligible".into());
        Ok(RiskReport {
            status: Status::Partial,
            summary: format!(
                "{} changed files; fan-in unknown without index",
                entries.len()
            ),
            entries,
            notes: Some(notes),
        })
    }

    fn risk_search(
        &self,
        cwd: &Path,
        file: &str,
        symbol: &str,
        cancelled: process::Cancel<'_>,
    ) -> io::Result<RiskSearch> {
        let search = self.rg(
            cwd,
            &[
                "--fixed-strings",
                "--with-filename",
                "--no-heading",
                "--glob",
                "!test/**",
                "--glob",
                "!tests/**",
                "--glob",
                "!spec/**",
                "--",
                symbol,
                ".",
            ],
            cancelled,
        );
        process::check(cancelled)?;
        Ok(match search {
            Ok((status, text, false)) if status.success() => {
                let rows = String::from_utf8_lossy(&text);
                let mut rows = rows.lines().filter(|row| !row.is_empty());
                if rows.clone().take(51).count() > 50 {
                    (
                        RiskPriority::Medium,
                        Some(format!("ambiguous name: {symbol}")),
                    )
                } else if rows.any(|row| {
                    !row.strip_prefix("./")
                        .unwrap_or(row)
                        .starts_with(&format!("{file}:"))
                }) {
                    (RiskPriority::Medium, None)
                } else {
                    (RiskPriority::Low, None)
                }
            }
            Ok((status, _, false)) if status.code() == Some(1) => (RiskPriority::Low, None),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (
                RiskPriority::Low,
                Some(bound_provider_text(
                    format!(
                        "caller search unavailable for {symbol}: Executable not found in $PATH: {:?}",
                        self.rg
                    ),
                    200,
                )),
            ),
            _ => (
                RiskPriority::Medium,
                Some(bound_provider_text(
                    format!("caller search unavailable for {symbol}"),
                    200,
                )),
            ),
        })
    }

    fn check_cancellable(
        &self,
        cwd: &Path,
        cancelled: process::Cancel<'_>,
    ) -> io::Result<Availability> {
        let options = GitOptions {
            cancelled,
            ..git_options(64)
        };
        let (ok, detail) = if !cwd.is_absolute() {
            (false, "cwd must be absolute")
        } else {
            match self
                .git
                .text(cwd, &["rev-parse", "--is-inside-work-tree"], options)
            {
                Ok(Some(text)) if text.trim() == "true" => {
                    if matches!(self.rg(cwd, &["--version"], cancelled), Ok((status, _, false)) if status.success())
                    {
                        (true, "git and rg available")
                    } else {
                        (true, "git available; rg unavailable")
                    }
                }
                Ok(_) => (false, "git probe unexpected output"),
                Err(GitError::Timeout { .. }) => (false, "git probe timed out"),
                Err(GitError::Exit { .. }) => (false, "git probe unsuccessful exit"),
                Err(GitError::Cancelled) => {
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "context lookup cancelled",
                    ));
                }
                Err(_) => (false, "git probe execution failed"),
            }
        };
        process::check(cancelled)?;
        Ok(Availability { ok, detail })
    }
}

impl ContextProvider for GitContextProvider {
    fn name(&self) -> &'static str {
        "git"
    }
    fn tool_hints(&self) -> &'static str {
        "Git provider hints: cheapest first: signatures, lines:N-M, and search each cost 1 weighted read unit; full-file reads cost 3. Use provider excerpts for changed-file context, read-only git commands for diff/log/blame/show, and keep searches targeted to changed files and symbols."
    }
    fn risk_report(&self, input: &ReviewInput) -> Result<RiskReport, ProviderError> {
        self.risk_report_cancellable(input, None)
    }
    fn risk_report_cancelled(
        &self,
        input: &ReviewInput,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<RiskReport, ProviderError> {
        self.risk_report_cancellable(input, cancelled)
    }

    fn excerpt(
        &self,
        cwd: &Path,
        file: &str,
        line: u64,
        radius: u64,
    ) -> Result<String, ProviderError> {
        if !cwd.is_absolute()
            || !safe_source_path(file)
            || file
                .split('/')
                .any(|part| part.eq_ignore_ascii_case(".git"))
            || line == 0
        {
            return Err("invalid excerpt location".into());
        }
        let text = read_suggestion_source(cwd, file, None).ok_or("source excerpt unavailable")?;
        Ok(source_excerpt(&text, line, radius))
    }

    fn check(&self, cwd: &Path) -> Availability {
        self.check_cancellable(cwd, None).unwrap_or(Availability {
            ok: false,
            detail: "git unavailable",
        })
    }

    fn caller_evidence(
        &self,
        request: EvidenceRequest<'_>,
    ) -> Result<CallerEvidence, ProviderError> {
        let EvidenceRequest {
            input,
            files,
            symbols,
            symbols_complete,
            chunk,
            limits,
            cancelled,
            risk_report,
        } = request;
        process::check(cancelled)?;
        let mut selected = Vec::new();
        let mut seen = BTreeSet::new();
        let mut add = |file: &str, symbol: &str, line, unsupported| {
            if !files.iter().any(|wanted| wanted == file) {
                return;
            }
            let key = (file.to_owned(), symbol.to_owned(), line);
            if line == 0 && seen.iter().any(|(f, s, _)| f == file && s == symbol) {
                return;
            }
            if line != 0 && seen.remove(&(file.to_owned(), symbol.to_owned(), 0)) {
                selected.retain(|(f, s, n, _)| !(f == file && s == symbol && *n == 0));
            }
            if seen.insert(key) {
                selected.push((file.to_owned(), symbol.to_owned(), line, unsupported));
            }
        };
        for symbol in symbols {
            process::check(cancelled)?;
            add(&symbol.file, &symbol.symbol, symbol.line, false);
        }
        if !files.is_empty() && (chunk.is_none() || !symbols_complete) {
            let hunks = chunk.map_or(input.hunks.as_slice(), |chunk| &chunk.input.hunks);
            let ranges = chunk.and_then(|chunk| match &chunk.work {
                ChunkWork::Body { ranges, .. } => Some(ranges),
                _ => None,
            });
            let includes_line =
                |line| ranges.is_none_or(|ranges| ranges.iter().any(|range| range.contains(line)));
            for hunk in hunks.iter().filter(|hunk| files.contains(&hunk.file)) {
                process::check(cancelled)?;
                let mut line = hunk.new_start;
                for row in hunk.text.lines() {
                    process::check(cancelled)?;
                    if includes_line(line) {
                        if let Some(m) = EXPORT.captures(row) {
                            add(&hunk.file, &m[2], line, false);
                        } else if EXPORT_ANY.is_match(row) {
                            add(&hunk.file, "<unsupported export>", line, true);
                        }
                    }
                    if row.starts_with(['+', ' ']) {
                        line = line.saturating_add(1);
                    }
                }
            }
            let scoped;
            let risk_input =
                if !input.changed_files.is_empty() && input.changed_files.len() <= MAX_ENTRIES {
                    input
                } else {
                    scoped = input.with_changes(
                        hunks
                            .iter()
                            .filter(|h| files.contains(&h.file))
                            .cloned()
                            .collect(),
                        files.to_vec(),
                    );
                    &scoped
                };
            let discovered;
            let risk = if risk_input == input
                && risk_report.is_some_and(|report| report.status != Status::Unavailable)
            {
                risk_report
            } else {
                let result = if chunk.is_some() {
                    self.fallback_risk_report(input, risk_input, cancelled)
                } else {
                    self.risk_report_cancellable(risk_input, cancelled)
                };
                process::check(cancelled)?;
                discovered = result.ok();
                discovered.as_ref()
            };
            if let Some(report) = risk {
                let mut entries: Vec<_> = report.entries.iter().collect();
                entries.sort_by_key(|entry| match entry.priority {
                    RiskPriority::High => 0,
                    RiskPriority::Medium => 1,
                    RiskPriority::Low => 2,
                });
                for entry in entries {
                    process::check(cancelled)?;
                    if !files.contains(&entry.file) || !IDENT.is_match(&entry.symbol) {
                        continue;
                    }
                    if chunk.is_some() {
                        // A risk hint has no location. Keep it only if its source
                        // declaration belongs to this chunk, not a sibling hunk.
                        let (symbol, location) = risk_symbol(&entry.file, &risk_input.hunks);
                        let owned = match location {
                            Some((hunk, line)) => hunks.contains(hunk) && includes_line(line),
                            // Preserve filename-based hints when the chunk owns the
                            // whole file diff (including file-only changes).
                            None => {
                                ranges.is_none()
                                    && input
                                        .hunks
                                        .iter()
                                        .all(|hunk| hunk.file != entry.file || hunks.contains(hunk))
                            }
                        };
                        if symbol != entry.symbol || !owned {
                            continue;
                        }
                    }
                    add(&entry.file, &entry.symbol, 0, false);
                }
            }
        }
        process::check(cancelled)?;
        if selected.is_empty() {
            return Ok(CallerEvidence {
                status: CallerStatus::Unavailable,
                sites: Vec::new(),
                symbols: Vec::new(),
                omitted_symbols: 0,
                graph_verified: false,
                inventory: None,
                suppressed: false,
            }
            .bound(limits));
        }
        let omitted_symbols = selected.len().saturating_sub(limits.max_symbols);
        let mut symbols = Vec::new();
        let cwd = Path::new(&input.cwd);
        let test_chunk = files.iter().all(|f| TEST.is_match(f));
        for (file, symbol, declaration, unsupported) in
            selected.into_iter().take(limits.max_symbols)
        {
            process::check(cancelled)?;
            let mut row = PackCallerSymbol {
                file: file.clone(),
                symbol: symbol.clone(),
                declaration_line: declaration,
                sites: vec![],
                truncated: false,
                missing: true,
                note: None,
            };
            if unsupported || !IDENT.is_match(&symbol) || !cwd.is_absolute() {
                row.note = Some("unsupported export".into());
                symbols.push(row);
                continue;
            }
            if declaration == 0 {
                row.note = Some("declaration location unavailable".into());
            }
            let options = GitOptions {
                cancelled,
                ..git_options(PROVIDER_READ_CAP_BYTES)
            };
            let raw = match self.git.text(
                cwd,
                &[
                    "grep",
                    "-I",
                    "--no-recurse-submodules",
                    "-n",
                    "-w",
                    "-F",
                    "-e",
                    &symbol,
                    "--",
                    ".",
                ],
                options,
            ) {
                Ok(Some(raw)) => raw,
                Err(GitError::Exit { code: 1, .. }) => String::new(),
                Err(err) if err.is_cancelled() => return Err(err.into()),
                _ => {
                    row.note = Some("git grep unavailable".into());
                    symbols.push(row);
                    continue;
                }
            };
            let candidates = caller_rows(cwd, &raw, &row, test_chunk, cancelled)?;
            row.truncated = candidates.partial;
            for (path, line) in candidates.sites {
                process::check(cancelled)?;
                let text = source_excerpt(&candidates.sources[path], line, 8);
                if text.len() > limits.max_bytes {
                    row.truncated = true;
                    continue;
                }
                row.sites.push(PackCallerSite {
                    file: path.into(),
                    line,
                    excerpt: text,
                });
            }
            row.missing = row.sites.is_empty() || declaration == 0;
            symbols.push(row);
        }
        process::check(cancelled)?;
        Ok(CallerEvidence {
            // Text matches are hints, never complete caller coverage.
            status: CallerStatus::Partial,
            sites: vec![],
            symbols,
            omitted_symbols,
            graph_verified: false,
            inventory: None,
            suppressed: false,
        }
        .bound(limits))
    }
}

fn clean_files<'a>(paths: impl Iterator<Item = &'a str>) -> BTreeSet<String> {
    paths
        .filter(|p| safe_source_path(p))
        .map(str::to_owned)
        .collect()
}

fn risk_symbol<'a>(file: &'a str, hunks: &'a [DiffHunk]) -> (&'a str, Option<(&'a DiffHunk, u64)>) {
    let Some((hunk, name)) = hunks
        .iter()
        .find(|hunk| hunk.file == file)
        .and_then(|hunk| {
            DECL.captures(&hunk.text)
                .and_then(|m| m.get(1))
                .map(|name| (hunk, name))
        })
    else {
        return (stem(file), None);
    };
    let line = hunk.text[..name.start()]
        .lines()
        .filter(|row| row.starts_with(['+', ' ']))
        .count()
        .saturating_sub(1) as u64;
    (
        name.as_str(),
        Some((hunk, hunk.new_start.saturating_add(line))),
    )
}

fn stem(file: &str) -> &str {
    let basename = file.rsplit('/').next().unwrap_or(file);
    basename
        .rsplit_once('.')
        .filter(|(_, ext)| !ext.is_empty())
        .map_or(basename, |(stem, _)| stem)
}

fn discover_tests(cwd: &Path, cancelled: process::Cancel<'_>) -> io::Result<Vec<String>> {
    let mut queue = vec![String::new()];
    let mut out = Vec::new();

    while let Some(dir) = queue.pop() {
        process::check(cancelled)?;
        for entry in std::fs::read_dir(cwd.join(&dir))? {
            process::check(cancelled)?;
            let entry = entry?;
            let name = entry.file_name();
            let Some(name) = name.to_str() else {
                continue;
            };
            if matches!(name, ".git" | "node_modules") {
                continue;
            }
            let rel = if dir.is_empty() {
                name.to_owned()
            } else {
                format!("{dir}/{name}")
            };
            let kind = entry.file_type()?;
            if kind.is_dir() {
                queue.push(rel);
            } else if kind.is_file()
                && (TEST_SUFFIX.is_match(&rel)
                    || matches!(rel.split('/').next(), Some("test" | "tests" | "spec")))
            {
                out.push(rel);
            }
        }
    }
    Ok(out)
}

fn has_named_test(file: &str, tests: &[String]) -> bool {
    let base = stem(file);
    let dir = file.rsplit_once('/').map(|(dir, _)| format!("{dir}/"));
    !base.is_empty()
        && tests.iter().any(|t| {
            let name = stem(t);
            name == base
                || name.strip_suffix(".test") == Some(base)
                || name.strip_suffix(".spec") == Some(base)
                || (dir.as_ref().is_some_and(|d| t.starts_with(d)) && TEST_SUFFIX.is_match(t))
        })
}

fn source_excerpt(source: &str, line: u64, radius: u64) -> String {
    let start = line.saturating_sub(radius).max(1);
    let end = line.saturating_add(radius);
    let mut out = String::new();
    for (i, text) in source.split('\n').enumerate().skip((start - 1) as usize) {
        let n = i as u64 + 1;
        if n > end {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str(&format!("{n}: {}", text.strip_suffix('\r').unwrap_or(text)));
        if out.len() > PROVIDER_READ_CAP_BYTES {
            break;
        }
    }
    bound_provider_text(out, PROVIDER_READ_CAP_BYTES)
}

pub(super) fn search_row(row: &str) -> Option<(&str, u64, &str)> {
    for (i, _) in row.match_indices(':') {
        let Some((line, text)) = row[i + 1..].split_once(':') else {
            break;
        };
        if let Ok(line) = line.parse::<u64>()
            && line > 0
        {
            return Some((&row[..i], line, text));
        }
    }
    None
}
