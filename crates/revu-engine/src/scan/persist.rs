//! The post-report scan callback builds and commits one repository-bound plan.

use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};

use revu_core::{scan::issues::canonical_scan_issue_repo, types::Finding};
use tokio_util::sync::CancellationToken;

use crate::{
    input::git::Git,
    state::{
        StateDb,
        db::{
            scan::{ScanFinding, ScanFindingRow, ScanFindingStatus, ScanLocation, ScanWritePlan},
            transactions::TransactionError,
        },
    },
    vcs::WriteOptions,
};

use super::{
    diagnostic,
    issues::{IssuePlan, IssueProvider, MAX_FINDINGS, Reconciliation, reconcile_scan_issues},
    ownership::{Codeowners, Ownership},
    resolution::{Evidence, EvidenceCache, PathFate, Resolution},
    tree::{ScanTree, TreeError},
};

#[derive(Debug, thiserror::Error)]
pub enum PersistError {
    #[error("scan persistence aborted")]
    Cancelled,
    #[error("scan run state unavailable")]
    RunUnavailable,
    #[error("missing scan finding fingerprint")]
    MissingFingerprint,
    #[error("missing reviewed scan path: {0}")]
    MissingPath(String),
    #[error(transparent)]
    Tree(#[from] TreeError),
    #[error(transparent)]
    State(#[from] TransactionError),
    #[error(transparent)]
    Value(#[from] serde_json::Error),
}

pub struct ScanReport<'a> {
    pub run_id: &'a str,
    pub repo: &'a str,
    pub root: &'a Path,
    pub head: &'a str,
    pub files: &'a [String],
    pub exclusions: &'a [String],
    pub findings: &'a [Finding],
    pub complete: bool,
    pub report_path: &'a Path,
    pub cancel: &'a CancellationToken,
}

pub struct Persistence<'a> {
    pub git: &'a Git,
    pub state: &'a StateDb,
    pub owner: &'a str,
    pub now: &'a str,
    pub lease_now: &'a dyn Fn() -> String,
    pub fallback_owner: Option<&'a str>,
}

#[derive(Debug, Default)]
pub struct LocalPersistence {
    pub persisted: usize,
    pub moved: usize,
    pub fixed: usize,
    pub ownership_diagnostics: Vec<String>,
    pub diagnostics: Vec<String>,
}

impl Persistence<'_> {
    /// No provider calls or issue link writes occur until this commit succeeds.
    pub fn commit(&self, report: &ScanReport<'_>) -> Result<LocalPersistence, PersistError> {
        abort(report)?;
        if !self
            .state
            .get_run(report.run_id)?
            .is_some_and(|run| run.repo == report.repo && run.status == "running")
        {
            return Err(PersistError::RunUnavailable);
        }
        let cancelled = || report.cancel.is_cancelled();
        let snapshot = ScanTree::read(self.git, report.root, report.head, &cancelled);
        abort(report)?;
        let snapshot = snapshot?;
        let scope = Scope {
            reviewed: report.files.iter().map(String::as_str).collect(),
            excluded: report.exclusions.iter().map(String::as_str).collect(),
            snapshot: &snapshot,
            complete: report.complete,
        };
        for path in report.files {
            if !scope.excluded.contains(path.as_str()) && !snapshot.paths.contains_key(path) {
                return Err(PersistError::MissingPath(path.clone()));
            }
        }
        let mut result = LocalPersistence::default();
        let codeowners = Codeowners::read(self.git, report.root, &snapshot, &cancelled);
        for message in &codeowners.diagnostics {
            diagnostic(&mut result.ownership_diagnostics, message.clone());
        }
        let ownership = Ownership {
            git: self.git,
            root: report.root,
            head: report.head,
            codeowners: &codeowners,
            fallback: self.fallback_owner,
            cancelled: &cancelled,
        };
        let evidence = Evidence {
            git: self.git,
            root: report.root,
            tree: &snapshot,
            cancelled: &cancelled,
        };
        let prior = self
            .state
            .list_scan_findings(report.repo, Some(ScanFindingStatus::Open))?;
        let candidates: Vec<_> = prior.iter().filter(|row| scope.candidate(row)).collect();
        let fates = evidence.fates(&candidates);
        let mut cache = EvidenceCache::default();
        let mut fixed = Vec::new();
        let mut upserts = Vec::new();
        for row in candidates {
            abort(report)?;
            let old = &row.finding.current;
            let fate = fate_for(&fates, row);
            if !scope.in_scope(row, fate) {
                continue;
            }
            match evidence.resolve_cached(&mut cache, old, fate, report.complete) {
                Resolution::Moved(location) if scope.reviewed(&location.path) => {
                    upserts.push(ScanFinding {
                        current: location,
                        ..row.finding.clone()
                    });
                    result.moved += 1;
                }
                Resolution::Fixed if report.complete => fixed.push(row.finding.fingerprint.clone()),
                _ => {}
            }
        }
        let mut outside = 0;
        let mut findings: Vec<_> = report.findings.iter().collect();
        findings.sort_by(|a, b| a.fingerprint.cmp(&b.fingerprint).then(a.file.cmp(&b.file)));
        for finding in findings {
            abort(report)?;
            let fingerprint = finding
                .fingerprint
                .as_ref()
                .ok_or(PersistError::MissingFingerprint)?;
            if !scope.reviewed(&finding.file) {
                outside += 1;
                continue;
            }
            let oid = snapshot
                .paths
                .get(&finding.file)
                .ok_or_else(|| PersistError::MissingPath(finding.file.clone()))?;
            let attribution = ownership.resolve(&finding.file, finding.line);
            for message in attribution.diagnostics {
                diagnostic(&mut result.ownership_diagnostics, message);
            }
            let location = ScanLocation {
                path: finding.file.clone(),
                blob: oid.clone(),
                line: finding.line,
                end_line: finding.end_line,
            };
            upserts.push(ScanFinding {
                fingerprint: fingerprint.clone(),
                original: location.clone(),
                current: location,
                rule_id: finding.rule_id.clone(),
                source: value_name(finding.source)?,
                kind: value_name(finding.kind)?,
                severity: value_name(finding.severity)?,
                verdict: value_name(finding.verdict)?,
                title: finding.title.clone(),
                body: finding.body.clone(),
                suggestion: finding.suggestion.clone(),
                confidence: finding.confidence,
                owner: attribution.owner,
                owner_source: attribution.source.into(),
            });
            result.persisted += 1;
        }
        if outside > 0 {
            diagnostic(
                &mut result.diagnostics,
                format!("scan findings outside reviewed scope: {outside}"),
            );
        }
        abort(report)?;
        result.fixed = self
            .state
            .apply_scan_write_plan(&ScanWritePlan {
                repo: report.repo,
                owner: self.owner,
                head: report.head,
                now: self.now,
                run_id: report.run_id,
                fixed: &fixed,
                upserts: &upserts,
            })?
            .fixed;
        Ok(result)
    }

    pub async fn reconcile<P: IssueProvider>(
        &self,
        report: &ScanReport<'_>,
        result: &mut LocalPersistence,
        github_repo: Option<&str>,
        provider: Option<&P>,
        close_resolved: bool,
        write: WriteOptions<'_>,
    ) -> Option<Reconciliation> {
        let (true, Some(provider), Some(github_repo)) = (report.complete, provider, github_repo)
        else {
            diagnostic(&mut result.diagnostics, "issues skipped".into());
            return None;
        };
        if canonical_scan_issue_repo(github_repo).is_err() {
            diagnostic(
                &mut result.diagnostics,
                "invalid GitHub repository; issues skipped".into(),
            );
            return None;
        }
        let renew = || {
            !report.cancel.is_cancelled()
                && self
                    .state
                    .renew_scan_lease(report.repo, self.owner, report.head, &(self.lease_now)())
                    .unwrap_or(false)
        };
        if !renew() {
            diagnostic(
                &mut result.diagnostics,
                "scan lease lost; issues skipped".into(),
            );
            return None;
        }
        let plan = (|| -> Result<_, PersistError> {
            let excluded: HashSet<_> = report.exclusions.iter().map(String::as_str).collect();
            let files = serde_json::to_string(
                &report
                    .files
                    .iter()
                    .filter(|path| !excluded.contains(path.as_str()))
                    .collect::<Vec<_>>(),
            )?;
            let active =
                self.state
                    .list_active_scan_issues(report.repo, &files, MAX_FINDINGS as u32 + 1)?;
            let fixed = if close_resolved {
                self.state
                    .list_fixed_scan_findings_with_open_issues(report.repo, MAX_FINDINGS as u32)?
            } else {
                Vec::new()
            };
            Ok((active, fixed))
        })();
        let (active, fixed) = match plan {
            Ok(plan) => plan,
            Err(err) => {
                diagnostic(
                    &mut result.diagnostics,
                    format!("issue plan unavailable: {err}"),
                );
                return None;
            }
        };
        Some(
            reconcile_scan_issues(
                IssuePlan {
                    repo: github_repo,
                    active: &active,
                    fixed: &fixed,
                    close_resolved,
                },
                provider,
                write,
                renew,
                |fingerprint, link| {
                    self.state.link_leased_scan_issue(
                        report.repo,
                        fingerprint,
                        link,
                        self.now,
                        self.owner,
                        report.head,
                    )
                },
            )
            .await,
        )
    }
}

struct Scope<'a> {
    reviewed: HashSet<&'a str>,
    excluded: HashSet<&'a str>,
    snapshot: &'a ScanTree,
    complete: bool,
}

impl Scope<'_> {
    fn reviewed(&self, path: &str) -> bool {
        self.reviewed.contains(path) && !self.excluded.contains(path)
    }

    fn candidate(&self, row: &ScanFindingRow) -> bool {
        let location = &row.finding.current;
        !self.excluded.contains(location.path.as_str())
            && (self.reviewed(&location.path) || !self.snapshot.paths.contains_key(&location.path))
    }

    fn in_scope(&self, row: &ScanFindingRow, fate: Option<&PathFate>) -> bool {
        let location = &row.finding.current;
        if !self.candidate(row) {
            return false;
        }
        if self.reviewed(&location.path) {
            return true;
        }
        if let Some(PathFate::Renamed(path)) = fate {
            return self.reviewed(path);
        }
        match self.snapshot.blobs.get(&location.blob).map(Vec::as_slice) {
            Some([only]) => self.reviewed(only),
            None => self.complete,
            _ => false,
        }
    }
}

fn fate_for<'a>(
    fates: &'a BTreeMap<String, BTreeMap<String, PathFate>>,
    row: &ScanFindingRow,
) -> Option<&'a PathFate> {
    fates
        .get(&row.last_seen_head)?
        .get(&row.finding.current.path)
}

fn abort(report: &ScanReport<'_>) -> Result<(), PersistError> {
    if report.cancel.is_cancelled() {
        Err(PersistError::Cancelled)
    } else {
        Ok(())
    }
}

fn value_name(value: impl serde::Serialize) -> Result<String, serde_json::Error> {
    Ok(serde_json::to_value(value)?
        .as_str()
        .unwrap_or_default()
        .to_owned())
}
