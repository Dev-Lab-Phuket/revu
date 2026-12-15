//! Shared GitHub adapter validation and response decoding.

use super::{GhError, PrRef};
use serde_json::Value;

pub(crate) fn repo_name(repo: &str) -> Result<String, GhError> {
    let valid = |s: &str| {
        !s.is_empty()
            && !matches!(s, "." | "..")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
    };
    if repo
        .split_once('/')
        .is_some_and(|(owner, name)| valid(owner) && valid(name))
    {
        Ok(repo.to_ascii_lowercase())
    } else {
        Err(GhError::Invalid("repository"))
    }
}

pub(super) fn pr_repo(reference: &PrRef) -> Result<String, GhError> {
    if reference.number == 0 || reference.number > 9_007_199_254_740_991 {
        return Err(GhError::Invalid("pull request number"));
    }
    repo_name(&reference.repo)
}

pub(super) fn sha(value: &str) -> Result<String, GhError> {
    if value.len() == 40 && value.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(value.to_ascii_lowercase())
    } else {
        Err(GhError::Invalid("SHA"))
    }
}

pub(super) fn provider_id(value: &str) -> Result<(), GhError> {
    if value.is_empty()
        || value.encode_utf16().count() > 255
        || revu_core::control::has_ascii_control(value)
    {
        Err(GhError::Invalid("provider ID"))
    } else {
        Ok(())
    }
}

pub(super) fn rest_id(value: &Value) -> Result<String, GhError> {
    let printable = value.as_u64().map(|id| id.to_string()).or_else(|| {
        value
            .as_str()
            .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
            .map(str::to_owned)
    });
    printable
        .filter(|id| id.bytes().any(|byte| byte != b'0'))
        .ok_or(GhError::Malformed("GitHub ID"))
}

pub(super) fn json(raw: &str, context: &'static str) -> Result<Value, GhError> {
    serde_json::from_str(raw).map_err(|_| GhError::Malformed(context))
}

pub(super) fn slurp(raw: &str) -> Result<Vec<Value>, GhError> {
    let Value::Array(items) = json(raw, "paginated response")? else {
        return Err(GhError::Malformed("paginated response"));
    };
    if items.first().is_some_and(Value::is_array) {
        let mut values = Vec::new();
        for page in items {
            let Value::Array(page) = page else {
                return Err(GhError::Malformed("paginated response"));
            };
            values.extend(page);
        }
        Ok(values)
    } else {
        Ok(items)
    }
}
