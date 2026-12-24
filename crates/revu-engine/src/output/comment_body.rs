//! Shared GitHub comment marker and byte-limit handling.
use crate::input::pack::{fence_for, longest_tick_run};
use crate::output::{
    custom_agent_footer::strip_custom_agent_footer, suggestion::strip_suggestion_section,
};
use regex::Regex;
use revu_core::control::js_whitespace;
use std::sync::LazyLock;

pub const GITHUB_COMMENT_BODY_LIMIT: usize = 60_000;
pub(super) const PROMPT_START: &str =
    "\n\n<!-- revu-agent-prompt:v1 -->\n<details>\n<summary>Prompt for AI agents</summary>\n\n";
pub(super) const PROMPT_END: &str = "\n</details>";
const ELLIPSIS: &str = "\n\n[revu: comment truncated]";
static CANONICAL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n\n<!-- revu:[^>]* -->\z").unwrap());
static TRAILING: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\n*<!-- revu:[^>]* -->\z").unwrap());
static MARKER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)^<!--[\t\x0b\x0c\r ]*revu:([0-9a-f]{40}|summary|ack|still-present:[0-9a-f]{40})[\t\x0b\x0c\r ]*-->$").unwrap()
});

pub fn is_revu_marker_body(body: &str) -> bool {
    let mut meaningful = body
        .split('\n')
        .map(|line| line.trim_matches(js_whitespace))
        .filter(|line| !line.is_empty())
        .peekable();
    let mut first = true;
    while let Some(line) = meaningful.next() {
        // Translate JS whitespace only to recognize marker layout, not to rewrite the body.
        let normalized: String = line
            .chars()
            .map(|c| if js_whitespace(c) { ' ' } else { c })
            .collect();
        if let Some(kind) = MARKER.captures(&normalized).and_then(|c| c.get(1)) {
            return if kind.as_str().eq_ignore_ascii_case("summary")
                || kind.as_str().eq_ignore_ascii_case("ack")
            {
                first
            } else {
                meaningful.peek().is_none()
            };
        }
        first = false;
    }
    false
}

fn trailing(regex: &Regex, body: &str) -> Option<usize> {
    // Apply the tail assertion during matching so an earlier malformed opener
    // cannot cause the search to miss a valid trailing marker.
    let trimmed = body.trim_end_matches(js_whitespace);
    regex.find(trimmed).map(|m| m.start())
}
pub(crate) fn canonical_trailing_marker(body: &str) -> Option<usize> {
    trailing(&CANONICAL, body)
}

pub(super) fn escape_comment_openers(text: &str) -> String {
    text.replace("<!--", "&lt;!--")
}

pub(crate) fn fence(text: &str, language: &str) -> String {
    let fence = fence_for(text);
    format!("{fence}{language}\n{text}\n{fence}")
}
fn strip_agent_prompt_only(body: &str) -> String {
    let Some(marker) = canonical_trailing_marker(body) else {
        return strip_custom_agent_footer(body).into();
    };
    let prefix = &body[..marker];
    let Some(closed) = prefix.strip_suffix(PROMPT_END) else {
        return format!("{}{}", strip_custom_agent_footer(prefix), &body[marker..]);
    };
    if let Some((before, closing)) = closed.rsplit_once('\n')
        && closing.len() >= 3
        && closing.bytes().all(|b| b == b'`')
    {
        let opener = format!("{PROMPT_START}{closing}text\n");
        if let Some((authored, prompt)) = before.rsplit_once(&opener)
            && longest_tick_run(prompt) < closing.len()
        {
            return format!("{}{}", strip_custom_agent_footer(authored), &body[marker..]);
        }
        return strip_custom_agent_footer(body).into();
    }
    if let Some((authored, prompt)) = closed.rsplit_once(PROMPT_START)
        && !prompt.contains(PROMPT_END)
        && !prompt.starts_with("```")
    {
        return format!("{}{}", strip_custom_agent_footer(authored), &body[marker..]);
    }
    strip_custom_agent_footer(body).into()
}

pub fn strip_agent_prompt(body: &str) -> String {
    strip_suggestion_section(strip_custom_agent_footer(&strip_agent_prompt_only(body)))
}
pub(super) fn github_comment_char(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\r') || (c >= ' ' && c != '\u{7f}')
}

pub fn truncate_github_comment_body(body: &str, suffix: &str) -> String {
    if body.len() <= GITHUB_COMMENT_BODY_LIMIT {
        return body.into();
    }
    append_bounded_suffix(body, suffix)
}

fn append_bounded_suffix(body: &str, suffix: &str) -> String {
    if suffix.len() > GITHUB_COMMENT_BODY_LIMIT {
        let mut end = GITHUB_COMMENT_BODY_LIMIT;
        while !suffix.is_char_boundary(end) {
            end -= 1;
        }
        return suffix[..end].into();
    }
    let mut end = (GITHUB_COMMENT_BODY_LIMIT - suffix.len()).min(body.len());
    while !body.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{suffix}", body[..end].trim_end_matches(js_whitespace))
}

pub fn normalize_inline_comment_body(body: &str) -> String {
    let mut body = std::borrow::Cow::Borrowed(body);
    while body.len() > GITHUB_COMMENT_BODY_LIMIT || !body.chars().all(github_comment_char) {
        let presentation = strip_agent_prompt_only(&body);
        let without_generated = strip_suggestion_section(&presentation);
        if without_generated == presentation {
            break;
        }
        let Some(start) = canonical_trailing_marker(&without_generated) else {
            break;
        };
        let end = start + presentation.len() - without_generated.len();
        body = std::borrow::Cow::Owned(format!("{}{}", &body[..start], &body[end..]));
    }
    let sanitized: String = body.chars().filter(|&c| github_comment_char(c)).collect();
    if sanitized.trim_matches(js_whitespace).is_empty() {
        return "[revu: empty comment]".into();
    }
    if sanitized.len() <= GITHUB_COMMENT_BODY_LIMIT {
        return sanitized;
    }
    let without_prompt = strip_agent_prompt(&sanitized);
    if without_prompt != sanitized && without_prompt.len() <= GITHUB_COMMENT_BODY_LIMIT {
        return without_prompt;
    }
    if let Some(start) = trailing(&TRAILING, &sanitized) {
        let marker = sanitized[start..].trim_start_matches(js_whitespace);
        let prefix = sanitized[..sanitized.len() - marker.len()].trim_end_matches(js_whitespace);
        return append_bounded_suffix(prefix, &format!("{ELLIPSIS}\n\n{marker}"));
    }
    truncate_github_comment_body(&sanitized, ELLIPSIS)
}

pub(super) fn finish_fence(body: &str) -> String {
    let mut fence: Option<&str> = None;
    for line in body.split(['\n', '\r']) {
        let trimmed = line.trim_start_matches(' ');
        if line.len() - trimmed.len() > 3 {
            continue;
        }
        let Some(ch @ ('`' | '~')) = trimmed.chars().next() else {
            continue;
        };
        let tail = trimmed.trim_start_matches(ch);
        let run = &trimmed[..trimmed.len() - tail.len()];
        if run.len() < 3 {
            continue;
        }
        match fence {
            None if ch != '`' || !tail.contains('`') => fence = Some(run),
            Some(open)
                if open.starts_with(ch)
                    && run.len() >= open.len()
                    && tail.trim_matches(js_whitespace).is_empty() =>
            {
                fence = None
            }
            _ => (),
        }
    }
    if let Some(run) = fence {
        format!("{body}\n{run}")
    } else {
        body.into()
    }
}
