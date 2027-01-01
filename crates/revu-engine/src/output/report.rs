//! Local review report rendering and persistence.
use super::{
    approval::{ApprovalResult, format_approval},
    cost_cache::estimated_cost_line,
    custom_agent_footer::render_custom_agent_attribution,
    documentation::{DocumentationOutput, add_local_documentation, local_citation},
    fix_prompt::locale_cmp,
    summary::{
        FooterFormat, FooterOptions, ProfileOptions, WalkthroughRow, enum_text, render_footer,
        render_profile, render_walkthrough_table,
    },
};
use chrono::{DateTime, SecondsFormat, Utc};
use revu_core::{
    control::{js_whitespace, utf16_prefix},
    types::{Finding, ReviewInput, Severity, StaticCheckStat, Verdict},
};
use rustix::{
    fs::{CWD, Mode, OFlags, mkdirat, openat},
    io::Errno,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::{self, Read, Seek, Write},
    os::{fd::AsFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
};

pub type FindingCacheRuns = BTreeMap<String, String>;
#[derive(Default)]
pub struct ReportOptions<'a> {
    pub footer: Option<&'a FooterOptions>,
    pub nitpicks: &'a [Finding],
    pub profile: ProfileOptions<'a>,
    pub cache_runs: Option<&'a FindingCacheRuns>,
    pub documentation: Option<&'a DocumentationOutput>,
    pub static_checks: &'a [StaticCheckStat],
    pub walkthrough: &'a [WalkthroughRow],
    pub approval: Option<&'a ApprovalResult>,
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReportResult {
    pub path: PathBuf,
    pub text: String,
}

const REPORT_OPEN_FLAGS: OFlags = OFlags::NOFOLLOW
    .union(OFlags::CLOEXEC)
    .union(OFlags::NONBLOCK);

fn report_dir(parent: impl AsFd, name: &str) -> io::Result<File> {
    match mkdirat(&parent, name, Mode::from_bits_truncate(0o777)) {
        Ok(()) | Err(Errno::EXIST) => (),
        Err(err) => return Err(err.into()),
    }
    Ok(File::from(openat(
        parent,
        name,
        REPORT_OPEN_FLAGS | OFlags::RDONLY | OFlags::DIRECTORY,
        Mode::empty(),
    )?))
}

fn report_file(parent: &File, name: &str, access: OFlags) -> io::Result<File> {
    let file = File::from(openat(
        parent,
        name,
        REPORT_OPEN_FLAGS | OFlags::CREATE | access,
        Mode::from_bits_truncate(0o666),
    )?);
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "report output must be a regular file with one link",
        ));
    }
    Ok(file)
}

pub fn write_markdown_report(
    repo: &Path,
    input: &ReviewInput,
    findings: &[Finding],
    extra_markdown: Option<&str>,
    options: &ReportOptions<'_>,
    now: DateTime<Utc>,
) -> io::Result<ReportResult> {
    // Pin the checkout and each output directory before opening either leaf.
    let root = openat(
        CWD,
        repo.canonicalize()?,
        REPORT_OPEN_FLAGS | OFlags::RDONLY | OFlags::DIRECTORY,
        Mode::empty(),
    )?;
    let revu = report_dir(&root, ".revu")?;
    let reports = report_dir(&revu, "reports")?;
    let mut ignore = report_file(&revu, ".gitignore", OFlags::RDWR)?;
    let mut existing = Vec::new();
    ignore.read_to_end(&mut existing)?;
    let normalized = String::from_utf8_lossy(&existing).replace("\r\n", "\n");
    let mut lines: Vec<_> = normalized.split('\n').filter(|s| !s.is_empty()).collect();
    if !lines.contains(&"reports/") {
        lines.push("reports/");
    }
    let timestamp = now
        .to_rfc3339_opts(SecondsFormat::Millis, true)
        .replace([':', '.'], "-");
    let name = format!("{timestamp}.md");
    let path = repo.join(".revu/reports").join(&name);
    let mut output = report_file(&reports, &name, OFlags::WRONLY)?;
    let ignore_text = format!("{}\n", lines.join("\n"));
    ignore.rewind()?;
    ignore.write_all(ignore_text.as_bytes())?;
    ignore.set_len(ignore_text.len() as u64)?;
    let mut text = render_report(input, findings, options);
    if let Some(extra) = extra_markdown.filter(|s| !s.is_empty()) {
        text.push('\n');
        text.push_str(extra);
        text.push('\n');
    }
    output.write_all(text.as_bytes())?;
    output.set_len(text.len() as u64)?;
    Ok(ReportResult { path, text })
}

pub fn render_report(
    input: &ReviewInput,
    findings: &[Finding],
    options: &ReportOptions<'_>,
) -> String {
    let mut lines = vec![
        format!("# revu {} report", enum_text(input.mode)),
        String::new(),
        format!("Base: {}", escape_md(&input.base_sha)),
        format!("Head: {}", escape_md(&input.head_sha)),
        String::new(),
    ];
    if let Some(a) = format_approval(options.approval) {
        lines.extend([a, String::new()]);
    }
    if !options.walkthrough.is_empty() {
        lines.extend([render_walkthrough_table(options.walkthrough), String::new()]);
    }
    if findings.is_empty() {
        lines.push("No findings.".into());
    }
    let nitpick_ids: BTreeSet<_> = options.nitpicks.iter().map(|f| &f.id).collect();
    for f in findings.iter().filter(|f| !nitpick_ids.contains(&f.id)) {
        add_finding(&mut lines, f, options);
    }
    if !options.nitpicks.is_empty() {
        lines.extend(["## Nitpicks".into(), String::new()]);
        for f in options.nitpicks {
            add_finding(&mut lines, f, options);
        }
    }
    if options.profile.unverified {
        lines.extend([
            String::new(),
            "Review findings are unverified because verifier is disabled.".into(),
        ]);
    }
    let profile = render_profile(&options.profile, true);
    if !profile.is_empty() {
        lines.push(String::new());
        lines.extend(profile);
    }
    if !options.static_checks.is_empty() {
        lines.extend(
            [
                "",
                "## Static checks",
                "",
                "| Tool | Status | Findings | Detail |",
                "| --- | --- | ---: | --- |",
            ]
            .map(str::to_owned),
        );
        let mut checks: Vec<_> = options.static_checks.iter().collect();
        checks.sort_by(|a, b| locale_cmp(&a.tool, &b.tool));
        for c in checks {
            lines.push(format!(
                "| {} | {} | {} | {} |",
                safe_cell(&c.tool),
                enum_text(c.status),
                c.findings_n,
                safe_cell(c.detail.as_deref().unwrap_or_default())
            ));
        }
    }
    add_local_documentation(&mut lines, options.documentation);
    if let Some(footer) = render_footer(options.footer, FooterFormat::Markdown) {
        lines.extend(["---".into(), footer]);
    }
    format!("{}\n", lines.join("\n"))
}
fn add_finding(lines: &mut Vec<String>, f: &Finding, options: &ReportOptions<'_>) {
    lines.extend([
        format!(
            "## {} — {}:{} — {}{}",
            enum_text(f.severity),
            escape_md(&one_line(&f.file)),
            f.line,
            escape_md(&one_line(&f.title)),
            local_citation(options.documentation, &f.id)
        ),
        String::new(),
        clean_block(&f.body),
        String::new(),
        format!(
            "Confidence: {}{}",
            if f.confidence == 0.0 {
                0.0
            } else {
                f.confidence
            },
            cached_run(f, options.cache_runs)
        ),
    ]);
    if f.verdict == Verdict::Unsure {
        lines.push(format!(
            "verifier unsure: {}",
            escape_md(&one_line(
                f.verifier_reason.as_deref().unwrap_or("reason unavailable")
            ))
        ));
    }
    if let Some(rule) = f.rule_id.as_deref().filter(|s| !s.is_empty()) {
        lines.push(format!("Rule: {}", escape_md(rule)));
    }
    if let Some(s) = f.suggestion.as_deref().filter(|s| !s.is_empty()) {
        lines.extend([
            String::new(),
            "```suggestion".into(),
            s.replace('`', "\\`"),
            "```".into(),
        ]);
    }
    let attribution = render_custom_agent_attribution(f.custom_agent_name.as_deref());
    if !attribution.is_empty() {
        lines.push(attribution);
    }
    lines.push(String::new());
}

pub fn render_terminal(
    findings: &[Finding],
    report_path: &Path,
    options: &ReportOptions<'_>,
) -> String {
    let nitpick_ids: BTreeSet<_> = options.nitpicks.iter().map(|f| &f.id).collect();
    let finding_line = |f: &Finding| {
        format!(
            "{:<8} {}:{} {}{}{}",
            enum_text(f.severity),
            safe_cell(&f.file),
            f.line,
            safe_cell(&f.title),
            render_verifier_uncertainty(f),
            cached_run(f, options.cache_runs)
        )
    };
    let mut lines = if findings.is_empty() {
        vec!["No findings.".into()]
    } else {
        findings
            .iter()
            .filter(|f| !nitpick_ids.contains(&f.id))
            .map(finding_line)
            .collect()
    };
    if !options.nitpicks.is_empty() {
        lines.push("Nitpicks:".into());
        lines.extend(options.nitpicks.iter().map(finding_line));
    }
    if options.profile.unverified {
        lines.push("Review findings are unverified because verifier is disabled.".into());
    }
    lines.extend(format_approval(options.approval));
    lines.extend(
        options
            .profile
            .accounting
            .and_then(|accounting| estimated_cost_line(accounting.totals.cost)),
    );
    lines.push(format!("Report: {}", report_path.display()));
    lines.join("\n")
}
pub fn render_verifier_uncertainty(finding: &Finding) -> String {
    if finding.verdict == Verdict::Unsure {
        format!(
            " — verifier unsure: {}",
            safe_cell(
                finding
                    .verifier_reason
                    .as_deref()
                    .unwrap_or("reason unavailable")
            )
        )
    } else {
        String::new()
    }
}
pub fn has_at_or_above(findings: &[Finding], severity: Severity) -> bool {
    findings.iter().any(|f| f.severity <= severity)
}
fn cached_run(f: &Finding, cache: Option<&FindingCacheRuns>) -> String {
    cache
        .and_then(|c| c.get(&f.id))
        .filter(|s| !s.is_empty())
        .map_or_else(String::new, |id| {
            format!(" (cached, run {})", utf16_prefix(id, 8))
        })
}
fn safe_cell(s: &str) -> String {
    one_line(s).replace(['|', '`', '<', '>'], "")
}
fn one_line(s: &str) -> String {
    let s = clean_block(s);
    let mut out = String::new();
    let mut layout = false;
    for c in s.chars() {
        let next = matches!(c, '\r' | '\n' | '\t');
        if !next {
            out.push(c);
        } else if !layout {
            out.push(' ');
        }
        layout = next;
    }
    out.trim_matches(js_whitespace).into()
}
fn clean_block(s: &str) -> String {
    s.replace(|c: char| c.is_control() && !matches!(c, '\n' | '\t'), " ")
        .trim_matches(js_whitespace)
        .into()
}
fn escape_md(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        if "\\`*_{}[]()#+-.!|<>".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}
