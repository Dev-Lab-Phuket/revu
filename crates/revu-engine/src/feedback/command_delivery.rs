//! Delivery-only recovery for terminal command receipts.

use std::time::Duration;

use revu_core::control::js_whitespace;

use super::trust::normalize_login;
use crate::output::github::GITHUB_COMMENT_BODY_LIMIT;

pub const DELIVERY_WINDOW: Duration = Duration::from_secs(24 * 60 * 60);

pub const fn command_delivery_delay(attempts: u32) -> Duration {
    Duration::from_secs(match attempts {
        0 | 1 => 60,
        2 => 300,
        3 => 900,
        _ => 3600,
    })
}

#[derive(Debug, thiserror::Error)]
#[error("invalid source command ID")]
pub struct InvalidCommandId;

pub fn command_reply_marker(comment_id: &str) -> Result<String, InvalidCommandId> {
    if comment_id.is_empty()
        || !comment_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(InvalidCommandId);
    }
    Ok(format!("<!-- revu:command-reply:{comment_id} -->"))
}

pub fn marked_command_reply(text: &str, comment_id: &str) -> Result<String, InvalidCommandId> {
    let marker = command_reply_marker(comment_id)?;
    let suffix = format!("\n\n{marker}");
    let room = GITHUB_COMMENT_BODY_LIMIT.saturating_sub(suffix.len());
    let source = text
        .trim_end_matches(js_whitespace)
        .strip_suffix(&marker)
        .map_or(text, |body| body.trim_end_matches(js_whitespace));
    let end = source.floor_char_boundary(source.len().min(room));
    Ok(format!(
        "{}{suffix}",
        source[..end].trim_end_matches(js_whitespace)
    ))
}

pub fn matches_command_reply(
    body: &str,
    author: &str,
    expected_author: &str,
    marker: &str,
) -> bool {
    !expected_author.is_empty()
        && normalize_login(author) == normalize_login(expected_author)
        && body.trim_end_matches(js_whitespace).ends_with(marker)
}
