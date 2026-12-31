//! Sticky summary and shared report sections.
pub use super::cost_cache::{
    billing_money, render_cache_diagnostic, render_prefix_cache_diagnostic,
};
pub use super::github::SUMMARY_MARKER;
use super::{
    approval::{ApprovalResult, format_approval},
    cost_cache::{CostLabels, cost_cache_rows, fallback_lines},
    custom_agent_footer::render_custom_agent_attribution,
    documentation::{
        DocumentationOutput, add_documentation, local_citation, select_summary_documentation,
    },
    fix_prompt::locale_cmp,
    github::GITHUB_COMMENT_BODY_LIMIT,
};
use revu_core::{
    control::utf16_prefix,
    cost::{Prices, StageCostInput, UsageCostTotals, aggregate_run_costs},
    types::{
        CacheSummary, EffectiveProfile, Finding, FindingSource, ModelStats, Reviewer,
        ReviewerInstanceStats, ReviewerSkippedStats, RiskReport, StaticCheckStat, StaticStatus,
        Verdict,
    },
};
use serde::Serialize;
use std::collections::BTreeSet;

const COMMAND_HELP: &str = "<details>
<summary>Interact with revu</summary>

Post a PR conversation comment (not a review-thread reply), with a command alone on its first nonempty line:

- `@revu review` — Run a full standard review and resume automatic reviews.
- `@revu ultrareview` — Run a full deeper review with high effort and 3 correctness samples, and resume automatic reviews.
- `@revu ignore` — Pause automatic reviews until `@revu review` or `@revu ultrareview`.
- `@revu fix` — Run the fixer when enabled; otherwise return a fix prompt for open findings.
- `@revu ask <question>` or `@revu <multiword question>` — Answer one bounded read-only PR question with pinned-head sources (no linked repositories).

Commands require a running poller with posting enabled for this repository. Review commands require owner, member, collaborator, or write access; ignore and fix allow the PR author, configured teachers, or users with write access. Configured budgets and run limits still apply.

</details>";
const TABLE: [&str; 2] = [
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
];
const SEVERITIES: [revu_core::types::Severity; 4] = {
    use revu_core::types::Severity::*;
    [Critical, High, Medium, Low]
};

#[derive(Clone, Debug, Default)]
pub struct FooterApp {
    pub external_url: Option<String>,
    pub html_url: Option<String>,
    pub name: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct FooterOptions {
    pub enabled: bool,
    pub url: String,
    pub label: String,
    pub run_id: String,
    pub app: Option<FooterApp>,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FooterFormat {
    Markdown,
    Html,
}
#[derive(Clone, Debug)]
pub struct WalkthroughRow {
    pub path: String,
    pub change: String,
    pub reason: String,
}
#[derive(Clone, Debug)]
pub struct StaticContext {
    pub tool: String,
    pub status: StaticStatus,
    pub detail: Option<String>,
    pub findings: Vec<Finding>,
}
#[derive(Clone, Debug)]
pub struct StageFailure {
    pub stage: String,
    pub message: String,
}
#[derive(Clone, Debug)]
pub struct ScopeOptions {
    pub kind: String,
    pub reason: Option<String>,
    pub scoped_files: u64,
    pub total_files: u64,
}
#[derive(Clone, Debug, Default)]
pub struct GateOptions {
    pub skipped: u64,
    pub light: u64,
    pub memo_hits: u64,
}
#[derive(Clone, Debug, Default)]
pub struct SinceLastReview {
    pub fixed: usize,
    pub still_open: usize,
    pub unsure: usize,
    pub new: usize,
    pub needs_a_look: Vec<(String, String)>,
}
#[derive(Clone, Debug)]
pub struct RecallSummary {
    pub status: String,
    pub hits: usize,
    pub notes: Vec<String>,
}

#[derive(Default)]
pub struct ProfileOptions<'a> {
    pub profile: Option<&'a EffectiveProfile>,
    pub chunks: Option<u64>,
    pub chunks_reused: Option<u64>,
    pub scope: Option<&'a ScopeOptions>,
    pub samples: Option<u64>,
    pub instances: Option<&'a [ReviewerInstanceStats]>,
    pub skipped: Option<&'a ReviewerSkippedStats>,
    pub models: Option<&'a ModelStats>,
    pub prices: Option<&'a Prices>,
    pub stage_usage: &'a [StageCostInput<'a>],
    pub accounting: Option<&'a UsageCostTotals>,
    pub cache: Option<&'a CacheSummary>,
    pub tasks_reused: Option<u64>,
    pub tasks_total: Option<u64>,
    pub prefix_cache_hits: Option<u64>,
    pub prefix_cache_measured: Option<u64>,
    pub unverified: bool,
    pub gate: Option<&'a GateOptions>,
}
#[derive(Default)]
pub struct PrSummaryInput<'a> {
    pub findings: &'a [Finding],
    pub inline: &'a [Finding],
    pub nitpicks: &'a [Finding],
    pub outside_diff: &'a [Finding],
    pub inline_overflow: &'a [Finding],
    pub unverified: &'a [Finding],
    pub static_tools: Option<&'a [StaticContext]>,
    pub static_checks: &'a [StaticCheckStat],
    pub risk: Option<&'a RiskReport>,
    pub failures: &'a [StageFailure],
    pub diagnostics: &'a [String],
    pub recall: Option<&'a RecallSummary>,
    pub outcome_suppressed: u64,
    pub profile: ProfileOptions<'a>,
    pub since_last_review: Option<&'a SinceLastReview>,
    pub footer: Option<&'a FooterOptions>,
    pub documentation: Option<&'a DocumentationOutput>,
    pub walkthrough: &'a [WalkthroughRow],
    pub approval: Option<&'a ApprovalResult>,
}

pub(crate) fn enum_text(value: impl Serialize) -> String {
    match serde_json::to_value(value).expect("wire enum serialization") {
        serde_json::Value::String(s) => s,
        _ => unreachable!("expected wire enum"),
    }
}
fn html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
pub(super) fn escape_text(s: &str) -> String {
    let bound = if s.encode_utf16().count() > 240 {
        format!("{}…", utf16_prefix(s, 240))
    } else {
        s.into()
    };
    html(&bound.replace(|c: char| c < ' ' || c == '\u{7f}', " "))
}
pub(super) fn cell(s: &str) -> String {
    escape_text(s).replace('|', "\\|")
}
fn code_text(s: &str) -> String {
    let mut out = String::new();
    for c in escape_text(s).chars() {
        if "\\`*_[]~.:@()/".contains(c) {
            out.push_str(&format!("&#{};", c as u32));
        } else {
            out.push(c);
        }
    }
    out
}

pub fn render_footer(footer: Option<&FooterOptions>, format: FooterFormat) -> Option<String> {
    let f = footer.filter(|f| f.enabled)?;
    let app = f.app.as_ref();
    let label = (!f.label.is_empty())
        .then_some(f.label.as_str())
        .or_else(|| {
            app.and_then(|a| a.name.as_deref())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("revu");
    let url = (!f.url.is_empty())
        .then_some(f.url.as_str())
        .or_else(|| {
            app.and_then(|a| a.external_url.as_deref())
                .filter(|s| !s.is_empty())
        })
        .or_else(|| {
            app.and_then(|a| a.html_url.as_deref())
                .filter(|s| !s.is_empty())
        });
    let attr = |s: &str| escape_text(s).replace('"', "&quot;");
    let reviewed_by = match (url, format) {
        (Some(url), FooterFormat::Html) => {
            format!("<a href=\"{}\">{}</a>", attr(url), escape_text(label))
        }
        (Some(url), FooterFormat::Markdown) => format!(
            "[{label}]({})",
            url.replace('\\', "%5C")
                .replace('(', "%28")
                .replace(')', "%29")
        ),
        (None, _) => escape_text(label),
    };
    let line = format!(
        "Reviewed by {reviewed_by} · revu {} · run {}",
        env!("CARGO_PKG_VERSION"),
        utf16_prefix(&f.run_id, 8)
    );
    if format == FooterFormat::Markdown {
        return Some(line);
    }
    let install = app
        .and_then(|a| a.html_url.as_deref())
        .filter(|s| !s.is_empty())
        .map_or_else(String::new, |url| {
            format!(" · <a href=\"{}\">install</a>", attr(url))
        });
    Some(format!("<sub>{line}{install}</sub>"))
}

pub(crate) fn summary_run_prefix(summary: &str) -> Option<&str> {
    let (_, tail) = summary.rsplit_once("\n---\n<sub>Reviewed by ")?;
    let mut lines = tail.lines();
    let footer = lines.next()?.strip_suffix("</sub>")?;
    // Refresh can append a missing CI table after the generated footer.
    if lines
        .find(|line| !line.is_empty())
        .is_some_and(|line| !matches!(line, "### Static tools" | "### Static checks"))
    {
        return None;
    }
    let footer = footer
        .split_once(" · <a href=\"")
        .map_or(footer, |(by, _)| by);
    let (by, prefix) = footer.rsplit_once(" · run ")?;
    (by.contains(" · revu ")
        && !prefix.is_empty()
        && prefix.len() <= 8
        && prefix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
    .then_some(prefix)
}

pub fn render_walkthrough_table(rows: &[WalkthroughRow]) -> String {
    if rows.is_empty() {
        return String::new();
    }
    let mut rows: Vec<_> = rows.iter().collect();
    rows.sort_by(|a, b| locale_cmp(&a.path, &b.path));
    let mut out = strings([
        "### Walkthrough",
        "",
        "| File | Change | Reason |",
        "| --- | --- | --- |",
    ]);
    out.extend(rows.into_iter().map(|r| {
        format!(
            "| {} | {} | {} |",
            cell(&r.path),
            cell(&r.change),
            cell(&r.reason)
        )
    }));
    out.join("\n")
}
fn strings<const N: usize>(v: [&str; N]) -> Vec<String> {
    v.into_iter().map(str::to_owned).collect()
}
fn heading(title: &str) -> Vec<String> {
    strings(["", title, "", TABLE[0], TABLE[1]])
}
fn static_row(tool: &str, status: StaticStatus, findings: u64, detail: Option<&str>) -> String {
    format!(
        "| {} | {} | {findings} | {} |",
        cell(tool),
        enum_text(status),
        cell(detail.unwrap_or_default())
    )
}
fn tool_rows(tools: &[StaticContext]) -> Vec<(&str, String)> {
    tools
        .iter()
        .map(|t| {
            (
                t.tool.as_str(),
                static_row(
                    &t.tool,
                    t.status,
                    t.findings
                        .iter()
                        .filter(|f| f.source == FindingSource::Static)
                        .count() as u64,
                    t.detail.as_deref(),
                ),
            )
        })
        .collect()
}
fn check_rows(checks: &[StaticCheckStat]) -> Vec<(&str, String)> {
    checks
        .iter()
        .map(|c| {
            (
                c.tool.as_str(),
                static_row(&c.tool, c.status, c.findings_n, c.detail.as_deref()),
            )
        })
        .collect()
}
fn row_key(line: &str) -> Option<&str> {
    let (tool, _) = line.strip_prefix("| ")?.split_once(" | ")?;
    Some(tool)
}

fn add_rows(lines: &mut Vec<String>, title: &str, mut rows: Vec<(&str, String)>) {
    rows.sort_by(|a, b| locale_cmp(a.0, b.0));
    lines.extend(heading(title));
    lines.extend(rows.into_iter().map(|(_, row)| row));
}

fn table_start(lines: &[String], title: &str) -> Option<Option<usize>> {
    let Some(start) = lines.iter().position(|line| line == title) else {
        return Some(None);
    };
    if lines[start + 1..].iter().any(|line| line == title)
        || lines.get(start + 1..start + 4)? != ["", TABLE[0], TABLE[1]]
    {
        return None;
    }
    Some(Some(start))
}

fn replace_section(
    lines: &mut Vec<String>,
    title: &str,
    keys: BTreeSet<String>,
    mut rows: Vec<(&str, String)>,
) -> Option<()> {
    rows.retain(|(tool, _)| keys.contains(&cell(tool)));
    rows.sort_by(|a, b| locale_cmp(a.0, b.0));
    let mut replacements = Vec::new();
    let mut seen = BTreeSet::new();
    for (_, row) in &rows {
        let key = row_key(row)?;
        if !seen.insert(key) {
            return None;
        }
        replacements.push((key, Some(row)));
    }
    let Some(start) = table_start(lines, title)? else {
        if !replacements.is_empty() {
            let end = lines.iter().rposition(|line| !line.is_empty())? + 1;
            let mut section = heading(title);
            section.extend(replacements.into_iter().filter_map(|(_, row)| row.cloned()));
            lines.splice(end..end, section);
        }
        return Some(());
    };
    let mut end = start + 4;
    let mut kept = Vec::new();
    seen.clear();
    for line in lines[end..].iter().take_while(|line| !line.is_empty()) {
        let key = row_key(line)?;
        if !keys.contains(key) {
            kept.push(line.clone());
        } else if !seen.insert(key) {
            return None;
        } else if let Some((_, row)) = replacements.iter_mut().find(|(name, _)| *name == key)
            && let Some(row) = row.take()
        {
            kept.push(row.clone());
        }
        end += 1;
    }
    if end == start + 4 && title == "### Static checks" {
        return None;
    }
    kept.extend(replacements.into_iter().filter_map(|(_, row)| row.cloned()));
    lines.splice(start + 4..end, kept);
    Some(())
}

/// Replace CI rows, or pass empty rows to remove them for continuity comparisons.
/// Return `None` rather than rewriting or ignoring an ambiguous generated section.
pub fn replace_ci_sections(
    summary: &str,
    ci_tools: &[&str],
    tools: &[StaticContext],
    checks: &[StaticCheckStat],
) -> Option<String> {
    let mut lines: Vec<_> = summary.split('\n').map(str::to_owned).collect();
    let tool_keys: BTreeSet<_> = ci_tools.iter().map(|tool| cell(tool)).collect();
    let check_keys: BTreeSet<_> = ci_tools
        .iter()
        .map(|tool| cell(&utf16_prefix(tool, 100)))
        .collect();
    replace_section(&mut lines, "### Static tools", tool_keys, tool_rows(tools))?;
    replace_section(
        &mut lines,
        "### Static checks",
        check_keys,
        check_rows(checks),
    )?;
    Some(lines.join("\n"))
}

pub(crate) fn expire_ci_sections(summary: &str, ci_tools: &[&str]) -> Option<String> {
    let mut lines: Vec<_> = summary.split('\n').map(str::to_owned).collect();
    // Work on each existing table separately: a row can be absent from one of them.
    for (title, projected) in [("### Static tools", false), ("### Static checks", true)] {
        let Some(start) = table_start(&lines, title)? else {
            continue;
        };
        for &name in ci_tools {
            let tool = if projected {
                utf16_prefix(name, 100)
            } else {
                name.into()
            };
            let prefix = format!("| {} | pending | ", cell(&tool));
            for line in lines[start + 4..]
                .iter_mut()
                .take_while(|line| !line.is_empty())
                .filter(|line| line.starts_with(&prefix))
            {
                *line = static_row(
                    &tool,
                    StaticStatus::Skipped,
                    0,
                    Some("CI refresh stopped after 24 hours"),
                );
            }
        }
    }
    Some(lines.join("\n"))
}

pub(crate) fn ci_only_summary_change(before: &str, after: &str, ci_tools: &[&str]) -> Option<bool> {
    let mut expected = replace_ci_sections(before, ci_tools, &[], &[])?;
    let actual = replace_ci_sections(after, ci_tools, &[], &[])?;
    // A missing table can only be added at the end, and only with rows.
    let mut end = expected.trim_end_matches('\n').len();
    for title in ["### Static tools", "### Static checks"] {
        let section = format!("\n{}", heading(title).join("\n"));
        if !before.split('\n').any(|line| line == title)
            && after.contains(&format!("{section}\n| "))
        {
            expected.insert_str(end, &section);
            end += section.len();
        }
    }
    Some(expected == actual)
}

fn count_rows(lines: &mut Vec<String>, input: &PrSummaryInput<'_>) {
    for severity in SEVERITIES {
        lines.push(format!(
            "| {} | {} |",
            enum_text(severity),
            input
                .findings
                .iter()
                .filter(|f| f.severity == severity)
                .count()
        ));
    }
}
fn uncertainty(f: &Finding) -> String {
    if f.verdict == Verdict::Unsure {
        format!(
            " — verifier unsure: <code>{}</code>",
            code_text(f.verifier_reason.as_deref().unwrap_or("reason unavailable"))
        )
    } else {
        String::new()
    }
}
fn collapsed(
    lines: &mut Vec<String>,
    documentation: Option<&DocumentationOutput>,
    title: &str,
    findings: &[Finding],
) {
    if findings.is_empty() {
        return;
    }
    lines.extend([
        String::new(),
        format!("<details><summary>{title} ({})</summary>", findings.len()),
        String::new(),
    ]);
    let mut sorted: Vec<_> = findings.iter().collect();
    sorted.sort_by(|a, b| locale_cmp(&a.file, &b.file).then_with(|| a.line.cmp(&b.line)));
    for f in sorted {
        lines.push(format!(
            "- `{}:{}` — {}{}{}",
            escape_text(&f.file),
            f.line,
            escape_text(&f.title),
            local_citation(documentation, &f.id),
            uncertainty(f),
        ));
        if let Some(s) = f.suggestion.as_deref().filter(|s| !s.is_empty()) {
            // Escaped text is not the original patch; never offer it for application.
            let opener = if s.contains("<!--") {
                "```text"
            } else {
                "```suggestion"
            };
            lines.extend([
                String::new(),
                opener.into(),
                super::comment_body::escape_comment_openers(s).replace("```", "\\`\\`\\`"),
                "```".into(),
            ]);
        }
        let attribution = render_custom_agent_attribution(f.custom_agent_name.as_deref());
        if !attribution.is_empty() {
            lines.push(attribution);
        }
    }
    lines.extend(strings(["", "</details>"]));
}
fn render_summary(
    input: &PrSummaryInput<'_>,
    documentation: Option<&DocumentationOutput>,
    omitted: usize,
    walkthrough: bool,
) -> String {
    let mut lines = strings([
        SUMMARY_MARKER,
        "",
        "## revu review",
        "",
        "| Severity | Count |",
        "| --- | ---: |",
    ]);
    count_rows(&mut lines, input);
    if walkthrough && !input.walkthrough.is_empty() {
        lines.extend([String::new(), render_walkthrough_table(input.walkthrough)]);
    }
    lines.extend([
        String::new(),
        format!("Inline comments: {}", input.inline.len()),
    ]);
    if let Some(s) = input.since_last_review {
        lines.extend(strings(["", "### Since last review", ""]));
        lines.push(format!(
            "{} fixed, {} still open, {} unsure, {} new",
            s.fixed, s.still_open, s.unsure, s.new
        ));
        if !s.needs_a_look.is_empty() {
            lines.extend(strings(["", "Needs a look:"]));
            lines.extend(
                s.needs_a_look
                    .iter()
                    .map(|(f, fp)| format!("- {} ({})", escape_text(f), escape_text(fp))),
            );
        }
    }
    collapsed(&mut lines, documentation, "Nitpicks", input.nitpicks);
    collapsed(
        &mut lines,
        documentation,
        "Outside the diff",
        input.outside_diff,
    );
    collapsed(
        &mut lines,
        documentation,
        "Unverified findings",
        input.unverified,
    );
    if input.profile.profile.is_some() {
        lines.push(String::new());
        lines.extend(render_profile(&input.profile, false));
    }
    if input.outcome_suppressed > 0 {
        lines.push(format!("Outcome-suppressed: {}", input.outcome_suppressed));
    }
    if let Some(tools) = input.static_tools {
        add_rows(&mut lines, "### Static tools", tool_rows(tools));
    }
    if !input.static_checks.is_empty() {
        add_rows(
            &mut lines,
            "### Static checks",
            check_rows(input.static_checks),
        );
    }
    if let Some(risk) = input.risk {
        add_risk(&mut lines, risk);
    }
    if let Some(recall) = input.recall {
        lines.extend(strings(["", "### Memory", ""]));
        lines.push(format!("Status: {}", escape_text(&recall.status)));
        lines.push(format!("Hits: {}", recall.hits));
        add_notes(&mut lines, &recall.notes, "memory");
        if recall.status != "ok" {
            lines.push("- Memory context may be incomplete; this is not a suppression or zero-history signal.".into());
        }
    }
    if !input.failures.is_empty() {
        lines.extend(strings(["", "### Stage failures"]));
        lines.extend(
            input
                .failures
                .iter()
                .take(10)
                .map(|f| format!("- {}: {}", escape_text(&f.stage), escape_text(&f.message))),
        );
        if input.failures.len() > 10 {
            lines.push(format!(
                "{} more stage failures omitted.",
                input.failures.len() - 10
            ));
        }
    }
    if !input.diagnostics.is_empty() {
        lines.push(String::new());
        lines.extend(
            input
                .diagnostics
                .iter()
                .map(|d| format!("Diagnostic: {}", escape_text(d))),
        );
    }
    collapsed(
        &mut lines,
        documentation,
        "Findings kept in summary",
        input.inline_overflow,
    );
    add_documentation(&mut lines, documentation, input.inline, omitted);
    if let Some(a) = format_approval(input.approval) {
        lines.extend([String::new(), a]);
    }
    lines.extend(strings(["", COMMAND_HELP]));
    if let Some(footer) = render_footer(input.footer, FooterFormat::Html) {
        lines.extend([String::new(), "---".into(), footer]);
    }
    lines.push(String::new());
    lines.join("\n")
}

pub fn render_pr_summary(input: &PrSummaryInput<'_>) -> String {
    let full = render_summary(input, input.documentation, 0, true);
    if full.len() <= GITHUB_COMMENT_BODY_LIMIT {
        return full;
    }
    let compact = render_summary(input, input.documentation, 0, false);
    if compact.len() <= GITHUB_COMMENT_BODY_LIMIT {
        return compact;
    }
    if let Some(doc) = input.documentation {
        let (selected, omitted) = select_summary_documentation(doc, |candidate, count| {
            render_summary(input, Some(candidate), count, false).len() <= GITHUB_COMMENT_BODY_LIMIT
        });
        let summary = render_summary(input, Some(&selected), omitted, false);
        if summary.len() <= GITHUB_COMMENT_BODY_LIMIT {
            return summary;
        }
    }
    bound_summary(input)
}
fn bound_summary(input: &PrSummaryInput<'_>) -> String {
    let mut lines = strings([
        SUMMARY_MARKER,
        "",
        "## revu review",
        "",
        "Summary truncated to GitHub comment limit.",
        "Summary details omitted; compact findings follow. Long locations/titles may be shortened.",
        "",
        "| Severity | Count |",
        "| --- | ---: |",
    ]);
    count_rows(&mut lines, input);
    lines.extend([
        String::new(),
        format!("Inline comments: {}", input.inline.len()),
    ]);
    if !input.failures.is_empty() {
        lines.extend([String::new(),format!("Review incomplete: {} stage failure(s). Findings do not represent a complete review.",input.failures.len())]);
    }
    let categories = [
        ("Outside the diff", input.outside_diff),
        ("Findings kept in summary", input.inline_overflow),
        ("Unverified findings", input.unverified),
        ("Nitpicks", input.nitpicks),
    ];
    let footer = render_footer(input.footer, FooterFormat::Html);
    let base = format!("\n\n{COMMAND_HELP}");
    let mut tail = footer.map_or_else(|| format!("{base}\n"), |f| format!("{base}\n\n---\n{f}\n"));
    let reserve = categories.len() * 200;
    if lines.join("\n").len() + tail.len() + reserve > GITHUB_COMMENT_BODY_LIMIT {
        tail = format!("{base}\n\nFooter omitted to fit GitHub comment limit.\n");
    }
    let mut bytes = lines.join("\n").len() + tail.len() + reserve;
    for (title, findings) in categories {
        if findings.is_empty() {
            continue;
        }
        lines.extend([
            String::new(),
            format!("### {title} ({})", findings.len()),
            String::new(),
        ]);
        let mut sorted: Vec<_> = findings.iter().collect();
        sorted.sort_by(|a, b| {
            a.severity
                .cmp(&b.severity)
                .then_with(|| locale_cmp(&a.file, &b.file))
                .then_with(|| a.line.cmp(&b.line))
                .then_with(|| locale_cmp(&a.title, &b.title))
        });
        let mut included = 0;
        for f in sorted {
            let row = format!(
                "- <code>{}:{}</code> — <code>{}</code>{}",
                code_text(&f.file),
                f.line,
                code_text(&f.title),
                uncertainty(f)
            );
            let cost = row.len() + 1;
            if bytes + cost > GITHUB_COMMENT_BODY_LIMIT {
                break;
            }
            lines.push(row);
            bytes += cost;
            included += 1;
        }
        lines.extend([
            String::new(),
            format!(
                "Included {included}; omitted {} of {} findings.",
                findings.len() - included,
                findings.len()
            ),
        ]);
    }
    lines.join("\n") + &tail
}

fn add_notes(lines: &mut Vec<String>, notes: &[String], kind: &str) {
    lines.extend(
        notes
            .iter()
            .take(5)
            .map(|n| format!("- {}", escape_text(n))),
    );
    if notes.len() > 5 {
        lines.push(format!("- {} more {kind} notes omitted.", notes.len() - 5));
    }
}
fn add_risk(lines: &mut Vec<String>, risk: &RiskReport) {
    let status = enum_text(risk.status);
    lines.extend(strings(["", "### Risk", ""]));
    lines.push(format!("Status: {status}"));
    add_notes(lines, risk.notes.as_deref().unwrap_or_default(), "risk");
    if status != "ok" {
        lines.push("- Partial/unavailable risk data is not a zero-risk signal.".into());
    }
    let mut entries: Vec<_> = risk
        .entries
        .iter()
        .filter(|e| {
            let file = &e.file;
            !file.rsplit('/').next().unwrap_or_default().starts_with('.')
                && !file.starts_with("docs/")
                && !file.starts_with("agents/")
                && !file.rsplit_once('.').is_some_and(|(_, x)| {
                    matches!(
                        x.to_ascii_lowercase().as_str(),
                        "md" | "json" | "yaml" | "yml" | "toml" | "lock"
                    )
                })
        })
        .collect();
    let priority = |s: String| match s.as_str() {
        "high" => 0,
        "medium" => 1,
        "low" => 2,
        _ => 9,
    };
    entries.sort_by(|a, b| {
        priority(enum_text(a.priority))
            .cmp(&priority(enum_text(b.priority)))
            .then_with(|| locale_cmp(&a.file, &b.file))
            .then_with(|| locale_cmp(&a.symbol, &b.symbol))
    });
    if entries.is_empty() {
        lines.extend(strings(["", "No source-file risk entries."]));
        return;
    }
    lines.extend(strings([
        "",
        "| Priority | File | Symbol | Fan-in | Has test | Flows |",
        "| --- | --- | --- | ---: | --- | --- |",
    ]));
    for e in entries.iter().take(10) {
        lines.push(format!(
            "| {} | {} | {} | {} | {} | {} |",
            enum_text(e.priority),
            cell(&e.file),
            cell(&e.symbol),
            if e.fan_in < 0 {
                "unknown".into()
            } else {
                e.fan_in.to_string()
            },
            enum_text(e.has_test),
            cell(&e.flows.join(", "))
        ));
    }
    if entries.len() > 10 {
        lines.push(format!("\n{} more risk rows omitted.", entries.len() - 10));
    }
}

pub fn render_profile(o: &ProfileOptions<'_>, local: bool) -> Vec<String> {
    let Some(profile) = o.profile else {
        return vec![];
    };
    let instances = o.instances.unwrap_or_default();
    let calculated;
    let totals = if let Some(totals) = o.accounting {
        totals
    } else {
        calculated = aggregate_run_costs(
            instances,
            o.models.unwrap_or(&ModelStats::new()),
            o.prices.unwrap_or(&Prices::new()),
            o.stage_usage,
        );
        &calculated
    };
    let mut lines = strings(["### Profile", ""]);
    lines.push(format!(
        "Profile: {} ({})",
        escape_text(&profile.name),
        escape_text(&profile.reason)
    ));
    if let Some(s) = o.scope {
        lines.push(format!(
            "scope {} ({}): {} of {} files",
            s.kind,
            escape_text(s.reason.as_deref().unwrap_or("unknown")),
            s.scoped_files,
            s.total_files
        ));
    }
    let cached = o
        .chunks_reused
        .map_or_else(String::new, |n| format!(" ({n} cached)"));
    lines.push(format!(
        "Chunks: {}{cached}; reviewer instances: {}",
        o.chunks.unwrap_or(1),
        o.instances
            .map(|x| x.len() as u64)
            .or(o.samples)
            .unwrap_or(1)
    ));
    lines.extend(fallback_lines(instances, totals));
    lines.extend(render_cache_diagnostic(
        o.cache,
        o.tasks_reused,
        o.tasks_total,
    ));
    lines.extend(render_prefix_cache_diagnostic(
        o.prefix_cache_hits,
        o.prefix_cache_measured,
    ));
    if let Some(&n) = o
        .skipped
        .and_then(|s| s.get(&Reviewer::Guidelines))
        .filter(|&&n| n > 0)
    {
        lines.push(format!("Skipped guideline tasks: {n}"));
    }
    if let Some(g) = o
        .gate
        .filter(|g| g.skipped > 0 || g.light > 0 || g.memo_hits > 0)
    {
        lines.push(format!(
            "Gate: {} skipped; {} light; {} cached",
            g.skipped, g.light, g.memo_hits
        ));
    }
    let timed_out = instances
        .iter()
        .filter(|i| i.timed_out == Some(true))
        .count();
    let finalized = instances
        .iter()
        .filter(|i| i.finalized_after_cap == Some(true))
        .count();
    if timed_out != 0 || finalized != 0 {
        lines.push(format!(
            "Cap outcomes: {timed_out} timed out; {finalized} finalized after cap"
        ));
    }
    lines.extend(cost_cache_rows(
        totals,
        if local {
            CostLabels::Note
        } else {
            CostLabels::Inline
        },
    ));
    lines
}
