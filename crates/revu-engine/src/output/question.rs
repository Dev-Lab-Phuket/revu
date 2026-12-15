//! Render literal Ask text and link only validated, pinned citations.
use super::{
    github::{GITHUB_COMMENT_BODY_LIMIT, fence},
    suggestion::MAX_SAFE_INTEGER,
};
use revu_core::control::has_unsafe_text_control;
pub use revu_core::output::wire::{AskCitation, AskResult};
use std::fmt::Write;

#[derive(Clone, Copy, Debug, thiserror::Error)]
#[error("Question answer identity unavailable.")]
pub struct QuestionIdentityError;

pub fn question_text(value: &str, max: usize) -> String {
    value
        .replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .filter(|c| !has_unsafe_text_control(c.encode_utf8(&mut [0; 4])))
        .take(max)
        .collect::<String>()
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('@', "＠")
}
fn citation_link(citation: &AskCitation, repo: &str, head: &str) -> Option<String> {
    let path = &citation.path;
    let line = citation.line;
    let end = citation.end_line.unwrap_or(line);
    if path.chars().count() > 1024
        || path.contains(['\\', ':', '\n', '\r', '\t'])
        || has_unsafe_text_control(path)
        || path.split('/').any(|p| matches!(p, "" | "." | ".."))
        || line == 0
        || end < line
        || end > MAX_SAFE_INTEGER
    {
        return None;
    }
    let mut encoded = String::new();
    for b in path.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) {
            encoded.push(char::from(b));
        } else if b"!'()*".contains(&b) {
            let _ = write!(encoded, "%{b:02x}");
        } else {
            let _ = write!(encoded, "%{b:02X}");
        }
    }
    let range = if end == line {
        String::new()
    } else {
        format!("-{end}")
    };
    let mut label = String::new();
    for c in question_text(&format!("{path}:{line}{range}"), 1100).chars() {
        if matches!(c, '\\' | '[' | ']' | '`') {
            label.push('\\');
        }
        label.push(c);
    }
    let range = if end == line {
        String::new()
    } else {
        format!("-L{end}")
    };
    Some(format!(
        "- [{label}](https://github.com/{repo}/blob/{head}/{encoded}#L{line}{range})"
    ))
}

pub fn render_question_answer(
    result: &AskResult,
    repo: &str,
    stale: bool,
) -> Result<String, QuestionIdentityError> {
    let head = result
        .head_sha
        .as_deref()
        .filter(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or(QuestionIdentityError)?;
    let part_ok = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    };
    if !repo
        .split_once('/')
        .is_some_and(|(owner, name)| part_ok(owner) && part_ok(name))
    {
        return Err(QuestionIdentityError);
    }
    let mut sections = vec![format!("Answer at `{}`", &head[..8])];
    if stale {
        sections.push("Stale answer: the PR head changed while answering; sources refer to the pinned head above.".into());
    }
    sections.push(fence(&question_text(&result.answer, 4000), "text"));
    let citations: Vec<_> = result
        .citations
        .iter()
        .take(16)
        .filter_map(|c| citation_link(c, repo, head))
        .collect();
    if !citations.is_empty() {
        sections.push(format!("Sources:\n{}", citations.join("\n")));
    }
    let mut limitations: Vec<_> = result
        .limitations
        .iter()
        .take(16)
        .map(|s| question_text(s, 500))
        .collect();
    if result.uncited {
        limitations.push("No validated citations.".into());
    }
    if result.dropped_citations > 0 || citations.len() != result.citations.len() {
        limitations.push("Invalid or excess citations omitted.".into());
    }
    if result.answer_truncated || result.answer.chars().count() > 4000 {
        limitations.push("Answer truncated.".into());
    }
    if !limitations.is_empty() {
        sections.push(format!(
            "Limitations:\n{}",
            fence(&limitations.join("\n"), "text")
        ));
    }
    let mut out = String::new();
    for section in sections {
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        if out.len() + section.len() > GITHUB_COMMENT_BODY_LIMIT - 512 {
            out.push_str("Sections omitted to fit the GitHub comment limit.");
            break;
        }
        out.push_str(&section);
    }
    Ok(out)
}
