//! TypeScript-compatible YAML records and canonical, serialized mutations.

use std::{
    collections::{BTreeMap, HashSet},
    fs::{self, File},
    io::{self, Read, Write},
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use revu_core::{
    config::ConfigError,
    control::js_whitespace,
    types::{Learning, LearningKind, LearningScope, LearningSource},
};
use rusqlite::{Connection, OpenFlags, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;

use super::learning_context::LearningMode;
use crate::rules::config::PathGlob;

pub const LEARNING_STORE_MAX_BYTES: usize = 1_000_000;
const MAX_STATEMENT: usize = 300;

#[derive(Debug, Error)]
pub enum LearningError {
    #[error("{0}")]
    Invalid(String),
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error("learning store lock unavailable")]
    Sqlite(#[from] rusqlite::Error),
    #[error(transparent)]
    Configuration(#[from] ConfigError),
    #[error("learning write outcome uncertain: {0}")]
    Uncertain(io::Error),
}

fn invalid(message: impl Into<String>) -> LearningError {
    LearningError::Invalid(message.into())
}

#[derive(Debug, Default)]
pub struct LearningLoad {
    pub learnings: Vec<Learning>,
    pub diagnostics: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct LearningStore {
    path: PathBuf,
}

#[derive(Debug, Clone)]
pub struct LearningIntent {
    pub learning: Learning,
    pub record_hash: String,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum EnsureResult {
    Written,
    Present,
    Conflict,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum RemoveResult {
    Removed,
    Absent,
    Changed,
}

#[derive(Debug, Clone)]
pub struct AddLearning {
    pub kind: LearningKind,
    pub scope: LearningScope,
    pub pattern: String,
    pub rule_id: Option<String>,
    pub aliases: Option<Vec<String>>,
    pub statement: String,
    pub source: LearningSource,
}

impl From<Learning> for AddLearning {
    fn from(learning: Learning) -> Self {
        Self {
            kind: learning.kind,
            scope: learning.scope,
            pattern: learning.pattern,
            rule_id: learning.rule_id,
            aliases: learning.aliases,
            statement: learning.statement,
            source: learning.source,
        }
    }
}

#[derive(Debug, Default)]
pub struct LearningEdit {
    pub scope: Option<LearningScope>,
    pub pattern: Option<String>,
    pub rule_id: Option<Option<String>>,
    pub aliases: Option<Option<Vec<String>>>,
    pub statement: Option<String>,
}

/// Minted only while a SQLite transaction is held. Neither constructible nor escapable.
pub struct LearningLock<'a> {
    path: &'a Path,
}

impl LearningStore {
    pub fn new(path: &Path) -> io::Result<Self> {
        Ok(Self {
            path: lexical_absolute(path)?,
        })
    }

    pub fn for_repo(
        mode: LearningMode,
        key: &str,
        root: &Path,
        config_home: &Path,
    ) -> Result<Self, LearningError> {
        let path = match mode {
            LearningMode::Repo => root.join(".revu/learnings.yaml"),
            LearningMode::User => config_home
                .join("revu/learnings")
                .join(format!("{}.yaml", encode_repo_key(key)?)),
        };
        Ok(Self::new(&path)?)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> LearningLoad {
        match read_text(&self.path)
            .and_then(|text| text.as_deref().map_or_else(|| Ok(Vec::new()), yaml_list))
        {
            Ok(rows) => {
                let mut result = LearningLoad::default();
                for (index, value) in rows.into_iter().enumerate() {
                    match parse_record(value) {
                        Ok(record) => result.learnings.push(record),
                        Err(error) if result.diagnostics.len() < 20 => {
                            result.diagnostics.push(format!("entry {index}: {error}"))
                        }
                        Err(_) => (),
                    }
                }
                sort(&mut result.learnings);
                result
            }
            Err(error) => LearningLoad {
                learnings: Vec::new(),
                diagnostics: vec![bound_error(error)],
            },
        }
    }

    pub fn read_strict_snapshot(&self) -> Result<(Option<String>, Vec<Learning>), LearningError> {
        snapshot(&self.path)
    }

    pub fn read_strict_snapshot_locked(
        &self,
        lock: &LearningLock<'_>,
    ) -> Result<(Option<String>, Vec<Learning>), LearningError> {
        snapshot(self.checked_path(lock)?)
    }

    pub fn match_many(&self, files: &[String], rule: Option<&str>) -> Vec<Learning> {
        Self::match_loaded(&self.load().learnings, files, rule)
    }

    pub fn match_loaded(
        learnings: &[Learning],
        files: &[String],
        rule: Option<&str>,
    ) -> Vec<Learning> {
        let patterns: Vec<_> = learnings
            .iter()
            .filter_map(|l| {
                let compatible = rule.is_none_or(|id| {
                    l.rule_id.as_deref().is_none_or(|r| r == id)
                        || l.aliases
                            .as_ref()
                            .is_some_and(|a| a.iter().any(|alias| alias == id))
                });
                if !compatible {
                    return None;
                }
                PathGlob::new(&l.pattern).ok().map(|pattern| (l, pattern))
            })
            .collect();
        let mut matched = BTreeMap::new();
        for path in files.iter().filter_map(|file| normalize_file(file)) {
            for (learning, pattern) in &patterns {
                if pattern.matches(&path) {
                    matched.insert(&learning.id, *learning);
                }
            }
        }
        matched.into_values().cloned().collect()
    }

    pub fn with_lock<T>(
        &self,
        callback: impl FnOnce(&LearningLock<'_>) -> Result<T, LearningError>,
    ) -> Result<T, LearningError> {
        let path = canonical_learning_path(&self.path)?;
        with_filesystem_lock(&path, || callback(&LearningLock { path: &path }))
    }

    fn checked_path<'a>(&self, lock: &'a LearningLock<'_>) -> Result<&'a Path, LearningError> {
        if canonical_learning_path(&self.path)? != lock.path {
            return Err(invalid("invalid learning mutation lock"));
        }
        Ok(lock.path)
    }

    pub fn add(&self, input: AddLearning) -> Result<Learning, LearningError> {
        self.add_at(input, &now())
    }

    pub fn add_at(&self, input: AddLearning, created: &str) -> Result<Learning, LearningError> {
        let mut candidate = Learning {
            id: "L-0000".into(),
            kind: input.kind,
            scope: input.scope,
            pattern: input.pattern,
            rule_id: input.rule_id,
            aliases: input.aliases,
            statement: sanitize(&input.statement)?,
            source: input.source,
            hits: 0,
            last_hit: None,
            created: created.into(),
        };
        validate(&candidate)?;
        self.with_lock(|lock| {
            let (_, mut rows) = snapshot(lock.path)?;
            if let Some(row) = rows
                .iter()
                .find(|row| row.source.thread == candidate.source.thread)
            {
                return Ok(row.clone());
            }
            let next = rows
                .iter()
                .filter_map(|row| row.id[2..].parse::<u32>().ok())
                .max()
                .unwrap_or(0)
                + 1;
            if next > 9999 {
                return Err(invalid("learning id space exhausted"));
            }
            candidate.id = format!("L-{next:04}");
            rows.push(candidate.clone());
            write_records(lock.path, rows)?;
            Ok(candidate)
        })
    }

    pub fn record_hits(&self, ids: &[&str]) -> Result<(), LearningError> {
        self.record_hits_at(ids, &now())
    }

    pub fn record_hits_at(&self, ids: &[&str], at: &str) -> Result<(), LearningError> {
        let mut counts = BTreeMap::new();
        for &id in ids {
            validate_id(id)?;
            *counts.entry(id).or_insert(0u64) += 1;
        }
        if counts.is_empty() {
            return Ok(());
        }
        self.with_lock(|lock| {
            let (_, mut rows) = snapshot(lock.path)?;
            let mut changed = false;
            for row in &mut rows {
                if let Some(count) = counts.get(row.id.as_str()) {
                    row.hits = row
                        .hits
                        .checked_add(*count)
                        .ok_or_else(|| invalid("invalid hits"))?;
                    row.last_hit = Some(at.into());
                    changed = true;
                }
            }
            if changed {
                write_records(lock.path, rows)?;
            }
            Ok(())
        })
    }

    pub fn remove(&self, id: &str) -> Result<(), LearningError> {
        self.remove_matching(id, |_| true).map(|_| ())
    }

    pub fn remove_if_unchanged(
        &self,
        id: &str,
        thread: &str,
        hash: &str,
    ) -> Result<bool, LearningError> {
        self.remove_matching(id, |row| {
            row.source.thread == thread && learning_record_hash(row) == hash
        })
    }

    fn remove_matching(
        &self,
        id: &str,
        matches: impl Fn(&Learning) -> bool,
    ) -> Result<bool, LearningError> {
        validate_id(id)?;
        self.with_lock(|lock| {
            let (_, mut rows) = snapshot(lock.path)?;
            let Some(index) = rows.iter().position(|row| row.id == id && matches(row)) else {
                return Ok(false);
            };
            rows.remove(index);
            write_records(lock.path, rows)?;
            Ok(true)
        })
    }

    pub fn update_if_unchanged(
        &self,
        id: &str,
        hash: &str,
        edit: LearningEdit,
    ) -> Result<bool, LearningError> {
        validate_id(id)?;
        self.with_lock(|lock| {
            let (_, mut rows) = snapshot(lock.path)?;
            let Some(row) = rows
                .iter_mut()
                .find(|row| row.id == id && learning_record_hash(row) == hash)
            else {
                return Ok(false);
            };
            if let Some(v) = edit.scope {
                row.scope = v;
            }
            if let Some(v) = edit.pattern {
                row.pattern = v;
            }
            if let Some(v) = edit.rule_id {
                row.rule_id = v;
            }
            if let Some(v) = edit.aliases {
                row.aliases = v;
            }
            row.statement = sanitize(edit.statement.as_deref().unwrap_or(&row.statement))?;
            write_records(lock.path, rows)?;
            Ok(true)
        })
    }

    pub fn plan(&self, learning: Learning) -> Result<LearningIntent, LearningError> {
        self.with_lock(|lock| self.plan_locked(lock, learning))
    }

    pub fn plan_locked(
        &self,
        lock: &LearningLock<'_>,
        mut learning: Learning,
    ) -> Result<LearningIntent, LearningError> {
        self.checked_path(lock)?;
        learning.statement = sanitize(&learning.statement)?;
        validate(&learning)?;
        Ok(LearningIntent {
            record_hash: learning_record_hash(&learning),
            learning,
        })
    }

    fn verified_intent(
        &self,
        lock: &LearningLock<'_>,
        intent: &LearningIntent,
    ) -> Result<LearningIntent, LearningError> {
        let planned = self.plan_locked(lock, intent.learning.clone())?;
        if planned.record_hash != intent.record_hash {
            return Err(invalid("invalid learning intent hash"));
        }
        Ok(planned)
    }

    pub fn ensure(&self, intent: &LearningIntent) -> Result<EnsureResult, LearningError> {
        self.with_lock(|lock| self.ensure_locked(lock, intent))
    }

    pub fn ensure_locked(
        &self,
        lock: &LearningLock<'_>,
        intent: &LearningIntent,
    ) -> Result<EnsureResult, LearningError> {
        let planned = self.verified_intent(lock, intent)?;
        let (_, mut rows) = snapshot(lock.path)?;
        match find_intent(&rows, &planned) {
            IntentMatch::Absent => {
                rows.push(planned.learning);
                write_records(lock.path, rows)?;
                Ok(EnsureResult::Written)
            }
            IntentMatch::Exact(_) => Ok(EnsureResult::Present),
            IntentMatch::Changed => Ok(EnsureResult::Conflict),
        }
    }

    pub fn remove_intent(&self, intent: &LearningIntent) -> Result<RemoveResult, LearningError> {
        self.with_lock(|lock| self.remove_intent_locked(lock, intent))
    }

    pub fn remove_intent_locked(
        &self,
        lock: &LearningLock<'_>,
        intent: &LearningIntent,
    ) -> Result<RemoveResult, LearningError> {
        let planned = self.verified_intent(lock, intent)?;
        let (_, mut rows) = snapshot(lock.path)?;
        match find_intent(&rows, &planned) {
            IntentMatch::Absent => Ok(RemoveResult::Absent),
            IntentMatch::Changed => Ok(RemoveResult::Changed),
            IntentMatch::Exact(index) => {
                rows.remove(index);
                write_records(lock.path, rows)?;
                Ok(RemoveResult::Removed)
            }
        }
    }

    pub fn replace_text_if_unchanged(
        &self,
        before: Option<&str>,
        after: &str,
    ) -> Result<EnsureResult, LearningError> {
        self.with_lock(|lock| self.replace_text_if_unchanged_locked(lock, before, after, || Ok(())))
    }

    pub fn replace_text_if_unchanged_locked(
        &self,
        lock: &LearningLock<'_>,
        before: Option<&str>,
        after: &str,
        before_rename: impl FnOnce() -> io::Result<()>,
    ) -> Result<EnsureResult, LearningError> {
        let path = self.checked_path(lock)?;
        parse_strict_learning_text(after)?;
        let current = read_text(path)?;
        if current.as_deref() == Some(after) {
            return Ok(EnsureResult::Present);
        }
        if current.as_deref() != before {
            return Ok(EnsureResult::Conflict);
        }
        let mut threads = HashSet::new();
        for record in current
            .as_deref()
            .map_or_else(|| Ok(Vec::new()), parse_strict_learning_text)?
        {
            if !threads.insert(record.source.thread) {
                return Err(invalid(
                    "learning store has duplicate records; mutation refused",
                ));
            }
        }
        atomic_write(path, after, before_rename)?;
        Ok(EnsureResult::Written)
    }
}

/// Use the same cross-runtime lock for a learning file or a reviewed config target.
/// The caller supplies an absolute path with an already verified parent.
pub(crate) fn with_filesystem_lock<T>(
    path: &Path,
    callback: impl FnOnce() -> Result<T, LearningError>,
) -> Result<T, LearningError> {
    with_filesystem_lock_retry(path, callback, std::thread::sleep)
}

fn with_filesystem_lock_retry<T>(
    path: &Path,
    callback: impl FnOnce() -> Result<T, LearningError>,
    mut sleep: impl FnMut(Duration),
) -> Result<T, LearningError> {
    let sidecar = lock_path(path);
    let attempts = 50;
    for attempt in 0..=attempts {
        reject_unsafe(&sidecar)?;
        let mut db = Connection::open_with_flags(
            &sidecar,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )?;
        db.busy_timeout(Duration::ZERO)?;
        let tx = match db.transaction_with_behavior(TransactionBehavior::Immediate) {
            Ok(tx) => tx,
            Err(err)
                if attempt < attempts
                    && matches!(
                        err.sqlite_error_code(),
                        Some(
                            rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                        )
                    ) =>
            {
                sleep(Duration::from_millis(10));
                continue;
            }
            Err(err) => return Err(err.into()),
        };
        reject_unsafe(&sidecar)?;
        let result = callback();
        let released = tx.rollback();
        let value = result?;
        released?;
        return Ok(value);
    }
    unreachable!("the final attempt always returns")
}

fn now() -> String {
    chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn read_text(path: &Path) -> Result<Option<String>, LearningError> {
    let stat = match fs::metadata(path) {
        Ok(stat) => stat,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !stat.is_file() {
        return Err(invalid("learning path is not a regular file"));
    }
    check_size(stat.len())?;
    let mut bytes = Vec::new();
    File::open(path)?
        .take(LEARNING_STORE_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    check_size(bytes.len() as u64)?;
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

fn check_size(size: u64) -> Result<(), LearningError> {
    if size > LEARNING_STORE_MAX_BYTES as u64 {
        return Err(invalid("learnings file exceeds 1 MiB"));
    }
    Ok(())
}

fn yaml_list(text: &str) -> Result<Vec<serde_yaml_ng::Value>, LearningError> {
    use serde_yaml_ng::Value as Yaml;
    check_size(text.len() as u64)?;
    let value = serde_yaml_ng::from_str(text).map_err(|_| invalid("malformed learning YAML"))?;
    match value {
        Yaml::Null => Ok(Vec::new()),
        Yaml::Sequence(rows) => Ok(rows),
        _ => Err(invalid("top-level YAML must be a list")),
    }
}

pub fn parse_strict_learning_text(text: &str) -> Result<Vec<Learning>, LearningError> {
    let mut ids = HashSet::new();
    yaml_list(text)?
        .into_iter()
        .enumerate()
        .map(|(index, row)| {
            let row =
                parse_record(row).map_err(|error| invalid(format!("entry {index}: {error}")))?;
            if !ids.insert(row.id.clone()) {
                return Err(invalid("duplicate learning id"));
            }
            Ok(row)
        })
        .collect()
}

fn snapshot(path: &Path) -> Result<(Option<String>, Vec<Learning>), LearningError> {
    let text = read_text(path)?;
    let mut records = text
        .as_deref()
        .map_or_else(|| Ok(Vec::new()), parse_strict_learning_text)?;
    sort(&mut records);
    Ok((text, records))
}

fn sort(rows: &mut [Learning]) {
    rows.sort_by(|a, b| a.id.cmp(&b.id));
}

fn write_records(path: &Path, mut rows: Vec<Learning>) -> Result<(), LearningError> {
    sort(&mut rows);
    let text =
        serde_yaml_ng::to_string(&rows).map_err(|_| invalid("learning serialization failed"))?;
    parse_strict_learning_text(&text)?;
    atomic_write(path, &text, || Ok(()))
}

pub(crate) fn atomic_write(
    path: &Path,
    text: &str,
    before_rename: impl FnOnce() -> io::Result<()>,
) -> Result<(), LearningError> {
    let parent = path
        .parent()
        .ok_or_else(|| invalid("invalid learning path"))?;
    let name = path
        .file_name()
        .ok_or_else(|| invalid("invalid learning path"))?;
    let temporary = parent.join(format!(
        ".{}.{}.{}.{}.tmp",
        name.to_string_lossy(),
        std::process::id(),
        crate::state::subscription::unix_ms(),
        uuid::Uuid::new_v4()
    ));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&temporary)?;
    let result = (|| -> Result<(), LearningError> {
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        before_rename()?;
        reject_unsafe(path)?;
        fs::rename(&temporary, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result?;
    sync_written_directory(parent)
}

pub(crate) fn sync_written_directory(path: &Path) -> Result<(), LearningError> {
    File::open(path)
        .and_then(|dir| dir.sync_all())
        .map_err(LearningError::Uncertain)
}

fn lexical_absolute(path: &Path) -> io::Result<PathBuf> {
    Ok(revu_core::path::lexical_absolute(
        &std::path::absolute(path)?,
        Path::new("/"),
    ))
}

pub fn canonical_learning_path(path: &Path) -> Result<PathBuf, LearningError> {
    let path = lexical_absolute(path)?;
    let parent = path
        .parent()
        .ok_or_else(|| invalid("invalid learning path"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)?;
    }
    #[cfg(not(unix))]
    fs::create_dir_all(parent)?;
    let target = parent.canonicalize()?.join(
        path.file_name()
            .ok_or_else(|| invalid("invalid learning path"))?,
    );
    reject_unsafe(&target)?;
    Ok(target)
}

pub fn lock_path(canonical: &Path) -> PathBuf {
    let mut path = canonical.as_os_str().to_os_string();
    path.push(".lock.sqlite");
    path.into()
}

fn reject_unsafe(path: &Path) -> Result<(), LearningError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.is_file() => Err(invalid(
            "learning path must be a regular file, not a symlink",
        )),

        Ok(_) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err.into()),
    }
}

pub fn encode_repo_key(key: &str) -> Result<String, LearningError> {
    if !key.contains("..")
        && key
            .split_once('/')
            .is_some_and(|(a, b)| key_part(a) && key_part(b))
    {
        return Ok(key.replace('/', "~"));
    }
    Err(invalid("invalid repo key"))
}

pub(super) fn key_part(s: &str) -> bool {
    !s.is_empty()
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}

fn bad(c: char) -> bool {
    c.is_ascii_control()
}

fn text(s: &str, max: usize, field: &str) -> Result<(), LearningError> {
    if s.is_empty() || s.encode_utf16().count() > max || s.chars().any(bad) {
        return Err(invalid(format!("invalid {field}")));
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), LearningError> {
    if id.len() != 6 || !id.starts_with("L-") || !id.as_bytes()[2..].iter().all(u8::is_ascii_digit)
    {
        return Err(invalid("invalid learning id"));
    }
    Ok(())
}

fn parse_record(value: serde_yaml_ng::Value) -> Result<Learning, LearningError> {
    let item = value.as_mapping().ok_or_else(|| invalid("not an object"))?;
    let mut normalized = serde_json::Map::new();
    for key in [
        "id",
        "kind",
        "scope",
        "pattern",
        "rule_id",
        "aliases",
        "statement",
        "hits",
        "last_hit",
        "created",
    ] {
        if let Some(value) = item.get(key) {
            if key == "rule_id" && !value.is_string() {
                continue;
            }
            normalized.insert(
                key.into(),
                serde_json::to_value(value).map_err(|_| invalid(format!("invalid {key}")))?,
            );
        }
    }
    let source = item
        .get("source")
        .and_then(serde_yaml_ng::Value::as_mapping)
        .ok_or_else(|| invalid("invalid source"))?;
    let mut fields = serde_json::Map::new();
    for key in ["pr", "thread", "author", "origin"] {
        if let Some(value) = source.get(key) {
            fields.insert(
                key.into(),
                serde_json::to_value(value)
                    .map_err(|_| invalid(format!("invalid source.{key}")))?,
            );
        }
    }
    if !normalized.contains_key("last_hit") {
        return Err(invalid("invalid last_hit"));
    }
    if normalized.get("aliases").is_some_and(Value::is_null) {
        return Err(invalid("invalid aliases"));
    }
    if fields.get("origin").is_some_and(Value::is_null) {
        return Err(invalid("invalid source.origin"));
    }
    if let Some(value) = fields.get_mut("pr") {
        normalize_number(value);
    }
    normalized.insert("source".into(), fields.into());
    if let Some(value) = normalized.get_mut("hits") {
        normalize_number(value);
    }
    let row = serde_json::from_value(normalized.into())
        .map_err(|_| invalid("invalid learning fields"))?;
    validate(&row)?;
    Ok(row)
}

fn normalize_number(value: &mut Value) {
    if let Some(n) = value
        .as_f64()
        .filter(|n| n.fract() == 0.0 && *n >= 0.0 && *n < u64::MAX as f64)
        && !value.is_u64()
    {
        *value = (n as u64).into();
    }
}

fn validate(row: &Learning) -> Result<(), LearningError> {
    validate_id(&row.id)?;
    text(&row.pattern, 200, "pattern")?;
    if row.pattern.starts_with(['/', '~'])
        || row.pattern.split('/').any(|p| p == "..")
        || PathGlob::new(&row.pattern).is_err()
    {
        return Err(invalid("invalid pattern"));
    }
    if row.scope == LearningScope::Repo && row.pattern != "**" {
        return Err(invalid("repo-scope pattern must be **"));
    }
    if matches!(row.scope, LearningScope::File | LearningScope::Path) && row.pattern == "**" {
        return Err(invalid("file/path scope pattern must be concrete"));
    }
    if row.scope == LearningScope::Rule && row.rule_id.is_none() {
        return Err(invalid("rule-scope learning requires rule_id"));
    }
    if let Some(id) = &row.rule_id {
        text(id, 120, "rule_id")?;
    }
    if let Some(aliases) = &row.aliases {
        let id = row
            .rule_id
            .as_ref()
            .ok_or_else(|| invalid("aliases require rule_id"))?;
        if aliases.is_empty() {
            return Err(invalid("invalid aliases"));
        }
        let mut seen = HashSet::new();
        for alias in aliases {
            text(alias, 120, "alias")?;
            if alias == id || !seen.insert(alias) {
                return Err(invalid("duplicate rule alias"));
            }
        }
    }
    text(&row.statement, MAX_STATEMENT, "statement")?;
    sanitize(&row.statement)?;
    text(&row.source.thread, 120, "source.thread")?;
    text(&row.source.author, 120, "source.author")?;
    text(&row.created, 40, "created")?;
    if let Some(hit) = &row.last_hit {
        text(hit, 40, "last_hit")?;
    }
    Ok(())
}

pub(crate) fn clip_utf16(value: &str, limit: usize) -> &str {
    let mut size = 0;
    for (i, c) in value.char_indices() {
        size += c.len_utf16();
        if size > limit {
            return &value[..i];
        }
    }
    value
}

fn sanitize(value: &str) -> Result<String, LearningError> {
    if value.encode_utf16().count() > 1000
        || ["<!--", "-->", "```"].iter().any(|bad| value.contains(bad))
    {
        return Err(invalid("invalid statement"));
    }
    let normalized = value
        .split(|c| js_whitespace(c) || bad(c))
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if normalized.is_empty() {
        return Err(invalid("invalid statement"));
    }
    Ok(clip_utf16(&normalized, MAX_STATEMENT).into())
}

fn normalize_file(file: &str) -> Option<String> {
    if file.is_empty() || file.starts_with(['/', '~']) || file.chars().any(bad) {
        return None;
    }
    let parts: Vec<_> = file.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    (!parts.contains(&"..")).then(|| parts.join("/"))
}

fn bound_error(error: LearningError) -> String {
    let reason = error.to_string();
    let message = if reason == "top-level YAML must be a list" {
        reason
    } else {
        format!("failed to read learnings: {reason}")
    };
    let clipped = clip_utf16(&message, 300);
    if clipped == message {
        message
    } else {
        format!("{clipped}…")
    }
}

enum IntentMatch {
    Absent,
    Exact(usize),
    Changed,
}
fn find_intent(rows: &[Learning], intent: &LearningIntent) -> IntentMatch {
    let mut matches = rows.iter().enumerate().filter(|(_, row)| {
        row.id == intent.learning.id || row.source.thread == intent.learning.source.thread
    });
    match matches.next() {
        None => IntentMatch::Absent,
        Some((index, row))
            if matches.next().is_none() && learning_record_hash(row) == intent.record_hash =>
        {
            IntentMatch::Exact(index)
        }
        Some(_) => IntentMatch::Changed,
    }
}

pub fn learning_record_hash(row: &Learning) -> String {
    hash_learning_value(&serde_json::to_value(row).expect("learning is serializable"))
}

/// Hashing (unlike admission) is defined over the reference wire fields, in source order.
pub fn hash_learning_value(row: &Value) -> String {
    #[derive(Serialize)]
    struct Source<'a> {
        pr: Option<f64>,
        thread: &'a Value,
        author: &'a Value,
        origin: &'a Value,
    }
    #[derive(Serialize)]
    struct Record<'a> {
        id: &'a Value,
        kind: &'a Value,
        scope: &'a Value,
        pattern: &'a Value,
        rule_id: &'a Value,
        aliases: &'a Value,
        statement: &'a Value,
        source: Source<'a>,
        hits: Option<f64>,
        last_hit: &'a Value,
        created: &'a Value,
    }
    let record = Record {
        id: &row["id"],
        kind: &row["kind"],
        scope: &row["scope"],
        pattern: &row["pattern"],
        rule_id: &row["rule_id"],
        aliases: &row["aliases"],
        statement: &row["statement"],
        source: Source {
            pr: row["source"]["pr"].as_f64(),
            thread: &row["source"]["thread"],
            author: &row["source"]["author"],
            origin: &row["source"]["origin"],
        },
        hits: row["hits"].as_f64(),
        last_hit: &row["last_hit"],
        created: &row["created"],
    };
    revu_core::output::js_number::json_sha256(&record)
}

#[cfg(test)]
mod lock_tests {
    use super::*;

    #[test]
    fn providers_memory_docs_learning_lock_bounds_retries() {
        let fixture = revu_core::test_support::TestContext::new().unwrap();
        let path = fixture.root().join("learnings.yaml");
        let holder = Connection::open(lock_path(&path)).unwrap();
        holder.execute_batch("BEGIN IMMEDIATE").unwrap();
        let mut delays = Vec::new();
        let error = with_filesystem_lock_retry(
            &path,
            || -> Result<(), LearningError> { panic!("mutation entered while lock held") },
            |delay| delays.push(delay),
        )
        .unwrap_err();
        assert!(matches!(error, LearningError::Sqlite(ref error)
            if error.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy)));
        // Pin the actual retry and sleep budget, independent of scheduler latency.
        assert_eq!(delays, vec![Duration::from_millis(10); 50]);
        holder.execute_batch("ROLLBACK").unwrap();
        with_filesystem_lock_retry(&path, || Ok(()), |_| panic!("unexpected retry")).unwrap();
    }
}
