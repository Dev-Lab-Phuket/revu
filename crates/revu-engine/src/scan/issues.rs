//! Reconcile issues with both a persisted issue link and the exact finding marker.

use std::{collections::HashSet, future::Future};

use revu_core::{
    control::{js_whitespace, utf16_prefix},
    scan::issues::{canonical_scan_issue_repo, has_scan_issue_identity, scan_issue_marker},
};

use crate::{
    state::db::scan::{ScanFinding, ScanFindingRow, ScanFindingStatus, ScanIssueLink},
    vcs::{Gh, Issue, IssueInventory, IssuePatch, WriteOptions},
};

use super::diagnostic;

const START: &str = "<!-- revu:managed:start -->";
const END: &str = "<!-- revu:managed:end -->";
const BODY_LIMIT: usize = 60_000;
pub const MAX_FINDINGS: usize = 100;
const MAX_UNRELATED: usize = 500;
const MAX_DIAGNOSTICS: usize = 50;

pub trait IssueProvider {
    type Error: std::fmt::Display;

    fn can_reconcile(&self) -> bool {
        true
    }
    fn list(&self, repo: &str) -> impl Future<Output = Result<IssueInventory, Self::Error>>;
    fn create(
        &self,
        repo: &str,
        title: &str,
        body: &str,
        options: WriteOptions<'_>,
    ) -> impl Future<Output = Result<Issue, Self::Error>>;
    fn update(
        &self,
        repo: &str,
        number: u64,
        patch: IssuePatch<'_>,
        options: WriteOptions<'_>,
    ) -> impl Future<Output = Result<Issue, Self::Error>>;
}

impl IssueProvider for Gh {
    type Error = crate::vcs::GhError;

    async fn list(&self, repo: &str) -> Result<IssueInventory, Self::Error> {
        self.list_issues(repo).await
    }

    async fn create(
        &self,
        repo: &str,
        title: &str,
        body: &str,
        options: WriteOptions<'_>,
    ) -> Result<Issue, Self::Error> {
        self.create_issue(repo, title, Some(body), options).await
    }

    async fn update(
        &self,
        repo: &str,
        number: u64,
        patch: IssuePatch<'_>,
        options: WriteOptions<'_>,
    ) -> Result<Issue, Self::Error> {
        self.update_issue(repo, number, patch, options).await
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub enum ReconciliationStatus {
    #[default]
    Ok,
    Skipped,
    Invalid,
}

#[derive(Debug, Default)]
pub struct Reconciliation {
    pub status: ReconciliationStatus,
    pub created: Vec<u64>,
    pub updated: Vec<u64>,
    pub closed: Vec<u64>,
    pub skipped: Vec<(String, &'static str)>,
    pub errors: Vec<(String, &'static str, String)>,
    pub diagnostics: Vec<String>,
}

impl Reconciliation {
    fn error(&mut self, fingerprint: &str, operation: &'static str, message: impl ToString) {
        if self.errors.len() < MAX_DIAGNOSTICS {
            self.errors.push((
                fingerprint.to_ascii_lowercase(),
                operation,
                utf16_prefix(&plain(&message.to_string()), 200),
            ));
        }
    }

    fn skip(&mut self, fingerprint: &str, reason: &'static str) {
        if self.skipped.len() < MAX_DIAGNOSTICS {
            self.skipped
                .push((fingerprint.to_ascii_lowercase(), reason));
        }
    }

    fn duplicate(&mut self, fingerprint: &str) {
        self.skip(fingerprint, "duplicate marker issue");
        diagnostic(
            &mut self.diagnostics,
            format!("duplicate marker {}", fingerprint.to_ascii_lowercase()),
        );
    }

    fn guard(&mut self, guard: &mut impl FnMut() -> bool) -> bool {
        if guard() {
            return true;
        }
        self.status = ReconciliationStatus::Skipped;
        diagnostic(
            &mut self.diagnostics,
            "scan lease lost; remaining issue mutations skipped".into(),
        );
        false
    }
}

pub struct IssuePlan<'a> {
    pub repo: &'a str,
    pub active: &'a [ScanFindingRow],
    pub fixed: &'a [ScanFindingRow],
    pub close_resolved: bool,
}

pub async fn reconcile_scan_issues<P: IssueProvider, E: std::fmt::Display>(
    plan: IssuePlan<'_>,
    provider: &P,
    options: WriteOptions<'_>,
    mut guard: impl FnMut() -> bool,
    mut link: impl FnMut(&str, &ScanIssueLink) -> Result<bool, E>,
) -> Reconciliation {
    let mut result = Reconciliation::default();
    let identity = canonical_scan_issue_repo(plan.repo)
        .map_err(|error| error.to_string())
        .and_then(|repo| {
            validate_rows(&plan, &repo)?;
            Ok(repo)
        });
    let repo = match identity {
        Ok(repo) => repo,
        Err(error) => {
            result.status = ReconciliationStatus::Invalid;
            diagnostic(&mut result.diagnostics, error);
            return result;
        }
    };
    if plan.active.is_empty()
        && (!plan.close_resolved || !plan.fixed.iter().any(|row| row.issue.number.is_some()))
    {
        return result;
    }
    if !provider.can_reconcile() {
        result.status = ReconciliationStatus::Skipped;
        diagnostic(
            &mut result.diagnostics,
            "issue capability unavailable".into(),
        );
        return result;
    }
    if !result.guard(&mut guard) {
        return result;
    }
    let mut issues = match provider.list(&repo).await {
        Ok(inventory) if inventory.complete => bound_issues(inventory.issues),
        Ok(_) => {
            result.status = ReconciliationStatus::Skipped;
            diagnostic(&mut result.diagnostics, "issue listing incomplete".into());
            return result;
        }
        Err(error) => {
            result.status = ReconciliationStatus::Skipped;
            result.error("*", "list", error);
            return result;
        }
    };
    let active = ordered(plan.active);
    let fixed = ordered(plan.fixed);
    if plan.active.len() > MAX_FINDINGS || plan.fixed.len() > MAX_FINDINGS {
        diagnostic(&mut result.diagnostics, "findings capped".into());
    }
    for (is_fixed, rows) in [(false, active), (true, fixed)] {
        for row in rows {
            if !result.guard(&mut guard) {
                return result;
            }
            let fingerprint = &row.finding.fingerprint;
            let marker = scan_issue_marker(&repo, fingerprint).expect("validated fingerprint");
            if is_fixed && !plan.close_resolved {
                result.skip(fingerprint, "incomplete scan");
                continue;
            }
            let matches = matching_issues(&issues, &marker);
            if matches.len() > 1 {
                result.duplicate(fingerprint);
            }
            // A body marker identifies the finding, not who authorized this issue.
            let linked = matches.iter().copied().find(|issue| {
                i64::try_from(issue.number)
                    .ok()
                    .is_some_and(|n| row.issue.number == Some(n))
            });
            let operation = if is_fixed {
                match linked {
                    None => {
                        result.skip(fingerprint, "no marker issue");
                        continue;
                    }
                    Some(issue) if issue.state == "closed" => {
                        save_link(&mut result, &mut link, row, issue);
                        continue;
                    }
                    Some(issue)
                        if matches.len() == 1
                            && issue.state == "open"
                            && section_parts(&issue.body).is_some() =>
                    {
                        Mutation::Close(issue.number)
                    }
                    _ => continue,
                }
            } else {
                if linked.is_none() && !matches.is_empty() {
                    result.skip(fingerprint, "marker issue not linked");
                    continue;
                }
                let title = issue_title(&row.finding.title);
                let section = managed_body(&row.finding);
                if let Some(issue) = linked.filter(|issue| issue.state == "open") {
                    let Some(body) = replace_managed(&issue.body, &section, &marker) else {
                        result.skip(fingerprint, "malformed managed section");
                        continue;
                    };
                    let title = (title != issue.title).then_some(title);
                    let body = (body != issue.body).then_some(body);
                    if title.is_none() && body.is_none() {
                        save_link(&mut result, &mut link, row, issue);
                        continue;
                    }
                    Mutation::Update(issue.number, title, body)
                } else {
                    Mutation::Create(
                        title,
                        bounded_body(&format!("{marker}\n\n{section}"), Some(&marker)),
                    )
                }
            };
            let (op, response) = match operation {
                Mutation::Create(title, body) => (
                    "create",
                    provider.create(&repo, &title, &body, options).await,
                ),
                Mutation::Update(number, title, body) => (
                    "update",
                    provider
                        .update(
                            &repo,
                            number,
                            IssuePatch {
                                title: title.as_deref(),
                                body: body.as_deref(),
                                ..IssuePatch::default()
                            },
                            options,
                        )
                        .await,
                ),
                Mutation::Close(number) => (
                    "close",
                    provider
                        .update(
                            &repo,
                            number,
                            IssuePatch {
                                state: Some("closed"),
                                state_reason: Some("completed"),
                                ..IssuePatch::default()
                            },
                            options,
                        )
                        .await,
                ),
            };
            if !result.guard(&mut guard) {
                return result;
            }
            match response {
                Ok(issue) => {
                    match op {
                        "create" => result.created.push(issue.number),
                        "update" => result.updated.push(issue.number),
                        _ => result.closed.push(issue.number),
                    }
                    if matches!(op, "update" | "close")
                        && row.issue.number != i64::try_from(issue.number).ok()
                    {
                        result.error(fingerprint, op, "issue response number mismatch");
                        continue;
                    }
                    save_link(&mut result, &mut link, row, &issue);
                    if op == "create" {
                        issues.push(issue);
                    }
                }
                Err(error) => result.error(fingerprint, op, error),
            }
        }
    }
    result
}

enum Mutation {
    Create(String, String),
    Update(u64, Option<String>, Option<String>),
    Close(u64),
}

fn validate_rows(plan: &IssuePlan<'_>, repo: &str) -> Result<(), String> {
    let mut active = HashSet::new();
    let mut fixed = HashSet::new();
    for (rows, set, duplicate) in [
        (plan.active, &mut active, "duplicate active fingerprint"),
        (plan.fixed, &mut fixed, "duplicate fixed fingerprint"),
    ] {
        for row in rows {
            let key =
                scan_issue_marker(repo, &row.finding.fingerprint).map_err(|err| err.to_string())?;
            if !set.insert(key) {
                return Err(duplicate.into());
            }
        }
    }
    if !active.is_disjoint(&fixed) {
        return Err("active/fixed fingerprint overlap".into());
    }
    if plan
        .fixed
        .iter()
        .any(|row| row.status != ScanFindingStatus::Fixed)
    {
        return Err("fixed row status invalid".into());
    }
    Ok(())
}

fn ordered(rows: &[ScanFindingRow]) -> Vec<&ScanFindingRow> {
    let mut rows: Vec<_> = rows.iter().collect();
    rows.sort_by_cached_key(|row| row.finding.fingerprint.to_ascii_lowercase());
    rows.truncate(MAX_FINDINGS);
    rows
}

fn bound_issues(issues: Vec<Issue>) -> Vec<Issue> {
    let mut unrelated = 0;
    issues
        .into_iter()
        .filter(|issue| {
            if issue.body.contains(START) || has_scan_issue_identity(&issue.body) {
                return true;
            }
            unrelated += 1;
            unrelated <= MAX_UNRELATED
        })
        .collect()
}

pub fn matching_issues<'a>(issues: &'a [Issue], marker: &str) -> Vec<&'a Issue> {
    let mut matches: Vec<_> = issues
        .iter()
        .filter(|issue| issue.body.contains(marker))
        .collect();
    matches.sort_by_key(|issue| issue.number);
    matches
}

fn save_link<E: std::fmt::Display>(
    result: &mut Reconciliation,
    link: &mut impl FnMut(&str, &ScanIssueLink) -> Result<bool, E>,
    row: &ScanFindingRow,
    issue: &Issue,
) {
    let Ok(number) = i64::try_from(issue.number) else {
        result.error(&row.finding.fingerprint, "persist", "invalid issue number");
        return;
    };
    let new = ScanIssueLink {
        number: Some(number),
        url: Some(issue.html_url.clone()),
        state: Some(issue.state.clone()),
    };
    if row.issue == new {
        return;
    }
    match link(&row.finding.fingerprint, &new) {
        Ok(true) => {}
        Ok(false) => result.error(
            &row.finding.fingerprint,
            "persist",
            "finding no longer exists",
        ),
        Err(error) => result.error(&row.finding.fingerprint, "persist", error),
    }
}

pub fn issue_title(title: &str) -> String {
    truncate(&plain(title), 240).into()
}

pub fn managed_body(finding: &ScanFinding) -> String {
    let attribution = finding.owner.as_ref().map_or_else(
        || format!("Owner source: {}", plain(&finding.owner_source)),
        |owner| format!("Owner: {} ({})", plain(owner), plain(&finding.owner_source)),
    );
    bounded_body(
        &format!(
            "{START}\n### {}: {}\n\nLocation: {}:{}\n{attribution}\n\n{}\n{END}",
            plain(&finding.severity),
            plain(&finding.title),
            plain(&finding.current.path),
            finding.current.line,
            plain(&finding.body)
        ),
        None,
    )
}

pub fn replace_managed(body: &str, managed: &str, marker: &str) -> Option<String> {
    let (prefix, _, suffix) = section_parts(body)?;
    let replacement = format!("{prefix}{managed}{suffix}");
    // An exact marker must survive the update, even when supplied in the old section.
    let replacement = if replacement.contains(marker) {
        replacement
    } else {
        format!("{marker}\n\n{replacement}")
    };
    Some(bounded_body(&replacement, Some(marker)))
}

fn section_parts(value: &str) -> Option<(&str, &str, &str)> {
    if value.matches(START).count() != 1 || value.matches(END).count() != 1 {
        return None;
    }
    let (prefix, rest) = value.split_once(START)?;
    let (section, suffix) = rest.split_once(END)?;
    Some((prefix, section, suffix))
}

fn bounded_body(value: &str, marker: Option<&str>) -> String {
    if value.len() <= BODY_LIMIT {
        return value.into();
    }
    let Some((prefix, section, suffix)) = section_parts(value) else {
        return format!(
            "{}\n[revu: body truncated]",
            truncate(value, BODY_LIMIT - 24)
        );
    };
    let marker = marker.unwrap_or_default();
    let (prefix, suffix) = if marker.is_empty() {
        (prefix.to_owned(), suffix.to_owned())
    } else if prefix.contains(marker) {
        (prefix.replacen(marker, "", 1), suffix.to_owned())
    } else {
        (prefix.to_owned(), suffix.replacen(marker, "", 1))
    };
    let notice = "\n[revu: body truncated]\n";
    let available = BODY_LIMIT - notice.len() - START.len() - END.len() - marker.len();
    let section = truncate(section, available);
    let human = available - section.len();
    let prefix_half = prefix.len().min(human.div_ceil(2));
    let suffix_room = suffix.len().min(human - prefix_half);
    let prefix_room = prefix.len().min(human - suffix_room);
    format!(
        "{}{marker}{START}{section}{END}{}{notice}",
        truncate(&prefix, prefix_room),
        truncate(&suffix, suffix_room)
    )
}

fn truncate(value: &str, room: usize) -> &str {
    let mut end = value.len().min(room);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

fn plain(value: &str) -> String {
    let mut escaped = String::new();
    let mut space = false;
    for ch in value.chars() {
        if ch.is_ascii_control() || js_whitespace(ch) {
            space = !escaped.is_empty();
            continue;
        }
        if space {
            escaped.push(' ');
            space = false;
        }
        if "\\*_{}[]()<>#+.!|&`".contains(ch) {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    if escaped.is_empty() {
        "(empty)".into()
    } else {
        escaped
    }
}
