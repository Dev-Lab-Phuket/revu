//! Offline inline review benchmark evidence and scoring.

pub mod golden;
pub mod record;
mod score;
pub mod snapshot;

pub use score::{
    BenchResult, BenchScore, Counts, Exclusion, Metrics, Pair, ScoreStatus, score_golden,
};

use chrono::DateTime;
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};

use crate::stages::decision_state::canonical_json;

pub const MAX_PREDICTIONS: usize = 10_000;
pub const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_MATCH_WORK: usize = 100_000;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

pub(crate) fn canonical(value: &impl Serialize) -> String {
    canonical_json(&serde_json::to_value(value).expect("benchmark wire value"))
}

pub(crate) fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

pub(crate) fn hex(value: &str, len: usize) -> bool {
    value.len() == len
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn sha(value: &str) -> bool {
    hex(value, 40) || hex(value, 64)
}

pub(crate) fn utc(value: &str) -> bool {
    value.ends_with('Z') && DateTime::parse_from_rfc3339(value).is_ok()
}

pub(crate) fn bounded(value: &str, max: usize) -> bool {
    !value.is_empty() && value.encode_utf16().count() <= max
}

pub(crate) fn positive(value: u64) -> bool {
    (1..=MAX_SAFE_INTEGER).contains(&value)
}

pub(crate) fn safe_path(value: &str) -> bool {
    bounded(value, 4096)
        && !value.contains(['\0', '\\'])
        && value
            .strip_suffix('/')
            .unwrap_or(value)
            .split('/')
            .all(|p| !matches!(p, "" | "." | ".."))
}

pub(crate) fn repo_parts(repo: &str) -> Option<(&str, &str)> {
    let (owner, name) = repo.split_once('/')?;
    let valid = |s: &str| {
        let alnum = |b: u8| b.is_ascii_digit() || b.is_ascii_lowercase();
        s.bytes().next().is_some_and(alnum) && s.bytes().all(|b| alnum(b) || b"._-".contains(&b))
    };
    (valid(owner) && valid(name)).then_some((owner, name))
}

// Option on the wire is nullable, not an optional key unless `default` is specified.
pub(crate) fn nullable<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    Option::deserialize(d)
}

pub(crate) fn optional<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    d: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "UPPERCASE")]
pub enum Side {
    Left,
    Right,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum BenchVerdict {
    Real,
    False,
    Unknown,
}
