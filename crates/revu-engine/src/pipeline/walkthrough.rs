//! Walkthrough accounting and events, independent of output mode.

use revu_core::types::TaskCounts;
use serde_json::{Value, json};

use crate::stages::walkthrough::{WalkthroughResult, WalkthroughRow};

// The report renderer handles HTML, pipes and controls. Escape Markdown
// delimiters and break bare autolinks before handing model text to it.
pub(crate) fn report_rows(rows: &[WalkthroughRow]) -> Vec<WalkthroughRow> {
    fn plain(value: &str) -> String {
        let mut text = String::new();
        let autolink = value.contains("://")
            || value.to_ascii_lowercase().contains("www.")
            || value.contains('@');
        for ch in value.chars() {
            if "\\`*_[]~!".contains(ch) {
                text.push('\\');
            }
            text.push(ch);
            // Some renderers detect bare URLs after interpreting backslash escapes.
            if autolink && matches!(ch, ':' | '.' | '@') {
                text.push('\u{200b}');
            }
        }
        text
    }
    rows.iter()
        .map(|row| WalkthroughRow {
            path: plain(&row.path),
            change: plain(&row.change),
            reason: plain(&row.reason),
        })
        .collect()
}

pub(crate) fn started() -> Value {
    json!({"type":"stage.started","stage":"walkthrough"})
}

pub(crate) fn completed(result: Option<&WalkthroughResult>) -> Value {
    let rows = result.and_then(|r| r.rows.as_ref()).map_or(0, Vec::len);
    let counts = counts(result);
    json!({"type":"stage.completed","stage":"walkthrough","counts":{
        "rows":rows,"success":counts.successful,"failure":1-counts.successful
    }})
}

pub(crate) fn counts(result: Option<&WalkthroughResult>) -> TaskCounts {
    let completed = u64::from(result.is_some());
    let successful = u64::from(result.is_some_and(|r| r.note.is_none()));
    TaskCounts {
        planned: 1,
        completed,
        successful,
        failed: completed - successful,
    }
}
