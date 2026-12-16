//! Versioned, local learning proposal formats. Parsing never opens runtime providers.

mod missed;

pub use missed::{
    MissArchiveEntry, MissProposal, build_miss_proposal, miss_digest, parse_miss_archive_entry,
    parse_miss_proposal, parse_miss_proposal_with_reservation, read_miss_proposal,
};

use crate::stages::decision_state::canonical_json;
use revu_core::{control::js_whitespace, output::js_number::MAX_SAFE_INTEGER};
use rustix::fs::{CWD, Mode, OFlags, openat};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read},
    path::Path,
};
use thiserror::Error;

pub const MAX_PROPOSAL_BYTES: usize = 64 * 1024;

#[derive(Debug, Error)]
pub enum ProposalError {
    #[error(transparent)]
    Io(#[from] io::Error),
    #[error(transparent)]
    Json(#[from] serde_json::Error),
    #[error("proposal must be a bounded regular file")]
    NotRegular,
    #[error("{0} too large")]
    TooLarge(&'static str),
    #[error("invalid proposal field: {0}")]
    Invalid(&'static str),
    #[error("proposal digest mismatch")]
    DigestMismatch,
    #[error("--confirm must equal the exact proposal digest")]
    Confirmation,
    #[error("finding path cannot be represented as a safe literal learning pattern")]
    UnsafePattern,
    #[error("invalid line range")]
    LineRange,
    #[error("candidate path mismatch")]
    CandidatePath,
    #[error("miss record learning metadata mismatch")]
    RecordLearning,
}

type Result<T> = std::result::Result<T, ProposalError>;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct LearningProposal(Value);

impl LearningProposal {
    pub fn as_json(&self) -> &Value {
        &self.0
    }
    pub fn digest(&self) -> &str {
        self.0["digest"].as_str().expect("validated digest")
    }
    pub fn confirm(&self, confirmation: &str) -> Result<()> {
        confirm(self.digest(), confirmation)
    }
}

pub fn exact_learning_pattern(file: &str) -> Result<&str> {
    let bytes = file.as_bytes();
    if !literal(file, 200)
        || file.starts_with(['/', '~'])
        || file.contains([
            '\\', '*', '?', '[', ']', '{', '}', '(', ')', '!', '+', '@', '|', '"', '$', '^',
        ])
        || file.split('/').any(|part| matches!(part, "" | "." | ".."))
        || matches!(bytes, [letter, b':', ..] if letter.is_ascii_alphabetic())
    {
        return Err(ProposalError::UnsafePattern);
    }
    Ok(file)
}

pub fn read_proposal_json(path: &Path) -> Result<Value> {
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let file = File::from(openat(CWD, path, flags, Mode::empty()).map_err(io::Error::from)?);
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.len() > MAX_PROPOSAL_BYTES as u64 {
        return Err(ProposalError::NotRegular);
    }
    let mut bytes = Vec::new();
    file.take(MAX_PROPOSAL_BYTES as u64 + 1)
        .read_to_end(&mut bytes)?;
    check_size(bytes.len(), "proposal")?;
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    Ok(serde_json::from_slice(bytes)?)
}

pub fn read_learning_proposal(path: &Path) -> Result<LearningProposal> {
    parse_learning_proposal(read_proposal_json(path)?)
}

/// Validate and sign newly prepared evidence. Never use this to accept a saved
/// proposal: saved input must retain its supplied digest and use the parser.
pub fn build_learning_proposal(mut content: Value) -> Result<LearningProposal> {
    let fields = content
        .as_object_mut()
        .ok_or(ProposalError::Invalid("object"))?;
    if fields
        .insert("digest".into(), Value::String("0".repeat(64)))
        .is_some()
    {
        return Err(ProposalError::Invalid("digest"));
    }
    let mut fields = learning_fields(content)?;
    sign(&mut fields, learning_digest);
    parse_learning_proposal(Value::Object(fields))
}

pub fn parse_learning_proposal(value: Value) -> Result<LearningProposal> {
    check_size(canonical_json(&value).len(), "proposal")?;
    let mut fields = learning_fields(value)?;
    check_digest(&mut fields, learning_digest)?;
    Ok(LearningProposal(Value::Object(fields)))
}

fn learning_fields(value: Value) -> Result<Map<String, Value>> {
    let mut fields = object(
        value,
        &[
            "version",
            "status",
            "repo",
            "repoKey",
            "runId",
            "findingId",
            "finding",
            "fingerprint",
            "expectedRevision",
            "reason",
            "evidence",
            "candidate",
            "digest",
        ],
        &[],
    )?;
    common(&mut fields)?;
    for key in ["findingId", "fingerprint"] {
        literal_field(&fields, key, 200)?;
    }
    validate(&fields, "expectedRevision", |v| integer(v, 0))?;
    convert(&mut fields, "candidate", |v| candidate(v, "preference"))?;
    Ok(fields)
}

/// Compute the digest over normalized schema content, without its digest field.
pub fn learning_digest(content: &Value) -> String {
    digest(b"revu-local-learning-v1\0", content)
}

fn digest(domain: &[u8], content: &Value) -> String {
    let mut hash = Sha256::new();
    hash.update(domain);
    hash.update(canonical_json(content));
    format!("{:x}", hash.finalize())
}

fn confirm(digest: &str, confirmation: &str) -> Result<()> {
    if confirmation != digest {
        return Err(ProposalError::Confirmation);
    }
    Ok(())
}

fn check_size(len: usize, description: &'static str) -> Result<()> {
    if len > MAX_PROPOSAL_BYTES {
        return Err(ProposalError::TooLarge(description));
    }
    Ok(())
}

fn sign(fields: &mut Map<String, Value>, compute: impl FnOnce(&Value) -> String) {
    fields.shift_remove("digest");
    let mut content = Value::Object(std::mem::take(fields));
    let signature = compute(&content);
    *fields = std::mem::take(content.as_object_mut().expect("object content"));
    fields.insert("digest".into(), signature.into());
}

fn check_digest(
    fields: &mut Map<String, Value>,
    compute: impl FnOnce(&Value) -> String,
) -> Result<()> {
    validate(fields, "digest", |v| hex(v, 64))?;
    let supplied = fields.shift_remove("digest").expect("required digest");
    let mut content = Value::Object(std::mem::take(fields));
    if supplied.as_str() != Some(&compute(&content)) {
        return Err(ProposalError::DigestMismatch);
    }
    *fields = std::mem::take(content.as_object_mut().expect("object content"));
    fields.insert("digest".into(), supplied);
    Ok(())
}

fn object(
    value: Value,
    required: &[&'static str],
    optional: &[&'static str],
) -> Result<Map<String, Value>> {
    ordered_object(
        value,
        &required.iter().chain(optional).copied().collect::<Vec<_>>(),
        optional,
    )
}

fn ordered_object(
    value: Value,
    order: &[&'static str],
    optional: &[&'static str],
) -> Result<Map<String, Value>> {
    let Value::Object(mut fields) = value else {
        return Err(ProposalError::Invalid("object"));
    };
    let mut ordered = Map::new();
    for &key in order {
        if let Some(value) = fields.swap_remove(key) {
            ordered.insert(key.into(), value);
        } else if !optional.contains(&key) {
            return Err(ProposalError::Invalid(key));
        }
    }
    if !fields.is_empty() {
        return Err(ProposalError::Invalid("unknown key"));
    }
    Ok(ordered)
}

fn validate(
    fields: &Map<String, Value>,
    key: &'static str,
    check: impl FnOnce(&Value) -> bool,
) -> Result<()> {
    if fields.get(key).is_some_and(check) {
        Ok(())
    } else {
        Err(ProposalError::Invalid(key))
    }
}

fn convert(
    fields: &mut Map<String, Value>,
    key: &'static str,
    parse: impl FnOnce(Value) -> Result<Value>,
) -> Result<()> {
    let field = fields.get_mut(key).ok_or(ProposalError::Invalid(key))?;
    *field = parse(std::mem::take(field))?;
    Ok(())
}

fn literal(text: &str, max: usize) -> bool {
    !text.is_empty()
        && text.encode_utf16().count() <= max
        && !text.chars().any(|c| c < ' ' || c == '\x7f')
}

fn literal_field(fields: &Map<String, Value>, key: &'static str, max: usize) -> Result<()> {
    validate(fields, key, |v| v.as_str().is_some_and(|s| literal(s, max)))
}

fn text(
    fields: &mut Map<String, Value>,
    key: &'static str,
    max: usize,
    statement: bool,
) -> Result<()> {
    convert(fields, key, |v| {
        let text = v
            .as_str()
            .ok_or(ProposalError::Invalid(key))?
            .trim_matches(js_whitespace);
        if text.is_empty()
            || text.encode_utf16().count() > max
            || text
                .chars()
                .any(|c| (c < ' ' && c != '\t' && c != '\n') || c == '\x7f')
        {
            return Err(ProposalError::Invalid(key));
        }
        if !statement {
            return Ok(Value::String(text.into()));
        }
        let text = text
            .split(js_whitespace)
            .filter(|piece| !piece.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        if ["<!--", "-->", "```"]
            .iter()
            .any(|token| text.contains(token))
        {
            return Err(ProposalError::Invalid(key));
        }
        Ok(Value::String(text))
    })
}

fn one_of(value: &Value, choices: &[&str]) -> bool {
    value.as_str().is_some_and(|s| choices.contains(&s))
}

fn hex(value: &Value, size: usize) -> bool {
    value.as_str().is_some_and(|s| {
        s.len() == size
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn integer(value: &Value, min: u64) -> bool {
    value
        .as_f64()
        .is_some_and(|n| n.fract() == 0.0 && n >= min as f64 && n <= MAX_SAFE_INTEGER as f64)
}

fn common(fields: &mut Map<String, Value>) -> Result<()> {
    validate(fields, "version", |v| v.as_f64() == Some(1.0))?;
    validate(fields, "status", |v| one_of(v, &["proposed"]))?;
    literal_field(fields, "repo", 4096)?;
    literal_field(fields, "repoKey", 200)?;
    literal_field(fields, "runId", 200)?;
    text(fields, "reason", 2000, false)?;
    text(fields, "evidence", 8000, false)
}

fn candidate(value: Value, kind: &str) -> Result<Value> {
    let mut fields = object(value, &["kind", "scope", "pattern", "statement"], &[])?;
    validate(&fields, "kind", |v| one_of(v, &[kind]))?;
    validate(&fields, "scope", |v| one_of(v, &["file"]))?;
    literal_field(&fields, "pattern", 200)?;
    text(&mut fields, "statement", 300, true)?;
    Ok(Value::Object(fields))
}
