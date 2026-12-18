use crate::{
    context::{ContextProvider, unavailable},
    input::selection::FileClassification,
};
use regex::Regex;
use revu_core::types::{
    Finding, FindingKind, FindingSource, HasTest, ReviewInput, RiskReport, Severity, Status,
    Verdict,
};
use std::{collections::BTreeMap, fs::File, io::Read, path::Path, sync::LazyLock};

pub struct RiskStageResult {
    pub report: RiskReport,
    pub findings: Vec<Finding>,
}

static SELECTED_TEST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(^|/)(test|tests|spec|__tests__)(/|$)|[._-](test|spec)\.[^.]+$|_test\.[^.]+$")
        .unwrap()
});

pub fn run_risk_stage(
    input: &ReviewInput,
    provider: &dyn ContextProvider,
    classifications: Option<&BTreeMap<String, FileClassification>>,
) -> RiskStageResult {
    run_risk_stage_cancelled(input, provider, classifications, None)
}

pub(crate) fn run_risk_stage_cancelled(
    input: &ReviewInput,
    provider: &dyn ContextProvider,
    classifications: Option<&BTreeMap<String, FileClassification>>,
    cancelled: Option<&dyn Fn() -> bool>,
) -> RiskStageResult {
    let report = match provider.risk_report_cancelled(input, cancelled) {
        Ok(report) => report,
        Err(_) => {
            return RiskStageResult {
                report: unavailable("Risk unavailable", "context provider failed"),
                findings: Vec::new(),
            };
        }
    };
    let has_selected_test = classifications.map_or_else(
        || {
            input
                .changed_files
                .iter()
                .any(|file| SELECTED_TEST.is_match(file))
        },
        |classes| {
            classes
                .values()
                .any(|class| *class == FileClassification::Test)
        },
    );
    let mut findings = Vec::new();
    if report.status != Status::Unavailable && !has_selected_test {
        for entry in &report.entries {
            if entry.has_test != HasTest::No || entry.symbol.trim().is_empty() {
                continue;
            }
            let Some(&line) = input
                .hunks
                .iter()
                .find(|h| h.file == entry.file)
                .and_then(|h| h.added_lines.first())
                .filter(|&&line| line > 0)
            else {
                continue;
            };
            if !matches!(provider.excerpt(Path::new(&input.cwd), &entry.file, line, 0), Ok(text) if !text.is_empty())
            {
                continue;
            }
            let Some(id) = finding_id() else {
                continue;
            };
            findings.push(Finding {
                id,
                source: FindingSource::Risk,
                kind: FindingKind::TestGap,
                severity: Severity::Medium,
                file: entry.file.clone(),
                line,
                end_line: None,
                rule_id: Some("risk:test-gap".into()),
                title: format!("Missing test coverage for {}", entry.symbol),
                body: format!(
                    "GitNexus reports changed symbol {} has no test coverage.",
                    entry.symbol
                ),
                suggestion: None,
                suggestion_base: None,
                confidence: 1.,
                fingerprint: None,
                custom_agent_name: None,
                verdict: Verdict::Real,
                seen_in: None,
                verifier_reason: None,
            });
        }
    }
    RiskStageResult { report, findings }
}

fn finding_id() -> Option<String> {
    let mut bytes = [0u8; 16];
    File::open("/dev/urandom")
        .ok()?
        .read_exact(&mut bytes)
        .ok()?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = format!("{:032x}", u128::from_be_bytes(bytes));
    Some(format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    ))
}
