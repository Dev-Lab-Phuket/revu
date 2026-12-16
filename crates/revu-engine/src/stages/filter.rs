//! Ordinary finding identity, suppression, grouping and publication routing.

use crate::{
    diff::parse::safe_source_path,
    input::reviewed_source::{CheckoutSource, read_checkout_source},
    rules::config::PathGlob,
};
use revu_core::{
    control::{js_whitespace, locale_cmp},
    state::{FingerprintInput, IdentityError, finding_fingerprint},
    types::{
        Finding, FindingSource, Learning, LearningKind, RiskPriority, RiskReport, Severity, Status,
        Verdict,
    },
};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

const MAX_SOURCE_BYTES: usize = 1024 * 1024;

pub struct FilterInput<'a> {
    pub repo_key: &'a str,
    pub cwd: &'a Path,
    pub findings: &'a [Finding],
    pub posted: &'a BTreeSet<String>,
    pub open_by_location: Option<&'a BTreeMap<String, String>>,
    pub rejected: Option<&'a BTreeSet<String>>,
    pub max_inline: Option<usize>,
    pub inline_min_severity: Option<Severity>,
    pub nitpicks: Option<bool>,
    pub risk: Option<&'a RiskReport>,
    pub learnings: &'a [Learning],
    pub in_diff: Option<&'a dyn Fn(&Finding) -> bool>,
}

#[derive(Debug, Default)]
pub struct FilteredFindings {
    pub findings: Vec<Finding>,
    pub inline: Vec<Finding>,
    pub nitpicks: Vec<Finding>,
    pub outside_diff: Vec<Finding>,
    pub inline_overflow: Vec<Finding>,
    pub overflow: Vec<Finding>,
    pub suppressed: Vec<SuppressedFinding>,
    pub suppressed_by_outcome: Vec<OutcomeSuppressedFinding>,
    pub dropped_low: usize,
    pub merged_duplicates: usize,
}

#[derive(Debug, PartialEq, Eq)]
pub struct SuppressedFinding {
    pub learning_id: String,
    pub finding_id: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct OutcomeSuppressedFinding {
    pub finding_id: String,
    pub fingerprint: String,
}

#[derive(Debug, thiserror::Error)]
pub enum FilterError {
    #[error("invalid finding path")]
    InvalidPath,
    #[error("invalid finding line: {0}")]
    InvalidLine(u64),
    #[error(transparent)]
    Identity(#[from] IdentityError),
}

pub struct PreparedFindings<'a> {
    input: FilterInput<'a>,
    output: FilteredFindings,
    risk: BTreeMap<&'a str, RiskPriority>,
    pub candidates: Vec<Finding>,
    pub line_texts: BTreeMap<String, String>,
}

#[derive(Debug)]
pub struct FindingGroup {
    pub finding: Finding,
    pub fingerprints: BTreeSet<String>,
}

impl From<super::finding_equivalence::EquivalentGroup> for FindingGroup {
    fn from(group: super::finding_equivalence::EquivalentGroup) -> Self {
        Self {
            finding: group.finding,
            fingerprints: group.fingerprints,
        }
    }
}

pub fn filter_findings(input: FilterInput<'_>) -> Result<FilteredFindings, FilterError> {
    Ok(finalize_findings(prepare_findings(input)?, None))
}

pub fn location_key(file: &str, line: u64, rule: Option<&str>) -> String {
    match rule.filter(|rule| !rule.is_empty()) {
        Some(rule) => format!("{file}\0{line}\0{rule}"),
        None => format!("{file}\0{line}"),
    }
}

pub fn prepare_findings(input: FilterInput<'_>) -> Result<PreparedFindings<'_>, FilterError> {
    let mut output = FilteredFindings::default();
    let mut candidates = Vec::new();
    let mut line_texts = BTreeMap::new();
    let mut risk = BTreeMap::new();
    if let Some(report) = input.risk {
        for entry in &report.entries {
            risk.entry(entry.file.as_str())
                .and_modify(|p: &mut RiskPriority| *p = (*p).min(entry.priority))
                .or_insert(entry.priority);
        }
    }
    let mut exceptions = input
        .learnings
        .iter()
        .filter(|l| l.kind == LearningKind::Exception)
        .filter_map(|learning| {
            if learning.pattern.starts_with(['/', '~'])
                || learning.pattern.split('/').any(|part| part == "..")
            {
                return None;
            }
            PathGlob::new(&learning.pattern.replace('\\', "/"))
                .ok()
                .map(|pattern| (learning, pattern))
        })
        .collect::<Vec<_>>();
    exceptions.sort_by(|(a, _), (b, _)| {
        b.rule_id
            .is_some()
            .cmp(&a.rule_id.is_some())
            .then_with(|| {
                b.pattern
                    .encode_utf16()
                    .count()
                    .cmp(&a.pattern.encode_utf16().count())
            })
            .then_with(|| depth(&b.pattern).cmp(&depth(&a.pattern)))
            .then_with(|| locale_cmp(&a.id, &b.id))
    });
    let mut eligible = Vec::new();
    let mut requested = BTreeMap::<&str, BTreeMap<u64, Option<String>>>::new();
    for finding in input.findings {
        if !safe_source_path(&finding.file) {
            return Err(FilterError::InvalidPath);
        }
        if finding.line == 0 {
            return Err(FilterError::InvalidLine(finding.line));
        }
        let file = finding.file.replace('\\', "/");
        if let Some((learning, _)) =
            exceptions.iter().find(|(learning, pattern)| {
                pattern.matches(&file)
                    && (learning.rule_id.as_deref().is_none_or(|rule| {
                        rule.is_empty() || Some(rule) == finding.rule_id.as_deref()
                    }) || finding.rule_id.as_ref().is_some_and(|rule| {
                        learning
                            .aliases
                            .as_ref()
                            .is_some_and(|aliases| aliases.contains(rule))
                    }))
            })
        {
            output.suppressed.push(SuppressedFinding {
                learning_id: learning.id.clone(),
                finding_id: finding.id.clone(),
            });
            continue;
        }
        eligible.push(finding);
        requested
            .entry(&finding.file)
            .or_default()
            .insert(finding.line, None);
    }
    for (file, lines) in &mut requested {
        let CheckoutSource::Text(source) = read_checkout_source(input.cwd, file, MAX_SOURCE_BYTES)
        else {
            continue;
        };
        let mut text = source.split('\n');
        let mut previous = 0;
        for (&line, value) in lines {
            let Some(raw) = usize::try_from(line - previous - 1)
                .ok()
                .and_then(|n| text.nth(n))
            else {
                break;
            };
            previous = line;
            let raw = raw.strip_suffix('\r').unwrap_or(raw);
            if !raw.trim_matches(js_whitespace).is_empty() {
                *value = Some(raw.to_owned());
            }
        }
    }
    let mut no_source = BTreeSet::new();
    for finding in eligible {
        let open = input.open_by_location.and_then(|rows| {
            rows.get(&location_key(
                &finding.file,
                finding.line,
                finding.rule_id.as_deref(),
            ))
        });
        let line = requested[finding.file.as_str()][&finding.line].as_deref();
        let Some(line) = line else {
            let known = open.or_else(|| {
                finding
                    .fingerprint
                    .as_ref()
                    .filter(|fp| rejected(&input, fp) || input.posted.contains(*fp))
            });
            if let Some(fp) = known {
                suppress(&mut output, finding, fp);
                continue;
            }
            if no_source.insert((
                finding.source,
                finding.kind,
                option(&finding.rule_id),
                finding.file.as_str(),
                finding.line,
                finding.end_line,
                finding.title.as_str(),
                finding.body.as_str(),
                option(&finding.suggestion),
            )) {
                if outside(&input, finding) || !unsure_low(finding) {
                    output.outside_diff.push(finding.clone());
                } else {
                    nitpick(&input, &mut output, finding.clone());
                }
            }
            continue;
        };
        let fingerprint = finding_fingerprint(FingerprintInput {
            repo: input.repo_key,
            file: &finding.file,
            rule_id: finding.rule_id.as_deref(),
            kind: kind_name(finding),
            line_text: line,
        })?;
        if rejected(&input, &fingerprint) || open.is_some() {
            suppress(&mut output, finding, &fingerprint);
            continue;
        }
        line_texts.insert(fingerprint.clone(), line.to_owned());
        candidates.push(Finding {
            fingerprint: Some(fingerprint),
            ..finding.clone()
        });
    }
    candidates.sort_by(|a, b| compare(a, b, &risk, input.risk));
    let mut seen = BTreeSet::new();
    candidates.retain(|f| {
        seen.insert((
            f.fingerprint.clone(),
            agent_name(f).unwrap_or("built-in").to_owned(),
        ))
    });
    Ok(PreparedFindings {
        input,
        output,
        risk,
        candidates,
        line_texts,
    })
}

/// Supply equivalence groups only when the optional evidence lane has made its
/// judgments. `None` retains ordinary same-line reviewer merging.
pub fn finalize_findings(
    prepared: PreparedFindings<'_>,
    groups: Option<Vec<FindingGroup>>,
) -> FilteredFindings {
    let PreparedFindings {
        input,
        mut output,
        risk,
        candidates,
        line_texts,
    } = prepared;
    let order = |a: &Finding, b: &Finding| compare(a, b, &risk, input.risk);
    let candidate_count = candidates.len();
    let groups = groups.unwrap_or_else(|| ordinary_groups(candidates, &line_texts, order));
    output.merged_duplicates = candidate_count.saturating_sub(groups.len());
    for FindingGroup {
        finding,
        fingerprints,
    } in groups
    {
        if let Some(fp) = fingerprints.iter().find(|fp| input.posted.contains(*fp)) {
            suppress(&mut output, &finding, fp);
        } else if outside(&input, &finding) {
            output.outside_diff.push(finding);
        } else if inline_eligible(&input, &finding) {
            output.inline.push(finding);
        } else {
            nitpick(&input, &mut output, finding);
        }
    }
    output.inline.sort_by(order);
    output.inline_overflow = output
        .inline
        .split_off(output.inline.len().min(input.max_inline.unwrap_or(100)));
    output.nitpicks.sort_by(order);
    output.outside_diff.sort_by(order);
    output.overflow = output
        .outside_diff
        .iter()
        .chain(&output.inline_overflow)
        .cloned()
        .collect();
    output.findings = output
        .inline
        .iter()
        .chain(&output.nitpicks)
        .chain(&output.outside_diff)
        .chain(&output.inline_overflow)
        .cloned()
        .collect();
    output.findings.sort_by(order);
    output
}

impl PreparedFindings<'_> {
    pub fn inline_eligible(&self, finding: &Finding) -> bool {
        inline_eligible(&self.input, finding)
    }
}

fn ordinary_groups(
    candidates: Vec<Finding>,
    lines: &BTreeMap<String, String>,
    order: impl Fn(&Finding, &Finding) -> Ordering,
) -> Vec<FindingGroup> {
    let mut by_location = BTreeMap::new();
    let mut groups: Vec<FindingGroup> = Vec::new();
    for finding in candidates {
        let fp = option(&finding.fingerprint).to_owned();
        if !matches!(finding.source, FindingSource::Static | FindingSource::Risk) {
            let key = (finding.file.clone(), finding.line, lines.get(&fp));
            let index = groups.len();
            let index = *by_location.entry(key).or_insert(index);
            if let Some(group) = groups.get_mut(index) {
                let existing = &group.finding;
                let winner = severity_confidence(&finding, existing)
                    .then_with(|| {
                        option(&finding.rule_id)
                            .is_empty()
                            .cmp(&option(&existing.rule_id).is_empty())
                    })
                    .then_with(|| order(&finding, existing))
                    .is_lt();
                let name = agent_name(existing)
                    .filter(|name| Some(*name) == agent_name(&finding))
                    .map(str::to_owned);
                let seen = match (&existing.seen_in, &finding.seen_in) {
                    (Some(a), Some(b)) => Some(revu_core::types::SeenIn {
                        count: a.count.saturating_add(b.count),
                        total: a.total.saturating_add(b.total),
                    }),
                    (a, b) => a.clone().or_else(|| b.clone()),
                };
                if winner {
                    group.finding = finding;
                }
                group.finding.custom_agent_name = name;
                group.finding.seen_in = seen;
                group.fingerprints.insert(fp);
                continue;
            }
        }
        groups.push(FindingGroup {
            finding,
            fingerprints: BTreeSet::from([fp]),
        });
    }
    groups
}

pub(crate) fn kind_name(finding: &Finding) -> &'static str {
    use revu_core::types::FindingKind::*;
    match finding.kind {
        Bug => "bug",
        RuleViolation => "rule-violation",
        TestGap => "test-gap",
        Security => "security",
        Lint => "lint",
    }
}

fn option(value: &Option<String>) -> &str {
    value.as_deref().unwrap_or("")
}
fn depth(value: &str) -> usize {
    value.split('/').filter(|s| !s.is_empty()).count()
}
fn agent_name(f: &Finding) -> Option<&str> {
    f.custom_agent_name
        .as_deref()
        .map(|s| s.trim_matches(js_whitespace))
        .filter(|s| !s.is_empty())
}
fn rejected(input: &FilterInput<'_>, fp: &str) -> bool {
    input.rejected.is_some_and(|rows| rows.contains(fp))
}
fn outside(input: &FilterInput<'_>, f: &Finding) -> bool {
    option(&f.rule_id).starts_with("static:config-syntax:")
        || input.in_diff.is_some_and(|in_diff| !in_diff(f))
}
fn unsure_low(f: &Finding) -> bool {
    f.verdict == Verdict::Unsure && f.severity == Severity::Low
}
fn inline_eligible(input: &FilterInput<'_>, f: &Finding) -> bool {
    !outside(input, f)
        && !unsure_low(f)
        && f.severity <= input.inline_min_severity.unwrap_or(Severity::Medium)
}
fn suppress(output: &mut FilteredFindings, f: &Finding, fp: &str) {
    output.suppressed_by_outcome.push(OutcomeSuppressedFinding {
        finding_id: f.id.clone(),
        fingerprint: fp.to_owned(),
    });
}
fn nitpick(input: &FilterInput<'_>, output: &mut FilteredFindings, f: Finding) {
    if input.nitpicks.unwrap_or(true) {
        output.nitpicks.push(f);
    } else {
        output.dropped_low += 1;
    }
}
fn severity_confidence(a: &Finding, b: &Finding) -> Ordering {
    a.severity.cmp(&b.severity).then_with(|| {
        b.confidence
            .partial_cmp(&a.confidence)
            .unwrap_or(Ordering::Equal)
    })
}
fn compare(
    a: &Finding,
    b: &Finding,
    risk: &BTreeMap<&str, RiskPriority>,
    report: Option<&RiskReport>,
) -> Ordering {
    let default = if report.is_some_and(|r| r.status == Status::Partial) {
        RiskPriority::Medium
    } else {
        RiskPriority::Low
    };
    severity_confidence(a, b)
        .then_with(|| {
            risk.get(a.file.as_str())
                .unwrap_or(&default)
                .cmp(risk.get(b.file.as_str()).unwrap_or(&default))
        })
        .then_with(|| locale_cmp(&a.file, &b.file))
        .then_with(|| a.line.cmp(&b.line))
        .then_with(|| locale_cmp(option(&a.fingerprint), option(&b.fingerprint)))
        .then_with(|| locale_cmp(&a.title, &b.title))
        .then_with(|| locale_cmp(option(&a.rule_id), option(&b.rule_id)))
        .then_with(|| locale_cmp(kind_name(a), kind_name(b)))
        .then_with(|| locale_cmp(&a.body, &b.body))
        .then_with(|| a.suggestion.is_none().cmp(&b.suggestion.is_none()))
        .then_with(|| locale_cmp(option(&a.suggestion), option(&b.suggestion)))
        .then_with(|| {
            a.suggestion_base
                .is_none()
                .cmp(&b.suggestion_base.is_none())
        })
        .then_with(|| option(&a.suggestion_base).cmp(option(&b.suggestion_base)))
}
