//! Bounded recall query selection and evidence assembly.

use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
};

use regex::Regex;
use revu_core::{
    control::js_whitespace,
    types::{DiffHunk, ReviewInput, RiskReport, Status},
};
use serde::Serialize;

use crate::{
    diff::parse::safe_tree_path,
    input::chunk::{DiffRowKind, hunk_rows},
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

const QUERY_UNITS: usize = 500;
const ENRICHED_QUERY_CAP: usize = 2;

pub fn build_recall_queries<'a>(
    input: &ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
) -> Vec<String> {
    select_queries(input, rule_ids)
        .into_iter()
        .map(|query| query.text)
        .collect()
}

/// Add bounded labels to the existing file and hunk queries, without adding a
/// category or changing selection order. The caller supplies the selected input
/// and risk from that comparison, not the unfiltered comparison or a cached report.
pub fn build_scoped_recall_queries<'a>(
    input: &ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
    risk: Option<&RiskReport>,
) -> Vec<String> {
    enrich_queries(input, rule_ids, risk, None)
}

/// Incremental PR hunks can contain additions already reviewed on the previous
/// head. Keep the legacy query vector, but source new hints from the actual
/// delta. Risk rows have no line coordinates: on these runs require a matching
/// declaration in the selected delta before using the row or its flows.
pub fn build_incremental_recall_queries<'a>(
    input: &ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
    risk: Option<&RiskReport>,
    delta_hunks: &[DiffHunk],
) -> Vec<String> {
    enrich_queries(input, rule_ids, risk, Some(delta_hunks))
}

fn enrich_queries<'a>(
    input: &ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
    risk: Option<&RiskReport>,
    delta_hunks: Option<&[DiffHunk]>,
) -> Vec<String> {
    let mut queries = select_queries(input, rule_ids);
    let mut used = HashSet::new();
    for index in 0..queries.len() {
        if used.len() == ENRICHED_QUERY_CAP {
            break;
        }
        let Some(file) = queries[index].file.filter(|f| !used.contains(f)) else {
            continue;
        };
        let available = QUERY_UNITS - queries[index].text.encode_utf16().count();
        if let Some(labels) = scoped_labels(input, file, risk, delta_hunks, available) {
            let text = format!("{}{labels}", queries[index].text);
            if queries.iter().all(|query| query.text != text) {
                queries[index].text = text;
                used.insert(file);
            }
        }
    }
    queries.into_iter().map(|query| query.text).collect()
}

struct Query<'a> {
    text: String,
    file: Option<&'a str>,
}

fn select_queries<'a, 'b>(
    input: &'b ReviewInput,
    rule_ids: impl IntoIterator<Item = &'a str>,
) -> Vec<Query<'b>> {
    static DIFF: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(^|[\r\n\u{2028}\u{2029}])[-+@][^\r\n\u{2028}\u{2029}]*").expect("valid regex")
    });
    let mut files = input
        .changed_files
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>();
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let files = files.into_iter().map(|file| Query {
        text: format!("file {} rejected accepted fixed", clip(file, 200)),
        file: Some(file),
    });
    let mut rules: Vec<_> = rule_ids.into_iter().collect();
    rules.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    rules.dedup();
    let rules = rules.into_iter().map(|rule| Query {
        text: format!("rule {} rejected accepted fixed", clip(rule, 200)),
        file: None,
    });
    let hunks = input.hunks.iter().map(|hunk| Query {
        text: format!(
            "changed {} {}",
            clip(&hunk.file, 120),
            clip(&DIFF.replace_all(&hunk.text, "$1 "), 260)
        ),
        file: Some(&hunk.file),
    });
    let compact = [category(files), category(rules), category(hunks)];
    if compact.iter().map(Vec::len).sum::<usize>() <= RECALL_QUERY_CAP {
        return compact.into_iter().flatten().collect();
    }
    let rows = compact.iter().map(Vec::len).max().unwrap_or(0);
    let mut categories = compact.map(Vec::into_iter);
    (0..rows)
        .flat_map(|_| categories.each_mut().map(Iterator::next))
        .flatten()
        .take(RECALL_QUERY_CAP)
        .collect()
}

fn category<'a>(items: impl Iterator<Item = Query<'a>>) -> Vec<Query<'a>> {
    let mut seen = HashSet::new();
    items
        .filter_map(|mut query| {
            query.text = clip(&query.text, QUERY_UNITS);
            (!query.text.is_empty() && seen.insert(query.text.clone())).then_some(query)
        })
        .collect()
}

fn scoped_labels(
    input: &ReviewInput,
    file: &str,
    risk: Option<&RiskReport>,
    delta_hunks: Option<&[DiffHunk]>,
    units: usize,
) -> Option<String> {
    if !safe_tree_path(file) || !input.changed_files.iter().any(|path| path == file) {
        return None;
    }
    // Use only delta additions also selected in the actual review hunks.
    let selected_lines: HashSet<_> = input
        .hunks
        .iter()
        .filter(|hunk| hunk.file == file)
        .flat_map(|hunk| hunk.added_lines.iter().copied())
        .collect();
    let declarations =
        changed_declarations(delta_hunks.unwrap_or(&input.hunks), file, &selected_lines);
    // A bare name shared by two declarations cannot say which one the delta touched.
    let unique = |symbol: &str| {
        risk.into_iter()
            .flat_map(|report| &report.entries)
            .filter(|entry| entry.file == file && entry.symbol == symbol)
            .count()
            == 1
    };
    // A scoped report may still contain unknown rows. Only rows with measured
    // fan-in are independently corroborated; Git's lexical fallback uses -1.
    let entries = || {
        risk.filter(|report| report.status != Status::Unavailable)
            .into_iter()
            .flat_map(|report| &report.entries)
            .filter(|entry| {
                entry.file == file
                    && entry.fan_in >= 0
                    && valid_label(&entry.symbol)
                    && !entry.symbol.contains(' ')
            })
            .filter(|entry| {
                delta_hunks.is_none()
                    || declarations.contains(entry.symbol.as_str()) && unique(&entry.symbol)
            })
    };
    let symbols = entries().map(|entry| entry.symbol.as_str()).collect();
    let flows: BTreeSet<_> = entries()
        .flat_map(|entry| &entry.flows)
        .map(String::as_str)
        .filter(|flow| valid_label(flow))
        .collect();
    let mut suffix = String::new();
    let mut remaining = units;
    for (kind, labels) in [
        (" declaration ", declarations),
        (" symbol ", symbols),
        (" flow ", flows),
    ] {
        if let Some((label, len)) = labels.into_iter().find_map(|label| {
            let len = kind.len() + label.encode_utf16().count();
            (len <= remaining).then_some((label, len))
        }) {
            suffix.push_str(kind);
            suffix.push_str(label);
            remaining -= len;
        }
    }
    (!suffix.is_empty()).then_some(suffix)
}

fn changed_declarations<'a>(
    hunks: &'a [DiffHunk],
    file: &str,
    selected_lines: &HashSet<u64>,
) -> BTreeSet<&'a str> {
    // Query hints are lexical, not line ownership or proof of an AST match.
    // Use only declaration heads on selected, validated added rows.
    static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^[\t ]*(?:(?:pub(?:\([A-Za-z_:]+\))?|export|default|declare|",
            r"async|abstract|public|private|protected|static|unsafe|final)[\t ]+)*",
            r"(?:function|class|interface|type|enum|const|let|var|fn|struct|trait|def|func)",
            r"[\t ]+([A-Za-z_$][A-Za-z0-9_$]*)(?:[^A-Za-z0-9_$]|$)"
        ))
        .expect("valid declaration pattern")
    });
    hunks
        .iter()
        .filter(|hunk| hunk.file == file && !hunk.added_lines.is_empty())
        .filter_map(|hunk| hunk_rows(hunk).map(|rows| (hunk, rows)))
        .flat_map(|(hunk, rows)| {
            // Recorded coordinates may be a narrower selected subset of the hunk.
            let added: HashSet<_> = hunk.added_lines.iter().copied().collect();
            rows.into_iter().filter_map(move |row| {
                if row.kind == DiffRowKind::Added
                    && added.contains(&row.new_line)
                    && selected_lines.contains(&row.new_line)
                {
                    let capture = DECLARATION.captures(row.text)?.get(1)?.as_str();
                    valid_label(capture).then_some(capture)
                } else {
                    None
                }
            })
        })
        .collect()
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 320
        && label.encode_utf16().count() <= 80
        && label.trim() == label
        && label.chars().any(char::is_alphanumeric)
        && label
            .chars()
            .all(|ch| ch.is_alphanumeric() || " _.$:-<>".contains(ch))
}

fn clip(value: &str, max: usize) -> String {
    let normalized = value
        .split(|c: char| c.is_ascii_control() || js_whitespace(c))
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    clip_utf16(&normalized, max).into()
}
