//! Validate model findings against independent, pinned head locations.

use std::{collections::BTreeSet, fmt::Write};

use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};

use super::{
    contracts::{HostedError, HostedResult, ReviewPreview, SourceScope, valid_source_path},
    transport::MAX_COMMENT_BYTES,
};
use crate::runner::http::redact_secrets;

const MAX_FINDINGS: usize = 12;
const MAX_TITLE: usize = 160;
const MAX_BODY: usize = 800;
const MAX_METADATA: usize = 256;
const MAX_RANGE: u32 = 100;
/// ASCII punctuation the reviewer prompt offers for published text.
pub(super) const TEXT_PUNCTUATION: &str = ".,;:!?()'\"/-_";
const INVALID: HostedError = HostedError("invalid hosted review finding");

pub fn validate(scope: &SourceScope, findings: Vec<Finding>) -> HostedResult<ReviewPreview> {
    if !scope.run.is_valid() || findings.len() > MAX_FINDINGS {
        return Err(INVALID);
    }
    let mut seen = BTreeSet::new();
    let mut retained = Vec::new();
    // Nothing from a candidate the verifier did not confirm is ever published,
    // so its text or location cannot invalidate the confirmed findings.
    for finding in findings
        .into_iter()
        .filter(|finding| finding.verdict == Verdict::Real)
    {
        validate_finding(scope, &finding)?;
        if seen.insert((
            finding.file.clone(),
            finding.line,
            finding.title.clone(),
            finding.body.clone(),
        )) {
            retained.push(finding);
        }
    }

    let mut body = format!("Hosted Revu review of commit {}\n\n", scope.run.head);
    if retained.is_empty() {
        body.push_str("No verified findings in the supported changed lines.\n");
    } else {
        // The fence is controller-owned. No model field may contain a newline or
        // a fence character; the path is constrained by the independent scope.
        body.push_str("```text\n");
        for finding in &retained {
            writeln!(
                body,
                "{}:{} [{}] {}",
                finding.file,
                finding.line,
                severity(finding.severity),
                finding.title
            )
            .map_err(|_| INVALID)?;
            writeln!(body, "{}\n", finding.body).map_err(|_| INVALID)?;
        }
        body.push_str("```\n");
    }
    if body.len() > MAX_COMMENT_BYTES {
        return Err(HostedError("hosted review exceeds the comment limit"));
    }
    if redact_secrets(&body) != body {
        return Err(INVALID);
    }
    Ok(ReviewPreview {
        findings: retained,
        body,
    })
}

fn validate_finding(scope: &SourceScope, finding: &Finding) -> HostedResult<()> {
    if !valid_source_path(&finding.file)
        || contains_secret_marker(&finding.file.to_ascii_lowercase())
        || !safe_text(&finding.id, MAX_METADATA)
        || !safe_text(&finding.title, MAX_TITLE)
        || !safe_text(&finding.body, MAX_BODY)
        || ![
            finding.rule_id.as_deref(),
            finding.fingerprint.as_deref(),
            finding.verifier_reason.as_deref(),
        ]
        .into_iter()
        .flatten()
        .all(|text| safe_text(text, MAX_METADATA))
        || finding.suggestion.is_some()
        || finding.suggestion_base.is_some()
        || finding.custom_agent_name.is_some()
        || finding.seen_in.is_some()
        || finding.source != FindingSource::Correctness
        || !matches!(
            finding.kind,
            FindingKind::Bug | FindingKind::Security | FindingKind::TestGap
        )
        || !(0.0..=1.0).contains(&finding.confidence)
    {
        return Err(INVALID);
    }

    let first = u32::try_from(finding.line).map_err(|_| INVALID)?;
    let last = u32::try_from(finding.end_line.unwrap_or(finding.line)).map_err(|_| INVALID)?;
    let lines = scope.head_lines.get(&finding.file).ok_or(INVALID)?;
    if first == 0
        || last < first
        || last - first >= MAX_RANGE
        || !(first..=last).all(|n| lines.contains(&n))
    {
        return Err(INVALID);
    }
    Ok(())
}

fn safe_text(text: &str, cap: usize) -> bool {
    !text.is_empty()
        && text.len() <= cap
        && text.trim() == text
        // Permit common typographic punctuation without admitting invisible
        // Unicode characters or new Markdown delimiters.
        && text.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || " ‘’“”–—…".contains(c)
                || TEXT_PUNCTUATION.contains(c)
        })
        && !text.contains("__")
        && !text.contains("---")
        && safe_content(text)
}

fn safe_content(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    !["://", "www.", "mailto:", "javascript:"]
        .iter()
        .any(|marker| lower.contains(marker))
        // Refuse these as URI schemes, not inside words such as "metadata:".
        && !["data:", "tel:"].iter().any(|scheme| {
            lower
                .match_indices(scheme)
                .any(|(i, _)| !lower[..i].ends_with(|c: char| c.is_ascii_alphanumeric()))
        })
        && !contains_secret_marker(&lower)
        && redact_secrets(text) == text
}

fn contains_secret_marker(lower: &str) -> bool {
    [
        "private key",
        "authorization:",
        "api_key:",
        "api key:",
        "password:",
        "ghp_",
        "gho_",
        "ghu_",
        "ghs_",
        "ghr_",
        "github_pat_",
        "sk_live_",
        "rk_live_",
        "sk-proj-",
        "glpat-",
        "xoxb-",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

fn severity(value: Severity) -> &'static str {
    match value {
        Severity::Critical => "critical",
        Severity::High => "high",
        Severity::Medium => "medium",
        Severity::Low => "low",
    }
}
