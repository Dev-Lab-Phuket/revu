use revu_core::{control::utf16_prefix, path::parse_github_origin};
use revu_engine::{
    cli::{
        local_review::{Options, ResultReport},
        local_runtime::CallbackError,
    },
    input::git::GitOptions,
    providers::build_github_vcs_provider,
    scan::{
        lease::ScanLease,
        persist::{Persistence, ScanReport},
    },
    state::{StateDb, db::transactions::RunStatus},
};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

use super::super::utc_now;

pub(super) struct Handler<'a> {
    pub options: &'a Options<'a>,
    pub lease: &'a ScanLease<'a>,
    pub state: &'a StateDb,
    pub repo: &'a str,
    pub head: &'a str,
    pub run_id: &'a str,
    pub cancel: &'a CancellationToken,
    pub diagnostic: &'a dyn Fn(&str),
}

impl Handler<'_> {
    pub async fn after_report(&self, result: &ResultReport) -> Result<(), CallbackError> {
        let Some(report_path) = result.report_path.as_deref() else {
            return Ok(());
        };
        let scope = result
            .scan_scope
            .as_ref()
            .ok_or_else(|| CallbackError::Review("scan review scope unavailable".into()))?;
        let report = ScanReport {
            run_id: self.run_id,
            repo: self.repo,
            root: self.options.repo,
            head: self.head,
            files: &scope.files,
            exclusions: &scope.exclusions,
            findings: &result.findings,
            complete: result.status == RunStatus::Completed,
            cancel: self.cancel,
        };
        let persistence = Persistence {
            git: self.options.git,
            state: self.state,
            owner: self.lease.owner(),
            now: &utc_now(),
            lease_now: &utc_now,
            fallback_owner: scope.fallback_owner.as_deref(),
        };
        let mut local = match persistence.commit(&report) {
            Ok(local) => local,
            Err(err) => {
                (self.diagnostic)(&format!("Local report: {}", report_path.display()));
                return Err(super::review_error(err, self.cancel));
            }
        };
        let mut diagnostics = Vec::new();
        let mut failed = 0;
        if scope.publish_issues {
            let (identity, provider) = if report.complete {
                self.issue_provider(&mut diagnostics)
            } else {
                (None, None)
            };
            let result = tokio::select! {
                biased;
                _ = self.cancel.cancelled() => return Err(CallbackError::Cancelled),
                result = persistence.reconcile(
                    &report,
                    &mut local,
                    identity.as_deref(),
                    provider.as_ref(),
                    scope.close_resolved,
                ) => result,
            };
            diagnostics.append(&mut local.diagnostics);
            if let Some(result) = result {
                failed = result.errors.len();
                diagnostics.extend(result.diagnostics);
                diagnostics.extend(
                    result
                        .errors
                        .into_iter()
                        .map(|(_, operation, message)| format!("{operation}: {message}")),
                );
            }
        } else {
            diagnostics.append(&mut local.diagnostics);
        }
        if !diagnostics.is_empty()
            && self.options.format == revu_core::output::wire::OutputFormat::Text
        {
            let message = diagnostics
                .iter()
                .map(|text| bounded(text))
                .collect::<Vec<_>>()
                .join("; ");
            (self.diagnostic)(&format!(
                "Scan issues: {failed} failed; {}",
                bounded(&message)
            ));
        }
        Ok(())
    }

    fn issue_provider(
        &self,
        diagnostics: &mut Vec<String>,
    ) -> (Option<String>, Option<revu_engine::vcs::Gh>) {
        let origin = self.options.git.text(
            self.options.repo,
            &["config", "--get", "remote.origin.url"],
            GitOptions {
                timeout: Some(Duration::from_secs(10)),
                stdout_limit: Some(8192),
                ..GitOptions::default()
            },
        );
        let Some(identity) = origin
            .ok()
            .flatten()
            .and_then(|origin| parse_github_origin(&utf16_prefix(&origin, 300)).ok())
        else {
            diagnostics.push("GitHub origin unavailable; issues skipped".into());
            return (None, None);
        };
        if !identity.eq_ignore_ascii_case(self.repo) {
            diagnostics.push("invalid GitHub repository; issues skipped".into());
            return (None, None);
        }
        let mut env = self.options.env.clone();
        env.retain(|key, _| {
            let key = key.to_string_lossy();
            !["GH_HOST", "GH_REPO"]
                .iter()
                .any(|name| key.eq_ignore_ascii_case(name))
        });
        env.insert("GH_HOST".into(), "github.com".into());
        let provider = build_github_vcs_provider(
            self.options.config,
            "gh",
            &env,
            self.options.repo,
            Some(&identity),
            None,
        );
        match provider {
            Ok(provider) => (Some(identity), Some(provider)),
            Err(err) => {
                diagnostics.push(format!(
                    "GitHub issues unavailable: {}",
                    bounded(&err.to_string())
                ));
                (Some(identity), None)
            }
        }
    }
}

fn bounded(text: &str) -> String {
    if text.encode_utf16().count() <= 300 {
        text.to_owned()
    } else {
        format!("{}…", utf16_prefix(text, 300))
    }
}
