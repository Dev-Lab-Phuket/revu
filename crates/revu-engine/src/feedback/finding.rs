//! Reconstruct posted findings without changing their identity.

use std::{collections::HashMap, sync::LazyLock};

use regex::Regex;
use revu_core::{
    control::{js_whitespace, utf16_prefix},
    types::{Finding, FindingKind, FindingSource, Severity, Verdict},
};

use crate::{output::github::strip_agent_prompt, vcs::ReviewThread};

static MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"<!--[\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*(?i-u:revu:(?:[0-9a-f]{40}|summary|ack|still-present:[0-9a-f]{40}))[\t\n\x0b\x0c\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]*-->").expect("review marker regex")
});

/// The persisted fields needed by the read-only feedback stage.
#[derive(Clone, Debug)]
pub struct FeedbackState {
    pub fingerprint: String,
    pub comment_id: String,
    pub severity: Severity,
    pub file: String,
    pub line: u64,
    pub rule_id: Option<String>,
}

impl TryFrom<crate::state::db::transactions::FindingRecord> for FeedbackState {
    type Error = crate::vcs::ProviderError;

    fn try_from(row: crate::state::db::transactions::FindingRecord) -> Result<Self, Self::Error> {
        Ok(Self {
            fingerprint: row.fingerprint,
            comment_id: row.comment_id,
            severity: serde_json::from_value(row.severity.into())?,
            file: row.file,
            line: u64::try_from(row.line)?,
            rule_id: row.rule_id,
        })
    }
}

pub fn finding_from_thread(thread: &ReviewThread, state: &FeedbackState) -> Finding {
    let stripped = strip_agent_prompt(thread.comments.first().map_or("", |c| &c.body));
    let stripped = MARKER.replace(&stripped, "");
    let body = match stripped.trim_matches(js_whitespace) {
        "" => "review feedback",
        body => body,
    };
    let id = thread.fingerprint.as_ref().unwrap_or(&state.comment_id);
    let rule_id = state.rule_id.clone().filter(|id| !id.is_empty());
    Finding {
        id: id.clone(),
        fingerprint: Some(id.clone()),
        source: FindingSource::Correctness,
        kind: if rule_id.is_some() {
            FindingKind::RuleViolation
        } else {
            FindingKind::Bug
        },
        severity: state.severity,
        file: state.file.clone(),
        line: state.line,
        end_line: None,
        rule_id,
        title: utf16_prefix(body.split('\n').next().unwrap_or(body), 80),
        body: body.into(),
        suggestion: None,
        suggestion_base: None,
        confidence: 1.0,
        custom_agent_name: None,
        verdict: Verdict::Real,
        seen_in: None,
        verifier_reason: None,
    }
}

pub fn select_open_thread_findings(
    open: &[FeedbackState],
    threads: &[ReviewThread],
) -> Vec<Finding> {
    let by_fingerprint: HashMap<_, _> = threads
        .iter()
        .filter(|t| !t.resolved)
        .filter_map(|t| {
            t.fingerprint
                .as_deref()
                .filter(|s| !s.is_empty())
                .map(|fp| (fp, t))
        })
        .collect();
    open.iter()
        .filter_map(|state| {
            by_fingerprint
                .get(state.fingerprint.as_str())
                .map(|thread| finding_from_thread(thread, state))
        })
        .collect()
}
