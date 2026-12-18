//! Offline inline review benchmark evidence and scoring.

pub mod golden;
pub mod record;
mod score;
pub mod snapshot;

pub use score::{
    BenchResult, BenchScore, Counts, Exclusion, Metrics, Pair, ScoreStatus, score_golden,
};

use chrono::DateTime;
use revu_core::output::js_number::MAX_SAFE_INTEGER;
use serde::{Deserialize, Deserializer, Serialize};

pub(crate) use crate::input::{chunk::sha256 as digest, git::is_git_object_id as sha};
use crate::stages::decision_state::canonical_json;

pub const MAX_PREDICTIONS: usize = 10_000;
pub const MAX_SNAPSHOT_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_MATCH_WORK: usize = 100_000;

pub(crate) fn canonical(value: &impl Serialize) -> String {
    canonical_json(&serde_json::to_value(value).expect("benchmark wire value"))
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
