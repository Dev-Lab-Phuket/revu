//! Bounded recall query selection and evidence assembly.

use std::{collections::HashSet, sync::LazyLock};

use regex::Regex;
use revu_core::{control::js_whitespace, types::ReviewInput};
use serde::Serialize;

use crate::{
    memory::{
        MemoryProvider, RECALL_HIT_CAP, RECALL_QUERY_CAP, hindsight::RecallResult,
        learnings::clip_utf16,
    },
    state::db::StateDb,
};

#[derive(Serialize, Debug)]
pub struct RecallStageResult {
    #[serde(flatten)]
    pub result: RecallResult,
    pub queries: Vec<String>,
}

pub async fn run_recall_stage<'a>(
    input: &ReviewInput,
    matched_rule_ids: impl IntoIterator<Item = &'a str>,
    provider: &dyn MemoryProvider,
    state: Option<&StateDb>,
    repo: &str,
) -> Option<RecallStageResult> {
    let queries = build_recall_queries(input, matched_rule_ids);
    let mut result = provider.recall(state, repo, &queries, 5).await?;
    result.hits.truncate(RECALL_HIT_CAP);
    Some(RecallStageResult { result, queries })
}

pub fn build_recall_queries<'a>(
    input: &ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
) -> Vec<String> {
    static DIFF: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(^|[\r\n\u{2028}\u{2029}])[-+@][^\r\n\u{2028}\u{2029}]*").expect("valid regex")
    });
    let mut files = input
        .changed_files
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let files = files
        .into_iter()
        .map(|file| format!("file {} rejected accepted fixed", clip(file, 200)));
    let mut rules: Vec<_> = rule_ids.into_iter().collect();
    rules.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    rules.dedup();
    let rules = rules
        .into_iter()
        .map(|rule| format!("rule {} rejected accepted fixed", clip(rule, 200)));
    let hunks = input.hunks.iter().map(|hunk| {
        format!(
            "changed {} {}",
            clip(&hunk.file, 120),
            clip(&DIFF.replace_all(&hunk.text, "$1 "), 260)
        )
    });
    let compact = [category(files), category(rules), category(hunks)];
    if compact.iter().map(Vec::len).sum::<usize>() <= RECALL_QUERY_CAP {
        return compact.into_iter().flatten().collect();
    }
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for index in 0..compact.iter().map(Vec::len).max().unwrap_or(0) {
        for items in &compact {
            if let Some(query) = items.get(index)
                && seen.insert(query)
            {
                out.push(query.clone());
                if out.len() == RECALL_QUERY_CAP {
                    return out;
                }
            }
        }
    }
    out
}

fn category(items: impl Iterator<Item = String>) -> Vec<String> {
    let mut seen = HashSet::new();
    items
        .map(|item| clip(&item, 500))
        .filter(|item| !item.is_empty() && seen.insert(item.clone()))
        .collect()
}

fn clip(value: &str, max: usize) -> String {
    let normalized = value
        .split(|c: char| c.is_ascii_control() || js_whitespace(c))
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    clip_utf16(&normalized, max).into()
}
