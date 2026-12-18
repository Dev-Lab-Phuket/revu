use crate::control::js_whitespace;
use sha1::{Digest, Sha1};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum IdentityError {
    #[error("invalid repo: {0}")]
    Repo(String),
    #[error("invalid path: {0}")]
    Path(String),
}

pub struct FingerprintInput<'a> {
    pub repo: &'a str,
    pub file: &'a str,
    pub rule_id: Option<&'a str>,
    pub kind: &'a str,
    pub line_text: &'a str,
}

pub fn normalize_repo(value: &str) -> Result<String, IdentityError> {
    match value.split_once('/') {
        Some((owner, name)) if !owner.is_empty() && !name.is_empty() && !name.contains('/') => {
            Ok(value.to_lowercase())
        }
        _ => Err(IdentityError::Repo(value.to_owned())),
    }
}

pub fn normalize_identity_path(value: &str) -> Result<String, IdentityError> {
    let slash = value.replace('\\', "/");
    let path = slash.strip_prefix("./").unwrap_or(&slash);
    if path.is_empty() || path.starts_with('/') || path.split('/').any(|part| part == "..") {
        Err(IdentityError::Path(value.to_owned()))
    } else {
        Ok(path.to_owned())
    }
}

fn normalize_line(value: &str) -> String {
    let mut result = String::new();
    let mut spacing = false;
    for ch in value.replace("\r\n", "\n").chars() {
        if matches!(ch, '\t' | ' ') {
            if !spacing {
                result.push(' ');
            }
            spacing = true;
        } else {
            result.push(ch);
            spacing = false;
        }
    }
    result.trim_matches(js_whitespace).to_owned()
}

pub fn finding_fingerprint(input: FingerprintInput<'_>) -> Result<String, IdentityError> {
    let repo = normalize_repo(input.repo)?;
    let file = normalize_identity_path(input.file)?;
    let rule = input
        .rule_id
        .filter(|id| !id.is_empty())
        .unwrap_or(input.kind);
    let line = normalize_line(input.line_text);
    Ok(crate::digest::lower_hex(&Sha1::digest(
        [repo.as_str(), &file, rule, &line].join("\0"),
    )))
}
