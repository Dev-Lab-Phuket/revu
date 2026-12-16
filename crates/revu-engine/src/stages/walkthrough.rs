//! Optional, comparison-scoped review summary.

use std::{collections::HashSet, time::Duration};

use revu_core::{
    control::{js_whitespace, utf16_prefix},
    types::ReviewInput,
};
use serde::Deserialize;
use tokio_util::sync::CancellationToken;

use super::{accounting::StageAccounting, prompts::WALKTHROUGH};
pub use crate::output::summary::WalkthroughRow;
use crate::runner::{
    contracts::{RunError, RunFailure, RunOptions, Runner},
    json_fence::extract_fenced_json,
};

#[derive(Debug)]
pub struct WalkthroughResult {
    pub rows: Option<Vec<WalkthroughRow>>,
    pub accounting: StageAccounting,
    pub note: Option<String>,
}

pub fn parse_walkthrough(text: &str, changed_files: &[String]) -> Option<Vec<WalkthroughRow>> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Response {
        rows: Vec<Row>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Row {
        path: String,
        change: String,
        reason: String,
    }

    let text = text.trim_matches(js_whitespace);
    let json = extract_fenced_json(text, true, false).unwrap_or(text);
    let response: Response = serde_json::from_str(json).ok()?;
    if !(1..=50).contains(&response.rows.len()) {
        return None;
    }
    let paths: HashSet<_> = changed_files.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut rows = Vec::with_capacity(response.rows.len());
    for row in response.rows {
        let path = clean(&row.path, 10_000);
        let change = clean(&row.change, 200);
        let reason = clean(&row.reason, 200);
        if change.is_empty()
            || reason.is_empty()
            || path.is_empty()
            || !paths.contains(path.as_str())
            || !seen.insert(path.clone())
        {
            return None;
        }
        rows.push(WalkthroughRow {
            path,
            change,
            reason,
        });
    }
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    rows.sort_by(|a, b| collator.compare(&a.path, &b.path));
    Some(rows)
}

fn clean(value: &str, cap: usize) -> String {
    let mut result = String::with_capacity(value.len());
    let mut previous_control = false;
    for ch in value.chars() {
        if ch.is_ascii_control() {
            if !previous_control {
                result.push(' ');
            }
            previous_control = true;
        } else {
            result.push(ch);
            previous_control = false;
        }
    }
    utf16_prefix(result.trim_matches(js_whitespace), cap)
}

/// Build the whole comparison independently of reviewer chunk packs.
pub async fn run_comparison_walkthrough(
    input: &ReviewInput,
    runner: &mut dyn Runner,
    model: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<WalkthroughResult, RunFailure> {
    let pack = crate::input::pack::whole_comparison_pack(input);
    run_walkthrough(input, runner, model, &pack.text, timeout, cancel).await
}

pub async fn run_walkthrough(
    input: &ReviewInput,
    runner: &mut dyn Runner,
    model: &str,
    comparison: &str,
    timeout: Duration,
    cancel: &CancellationToken,
) -> Result<WalkthroughResult, RunFailure> {
    if cancel.is_cancelled() {
        return Err(RunFailure {
            kind: RunError::Aborted,
            meta: Default::default(),
        });
    }
    let prompt = format!(
        "{}\n\n{comparison}",
        WALKTHROUGH.trim_matches(js_whitespace)
    );
    let result = runner
        .run(RunOptions {
            agent: "verifier",
            model,
            prompt: &prompt,
            timeout,
            cancel,
            max_turns: Some(6),
            tool_budget: None,
            finalize_on_limit: true,
            transport_retries: true,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
        })
        .await;
    let mut accounting = StageAccounting::default();
    match result {
        Ok(result) => {
            if cancel.is_cancelled() {
                return Err(RunFailure {
                    kind: RunError::Aborted,
                    meta: Box::new(result.meta),
                });
            }
            accounting.record(&result.meta, false);
            let rows = parse_walkthrough(&result.text, &input.changed_files);
            let note = rows
                .is_none()
                .then(|| "walkthrough omitted: invalid response".into());
            Ok(WalkthroughResult {
                rows,
                accounting,
                note,
            })
        }
        Err(error) if cancel.is_cancelled() || error.kind.is_terminal() => Err(error),
        Err(error) => {
            accounting.record(&error.meta, true);
            accounting.tokens_est = 0;
            Ok(WalkthroughResult {
                rows: None,
                accounting,
                note: Some(format!("walkthrough omitted: {error}")),
            })
        }
    }
}
