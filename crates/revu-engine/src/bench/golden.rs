//! Golden schema and checkout-confined I/O shared by record and score.

use std::{
    collections::HashSet,
    fs::File,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

use rustix::{
    fs::{AtFlags, CWD, Mode, OFlags, linkat, mkdirat, openat, unlinkat},
    io::Errno,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{
    BenchVerdict, MAX_SNAPSHOT_BYTES, Side, bounded, canonical, digest, nullable, optional,
    positive, repo_parts, safe_path, sha, utc,
};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AlternateLocation {
    pub file: String,
    #[serde(
        default,
        deserialize_with = "optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub line: Option<u64>,
    #[serde(
        default,
        deserialize_with = "optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub end_line: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct GoldenEntry {
    pub thread_id: String,
    #[serde(deserialize_with = "nullable")]
    pub comment_id: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub file: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub line: Option<u64>,
    #[serde(deserialize_with = "nullable")]
    pub side: Option<Side>,
    #[serde(
        default,
        deserialize_with = "optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub end_line: Option<u64>,
    #[serde(
        default,
        deserialize_with = "optional",
        skip_serializing_if = "Option::is_none"
    )]
    pub alternate_locations: Option<Vec<AlternateLocation>>,
    #[serde(deserialize_with = "nullable")]
    pub original_line: Option<u64>,
    #[serde(deserialize_with = "nullable")]
    pub original_commit: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub source: Option<String>,
    #[serde(deserialize_with = "nullable")]
    pub fingerprint: Option<String>,
    pub title: String,
    pub body: String,
    pub source_kind: SourceKind,
    pub resolved: bool,
    pub outdated: bool,
    pub minimized: bool,
    pub verdict: BenchVerdict,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SourceKind {
    Bot,
    Human,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Golden {
    pub version: u8,
    pub repo: String,
    pub pr: u64,
    pub head_sha: String,
    pub base_sha: String,
    pub captured_at: String,
    pub complete: bool,
    pub entries: Vec<GoldenEntry>,
}

#[derive(Debug, thiserror::Error)]
pub enum GoldenError {
    #[error("unsafe golden path")]
    Path,
    #[error("golden path symlink escape")]
    Unsafe,
    #[error("golden missing")]
    Missing,
    #[error("golden already exists")]
    Conflict,
    #[error("golden exceeds byte limit")]
    Oversized,
    #[error("{0}")]
    Malformed(&'static str),
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl From<Errno> for GoldenError {
    fn from(error: Errno) -> Self {
        match error {
            Errno::LOOP | Errno::NOTDIR => Self::Unsafe,
            Errno::NOENT => Self::Missing,
            _ => Self::Io(error.into()),
        }
    }
}

impl Golden {
    pub fn validate(&self) -> Result<(), GoldenError> {
        let invalid = || GoldenError::Malformed("invalid golden evidence");
        if self.version != 1
            || !self.complete
            || repo_parts(&self.repo).is_none()
            || !positive(self.pr)
            || !sha(&self.head_sha)
            || !sha(&self.base_sha)
            || !utc(&self.captured_at)
            || self.entries.len() > 10_000
        {
            return Err(invalid());
        }
        let mut ids = HashSet::new();
        let valid_range = |start: Option<u64>, end: Option<u64>| {
            start.is_none_or(positive)
                && end.is_none_or(|last| positive(last) && start.is_some_and(|first| first <= last))
        };
        for e in &self.entries {
            if !ids.insert(&e.thread_id) {
                return Err(GoldenError::Malformed("duplicate thread_id"));
            }
            if !valid_range(e.line, e.end_line) {
                return Err(GoldenError::Malformed("invalid primary range"));
            }
            if let Some(alts) = &e.alternate_locations {
                if alts.len() > 100 || alts.iter().any(|alt| !safe_path(&alt.file)) {
                    return Err(invalid());
                }
                if alts.iter().any(|alt| !valid_range(alt.line, alt.end_line)) {
                    return Err(GoldenError::Malformed("invalid location range"));
                }
            }
            if !bounded(&e.thread_id, 512)
                || !bounded(&e.title, 500)
                || !bounded(&e.body, 16_384)
                || !e.file.as_deref().is_none_or(safe_path)
                || !e.original_line.is_none_or(positive)
                || !e.original_commit.as_deref().is_none_or(sha)
                || [&e.comment_id, &e.source, &e.fingerprint]
                    .into_iter()
                    .flatten()
                    .any(|s| s.encode_utf16().count() > 512)
            {
                return Err(invalid());
            }
        }
        Ok(())
    }
}

pub fn parse_golden(bytes: &[u8]) -> Result<Golden, GoldenError> {
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(GoldenError::Oversized);
    }
    let golden: Golden = serde_yaml_ng::from_slice(bytes)
        .map_err(|_| GoldenError::Malformed("invalid golden YAML"))?;
    golden.validate()?;
    Ok(golden)
}

pub fn golden_path(root: &Path, repo: &str, pr: u64) -> Result<PathBuf, GoldenError> {
    let (owner, name) = repo_parts(repo)
        .filter(|_| positive(pr))
        .ok_or(GoldenError::Path)?;
    Ok(root
        .join(".revu/bench")
        .join(owner)
        .join(name)
        .join(format!("{pr}.yaml")))
}

struct Location {
    dir: File,
    leaf: String,
}

const OPEN: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::CLOEXEC)
    .union(OFlags::NONBLOCK);

fn location(root: &Path, repo: &str, pr: u64, create: bool) -> Result<Location, GoldenError> {
    let (owner, name) = repo_parts(repo)
        .filter(|_| positive(pr))
        .ok_or(GoldenError::Path)?;
    let flags = OPEN | OFlags::DIRECTORY;
    let mut dir = openat(CWD, root, flags, Mode::empty())?;
    for part in [".revu", "bench", owner, name] {
        if create {
            match mkdirat(&dir, part, Mode::from_bits_truncate(0o777)) {
                Ok(()) | Err(Errno::EXIST) => (),
                Err(e) => return Err(e.into()),
            }
        }
        dir = openat(&dir, part, flags, Mode::empty())?;
    }
    Ok(Location {
        dir: dir.into(),
        leaf: format!("{pr}.yaml"),
    })
}

#[derive(Debug)]
pub struct GoldenRead {
    pub golden: Golden,
    pub bytes: String,
    pub digest: String,
}

pub fn read_golden(root: &Path, repo: &str, pr: u64) -> Result<GoldenRead, GoldenError> {
    repo_parts(repo)
        .filter(|_| positive(pr))
        .ok_or(GoldenError::Path)?;
    let root = root.canonicalize().map_err(|e| {
        if e.kind() == io::ErrorKind::NotFound {
            GoldenError::Missing
        } else {
            e.into()
        }
    })?;
    let Location { dir, leaf } = location(&root, repo, pr, false)?;
    let file = File::from(openat(&dir, &leaf, OPEN, Mode::empty())?);
    let stat = file.metadata()?;
    if !stat.is_file() {
        return Err(GoldenError::Unsafe);
    }
    if stat.len() > MAX_SNAPSHOT_BYTES as u64 {
        return Err(GoldenError::Oversized);
    }
    let mut raw = Vec::new();
    file.take(MAX_SNAPSHOT_BYTES as u64 + 1)
        .read_to_end(&mut raw)?;
    let golden = parse_golden(&raw)?;
    if golden.repo != repo || golden.pr != pr {
        return Err(GoldenError::Malformed("golden identity mismatch"));
    }
    let digest = digest(&raw);
    let bytes =
        String::from_utf8(raw).map_err(|_| GoldenError::Malformed("invalid golden YAML"))?;
    Ok(GoldenRead {
        golden,
        bytes,
        digest,
    })
}

pub fn write_golden(root: &Path, golden: &Golden) -> Result<PathBuf, GoldenError> {
    golden.validate()?;
    let path = golden_path(root, &golden.repo, golden.pr)?;
    let text = render_golden(golden);
    if text.len() > MAX_SNAPSHOT_BYTES {
        return Err(GoldenError::Oversized);
    }
    let Location { dir, leaf } = location(root, &golden.repo, golden.pr, true)?;
    let temp = format!(".{}.{}.tmp", golden.pr, uuid::Uuid::new_v4());
    let mut file = File::from(openat(
        &dir,
        &temp,
        (OPEN - OFlags::RDONLY) | OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL,
        Mode::from_bits_truncate(0o666),
    )?);
    let publish = (|| {
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        linkat(&dir, &temp, &dir, &leaf, AtFlags::empty()).map_err(|e| {
            if e == Errno::EXIST {
                GoldenError::Conflict
            } else {
                e.into()
            }
        })
    })();
    let cleanup = unlinkat(&dir, &temp, AtFlags::empty());
    publish?;
    cleanup?;
    Ok(path)
}

pub(crate) fn canonical_golden(golden: &Golden) -> String {
    canonical(golden)
}

// The TypeScript writer sorts keys and indents sequence maps two spaces.
fn render_golden(golden: &Golden) -> String {
    let value = serde_json::to_value(golden).expect("golden wire value");
    let mut out = String::new();
    mapping(&value, "", "", &mut out);
    out
}

fn mapping(value: &Value, prefix: &str, marker: &str, out: &mut String) {
    let mut entries: Vec<_> = value.as_object().expect("golden mapping").iter().collect();
    entries.sort_unstable_by_key(|(key, _)| *key);
    for (i, (key, value)) in entries.into_iter().enumerate() {
        out.push_str(prefix);
        if i == 0 {
            out.push_str(marker);
        } else {
            out.push_str(&" ".repeat(marker.len()));
        }
        out.push_str(key);
        out.push(':');
        let indent = format!("{prefix}{}  ", " ".repeat(marker.len()));
        match value {
            Value::Array(items) if !items.is_empty() => {
                out.push('\n');
                for item in items {
                    mapping(item, &indent, "- ", out);
                }
            }
            Value::String(s) if block_scalar(s) => {
                let end = &s[s.trim_end_matches(['\n', ' ', '\t']).len()..];
                let first_newline = end.find('\n');
                let keep = first_newline.is_some_and(|i| i + 1 != end.len()) || s == end;
                let lead = s.trim_start_matches('\n');
                out.push_str(" |");
                if lead.starts_with(' ') {
                    out.push('2');
                }
                if first_newline.is_none() {
                    out.push('-');
                } else if keep {
                    out.push('+');
                }
                out.push('\n');
                for (i, line) in s.strip_suffix('\n').unwrap_or(s).split('\n').enumerate() {
                    if !line.is_empty() || i == 0 {
                        out.push_str(&indent);
                        out.push_str(line);
                    }
                    out.push('\n');
                }
            }
            _ => {
                out.push(' ');
                match value {
                    Value::String(s) if plain_scalar(s) => {
                        fold_plain(s, &indent, prefix.len() + marker.len() + key.len() + 2, out);
                    }
                    Value::String(s)
                        if s.contains('"')
                            && !s.contains('\'')
                            && !s.chars().any(char::is_control) =>
                    {
                        fold_plain(
                            &format!("'{s}'"),
                            &indent,
                            prefix.len() + marker.len() + key.len() + 2,
                            out,
                        );
                    }
                    _ => out.push_str(&value.to_string()),
                }
                out.push('\n');
            }
        }
    }
}

fn block_scalar(s: &str) -> bool {
    s.contains('\n')
        && !s
            .rsplit_once('\n')
            .is_some_and(|(_, tail)| !tail.is_empty() && tail.trim_matches([' ', '\t']).is_empty())
        && !s.chars().any(|c| c.is_control() && c != '\n' && c != '\t')
}

fn plain_scalar(s: &str) -> bool {
    let Some(first) = s.chars().next() else {
        return false;
    };
    let lower = s.to_ascii_lowercase();
    !matches!(first, ' ' | '\t' | '\n')
        && !s.ends_with([' ', '\t', '\n'])
        && !s.chars().any(|c| c.is_control() && c != '\t')
        && !"#,[]{}&*!|>'\"%@`".contains(first)
        && !matches!(s, "-" | "?" | ":" | "---" | "...")
        && !["- ", "? ", ": ", "-\t", "?\t", ":\t"]
            .iter()
            .any(|p| s.starts_with(p))
        && ![": ", ":\t", " #", "\t#"].iter().any(|p| s.contains(p))
        && !s.ends_with(':')
        && !matches!(
            s,
            "null" | "Null" | "NULL" | "~" | "true" | "True" | "TRUE" | "false" | "False" | "FALSE"
        )
        && !matches!(lower.as_str(), ".nan" | ".inf" | "-.inf" | "+.inf")
        && !s
            .strip_prefix("0x")
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_hexdigit()))
        && !s
            .strip_prefix("0o")
            .is_some_and(|v| !v.is_empty() && v.bytes().all(|b| (b'0'..=b'7').contains(&b)))
        && !(s.bytes().any(|b| b.is_ascii_digit()) && s.parse::<f64>().is_ok())
}

// Plain flow YAML replaces a single inter-word space with the continuation
// newline. Leave unbroken tokens and runs of whitespace intact.
fn fold_plain(text: &str, indent: &str, initial: usize, out: &mut String) {
    if text.encode_utf16().count() <= 81 - indent.len() {
        out.push_str(text);
        return;
    }
    let mut iter = text.char_indices().peekable();
    let (mut start, mut column, mut split) = (0, initial, None);
    let mut previous = ' ';
    while let Some((offset, ch)) = iter.next() {
        if ch == ' '
            && !matches!(previous, ' ' | '\t')
            && iter.peek().is_some_and(|(_, c)| !matches!(c, ' ' | '\t'))
        {
            split = Some((offset, column));
        }
        if column >= 80
            && let Some((index, at)) = split.take()
        {
            out.push_str(&text[start..index]);
            out.push('\n');
            out.push_str(indent);
            start = index + 1;
            column = indent.len() + column.saturating_sub(at + 1);
        }
        column += ch.len_utf16();
        previous = ch;
    }
    out.push_str(&text[start..]);
}
