//! Committed-tree scan persistence and managed issue reconciliation.

pub mod issues;
pub mod lease;
pub mod ownership;
pub mod persist;
pub mod resolution;
pub mod tree;

/// Scope selected by the review itself, carried to the post-report callback.
#[derive(Debug)]
pub struct ScanScope {
    pub files: Vec<String>,
    pub exclusions: Vec<String>,
    pub fallback_owner: Option<String>,
    pub publish_issues: bool,
    pub close_resolved: bool,
}

fn diagnostic(out: &mut Vec<String>, message: String) {
    if out.len() < 50 && !out.contains(&message) {
        out.push(message);
    }
}
