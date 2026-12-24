//! Pure GitHub review plan rendering; no network writes.
pub(crate) use super::comment_body::fence;
pub use super::comment_body::{
    GITHUB_COMMENT_BODY_LIMIT, is_revu_marker_body, normalize_inline_comment_body,
    strip_agent_prompt, truncate_github_comment_body,
};
use super::comment_body::{
    PROMPT_END, PROMPT_START, escape_comment_openers, finish_fence, github_comment_char,
};
use super::{
    custom_agent_footer::render_custom_agent_footer,
    fix_prompt::render_single_finding_fix_prompt,
    suggestion::{ValidatedSuggestion, render_suggestion},
    suggestion_source::{PrepareSuggestionsInput, prepare_inline_suggestions},
};
use regex::Regex;
use revu_core::types::Finding;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, sync::LazyLock};

pub const SUMMARY_MARKER: &str = "<!-- revu:summary -->";
pub const ACK_MARKER: &str = "<!-- revu:ack -->";
static AUTHORED_DIRECTIVE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)(`{3,}|~{3,})([ \t]*)(?:suggestion(?-u:\b)|[^\s`~]*&(?:#[0-9]+|#x[0-9a-f]+|[a-z][a-z0-9]*);[^\s`~]*)").unwrap()
});

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum CommentSide {
    Left,
    Right,
}
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct InlineReviewComment {
    pub fingerprint: String,
    pub path: String,
    pub line: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
    pub side: CommentSide,
    pub body: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct GithubReviewPlan {
    pub findings: Vec<Finding>,
    pub inline: Vec<Finding>,
    pub overflow: Vec<Finding>,
    pub comments: Vec<InlineReviewComment>,
}

fn render_inline(
    finding: &Finding,
    fingerprint: &str,
    suggestion: Option<&ValidatedSuggestion>,
) -> (String, bool) {
    let authored: String = finding
        .body
        .chars()
        .filter(|&c| github_comment_char(c))
        .collect();
    let authored = AUTHORED_DIRECTIVE.replace_all(&authored, "${1}${2}text");
    let body = finish_fence(&escape_comment_openers(&authored));
    let prompt = fence(
        &escape_comment_openers(&render_single_finding_fix_prompt(finding)),
        "text",
    );
    let attribution = render_custom_agent_footer(finding.custom_agent_name.as_deref());
    let generated = suggestion.map_or_else(String::new, |s| render_suggestion(s, finding));
    let build = |section: &str| {
        format!(
            "{body}{section}{attribution}{PROMPT_START}{prompt}{PROMPT_END}\n\n<!-- revu:{fingerprint} -->"
        )
    };
    let rendered = build(&generated);
    if !generated.is_empty() && normalize_inline_comment_body(&rendered) != rendered {
        return (build(""), false);
    }
    (rendered, !generated.is_empty())
}

pub fn inline_body(finding: &Finding, suggestion: Option<&ValidatedSuggestion>) -> Option<String> {
    Some(render_inline(finding, finding.fingerprint.as_deref()?, suggestion).0)
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MissingInlineFingerprint {
    pub index: usize,
}

impl std::fmt::Display for MissingInlineFingerprint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "inline finding at index {} has no fingerprint",
            self.index
        )
    }
}

impl std::error::Error for MissingInlineFingerprint {}

/// Build the inline plan from the reviewed checkout. Stale or unreadable source
/// suppresses the suggestion, not its finding or comment.
pub fn build_revision_bound_review_plan(
    input: &PrepareSuggestionsInput<'_>,
    overflow: &[Finding],
) -> Result<(GithubReviewPlan, Option<String>), MissingInlineFingerprint> {
    let prepared = prepare_inline_suggestions(input);
    let plan = build_github_review_plan(input.inline, overflow, &prepared.suggestions)?;
    Ok((plan, prepared.diagnostic))
}

/// The caller decides the inline/overflow split. Each inline finding must have a fingerprint.
pub fn build_github_review_plan(
    inline: &[Finding],
    overflow: &[Finding],
    suggestions: &BTreeMap<String, ValidatedSuggestion>,
) -> Result<GithubReviewPlan, MissingInlineFingerprint> {
    let comments = inline
        .iter()
        .enumerate()
        .map(|(index, finding)| {
            let fingerprint = finding
                .fingerprint
                .as_ref()
                .ok_or(MissingInlineFingerprint { index })?;
            let suggestion = suggestions.get(fingerprint);
            let (body, generated) = render_inline(finding, fingerprint, suggestion);
            let end_line = suggestion
                .filter(|s| generated && s.committable() && s.end() > s.start())
                .map(ValidatedSuggestion::end);
            Ok(InlineReviewComment {
                fingerprint: fingerprint.clone(),
                path: finding.file.clone(),
                line: finding.line,
                end_line,
                side: CommentSide::Right,
                body,
            })
        })
        .collect::<Result<_, _>>()?;
    Ok(GithubReviewPlan {
        findings: inline.iter().chain(overflow).cloned().collect(),
        inline: inline.into(),
        overflow: overflow.into(),
        comments,
    })
}
