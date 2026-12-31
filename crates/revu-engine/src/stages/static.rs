//! Static review evidence and execution.

pub mod builtin;
pub mod osv;
pub mod parsers;
pub mod process;

use std::{
    future::{Future, poll_fn},
    path::Path,
    pin::Pin,
    task::Poll,
};

use revu_core::{
    control::utf16_prefix,
    types::{Finding, ReviewInput, ReviewMode, StaticCheckStat, StaticResult, StaticStatus},
};
use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;

use crate::vcs::{
    ArtifactStatus, CheckAnnotations, CheckStatus, Gh, ProviderError, adapter::repo_name,
};

use self::{
    osv::OsvTransport,
    process::{ProcessSettings, parse_downloaded_artifact, run_configured_process},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum StaticRunnerKind {
    Ci,
    Host,
    Mise,
    Docker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum CiSource {
    Artifact,
    Annotations,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct StaticToolConfig {
    pub name: String,
    pub runner: StaticRunnerKind,
    pub cmd: Option<String>,
    pub image: Option<String>,
    pub source: Option<CiSource>,
    pub artifact: Option<String>,
    pub format: Option<String>,
    pub check: Option<String>,
}

pub type ActionsFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, ProviderError>> + 'a>>;

/// Minimal read-only view of the VCS Actions operations.
pub trait ActionsProvider {
    fn check_run_annotations<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        check: &'a str,
    ) -> ActionsFuture<'a, CheckAnnotations>;
    fn download_artifact<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        name: &'a str,
        destination: &'a Path,
    ) -> ActionsFuture<'a, ArtifactStatus>;
}

impl ActionsProvider for Gh {
    fn check_run_annotations<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        check: &'a str,
    ) -> ActionsFuture<'a, CheckAnnotations> {
        Box::pin(async move { Ok(Gh::check_run_annotations(self, repo, head, check).await?) })
    }
    fn download_artifact<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        name: &'a str,
        destination: &'a Path,
    ) -> ActionsFuture<'a, ArtifactStatus> {
        Box::pin(
            async move { Ok(Gh::download_artifact(self, repo, head, name, destination).await?) },
        )
    }
}

#[derive(Default)]
pub struct StaticStageOptions<'a> {
    pub builtin_input: Option<&'a ReviewInput>,
    pub config_syntax: Option<bool>,
    pub secrets: Option<bool>,
    pub osv_packages: &'a [String],
    pub osv_transport: Option<&'a dyn OsvTransport>,
    pub vcs: Option<&'a dyn ActionsProvider>,
    pub retry_ci_request_errors: bool,
    pub repo_slug: Option<&'a str>,
    pub process: Option<&'a ProcessSettings>,
    pub temp_root: Option<&'a Path>,
    pub cancel: Option<&'a CancellationToken>,
}

#[derive(Debug, thiserror::Error)]
#[error("static stage aborted")]
pub struct StaticAborted;

pub async fn run_static_stage(
    configs: &[StaticToolConfig],
    input: &ReviewInput,
    options: StaticStageOptions<'_>,
) -> Result<Vec<StaticResult>, StaticAborted> {
    let default_cancel = CancellationToken::new();
    let cancel = options.cancel.unwrap_or(&default_cancel);
    if cancel.is_cancelled() {
        return Err(StaticAborted);
    }
    let raw = options.builtin_input.unwrap_or(input);
    let mut results = Vec::new();
    if !raw.changed_files.is_empty() || !raw.hunks.is_empty() {
        results.extend(builtin::run_builtin_static_checks(
            raw,
            options.config_syntax.unwrap_or(true),
            options.secrets.unwrap_or(true),
        ));
        if cancel.is_cancelled() {
            return Err(StaticAborted);
        }
        results.push(
            osv::run_osv_lockfile_check(raw, options.osv_packages, options.osv_transport, cancel)
                .await,
        );
        if cancel.is_cancelled() {
            return Err(StaticAborted);
        }
        if typescript_applicable(raw) {
            for tool in ["tsc", "biome"] {
                if !configs.iter().any(|config| {
                    config.name == tool
                        && (input.mode != ReviewMode::Pr
                            || matches!(
                                config.runner,
                                StaticRunnerKind::Ci | StaticRunnerKind::Docker
                            ))
                }) {
                    results.push(builtin_result(
                        tool,
                        StaticStatus::Skipped,
                        Some(&format!("configure a trusted static tool named {tool}")),
                        vec![],
                    ));
                }
            }
        }
    }
    let default_process = ProcessSettings::default();
    let process = options.process.unwrap_or(&default_process);
    // Start siblings independently, keeping rows in configuration order.
    let options = &options;
    let mut jobs: Vec<_> = configs
        .iter()
        .map(|tool| {
            Some(Box::pin(async move {
                match tool.runner {
                    StaticRunnerKind::Ci => run_ci(tool, input, options).await,
                    _ => run_configured_process(tool, input, process, cancel).await,
                }
            }))
        })
        .collect();
    let mut configured = vec![None; jobs.len()];
    poll_fn(|cx| {
        for (job, result) in jobs.iter_mut().zip(&mut configured) {
            if let Some(future) = job
                && let Poll::Ready(row) = future.as_mut().poll(cx)
            {
                *result = Some(row);
                *job = None;
            }
        }
        if jobs.iter().all(Option::is_none) {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    })
    .await;
    results.extend(configured.into_iter().flatten());
    Ok(results)
}

async fn run_ci(
    tool: &StaticToolConfig,
    input: &ReviewInput,
    options: &StaticStageOptions<'_>,
) -> StaticResult {
    let skipped = |detail: &str| result(&tool.name, StaticStatus::Skipped, Some(detail), vec![]);
    let failed = |detail: &str| result(&tool.name, StaticStatus::Failed, Some(detail), vec![]);
    let fetch_failed = |error: ProviderError| match error.downcast_ref::<crate::vcs::GhError>() {
        Some(error) if options.retry_ci_request_errors && error.is_request_failure() => result(
            &tool.name,
            StaticStatus::Pending,
            Some("CI evidence request failed"),
            vec![],
        ),
        Some(crate::vcs::GhError::Exit { .. }) => failed("CI evidence request failed"),
        _ => failed(&error.to_string()),
    };
    if input.mode != ReviewMode::Pr {
        return skipped("ci static is only available in pr mode");
    }
    let repo = options.repo_slug.unwrap_or(&input.repo);
    if repo_name(repo).is_err() {
        return failed("invalid ci repo slug");
    }
    let Some(source) = tool.source else {
        return skipped("missing ci source");
    };
    if source == CiSource::Annotations && tool.check.as_deref().is_none_or(str::is_empty) {
        return skipped("missing check name");
    }
    let Some(vcs) = options.vcs else {
        return failed("ci provider unavailable");
    };
    match source {
        CiSource::Artifact => {
            let fallback = format!("revu-static-{}", tool.name);
            let name = tool.artifact.as_deref().unwrap_or(&fallback);
            match parse_downloaded_artifact(tool, input, vcs, repo, name, options.temp_root).await {
                Ok(result) => result,
                Err(error) => fetch_failed(error),
            }
        }
        CiSource::Annotations => {
            let check = tool.check.as_deref().expect("checked above");
            match vcs
                .check_run_annotations(repo, &input.head_sha, check)
                .await
            {
                Err(error) => fetch_failed(error),
                Ok(data) => match data.status {
                    CheckStatus::Missing | CheckStatus::Pending => result(
                        &tool.name,
                        StaticStatus::Pending,
                        Some(if data.status == CheckStatus::Missing {
                            "check run not created yet"
                        } else {
                            "check run not completed yet"
                        }),
                        vec![],
                    ),
                    status => match parsers::parse_check_run_annotations(
                        &tool.name,
                        &data.annotations,
                        &input.cwd,
                    ) {
                        Ok(findings) if status == CheckStatus::Failed => result(
                            &tool.name,
                            StaticStatus::Failed,
                            Some("check run failed or incomplete"),
                            findings,
                        ),
                        Ok(findings) => result(&tool.name, StaticStatus::Ok, None, findings),
                        Err(error) => failed(&error.to_string()),
                    },
                },
            }
        }
    }
}

fn typescript_applicable(input: &ReviewInput) -> bool {
    input.changed_files.iter().any(|path| {
        path.rsplit_once('.').is_some_and(|(_, suffix)| {
            matches!(
                suffix.to_ascii_lowercase().as_str(),
                "ts" | "tsx" | "mts" | "cts"
            )
        })
    }) || Path::new(&input.cwd).canonicalize().ok().is_some_and(|p| {
        let config = p.join("tsconfig.json");
        config.symlink_metadata().is_ok_and(|m| m.is_file())
            && config.canonicalize().is_ok_and(|p| p == config)
    })
}

/// Configured rows are returned in configuration order. Only sandbox and
/// PR-host refusal reasons are host-authored operational diagnostics here.
pub fn execution_notes<'a>(
    configs: &'a [StaticToolConfig],
    results: &'a [StaticResult],
    mode: ReviewMode,
) -> impl Iterator<Item = String> + 'a {
    configs
        .iter()
        .zip(results.iter().filter(|row| !row.builtin))
        .filter_map(move |(tool, row)| {
            if (tool.runner == StaticRunnerKind::Docker
                || (mode == ReviewMode::Pr && tool.runner != StaticRunnerKind::Ci))
                && matches!(row.status, StaticStatus::Failed | StaticStatus::Skipped)
            {
                row.detail
                    .as_ref()
                    .map(|detail| format!("Static check {}: {detail}", row.tool))
            } else {
                None
            }
        })
}

pub fn has_failed_builtin(results: &[StaticResult]) -> bool {
    results
        .iter()
        .any(|row| row.builtin && row.status == StaticStatus::Failed)
}

/// Keep built-ins first, then prioritize PR evidence before the projection cap.
/// Call with the stage's original rows, after collecting execution notes.
pub(crate) fn prioritize_pr_checks(configs: &[StaticToolConfig], results: &mut Vec<StaticResult>) {
    let builtin_count = results.len() - configs.len();
    let mut configured: Vec<_> = configs.iter().zip(results.drain(builtin_count..)).collect();
    configured.sort_by_key(|(tool, row)| match tool.runner {
        StaticRunnerKind::Ci => 0,
        StaticRunnerKind::Docker if row.status != StaticStatus::Skipped => 1,
        _ => 2,
    });
    results.extend(configured.into_iter().map(|(_, row)| row));
}

pub fn project_static_checks(results: &[StaticResult], ci_tools: &[&str]) -> Vec<StaticCheckStat> {
    let is_ci = |row: &StaticResult| !row.builtin && ci_tools.contains(&row.tool.as_str());
    let visible = if results.len() > 100 {
        &results[..99]
    } else {
        results
    };
    let mut rows: Vec<_> = visible
        .iter()
        .map(|row| StaticCheckStat {
            tool: utf16_prefix(&row.tool, 100),
            status: row.status,
            findings_n: row.findings.len() as u64,
            detail: row
                .detail
                .as_ref()
                .filter(|d| (row.builtin || is_ci(row)) && !d.is_empty())
                .map(|d| utf16_prefix(d, 500)),
        })
        .collect();
    if visible.len() < results.len() {
        rows.push(StaticCheckStat {
            tool: "static-checks".into(),
            status: StaticStatus::Failed,
            detail: Some(format!("{} rows omitted", results.len() - visible.len())),
            findings_n: 0,
        });
    }
    while serde_json::to_vec(&rows).is_ok_and(|json| json.len() > 64 * 1024) {
        let Some((_, row)) = rows
            .iter_mut()
            .enumerate()
            .filter(|(_, row)| row.detail.is_some())
            .min_by_key(|(i, _)| visible.get(*i).is_some_and(is_ci))
        else {
            break;
        };
        row.detail = None;
    }
    rows
}

fn result(
    tool: &str,
    status: StaticStatus,
    detail: Option<&str>,
    findings: Vec<Finding>,
) -> StaticResult {
    StaticResult {
        tool: tool.into(),
        status,
        detail: detail.map(bound),
        findings,
        builtin: false,
    }
}

fn builtin_result(
    tool: &str,
    status: StaticStatus,
    detail: Option<&str>,
    findings: Vec<Finding>,
) -> StaticResult {
    StaticResult {
        builtin: true,
        ..result(tool, status, detail, findings)
    }
}

fn bound(text: &str) -> String {
    if text.encode_utf16().count() > 1000 {
        format!("{}…", utf16_prefix(text, 1000))
    } else {
        text.into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pr_checks_keep_ci_and_docker_ahead_of_skipped_local_tools() {
        let root = tempfile::tempdir().unwrap();
        let input = ReviewInput {
            repo: "test/revu".into(),
            cwd: root.path().to_str().unwrap().into(),
            mode: ReviewMode::Pr,
            pr: Some(1),
            base_sha: "b".repeat(40),
            head_sha: "a".repeat(40),
            hunks: vec![],
            changed_files: vec!["src/main.ts".into()],
            author_instructions: None,
            source_snapshot: None,
        };
        let tool = |name: &str, runner| StaticToolConfig {
            name: name.into(),
            runner,
            cmd: None,
            image: None,
            source: None,
            artifact: None,
            format: None,
            check: None,
        };
        let mut configs = vec![tool("tsc", StaticRunnerKind::Host); 100];
        configs.push(tool("biome", StaticRunnerKind::Ci));
        let mut rows = run_static_stage(&configs, &input, Default::default())
            .await
            .unwrap();
        let start = rows.iter().position(|row| !row.builtin).unwrap();
        assert!(rows[..start].iter().any(|row| row.tool == "tsc"));
        assert!(!rows[..start].iter().any(|row| row.tool == "biome"));

        let mut ci_only = rows.clone();
        prioritize_pr_checks(&configs, &mut ci_only);
        assert_eq!(project_static_checks(&ci_only, &[])[start].tool, "biome");
        assert_eq!(ci_only[start + 1].tool, "tsc");

        configs.insert(0, tool("docker-skipped", StaticRunnerKind::Docker));
        rows.insert(
            start,
            result("docker-skipped", StaticStatus::Skipped, None, vec![]),
        );
        configs.insert(1, tool("docker-ran", StaticRunnerKind::Docker));
        rows.insert(
            start + 1,
            result("docker-ran", StaticStatus::Ok, None, vec![]),
        );
        prioritize_pr_checks(&configs, &mut rows);
        let projected = project_static_checks(&rows, &[]);
        let names: Vec<_> = projected[start..start + 4]
            .iter()
            .map(|row| row.tool.as_str())
            .collect();
        assert_eq!(names, ["biome", "docker-ran", "docker-skipped", "tsc"]);
    }
}
