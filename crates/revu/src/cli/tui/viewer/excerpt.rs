use std::{path::Path, time::Duration};

use revu_core::{path::is_repo_relative_path, types::Finding};
use revu_engine::input::{
    git::{Git, GitOptions, is_git_object_id},
    reviewed_source::{CheckoutSource, read_checkout_source},
};
use revu_tui::viewer::{Excerpt, RunStart};

use super::Error;

const SOURCE_LIMIT: usize = 1_048_576;

pub(super) fn excerpt(
    root: &Path,
    run: &RunStart,
    finding: &Finding,
    terminal: bool,
    cancelled: &dyn Fn() -> bool,
) -> Result<Option<Excerpt>, Error> {
    let file = finding.file.as_str();
    if !is_repo_relative_path(file) || file.chars().any(char::is_control) {
        return Ok(None);
    }
    let git = Git::default();
    let git = if run.mode == "pr" {
        git.for_pull_request()
    } else {
        git
    };
    let show = |spec: &str| -> Result<String, Error> {
        let bytes = git
            .bytes(
                root,
                &["show", "--no-ext-diff", "--no-textconv", spec, "--"],
                GitOptions {
                    stdout_limit: Some(SOURCE_LIMIT),
                    stderr_limit: Some(8_192),
                    timeout: Some(Duration::from_secs(10)),
                    cancelled: Some(cancelled),
                    ..Default::default()
                },
            )?
            .ok_or("git show output exceeds limit")?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    };
    let text = match run.mode.as_str() {
        "changes" | "staged" if terminal => {
            return Err(format!("excerpt unavailable for historical {} run", run.mode).into());
        }
        "changes" => match read_checkout_source(root, file, SOURCE_LIMIT) {
            CheckoutSource::Text(text) => text,
            CheckoutSource::Missing => return Err("excerpt unavailable: file is missing".into()),
            CheckoutSource::Unavailable => {
                return Err("excerpt unavailable: source is denied or oversized".into());
            }
        },
        "staged" => show(&format!(":{file}"))?,
        "branch" | "commit" | "pr" => {
            let head = run
                .head
                .as_deref()
                .filter(|s| is_git_object_id(s))
                .ok_or_else(|| {
                    format!(
                        "excerpt unavailable: {} run has no valid head SHA",
                        run.mode
                    )
                })?;
            show(&format!("{head}:{file}"))?
        }
        _ => return Err("excerpt unavailable: run mode is missing".into()),
    };
    let start_line = finding.line.saturating_sub(10).max(1);
    let end = finding.line.saturating_add(10);
    let text = text
        .split('\n')
        .skip((start_line - 1) as usize)
        .take((end - start_line + 1) as usize)
        .collect::<Vec<_>>()
        .join("\n");
    Ok(Some(Excerpt { start_line, text }))
}
