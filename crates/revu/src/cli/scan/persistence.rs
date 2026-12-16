use chrono::{SecondsFormat, Utc};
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
    vcs::{Cancellation, GhError, Operation, WriteOptions},
};
use serde_json::Value;
use std::{path::Path, sync::Mutex, time::Duration};
use tokio_util::sync::CancellationToken;

pub(super) struct Handler<'a> {
    pub options: &'a Options<'a>,
    pub lease: &'a ScanLease<'a>,
    pub state: &'a StateDb,
    pub repo: &'a str,
    pub head: &'a str,
    pub run_id: &'a str,
    pub cancel: &'a CancellationToken,
    pub diagnostic: &'a dyn Fn(&str),
    pub db_path: &'a Path,
}

impl Handler<'_> {
    fn trusted_repo_config(&self) -> &Value {
        self.options.config["repos"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|item| {
                item["path"].as_str().is_some_and(|path| {
                    Path::new(path)
                        .canonicalize()
                        .is_ok_and(|path| path == self.options.repo)
                })
            })
            .unwrap_or(&Value::Null)
    }
    pub async fn after_report(&self, result: &ResultReport) -> Result<(), CallbackError> {
        let Some(report_path) = result.report_path.as_deref() else {
            return Ok(());
        };
        let scope = result
            .scan_scope
            .as_ref()
            .ok_or_else(|| CallbackError::Review("scan review scope unavailable".into()))?;
        let trusted = self.trusted_repo_config();
        let runtime = scope.runtime.as_ref().unwrap_or(&Value::Null);
        let report = ScanReport {
            run_id: self.run_id,
            repo: self.repo,
            root: self.options.repo,
            head: self.head,
            files: &scope.files,
            exclusions: &scope.exclusions,
            findings: &result.findings,
            complete: result.status == RunStatus::Completed,
            report_path,
            cancel: self.cancel,
        };
        let persistence = Persistence {
            git: self.options.git,
            state: self.state,
            owner: self.lease.owner(),
            now: &now(),
            lease_now: &now,
            fallback_owner: runtime["scan_fallback_owner"].as_str(),
        };
        let mut local = match persistence.commit(&report) {
            Ok(local) => local,
            Err(err) => {
                (self.diagnostic)(&format!("Local report: {}", report.report_path.display()));
                return Err(super::review_error(err, self.cancel));
            }
        };
        let mut diagnostics = Vec::new();
        let mut failed = 0;
        if trusted["scan_issues"] == true && runtime["scan_issues"] != false {
            let (identity, provider) = if report.complete {
                self.issue_provider(&mut diagnostics)
            } else {
                (None, None)
            };
            let write_db = StateDb::open(self.db_path).map(Mutex::new);
            let cancel = self.cancel;
            let (repo, owner, head) = (self.repo, self.lease.owner(), self.head);
            let before_write = || -> Operation<'_, ()> {
                let allowed = !cancel.is_cancelled()
                    && write_db
                        .as_ref()
                        .ok()
                        .and_then(|db| db.lock().ok())
                        .is_some_and(|db| {
                            db.renew_scan_lease(repo, owner, head, &now())
                                .unwrap_or(false)
                        })
                    && !cancel.is_cancelled();
                Box::pin(async move {
                    if allowed {
                        Ok(())
                    } else {
                        Err(GhError::Failed("scan write fence rejected"))
                    }
                })
            };
            let cancellation = Cancellation::default();
            let reconciliation = persistence.reconcile(
                &report,
                &mut local,
                identity.as_deref(),
                provider.as_ref(),
                trusted["scan_close_resolved"] != false && runtime["scan_close_resolved"] != false,
                WriteOptions {
                    cancellation: Some(&cancellation),
                    before_write: Some(&before_write),
                },
            );
            // Keep cancellation tied to the same token without a detached task.
            let result = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    cancellation.cancel();
                    return Err(CallbackError::Cancelled);
                }
                result = reconciliation => result,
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

pub(super) fn now() -> String {
    chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
        .to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn bounded(text: &str) -> String {
    if text.encode_utf16().count() <= 300 {
        text.to_owned()
    } else {
        format!("{}…", utf16_prefix(text, 300))
    }
}
