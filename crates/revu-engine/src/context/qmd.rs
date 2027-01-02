use super::process::{Cancel, capture, capture_streams_observing_spawn, check};
use crate::{
    cli::local_repo::{qmd_main_root, qmd_repo_identity},
    input::{
        chunk::{ChunkWork, ReviewChunk, js_cmp, sha256},
        git::{Git, GitOptions},
    },
    memory::learnings::clip_utf16,
};
use revu_core::{
    child_env::{ChildEnv, allowlisted_env, checkout_root, resolve_trusted_program},
    config::{MAX_QMD_COLLECTIONS, valid_qmd_collection},
    control::js_whitespace,
    path::expand_path,
    types::{QmdReport, QmdStatus, ReviewInput},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use std::{
    collections::{BTreeMap, BTreeSet, HashSet},
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    time::{Duration, Instant},
};

mod collections;
#[cfg(test)]
mod evaluation;
mod query;

pub use collections::{QmdCollections, discover_collections};

pub const QMD_RESULT_LIMIT: usize = 5;
pub const QMD_QUERY_MAX_BYTES: usize = 1_000;
pub const QMD_EVIDENCE_MAX_BYTES: usize = 8_000;
pub const QMD_RAW_STDOUT_MAX_BYTES: usize = 16_000;
pub const QMD_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_QUERIES: usize = 3;
const MAX_PASSAGES: usize = 3;
const MIN_SCORE: f64 = 0.20;
const EMPTY_PAYLOAD_BYTES: usize = "{\"hits\":[]}".len();

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct QmdHit {
    pub uri: String,
    pub title: String,
    pub snippet: String,
    pub context: String,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QmdEvidence {
    pub hits: Vec<QmdHit>,
    pub digest: String,
}

/// A nonempty, validated set of collection arguments for one repository.
#[derive(Debug)]
pub struct QmdScope {
    names: Vec<String>,
    project: Option<PathBuf>,
}

#[derive(Debug)]
pub struct QmdScopeError {
    pub status: QmdStatus,
    pub project: Option<PathBuf>,
}

impl From<QmdStatus> for QmdScopeError {
    fn from(status: QmdStatus) -> Self {
        Self {
            status,
            project: None,
        }
    }
}

impl QmdScope {
    pub fn new(names: Vec<String>) -> Option<Self> {
        ((1..=MAX_QMD_COLLECTIONS).contains(&names.len())
            && names.iter().all(|name| valid_qmd_collection(name)))
        .then_some(Self {
            names,
            project: None,
        })
    }

    pub fn resolve(
        host_context: &Value,
        git: &Git,
        cwd: &Path,
        expected_repo: Option<&str>,
        options: GitOptions<'_>,
        env: &ChildEnv,
    ) -> Result<Self, QmdScopeError> {
        use QmdStatus::{Unavailable, Unmapped};
        if host_context["qmd"] != true {
            return Err(Unmapped.into());
        }
        let repo = qmd_repo_identity(git, cwd, options).ok_or(Unmapped)?;
        if expected_repo.is_some_and(|expected| expected != repo) {
            return Err(Unmapped.into());
        }
        if let Some(root) = qmd_main_root(git, cwd, options).map_err(|_| Unavailable)?
            && let Some(scope) = Self::project_scope(&root, git, options, env)?
        {
            return Ok(scope);
        }
        let names = host_context["qmd_collections"][&repo]
            .as_array()
            .ok_or(Unmapped)?;
        Self::new(
            names
                .iter()
                .map(|name| name.as_str().map(str::to_owned))
                .collect::<Option<_>>()
                .ok_or(Unmapped)?,
        )
        .ok_or(Unmapped.into())
    }

    fn project_scope(
        root: &Path,
        git: &Git,
        options: GitOptions<'_>,
        env: &ChildEnv,
    ) -> Result<Option<Self>, QmdScopeError> {
        let dir = root.join(".qmd");
        let config = [dir.join("index.yaml"), dir.join("index.yml")];
        let Some(file) = config.iter().find(|file| {
            file.try_exists()
                .unwrap_or_else(|e| e.kind() != io::ErrorKind::NotADirectory)
        }) else {
            return Ok(None);
        };
        let error = |status| QmdScopeError {
            status,
            project: Some(dir.clone()),
        };
        let args = ["ls-files", "-z", "--", ":(top,icase,literal).qmd"];
        let limits = GitOptions {
            stdout_limit: Some(16_384),
            stderr_limit: None, // Only stdout overflow proves there are tracked paths.
            timeout: options.timeout.or(Some(QMD_TIMEOUT)),
            ..options
        };
        match git.bytes(root, &args, limits) {
            Ok(Some(tracked)) if tracked.is_empty() => {}
            Ok(_) => return Ok(None),
            Err(_) => return Err(error(QmdStatus::Unavailable)),
        }
        let home = env.get(OsStr::new("HOME")).map(Path::new);
        let names = project_collections(root, &dir, file, home).map_err(error)?;
        Ok(Some(Self {
            names,
            project: Some(dir),
        }))
    }

    pub fn collections(&self) -> &[String] {
        &self.names
    }

    pub fn project(&self) -> Option<&Path> {
        self.project.as_deref()
    }

    fn index_exists(&self, env: &ChildEnv) -> bool {
        match self.project() {
            Some(dir) => project_index_exists(dir),
            None => host_index_exists(env),
        }
    }
}

fn project_index_exists(dir: &Path) -> bool {
    dir.join("index.sqlite")
        .symlink_metadata()
        .is_ok_and(|meta| meta.is_file())
}

fn project_collections(
    root: &Path,
    dir: &Path,
    config: &Path,
    home: Option<&Path>,
) -> Result<Vec<String>, QmdStatus> {
    #[derive(Deserialize)]
    struct Index {
        #[serde(default)]
        collections: BTreeMap<String, Collection>,
    }
    #[derive(Deserialize)]
    struct Collection {
        path: String,
    }

    if !dir.symlink_metadata().is_ok_and(|meta| meta.is_dir())
        || !config.is_file()
        || !project_index_exists(dir)
    {
        return Err(QmdStatus::Unavailable);
    }
    let bytes = fs::read(config).map_err(|_| QmdStatus::Unavailable)?;
    let index: Index = serde_yaml_ng::from_slice(&bytes).map_err(|_| QmdStatus::Unavailable)?;
    let mut names = Vec::new();
    for (name, collection) in index.collections {
        if !valid_qmd_collection(&name) || collection.path.is_empty() {
            continue;
        }
        let Ok(folder) = expand_path(&collection.path, home, root).canonicalize() else {
            continue;
        };
        if !folder.is_dir() || !folder.starts_with(root) {
            continue;
        }
        // Both a nested checkout and a linked worktree have a .git entry.
        let mut ancestors = folder.ancestors().take_while(|path| *path != root);
        if ancestors.all(|path| {
            matches!(path.join(".git").symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound)
        }) {
            names.push(name);
        }
    }
    match names.len() {
        0 => Err(QmdStatus::Unmapped),
        1..=MAX_QMD_COLLECTIONS => Ok(names),
        _ => Err(QmdStatus::Unavailable),
    }
}

pub struct QmdOptions<'a> {
    pub scope: &'a QmdScope,
    pub executable: &'a OsStr,
    pub env: &'a ChildEnv,
    pub timeout: Duration,
    pub cancelled: Cancel<'a>,
}

pub fn qmd_evidence(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    warn: impl FnMut(&str),
) -> io::Result<Option<QmdEvidence>> {
    Ok(evidence_only(qmd_retrieve(input, options)?, warn))
}

#[cfg(feature = "test-support")]
pub fn qmd_evidence_observing_spawn(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    warn: impl FnMut(&str),
    spawned: impl FnOnce(u32),
) -> io::Result<Option<QmdEvidence>> {
    let mut spawned = Some(spawned);
    Ok(evidence_only(
        retrieve(input, options, |pid| {
            if let Some(observer) = spawned.take() {
                observer(pid);
            }
        })?,
        warn,
    ))
}

fn evidence_only(mut result: QmdRetrieval, mut warn: impl FnMut(&str)) -> Option<QmdEvidence> {
    if matches!(
        result.report.status,
        QmdStatus::Unavailable | QmdStatus::Timeout
    ) {
        warn("qmd context unavailable: unavailable or malformed");
    }
    select_hits(
        result.topics.iter().flat_map(|topic| &topic.hits),
        &mut result.report.truncated,
    )
}

#[derive(Default)]
pub struct QmdRetrieval {
    topics: Vec<TopicHits>,
    pub report: QmdReport,
}

struct TopicHits {
    files: BTreeSet<String>,
    hits: Vec<RankedHit>,
}

impl QmdRetrieval {
    /// Select a prompt's evidence and accumulate any passage-limit truncation.
    pub fn for_files(&mut self, files: &[String]) -> Option<QmdEvidence> {
        select_hits(
            self.topics
                .iter()
                .filter(|topic| files.iter().any(|file| topic.files.contains(file)))
                .flat_map(|topic| &topic.hits),
            &mut self.report.truncated,
        )
    }

    pub(crate) fn for_chunks<'a>(
        &mut self,
        chunks: impl IntoIterator<Item = &'a ReviewChunk>,
    ) -> BTreeMap<String, QmdEvidence> {
        let mut evidence = BTreeMap::new();
        let mut seen = BTreeSet::new();
        for chunk in chunks {
            let wire = &chunk.chunk.wire;
            if matches!(chunk.work, ChunkWork::Ordinary { .. })
                && seen.insert(&wire.id)
                && let Some(hits) = self.for_files(&wire.files)
            {
                evidence.insert(wire.id.clone(), hits);
            }
        }
        evidence
    }
}

/// Inclusion across dispatched prompts, independent of retrieval counts.
#[derive(Default)]
pub(crate) struct QmdInclusion {
    chunks: BTreeSet<usize>,
    passages: HashSet<QmdHit>,
    bytes: usize,
}

impl QmdInclusion {
    pub(crate) fn record(&mut self, chunk_index: usize, evidence: &QmdEvidence, bytes: usize) {
        if self.chunks.insert(chunk_index) {
            self.passages.extend(evidence.hits.iter().cloned());
            self.bytes += bytes;
        }
    }

    pub(crate) fn counts(&self) -> (usize, usize) {
        (self.passages.len(), self.bytes)
    }
}

/// Retrieve evidence for already-filtered paths and hunks.
pub fn qmd_retrieve(input: &ReviewInput, options: QmdOptions<'_>) -> io::Result<QmdRetrieval> {
    retrieve(input, options, |_| {})
}

fn retrieve(
    input: &ReviewInput,
    options: QmdOptions<'_>,
    mut spawned: impl FnMut(u32),
) -> io::Result<QmdRetrieval> {
    let start = Instant::now();
    check(options.cancelled)?;
    let (queries, truncated) = query::build(input);
    let mut report = QmdReport {
        truncated,
        status: QmdStatus::NoHits,
        ..QmdReport::default()
    };
    let mut topics = Vec::new();
    if !queries.is_empty() && !options.scope.index_exists(options.env) {
        report.status = QmdStatus::Unavailable;
    } else {
        let mut raw_left = QMD_RAW_STDOUT_MAX_BYTES;
        let reviewed = checkout_root(Path::new(&input.cwd));
        let project = options.scope.project();
        let project_root = project.map(checkout_root);
        let mut roots = vec![reviewed.as_path(), Path::new(&input.repo)];
        roots.extend(project_root.as_deref());
        for topic in queries {
            check(options.cancelled)?;
            let remaining = options.timeout.saturating_sub(start.elapsed());
            if remaining.is_zero() {
                report.status = QmdStatus::Timeout;
                break;
            }
            if raw_left == 0 {
                report.truncated = true;
                report.status = QmdStatus::Unavailable;
                break;
            }
            report.queries += 1;
            let Some(mut command) = host_command(options.executable, options.env, project, &roots)
            else {
                report.status = QmdStatus::Unavailable;
                break;
            };
            command
                .args(["search", "--json", "-n"])
                .arg(QMD_RESULT_LIMIT.to_string());
            for collection in options.scope.collections() {
                command.args(["-c", collection]);
            }
            command.args(["--", &topic.text]);
            match capture_streams_observing_spawn(
                &mut command,
                remaining,
                raw_left,
                options.cancelled,
                false,
                &mut spawned,
            ) {
                Ok((status, raw, _, false)) if status.success() => {
                    raw_left -= raw.len();
                    if let Some(hits) = topic_hits(topic, &raw, options.scope, &mut report) {
                        topics.push(hits);
                        continue;
                    }
                    report.status = QmdStatus::Unavailable;
                }
                Ok((_, _, _, overflow)) => {
                    report.truncated |= overflow;
                    report.status = QmdStatus::Unavailable;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => return Err(e),
                Err(e) if e.kind() == io::ErrorKind::TimedOut => report.status = QmdStatus::Timeout,
                Err(_) => report.status = QmdStatus::Unavailable,
            }
            break;
        }
    }
    if report.status == QmdStatus::NoHits {
        if topics
            .iter()
            .flat_map(|topic| &topic.hits)
            .any(|hit| hit.key.len() + EMPTY_PAYLOAD_BYTES <= QMD_EVIDENCE_MAX_BYTES)
        {
            report.status = QmdStatus::Success;
        }
    } else {
        topics.clear();
    }
    check(options.cancelled)?;
    report.elapsed_ms = start.elapsed().as_millis().try_into().unwrap_or(u64::MAX);
    Ok(QmdRetrieval { topics, report })
}

fn host_command(
    executable: &OsStr,
    env: &ChildEnv,
    project: Option<&Path>,
    roots: &[&Path],
) -> Option<Command> {
    let mut env = allowlisted_env(
        |key| env.get(OsStr::new(key)).cloned(),
        &["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "QMD_CONFIG_DIR"],
    );
    let (executable, path) = resolve_trusted_program(executable, env.get("PATH")?, roots)?;
    env.insert("PATH", path);
    let mut command = Command::new(executable);
    command.env_clear().envs(env);
    if let Some(dir) = project {
        command.current_dir(dir).env_remove("QMD_CONFIG_DIR");
    } else {
        command.current_dir("/").args(["--index", "index"]);
    }
    Some(command)
}

// Match the named index used by host_command without asking QMD to open it:
// even a search or collection listing would initialize a missing database.
fn host_index_exists(env: &ChildEnv) -> bool {
    let path = |name| env.get(OsStr::new(name)).filter(|value| !value.is_empty());
    let cache = path("XDG_CACHE_HOME")
        .map(|dir| Path::new("/").join(dir))
        .or_else(|| path("HOME").map(|home| Path::new("/").join(home).join(".cache")));
    cache.is_some_and(|dir| dir.join("qmd/index.sqlite").is_file())
}

pub enum QmdCollectionHealth {
    Unavailable,
    Available(Option<usize>),
}

/// Inspect only an authorized collection. Discard all subprocess text.
pub fn collection_health(options: &QmdOptions<'_>, collection: &str) -> QmdCollectionHealth {
    use QmdCollectionHealth::{Available, Unavailable};
    if !options
        .scope
        .collections()
        .iter()
        .any(|name| name == collection)
        || !options.scope.index_exists(options.env)
    {
        return Unavailable;
    }
    let project = options.scope.project();
    let root = project.map(checkout_root);
    let roots = root.as_deref();
    let run = |args: &[&str]| {
        let mut command = host_command(options.executable, options.env, project, roots.as_slice())
            .ok_or(io::ErrorKind::NotFound)?;
        capture(
            command.args(args),
            options.timeout,
            QMD_RAW_STDOUT_MAX_BYTES,
            options.cancelled,
        )
    };
    let Ok((status, bytes, truncated)) = run(&["ls", collection]) else {
        return Unavailable;
    };
    if truncated {
        return match run(&["collection", "show", collection]) {
            Ok((status, _, false)) if status.success() => Available(None),
            _ => Unavailable,
        };
    }
    if !status.success() {
        return Unavailable;
    }
    let count = std::str::from_utf8(&bytes).ok().and_then(|text| {
        if text.trim_end() == format!("No files found in collection: {collection}") {
            return Some(0);
        }
        let prefix = format!("  qmd://{collection}/");
        let mut count = 0;
        for line in text.lines() {
            let (metadata, path) = line.split_once(&prefix)?;
            if metadata.is_empty() || path.is_empty() {
                return None;
            }
            count += 1;
        }
        (count > 0).then_some(count)
    });
    Available(count)
}

fn topic_hits(
    topic: query::Topic<'_>,
    raw: &[u8],
    scope: &QmdScope,
    report: &mut QmdReport,
) -> Option<TopicHits> {
    let rows = parse_rows(raw)?;
    report.returned_hits += rows.len();
    Some(TopicHits {
        files: topic.files.into_iter().map(str::to_owned).collect(),
        hits: rows
            .iter()
            .filter_map(|row| ranked_hit(row, scope))
            .collect(),
    })
}

fn parse_rows(raw: &[u8]) -> Option<Vec<Value>> {
    let rows = match serde_json::from_slice(raw).ok()? {
        Value::Array(rows) => rows,
        Value::Object(mut obj) => match obj.remove("results")? {
            Value::Array(rows) => rows,
            _ => return None,
        },
        _ => return None,
    };
    // A malformed row makes the response unusable, unlike a row rejected on merit.
    // QMD may omit the snippet; such a row is only skipped.
    rows.iter()
        .all(|row| {
            row["file"].is_string()
                && row["score"].is_number()
                && row.get("snippet").is_none_or(Value::is_string)
        })
        .then_some(rows)
}

struct RankedHit {
    score: f64,
    key: String,
    hit: QmdHit,
    clipped: bool,
}

fn ranked_hit(row: &Value, scope: &QmdScope) -> Option<RankedHit> {
    let score = row.get("score")?.as_f64()?;
    let field = |name| row.get(name).and_then(Value::as_str).unwrap_or_default();
    let file = field("file");
    if !(MIN_SCORE..=1.0).contains(&score) || !authorized_uri(file, scope) {
        return None;
    }
    let (title, title_clipped) = clean(field("title"), 300);
    let (snippet, snippet_clipped) = clean(field("snippet"), 2000);
    if snippet.is_empty() {
        return None;
    }
    let hit = QmdHit {
        uri: file.into(),
        title,
        snippet,
        context: String::new(),
    };
    Some(RankedHit {
        score,
        key: serde_json::to_string(&hit).ok()?,
        hit,
        clipped: title_clipped || snippet_clipped,
    })
}

fn select_hits<'a>(
    ranked: impl Iterator<Item = &'a RankedHit>,
    truncated: &mut bool,
) -> Option<QmdEvidence> {
    let mut ranked: Vec<_> = ranked.collect();
    ranked.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| js_cmp(&a.key, &b.key))
            .then_with(|| a.clipped.cmp(&b.clipped))
    });
    let mut hits = Vec::new();
    let mut keys = Vec::new();
    let mut seen = BTreeSet::new();
    let mut bytes = EMPTY_PAYLOAD_BYTES;
    for RankedHit {
        key, hit, clipped, ..
    } in ranked
    {
        if seen.contains(&hit.uri) {
            continue;
        }
        let cost = key.len() + usize::from(!hits.is_empty());
        if hits.len() == MAX_PASSAGES {
            *truncated = true;
            break;
        }
        // One oversized passage must not hide smaller ones that still fit.
        if bytes + cost > QMD_EVIDENCE_MAX_BYTES {
            *truncated = true;
            continue;
        }
        seen.insert(hit.uri.clone());
        *truncated |= clipped;
        bytes += cost;
        hits.push(hit.clone());
        keys.push(key.as_str());
    }
    if hits.is_empty() {
        return None;
    }
    let payload = format!("{{\"hits\":[{}]}}", keys.join(","));
    Some(QmdEvidence {
        hits,
        digest: sha256(payload),
    })
}

fn authorized_uri(uri: &str, scope: &QmdScope) -> bool {
    let Some((collection, path)) = uri
        .strip_prefix("qmd://")
        .and_then(|rest| rest.split_once('/'))
    else {
        return false;
    };
    // QMD prints filenames literally, so `#`, `?` and `%` are ordinary characters.
    // Still refuse escapes that a later decoder could read as path syntax.
    let lower = path.to_ascii_lowercase();
    scope.collections().iter().any(|name| name == collection)
        && uri.encode_utf16().count() <= 1000
        && !path.chars().any(char::is_control)
        && !path.contains(['\\', '`', '<', '>'])
        && !["%2e", "%2f", "%5c"]
            .iter()
            .any(|escape| lower.contains(escape))
        && path
            .split('/')
            .all(|part| !matches!(part.trim_matches(js_whitespace), "" | "." | ".."))
}

fn clean(value: &str, max: usize) -> (String, bool) {
    let value: String = value
        .chars()
        .map(|c| if c.is_ascii_control() { ' ' } else { c })
        .collect();
    let value = value
        .replace("<!--", "< !--")
        .replace("-->", "-- >")
        .replace("```", "` ` `");
    let trimmed = value.trim_matches(js_whitespace);
    let clipped = clip_utf16(trimmed, max);
    (clipped.into(), clipped.len() < trimmed.len())
}
