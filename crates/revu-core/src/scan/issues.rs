//! Pure scan issue marker identity. No issue-store or provider side effects.

use regex::Regex;
use std::sync::LazyLock;
use thiserror::Error;

const REPO: &str = r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
const FINGERPRINT: &str = r"(?:[0-9A-Fa-f]{40}|[0-9A-Fa-f]{64})";
static REPOSITORY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"\A{REPO}\z")).unwrap());
static MANAGED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(&format!(r"<!-- (?i-u:revu:scan):{REPO}:{FINGERPRINT} -->")).unwrap()
});

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ScanIssueIdentityError {
    #[error("invalid repo")]
    InvalidRepo,
    #[error("invalid fingerprint")]
    InvalidFingerprint,
}

pub fn canonical_scan_issue_repo(repo: &str) -> Result<String, ScanIssueIdentityError> {
    if !REPOSITORY.is_match(repo) {
        return Err(ScanIssueIdentityError::InvalidRepo);
    }
    Ok(repo.to_ascii_lowercase())
}

pub fn scan_issue_marker(repo: &str, fingerprint: &str) -> Result<String, ScanIssueIdentityError> {
    let repo = canonical_scan_issue_repo(repo)?;
    if !matches!(fingerprint.len(), 40 | 64) || !fingerprint.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(ScanIssueIdentityError::InvalidFingerprint);
    }
    Ok(format!(
        "<!-- revu:scan:{repo}:{} -->",
        fingerprint.to_ascii_lowercase()
    ))
}

pub fn has_scan_issue_identity(body: &str) -> bool {
    MANAGED.is_match(body)
}
