//! Walkthrough accounting and events, independent of output mode.

use revu_core::types::TaskCounts;
use serde_json::{Value, json};

use crate::stages::walkthrough::WalkthroughResult;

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
