//! Target resolution and inline thread capture.

use std::path::{Path, PathBuf};

use chrono::{SecondsFormat, Utc};
use revu_core::{
    control::{js_whitespace, utf16_prefix},
    path::{canonical_path, parse_github_origin},
};

use crate::{
    input::git::{Git, GitError, git_options},
    output::github::strip_agent_prompt,
    vcs::{AllThreads, Gh, GhError, PrRef, ProviderError},
};

#[derive(Debug, thiserror::Error)]
pub enum TargetError {
    #[error(transparent)]
    Git(#[from] GitError),
    #[error(transparent)]
    Origin(#[from] revu_core::path::UnsupportedOrigin),
    #[error(transparent)]
    Golden(#[from] GoldenError),
    #[error("repository {0} unavailable")]
    Missing(&'static str),
}

#[derive(Debug, thiserror::Error)]
pub enum RecordFailure {
    #[error(transparent)]
    Golden(#[from] GoldenError),
    #[error(transparent)]
    Capture(#[from] ProviderError),
}

fn capture_error(error: GhError) -> ProviderError {
    Box::new(error)
}

use super::{
    BenchVerdict, Side,
    golden::{Golden, GoldenEntry, GoldenError, SourceKind, golden_path, write_golden},
    sha,
};

#[derive(Debug)]
pub struct Target {
    pub root: PathBuf,
    pub reference: PrRef,
}

impl Target {
    pub fn resolve(
        git: &Git,
        cwd: &Path,
        home: Option<&Path>,
        repo_path: Option<&str>,
        pr: u64,
    ) -> Result<Self, TargetError> {
        let cwd = canonical_path(
            repo_path.unwrap_or_else(|| cwd.to_str().unwrap_or(".")),
            home,
            cwd,
        );
        let root = git
            .text(&cwd, &["rev-parse", "--show-toplevel"], git_options(16_384))?
            .ok_or(TargetError::Missing("root"))?;
        let root = canonical_path(root.trim_end_matches(js_whitespace), home, &cwd);
        let origin = git
            .text(
                &root,
                &["config", "--get", "remote.origin.url"],
                git_options(16_384),
            )?
            .ok_or(TargetError::Missing("origin"))?;
        let repo = parse_github_origin(origin.trim_end_matches(js_whitespace))?;
        golden_path(&root, &repo, pr)?;
        Ok(Self {
            root,
            reference: PrRef { repo, number: pr },
        })
    }
}

pub fn golden_from_threads(result: AllThreads, captured_at: String) -> Result<Golden, GoldenError> {
    let incomplete = || GoldenError::Malformed("incomplete thread capture");
    if !result.complete {
        return Err(incomplete());
    }
    let head_sha = result
        .head_sha
        .filter(|value| sha(value))
        .ok_or_else(incomplete)?;
    let base_sha = result
        .base_sha
        .filter(|value| sha(value))
        .ok_or_else(incomplete)?;
    let golden = Golden {
        version: 1,
        repo: result.repo,
        pr: result.pr,
        head_sha,
        base_sha,
        captured_at,
        complete: true,
        entries: result
            .threads
            .into_iter()
            .map(|thread| {
                let root = thread.comments.first();
                let body = strip_agent_prompt(root.map_or("[missing root comment]", |c| &c.body));
                let title = body
                    .lines()
                    .map(|line| line.trim_matches(js_whitespace))
                    .find(|line| !line.is_empty() && !has_revu_marker(line))
                    .map_or_else(
                        || "[missing root comment]".into(),
                        |line| utf16_prefix(line, 240),
                    );
                let author = root.filter(|r| !r.author.is_empty());
                GoldenEntry {
                    thread_id: thread.id,
                    comment_id: root.map(|r| r.id.clone()),
                    file: thread.file,
                    line: thread.start_line.or(thread.line),
                    end_line: thread
                        .start_line
                        .zip(thread.line)
                        .and_then(|(a, b)| (b > a).then_some(b)),
                    side: match thread.side.as_deref() {
                        Some("LEFT") => Some(Side::Left),
                        Some("RIGHT") => Some(Side::Right),
                        _ => None,
                    },
                    alternate_locations: None,
                    original_line: thread.original_start_line.or(thread.original_line),
                    original_commit: thread.original_commit,
                    source: author.map(|r| r.author.clone()),
                    fingerprint: thread.fingerprint,
                    title,
                    body,
                    source_kind: if root.is_some_and(|r| r.author_type == "Bot") {
                        SourceKind::Bot
                    } else if author.is_some() {
                        SourceKind::Human
                    } else {
                        SourceKind::Unknown
                    },
                    resolved: thread.resolved,
                    outdated: thread.outdated,
                    minimized: thread.minimized,
                    verdict: BenchVerdict::Unknown,
                }
            })
            .collect(),
    };
    golden.validate()?;
    Ok(golden)
}

fn has_revu_marker(line: &str) -> bool {
    line.split("<!-- revu:").skip(1).any(|suffix| {
        suffix
            .split('>')
            .next()
            .is_some_and(|s| s.ends_with(" --") && s.len() < suffix.len())
    })
}

/// Offline call sites can inject results at the same complete-thread boundary.
pub async fn record_with(
    target: &Target,
    capture: impl AsyncFnOnce(&PrRef) -> Result<AllThreads, ProviderError>,
    captured_at: String,
) -> Result<(PathBuf, Golden), RecordFailure> {
    golden_path(
        &target.root,
        &target.reference.repo,
        target.reference.number,
    )?;
    let golden = golden_from_threads(capture(&target.reference).await?, captured_at)?;
    if golden.repo != target.reference.repo || golden.pr != target.reference.number {
        return Err(GoldenError::Malformed("golden identity mismatch").into());
    }
    let path = write_golden(&target.root, &golden)?;
    Ok((path, golden))
}

pub async fn record(target: &Target, provider: &Gh) -> Result<(PathBuf, Golden), RecordFailure> {
    record_with(
        target,
        async |reference| {
            provider
                .list_all_threads(reference, None)
                .await
                .map_err(capture_error)
        },
        chrono::DateTime::<Utc>::from(std::time::SystemTime::now())
            .to_rfc3339_opts(SecondsFormat::Millis, true),
    )
    .await
}
