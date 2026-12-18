//! Markdown JSON fences, with closing backticks recognized only outside strings.

use revu_core::control::js_whitespace;

const OPEN: &str = "```json";
const CLOSE: &str = "```";

fn fences(text: &str) -> impl Iterator<Item = (usize, usize, &str)> {
    let mut next = 0;
    std::iter::from_fn(move || {
        let start = next + text.get(next..)?.find(OPEN)?;
        let payload = start + OPEN.len();
        let (mut quoted, mut escaped) = (false, false);
        for (offset, byte) in text.as_bytes()[payload..].iter().copied().enumerate() {
            let i = payload + offset;
            if quoted {
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    quoted = false;
                }
            } else if byte == b'"' {
                quoted = true;
            } else if byte == b'`' && text[i..].starts_with(CLOSE) {
                next = i + CLOSE.len();
                return Some((start, next, text[payload..i].trim_matches(js_whitespace)));
            }
        }
        next = text.len();
        None
    })
}

pub fn fenced_json_payloads(text: &str) -> impl Iterator<Item = &str> {
    fences(text).map(|(_, _, payload)| payload)
}

pub fn extract_fenced_json(text: &str, strict: bool, first_only: bool) -> Option<&str> {
    let text = text.trim_matches(js_whitespace);
    let (start, end, payload) = fences(text).next()?;
    if strict {
        (start == 0 && end == text.len()).then_some(payload)
    } else {
        (first_only || !text[end..].contains(OPEN)).then_some(payload)
    }
}

#[derive(Debug, thiserror::Error)]
#[error("expected raw JSON array or exactly one json fence")]
pub struct JsonFenceError;

pub fn extract_json(text: &str) -> Result<&str, JsonFenceError> {
    let trimmed = text.trim_matches(js_whitespace);
    if trimmed.starts_with('[') && trimmed.ends_with(']') {
        Ok(trimmed)
    } else {
        extract_fenced_json(trimmed, true, false).ok_or(JsonFenceError)
    }
}
