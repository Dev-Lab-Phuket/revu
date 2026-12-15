//! Validate proposed edits against reviewed source before rendering native suggestions.
use revu_core::{
    output::js_number::MAX_SAFE_INTEGER,
    path::is_repo_relative_path,
    types::{Finding, FindingSource, Verdict},
};
use std::collections::BTreeSet;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SuggestionHunk {
    pub start: u64,
    pub end: u64,
}

#[derive(Clone, Debug)]
pub struct ValidatedSuggestion {
    finding: Finding,
    head_sha: String,
    old_lines: Vec<String>,
    new_lines: Vec<String>,
    committable: bool,
}
impl ValidatedSuggestion {
    pub fn path(&self) -> &str {
        &self.finding.file
    }
    pub fn start(&self) -> u64 {
        self.finding.line
    }
    pub fn end(&self) -> u64 {
        self.finding.end_line.unwrap_or(self.finding.line)
    }
    pub fn head_sha(&self) -> &str {
        &self.head_sha
    }
    pub fn committable(&self) -> bool {
        self.committable
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SuggestionRejection {
    Ineligible,
    Path,
    Range,
    Missing,
    Unsafe,
    Limit,
    Source,
    Noop,
    Head,
}
impl SuggestionRejection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ineligible => "ineligible",
            Self::Path => "path",
            Self::Range => "range",
            Self::Missing => "missing",
            Self::Unsafe => "unsafe",
            Self::Limit => "limit",
            Self::Source => "source",
            Self::Noop => "noop",
            Self::Head => "head",
        }
    }
}
const START: &str =
    "\n\n<!-- revu-suggestion:v1 -->\n<details>\n<summary>Proposed fix</summary>\n\n";
const CAUTION: &str = "Mechanically matched to reviewed source; not semantic approval of the fix.";
const END: &str = "\n<!-- /revu-suggestion:v1 -->";

pub(super) fn eligible(f: &Finding) -> bool {
    f.verdict == Verdict::Real
        && matches!(
            f.source,
            FindingSource::Correctness
                | FindingSource::Guidelines
                | FindingSource::Security
                | FindingSource::Maintainability
        )
        && !f.rule_id.as_deref().is_some_and(|r| r.starts_with("docs:"))
}
pub(super) fn valid_path(path: &str) -> bool {
    is_repo_relative_path(path)
        && !path.contains('\\')
        && !path.bytes().any(|b| b.is_ascii_control())
        && path.split('/').all(|p| !p.is_empty() && p != ".")
}
pub(super) fn valid_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64)
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
fn safe_text(text: &str) -> bool {
    !text.chars().any(|c| (c.is_control() && !matches!(c, '\n' | '\t')) || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{061c}' | '\u{200e}' | '\u{200f}'))
}
fn safe_code(text: &str) -> bool {
    safe_text(text)
        && ![
            "```",
            "~~~",
            "<!--",
            "-->",
            "revu-suggestion:v1",
            "revu-agent-prompt:v1",
        ]
        .iter()
        .any(|x| text.to_ascii_lowercase().contains(x))
}
fn lines(text: &str) -> Vec<&str> {
    text.strip_suffix('\n')
        .unwrap_or(text)
        .split('\n')
        .collect()
}

pub fn validate_suggestion(
    finding: &Finding,
    source: &str,
    head_sha: &str,
    full_hunks: &[SuggestionHunk],
    added_lines: &BTreeSet<u64>,
) -> Result<ValidatedSuggestion, SuggestionRejection> {
    use SuggestionRejection::*;
    if !eligible(finding) {
        return Err(Ineligible);
    }
    if !valid_path(&finding.file) || !safe_text(&finding.file) {
        return Err(Path);
    }
    if !valid_oid(head_sha) {
        return Err(Head);
    }
    let start = finding.line;
    let end = finding.end_line.unwrap_or(start);
    if start == 0 || end < start || end > MAX_SAFE_INTEGER {
        return Err(Range);
    }
    let old = finding.suggestion_base.as_deref().ok_or(Missing)?;
    let new = finding.suggestion.as_deref().ok_or(Missing)?;
    if old.len() > 8192 || new.len() > 8192 {
        return Err(Limit);
    }
    if !safe_code(old) || !safe_code(new) || source.contains('\r') {
        return Err(Unsafe);
    }
    let old_lines = lines(old);
    let new_lines = if new.is_empty() { vec![] } else { lines(new) };
    if old_lines.len() > 40 || new_lines.len() > 40 {
        return Err(Limit);
    }
    let reviewed = lines(source);
    if source.is_empty()
        || !reviewed
            .get(start as usize - 1..end as usize)
            .is_some_and(|text| text == old_lines)
    {
        return Err(Source);
    }
    if old_lines == new_lines {
        return Err(Noop);
    }
    let containing = full_hunks
        .iter()
        .filter(|h| h.start > 0 && h.start <= start && h.end >= end && h.end <= MAX_SAFE_INTEGER)
        .count();
    Ok(ValidatedSuggestion {
        finding: finding.clone(),
        head_sha: head_sha.into(),
        old_lines: old_lines.into_iter().map(str::to_owned).collect(),
        new_lines: new_lines.into_iter().map(str::to_owned).collect(),
        committable: containing == 1 && added_lines.contains(&start),
    })
}

pub fn suggestion_matches(value: &ValidatedSuggestion, f: &Finding) -> bool {
    let bound = &value.finding;
    eligible(f)
        && f.id == bound.id
        && f.fingerprint == bound.fingerprint
        && f.file == bound.file
        && f.line == bound.line
        && f.end_line == bound.end_line
        && f.source == bound.source
        && f.verdict == bound.verdict
        && f.rule_id == bound.rule_id
        && f.suggestion_base == bound.suggestion_base
        && f.suggestion == bound.suggestion
}
fn section(old: &[&str], new: &[&str], native: bool) -> String {
    let diff = old
        .iter()
        .map(|s| format!("-{s}"))
        .chain(new.iter().map(|s| format!("+{s}")))
        .collect::<Vec<_>>()
        .join("\n");
    let mut out = format!("{START}{CAUTION}\n\n```diff\n{diff}\n```\n</details>");
    if native {
        out.push_str("\n\n<details>\n<summary>Committable suggestion</summary>\n\nReview carefully before applying. This suggestion matches the reviewed source, but has not been verified to fix the issue.\n\n```suggestion\n");
        if !new.is_empty() {
            out.push_str(&new.join("\n"));
            out.push('\n');
        }
        out.push_str("```\n</details>");
    }
    out.push_str(END);
    out
}
pub fn render_suggestion(value: &ValidatedSuggestion, finding: &Finding) -> String {
    if !suggestion_matches(value, finding) {
        return String::new();
    }
    section(
        &value
            .old_lines
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        &value
            .new_lines
            .iter()
            .map(String::as_str)
            .collect::<Vec<_>>(),
        value.committable,
    )
}

pub fn strip_suggestion_section(body: &str) -> String {
    let Some(marker) = super::comment_body::canonical_trailing_marker(body) else {
        return body.into();
    };
    let prefix = &body[..marker];
    let Some(start) = prefix.rfind(START).filter(|_| prefix.ends_with(END)) else {
        return body.into();
    };
    let candidate = &prefix[start..];
    let Some((diff, _)) = candidate
        .split_once("```diff\n")
        .and_then(|(_, s)| s.split_once("\n```\n</details>"))
    else {
        return body.into();
    };
    let (mut old, mut new) = (Vec::new(), Vec::new());
    for line in diff.split('\n') {
        match line.as_bytes().first() {
            Some(b'-') if new.is_empty() => old.push(&line[1..]),
            Some(b'+') => new.push(&line[1..]),
            _ => return body.into(),
        }
    }
    if old.is_empty()
        || old.len() > 40
        || new.len() > 40
        || !safe_code(
            &old.iter()
                .chain(&new)
                .copied()
                .collect::<Vec<_>>()
                .join("\n"),
        )
    {
        return body.into();
    }
    if candidate != section(&old, &new, true) && candidate != section(&old, &new, false) {
        return body.into();
    }
    format!("{}{}", &prefix[..start], &body[marker..])
}
