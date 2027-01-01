use crate::path::{is_repo_relative_path, lexical_absolute};
use crate::types::ReviewerTaskProvenance;
use serde_json::{Map, Value};
use std::path::Path;
use thiserror::Error;

pub const MAX_REVIEWER_ATTEMPTS: usize = 2;
pub const MAX_PROVENANCE_SESSION_LENGTH: usize = 256;
pub const MAX_PROVENANCE_METADATA_LENGTH: usize = 255;
pub const MAX_PROVENANCE_PATH_BYTES: usize = 1024;
pub const MAX_PROVENANCE_TOOL_NAME_LENGTH: usize = 128;
pub const MAX_PROVENANCE_LOCATION_RANGES: usize = 128;
pub const MAX_PROVENANCE_TOOL_EVIDENCE: usize = 20;
// Allow up to 406 extra JSON bytes per attempt for a full usage_gaps field.
pub const MAX_PROVENANCE_BYTES: usize = 64 * 1024 + MAX_REVIEWER_ATTEMPTS * 406;

#[derive(Debug, Error, Eq, PartialEq)]
pub enum ProvenanceError {
    #[error("invalid provenance")]
    Payload,
    #[error("invalid provenance location")]
    Location,
    #[error("invalid provenance attempts")]
    Attempts,
    #[error("invalid provenance attempt")]
    Attempt,
    #[error("invalid provenance tool")]
    Tool,
    #[error("provenance too large")]
    Size,
}

type Object = Map<String, Value>;
fn exact<'a>(value: &'a Value, keys: &[&str]) -> Option<&'a Object> {
    value
        .as_object()
        .filter(|o| o.keys().all(|key| keys.contains(&key.as_str())))
}
fn optional(o: &Object, key: &str, check: impl FnOnce(&Value) -> bool) -> bool {
    o.get(key).is_none_or(check)
}
fn bounded(v: &Value, n: usize) -> bool {
    v.as_str()
        .is_some_and(|s| !s.is_empty() && s.encode_utf16().count() <= n)
}
fn literal(v: Option<&Value>, values: &[&str]) -> bool {
    v.and_then(Value::as_str)
        .is_some_and(|s| values.contains(&s))
}

pub fn is_safe_non_negative_integer(v: &Value) -> bool {
    integer(v).is_some()
}
fn integer(v: &Value) -> Option<u64> {
    v.as_f64()
        .filter(|v| v.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(v))
        .map(|v| v as u64)
}
fn hex(v: &Value) -> bool {
    v.as_str().is_some_and(|s| {
        s.len() == 64
            && s.bytes()
                .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    })
}
pub fn is_safe_endpoint_alias(value: &str) -> bool {
    (1..=255).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
}
pub fn safe_metadata_string(value: &str) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= MAX_PROVENANCE_METADATA_LENGTH
        && !crate::control::has_ascii_control(value)
}
pub fn is_safe_repo_relative_path(value: &str) -> bool {
    let scheme = value.split_once(':').is_some_and(|(prefix, _)| {
        prefix
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
            && prefix
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"+.-".contains(&c))
    });
    value.len() <= MAX_PROVENANCE_PATH_BYTES
        && !crate::control::has_ascii_control(value)
        && !value.contains('\\')
        && !scheme
        && is_repo_relative_path(value)
}
pub fn normalize_provenance_repo_path(value: &str, cwd: &Path) -> Option<String> {
    if crate::control::has_ascii_control(value) || value.contains('\\') {
        return None;
    }
    if !Path::new(value).is_absolute() {
        return is_safe_repo_relative_path(value)
            .then(|| value.strip_prefix("./").unwrap_or(value).into());
    }
    let root = lexical_absolute(cwd, Path::new("/"));
    let path = lexical_absolute(Path::new(value), &root);
    let relative = path.strip_prefix(root).ok()?.to_str()?;
    is_safe_repo_relative_path(relative).then(|| relative.into())
}
pub fn is_safe_evidence_symbol(value: &str) -> bool {
    let start = |c: u8| c.is_ascii_alphabetic() || b"_$".contains(&c);
    value.len() <= 128
        && value.as_bytes().first().is_some_and(|&c| start(c))
        && value
            .bytes()
            .all(|c| start(c) || c.is_ascii_digit() || b".#:".contains(&c))
}

pub fn is_valid_tool_evidence(value: &Value) -> bool {
    let Some(tool) = exact(
        value,
        &[
            "name",
            "status",
            "input_bytes",
            "input_sha256",
            "input",
            "input_omitted",
            "input_truncated",
        ],
    ) else {
        return false;
    };
    tool.get("name").and_then(Value::as_str).is_some_and(|n| {
        n.len() <= MAX_PROVENANCE_TOOL_NAME_LENGTH
            && n.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && n.bytes()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_.:-".contains(&c))
    }) && literal(tool.get("status"), &["completed", "error"])
        && tool
            .get("input_bytes")
            .is_some_and(is_safe_non_negative_integer)
        && tool.get("input_sha256").is_some_and(hex)
        && optional(tool, "input_omitted", Value::is_boolean)
        && optional(tool, "input_truncated", Value::is_boolean)
        && optional(tool, "input", |input| {
            exact(input, &["path", "symbol"]).is_some_and(|item| {
                optional(item, "path", |v| {
                    v.as_str().is_some_and(is_safe_repo_relative_path)
                }) && optional(item, "symbol", |v| {
                    v.as_str().is_some_and(is_safe_evidence_symbol)
                })
            })
        })
}

fn ranges(value: Option<&Value>) -> bool {
    value.and_then(Value::as_array).is_some_and(|ranges|ranges.len()<=MAX_PROVENANCE_LOCATION_RANGES && ranges.iter().all(|v| {
        let Some(range)=exact(v,&["start","end"]) else {return false};
        matches!((range.get("start").and_then(integer),range.get("end").and_then(integer)),(Some(start),Some(end)) if start>0 && start<=end)
    }))
}
fn valid_location(v: &Value) -> bool {
    let Some(o) = exact(
        v,
        &[
            "file",
            "ranges",
            "ranges_truncated",
            "owned_added",
            "owned_added_truncated",
        ],
    ) else {
        return false;
    };
    o.get("file")
        .and_then(Value::as_str)
        .is_some_and(is_safe_repo_relative_path)
        && ranges(o.get("ranges"))
        && ranges(o.get("owned_added"))
        && optional(o, "ranges_truncated", Value::is_boolean)
        && optional(o, "owned_added_truncated", Value::is_boolean)
}
fn usage(v: &Value) -> bool {
    let required = [
        "input",
        "cache_read",
        "cache_write",
        "output",
        "reasoning",
        "turns",
    ];
    exact(
        v,
        &[
            "input",
            "cache_read",
            "cache_write",
            "output",
            "reasoning",
            "turns",
            "first_turn_cache_read",
        ],
    )
    .is_some_and(|o| {
        required
            .iter()
            .all(|k| o.get(*k).is_some_and(is_safe_non_negative_integer))
            && optional(o, "first_turn_cache_read", is_safe_non_negative_integer)
    })
}
fn digest(v: &Value) -> bool {
    exact(v, &["bytes", "sha256"]).is_some_and(|o| {
        o.get("bytes").is_some_and(is_safe_non_negative_integer) && o.get("sha256").is_some_and(hex)
    })
}
pub(crate) fn valid_usage_gaps(value: &Value) -> bool {
    use serde::Deserialize;

    crate::types::UsageGaps::deserialize(value)
        .is_ok_and(|gaps| !gaps.reasons.is_empty() && gaps.reasons.values().all(|n| *n > 0))
}

fn attempt(v: &Value, ordinal: u64) -> Result<(), ProvenanceError> {
    let o = exact(
        v,
        &[
            "ordinal",
            "purpose",
            "outcome",
            "usage",
            "usage_complete",
            "usage_gaps",
            "usage_detail_complete",
            "session_id",
            "application_prompt",
            "first_step_usage",
            "tool_evidence",
            "tool_evidence_truncated",
            "backend",
            "endpoint",
            "provider",
            "billing",
            "fallback_from",
            "cost_reported",
            "variant_ignored",
            "effective_effort",
            "variant_downgraded",
        ],
    )
    .ok_or(ProvenanceError::Attempt)?;
    let b = [
        "usage_detail_complete",
        "tool_evidence_truncated",
        "variant_ignored",
        "variant_downgraded",
    ];
    if o.get("ordinal").and_then(integer) != Some(ordinal)
        || !literal(o.get("purpose"), &["initial", "format_repair"])
        || !literal(
            o.get("outcome"),
            &[
                "success",
                "invalid_response",
                "timeout",
                "cancelled",
                "error",
            ],
        )
        || !o.get("usage_complete").is_some_and(Value::is_boolean)
        || !optional(o, "usage_gaps", valid_usage_gaps)
        || !b.iter().all(|k| optional(o, k, Value::is_boolean))
        || !optional(o, "session_id", |v| {
            v.is_null() || bounded(v, MAX_PROVENANCE_SESSION_LENGTH)
        })
        || !optional(o, "usage", usage)
        || !optional(o, "first_step_usage", usage)
        || !optional(o, "application_prompt", digest)
        || !["backend", "endpoint", "provider"]
            .iter()
            .all(|k| optional(o, k, |v| v.as_str().is_some_and(safe_metadata_string)))
        || !optional(o, "billing", |v| literal(Some(v), &["api", "subscription"]))
        || !optional(o, "fallback_from", |v| {
            v.as_str().is_some_and(is_safe_endpoint_alias)
        })
        || !optional(o, "cost_reported", |v| {
            v.as_f64().is_some_and(|n| n.is_finite() && n >= 0.0)
        })
        || !optional(o, "effective_effort", |v| {
            literal(Some(v), &["low", "medium", "high"])
        })
    {
        return Err(ProvenanceError::Attempt);
    }
    if !optional(o, "tool_evidence", |v| {
        v.as_array().is_some_and(|a| {
            a.len() <= MAX_PROVENANCE_TOOL_EVIDENCE && a.iter().all(is_valid_tool_evidence)
        })
    }) {
        return Err(ProvenanceError::Tool);
    }
    Ok(())
}

pub fn validate_reviewer_task_provenance(value: Option<&Value>) -> Result<(), ProvenanceError> {
    let Some(value) = value else { return Ok(()) };
    let o = exact(value, &["location", "attempts"]).ok_or(ProvenanceError::Payload)?;
    if !optional(o, "location", valid_location) {
        return Err(ProvenanceError::Location);
    }
    if let Some(v) = o.get("attempts") {
        let attempts = v
            .as_array()
            .filter(|a| a.len() <= MAX_REVIEWER_ATTEMPTS)
            .ok_or(ProvenanceError::Attempts)?;
        for (index, v) in attempts.iter().enumerate() {
            attempt(v, index as u64 + 1)?;
        }
    }
    if serde_json::to_vec(value)
        .map_err(|_| ProvenanceError::Payload)?
        .len()
        > MAX_PROVENANCE_BYTES
    {
        return Err(ProvenanceError::Size);
    }
    Ok(())
}

pub fn decode_reviewer_task_provenance(
    value: Value,
) -> Result<ReviewerTaskProvenance, ProvenanceError> {
    validate_reviewer_task_provenance(Some(&value))?;
    serde_json::from_value(value).map_err(|_| ProvenanceError::Payload)
}
