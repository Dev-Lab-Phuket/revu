use super::{Gh, GhError, json, repo_name, rest_id, sha, slurp, transport::Request};
use serde::Deserialize;
use std::path::Path;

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

    pub async fn download_artifact(
        &self,
        repo: &str,
        commit: &str,
        name: &str,
        destination: &Path,
    ) -> Result<ArtifactStatus, GhError> {
        let repo = repo_name(repo)?;
        sha(commit)?;
        let dest = destination
            .to_str()
            .ok_or(GhError::Invalid("artifact destination"))?;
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
        let mut missing = false;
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
            for run in runs.iter().filter(|run| {
                run["head_sha"]
                    .as_str()
                    .is_some_and(|head| head.eq_ignore_ascii_case(commit))
            }) {
                let id = rest_id(&run["id"])?;
                let args = ["run", "download", &id, "-R", &repo, "-n", name, "-D", dest];
                let mut request = Request::new(&args, Some(&repo));
                request.output_limit = Some(8_000);
                match self.exec(request).await {
                    Ok(_) => return Ok(ArtifactStatus::Ok),
                    Err(GhError::Exit { detail, .. })
                        if ["not found", "no artifact", "no valid artifacts found"]
                            .iter()
                            .any(|needle| detail.to_ascii_lowercase().contains(needle)) =>
                    {
                        missing = true
                    }
                    Err(_) => return Ok(ArtifactStatus::Pending),
                }
            }
        }
        // GitHub can cap filtered run results; incomplete enumeration is not a miss.
        Ok(if missing && seen >= total {
            ArtifactStatus::Missing
        } else {
            ArtifactStatus::Pending
        })
    }
}
