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
    control::js_whitespace,
    cost::{Prices, StageCostInput, UsageCostTotals, aggregate_run_costs},
    types::{
        CacheSummary, EffectiveProfile, Finding, FindingSource, ModelStats, Reviewer,
        ReviewerInstanceStats, ReviewerSkippedStats, RiskReport, StaticCheckStat, StaticStatus,
        Verdict,
    },
};
use serde::Serialize;
use std::collections::BTreeMap;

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

pub(super) fn enum_text(value: impl Serialize) -> String {
    match serde_json::to_value(value).expect("wire enum serialization") {
        serde_json::Value::String(s) => s,
        _ => unreachable!("expected wire enum"),
    }
}
// JS uses UTF-16 slice; a split surrogate becomes U+FFFD on UTF-8 output.
pub(super) fn utf16_prefix(s: &str, n: usize) -> String {
    String::from_utf16_lossy(&s.encode_utf16().take(n).collect::<Vec<_>>())
}
fn html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}
fn escape_text(s: &str) -> String {
    let bound = if s.encode_utf16().count() > 240 {
        format!("{}…", utf16_prefix(s, 240))
    } else {
        s.into()
    };
    html(&bound.replace(|c: char| c < ' ' || c == '\u{7f}', " "))
}
fn cell(s: &str) -> String {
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
fn first_cell(line: &str) -> Option<&str> {
    line.strip_prefix("| ")?
        .split_once(" |")
        .map(|(first, _)| first)
        .filter(|x| !x.is_empty())
}
fn add_rows(lines: &mut Vec<String>, title: &str, mut rows: Vec<(&str, String)>) {
    rows.sort_by(|a, b| locale_cmp(a.0, b.0));
    lines.extend(heading(title));
    lines.extend(rows.into_iter().map(|(_, row)| row));
}
fn replace_section(
    summary: &str,
    title: &str,
    mut rows: Vec<(&str, String)>,
    checks: bool,
) -> String {
    let mut lines: Vec<_> = summary
        .trim_end_matches(js_whitespace)
        .split('\n')
        .map(str::to_owned)
        .collect();
    let Some(start) = lines.iter().position(|s| s == title) else {
        let mut section = Vec::new();
        add_rows(&mut section, title, rows);
        return format!("{}{}\n", lines.join("\n"), section.join("\n"));
    };
    let start_rows = (start + 4).min(lines.len());
    let end = start_rows
        + lines[start_rows..]
            .iter()
            .take_while(|line| first_cell(line).is_some())
            .count();
    let replacements: BTreeMap<_, _> = rows
        .iter()
        .map(|(tool, row)| (cell(tool), row.clone()))
        .collect();
    let mut replacement = heading(title);
    replacement.extend(lines[start_rows..end].iter().map(|line| {
        first_cell(line)
            .and_then(|key| replacements.get(key))
            .unwrap_or(line)
            .clone()
    }));
    rows.sort_by(|a, b| locale_cmp(a.0, b.0));
    for (tool, row) in &rows {
        let key = cell(tool);
        if !replacement[5..]
            .iter()
            .any(|line| first_cell(line) == Some(key.as_str()))
        {
            replacement.push(if checks {
                replacements[&key].clone()
            } else {
                row.clone()
            });
        }
    }
    let start = if start > 0 && lines[start - 1].is_empty() {
        start - 1
    } else {
        start
    };
    lines.splice(start..end, replacement);
    format!("{}\n", lines.join("\n"))
}
pub fn replace_static_section(summary: &str, tools: &[StaticContext]) -> String {
    replace_section(summary, "### Static tools", tool_rows(tools), false)
}
pub fn replace_static_checks_section(summary: &str, checks: &[StaticCheckStat]) -> String {
    if checks.is_empty() {
        summary.into()
    } else {
        replace_section(summary, "### Static checks", check_rows(checks), true)
    }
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
fn collapsed<'a>(
    lines: &mut Vec<String>,
    locations: &mut Vec<CitationLocation<'a>>,
    title: &str,
    findings: &'a [Finding],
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
        let mut row = format!(
            "- `{}:{}` — {}",
            escape_text(&f.file),
            f.line,
            escape_text(&f.title),
        );
        locations.push(CitationLocation {
            line: lines.len(),
            offset: row.len(),
            finding_id: &f.id,
        });
        row.push_str(&uncertainty(f));
        lines.push(row);
        if let Some(s) = f.suggestion.as_deref().filter(|s| !s.is_empty()) {
            lines.extend([
                String::new(),
                "```suggestion".into(),
                s.replace("```", "\\`\\`\\`"),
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
struct CitationLocation<'a> {
    line: usize,
    offset: usize,
    finding_id: &'a str,
}

// Render fixed lines once; citation trials only measure the variable additions.
struct SummaryTemplate<'a> {
    lines: Vec<String>,
    citations: Vec<CitationLocation<'a>>,
    walkthrough: Option<(usize, String)>,
    documentation_line: usize,
    bytes: usize,
}

impl SummaryTemplate<'_> {
    fn documentation(
        &self,
        doc: Option<&DocumentationOutput>,
        inline: &[Finding],
        omitted: usize,
    ) -> (Vec<String>, Vec<String>, usize) {
        let mut section = Vec::new();
        add_documentation(&mut section, doc, inline, omitted);
        let citations: Vec<_> = self
            .citations
            .iter()
            .map(|location| local_citation(doc, location.finding_id))
            .collect();
        let bytes = section.iter().map(|line| line.len() + 1).sum::<usize>()
            + citations.iter().map(String::len).sum::<usize>();
        (section, citations, bytes)
    }

    fn render(mut self, section: Vec<String>, citations: Vec<String>, walkthrough: bool) -> String {
        for (location, citation) in self.citations.into_iter().zip(citations) {
            self.lines[location.line].insert_str(location.offset, &citation);
        }
        self.lines
            .splice(self.documentation_line..self.documentation_line, section);
        if let Some((at, table)) = self.walkthrough.filter(|_| walkthrough) {
            self.lines.splice(at..at, [String::new(), table]);
        }
        self.lines.join("\n")
    }
}

fn summary_template<'a>(input: &PrSummaryInput<'a>) -> SummaryTemplate<'a> {
    let mut lines = strings([
        SUMMARY_MARKER,
        "",
        "## revu review",
        "",
        "| Severity | Count |",
        "| --- | ---: |",
    ]);
    count_rows(&mut lines, input);
    let walkthrough = (!input.walkthrough.is_empty())
        .then(|| (lines.len(), render_walkthrough_table(input.walkthrough)));
    let mut citations = Vec::new();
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
    collapsed(&mut lines, &mut citations, "Nitpicks", input.nitpicks);
    collapsed(
        &mut lines,
        &mut citations,
        "Outside the diff",
        input.outside_diff,
    );
    collapsed(
        &mut lines,
        &mut citations,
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
        &mut citations,
        "Findings kept in summary",
        input.inline_overflow,
    );
    let documentation_line = lines.len();
    if let Some(a) = format_approval(input.approval) {
        lines.extend([String::new(), a]);
    }
    lines.extend(strings(["", COMMAND_HELP]));
    if let Some(footer) = render_footer(input.footer, FooterFormat::Html) {
        lines.extend([String::new(), "---".into(), footer]);
    }
    lines.push(String::new());
    let bytes = lines.iter().map(String::len).sum::<usize>() + lines.len() - 1;
    SummaryTemplate {
        lines,
        citations,
        walkthrough,
        documentation_line,
        bytes,
    }
}
pub fn render_pr_summary(input: &PrSummaryInput<'_>) -> String {
    let template = summary_template(input);
    let Some(budget) = GITHUB_COMMENT_BODY_LIMIT.checked_sub(template.bytes) else {
        return bound_summary(input);
    };
    let (section, citations, doc_bytes) =
        template.documentation(input.documentation, input.inline, 0);
    if doc_bytes <= budget {
        let walkthrough_bytes = template
            .walkthrough
            .as_ref()
            .map_or(0, |(_, table)| table.len() + 2);
        return template.render(section, citations, walkthrough_bytes <= budget - doc_bytes);
    }
    if let Some(doc) = input.documentation {
        let (selected, omitted) = select_summary_documentation(doc, |candidate, count| {
            template
                .documentation(Some(candidate), input.inline, count)
                .2
                <= budget
        });
        let (section, citations, doc_bytes) =
            template.documentation(Some(&selected), input.inline, omitted);
        if doc_bytes <= budget {
            return template.render(section, citations, false);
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
