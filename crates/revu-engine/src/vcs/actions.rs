use super::{Gh, GhError, json, repo_name, rest_id, sha, slurp, transport::Request};
use serde::Deserialize;
use std::path::Path;

const ARTIFACT_ZIP_LIMIT: usize = 50 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckStatus {
    Ok,
    Pending,
    Missing,
    Failed,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ArtifactStatus {
    Ok,
    Pending,
    Missing,
}
#[derive(Debug, Deserialize, PartialEq, Eq)]
pub struct Annotation {
    pub path: String,
    pub start_line: Option<u64>,
    pub end_line: Option<u64>,
    pub annotation_level: Option<String>,
    pub message: Option<String>,
}
#[derive(Debug, PartialEq, Eq)]
pub struct CheckAnnotations {
    pub status: CheckStatus,
    pub annotations: Vec<Annotation>,
}

impl Gh {
    pub async fn check_run_annotations(
        &self,
        repo: &str,
        commit: &str,
        check: &str,
    ) -> Result<CheckAnnotations, GhError> {
        let repo = repo_name(repo)?;
        sha(commit)?;
        // gh defaults requests with fields to POST; force the read-only method.
        let raw = self
            .exec(Request::new(
                &[
                    "api",
                    &format!("repos/{repo}/commits/{commit}/check-runs"),
                    "--method",
                    "GET",
                    "-f",
                    &format!("check_name={check}"),
                ],
                Some(&repo),
            ))
            .await?;
        let listed = json(&raw, "check runs")?;
        let checks: Vec<_> = listed["check_runs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|run| run["name"].as_str() == Some(check))
            .collect();
        let mut annotations = Vec::new();
        let status = if checks.is_empty() {
            CheckStatus::Missing
        } else if checks
            .iter()
            .any(|run| run["status"].as_str() != Some("completed"))
        {
            CheckStatus::Pending
        } else {
            let mut expected = 0u64;
            let mut good = true;
            for run in checks {
                let id = rest_id(&run["id"])?;
                let raw = self
                    .exec(Request::new(
                        &[
                            "api",
                            &format!("repos/{repo}/check-runs/{id}/annotations"),
                            "--paginate",
                            "--slurp",
                        ],
                        Some(&repo),
                    ))
                    .await?;
                for annotation in slurp(&raw)? {
                    annotations.push(
                        serde_json::from_value(annotation)
                            .map_err(|_| GhError::Malformed("check annotation"))?,
                    );
                }
                let count = run["output"]["annotations_count"].as_u64();
                good &= count.is_some();
                expected = expected.saturating_add(count.unwrap_or_default());
                good &= matches!(
                    run["conclusion"].as_str(),
                    Some("success" | "neutral" | "skipped")
                );
            }
            if good && annotations.len() as u64 == expected {
                CheckStatus::Ok
            } else {
                CheckStatus::Failed
            }
        };
        Ok(CheckAnnotations {
            status,
            annotations,
        })
    }

    #[cfg(feature = "test-support")]
    pub fn with_test_artifact_zip_limit(mut self, limit: usize) -> Self {
        self.test_artifact_zip_limit = Some(limit);
        self
    }

    /// Download the matching non-expired artifact as a ZIP to a caller-owned file.
    pub async fn download_artifact(
        &self,
        repo: &str,
        commit: &str,
        name: &str,
        destination: &Path,
    ) -> Result<ArtifactStatus, GhError> {
        let repo = repo_name(repo)?;
        sha(commit)?;
        let raw = self
            .exec(Request::new(
                &[
                    "api",
                    &format!("repos/{repo}/actions/runs?head_sha={commit}&per_page=100"),
                    "--paginate",
                    "--slurp",
                ],
                Some(&repo),
            ))
            .await?;
        let pages = slurp(&raw)?;
        let mut completed = false;
        let mut uncertain = false;
        let mut seen = 0u64;
        let mut total = 0u64;
        for page in &pages {
            let runs = page["workflow_runs"]
                .as_array()
                .ok_or(GhError::Malformed("workflow runs"))?;
            total = total.max(
                page["total_count"]
                    .as_u64()
                    .ok_or(GhError::Malformed("workflow runs count"))?,
            );
            seen += runs.len() as u64;
            for run in runs {
                let Some(head) = run["head_sha"].as_str() else {
                    uncertain = true;
                    continue;
                };
                if !head.eq_ignore_ascii_case(commit) {
                    continue;
                }
                if run["status"].as_str() != Some("completed") {
                    uncertain = true;
                    continue;
                }
                completed = true;
                let id = rest_id(&run["id"])?;
                let raw = match self
                    .exec(Request::new(
                        &[
                            "api",
                            &format!("repos/{repo}/actions/runs/{id}/artifacts?per_page=100"),
                            "--paginate",
                            "--slurp",
                        ],
                        Some(&repo),
                    ))
                    .await
                {
                    Ok(raw) => raw,
                    Err(_) => {
                        uncertain = true;
                        continue;
                    }
                };
                let (mut listed, mut expected) = (0, None);
                for page in slurp(&raw)? {
                    let artifacts = page["artifacts"]
                        .as_array()
                        .ok_or(GhError::Malformed("workflow artifacts"))?;
                    let count = page["total_count"].as_u64();
                    uncertain |= count.is_none();
                    expected = expected.max(count);
                    listed += artifacts.len() as u64;
                    for artifact in artifacts {
                        match (artifact["name"].as_str(), artifact["expired"].as_bool()) {
                            (Some(n), Some(false)) if n == name => {}
                            (Some(n), _) if n != name => continue,
                            (_, Some(true)) => continue,
                            _ => {
                                uncertain = true;
                                continue;
                            }
                        }
                        let id = rest_id(&artifact["id"])?;
                        // gh api follows the storage redirect without forwarding its
                        // auth header to the storage host, and streams binary stdout.
                        // Build the endpoint from the validated ID, not a URL from CI.
                        let endpoint = format!("repos/{repo}/actions/artifacts/{id}/zip");
                        let args = ["api", &endpoint];
                        let mut request = Request::new(&args, Some(&repo));
                        request.output_limit = Some(ARTIFACT_ZIP_LIMIT);
                        #[cfg(feature = "test-support")]
                        if let Some(limit) = self.test_artifact_zip_limit {
                            request.output_limit = Some(limit);
                        }
                        let bytes = match self.exec_bytes(request).await {
                            Ok(bytes) => bytes,
                            Err(GhError::Exit { detail, .. })
                                if detail.lines().any(|line| {
                                    matches!(line, "HTTP 404" | "HTTP 410")
                                        || line.ends_with("(HTTP 404)")
                                        || line.ends_with("(HTTP 410)")
                                }) =>
                            {
                                continue;
                            }
                            Err(GhError::OutputLimit) => {
                                return Err(GhError::Malformed("artifact ZIP exceeds 50 MiB"));
                            }
                            // A failed redirect may contain a signed storage URL.
                            Err(GhError::Exit { .. }) => {
                                return Err(GhError::Failed("artifact ZIP download failed"));
                            }
                            Err(other) => return Err(other),
                        };
                        std::fs::write(destination, bytes)
                            .map_err(|_| GhError::Failed("could not save artifact ZIP"))?;
                        return Ok(ArtifactStatus::Ok);
                    }
                }
                uncertain |= expected.is_none_or(|count| listed < count);
            }
        }
        // GitHub can cap filtered run results; incomplete enumeration is not a miss.
        Ok(if completed && !uncertain && seen >= total {
            ArtifactStatus::Missing
        } else {
            ArtifactStatus::Pending
        })
    }
}
