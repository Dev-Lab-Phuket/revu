//! Broker only the changed blobs for a bounded, three-dot pinned comparison.

mod objects;
mod patch;

use super::{
    contracts::{
        BrokeredSource, ChangeKind, HostedError, HostedResult, MAX_DIFF_BYTES, MAX_FILES,
        RunIdentity, SourceInput, SourceScope, valid_sha, valid_source_path,
    },
    transport::{GitHubApi, GitHubRequest},
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use tokio_util::sync::CancellationToken;

const MAX_COMPARE_COMMITS: usize = 250;
const BAD_COMPARE: HostedError = HostedError("invalid or incomplete hosted GitHub comparison");

pub async fn fetch_source(
    api: &dyn GitHubApi,
    run: &RunIdentity,
    changed_files: usize,
    cancel: &CancellationToken,
) -> HostedResult<BrokeredSource> {
    if !run.is_valid() || !(1..=MAX_FILES).contains(&changed_files) {
        return Err(BAD_COMPARE);
    }
    let (merge_base, changed, scope) = {
        let comparison = request(
            api,
            GitHubRequest::Compare {
                base: run.base.clone(),
                head: run.head.clone(),
            },
            cancel,
        )
        .await?;
        comparison_scope(&comparison, run, changed_files)?
    };

    let files = objects::Broker::new(api, cancel)
        .files(&merge_base, &run.head, changed)
        .await?;
    if cancel.is_cancelled() {
        return Err(HostedError("hosted source request cancelled"));
    }
    Ok(BrokeredSource {
        input: SourceInput {
            run: run.clone(),
            merge_base,
            files,
        },
        scope,
    })
}

struct ChangedFile {
    path: String,
    kind: ChangeKind,
    sha: Option<String>,
    patch: String,
}

fn comparison_scope(
    value: &Value,
    run: &RunIdentity,
    changed_files: usize,
) -> HostedResult<(String, Vec<ChangedFile>, SourceScope)> {
    let commits = value["commits"].as_array().ok_or(BAD_COMPARE)?;
    let merge_base = value["merge_base_commit"]["sha"]
        .as_str()
        .filter(|sha| valid_sha(sha) && *sha != run.head)
        .ok_or(BAD_COMPARE)?;
    let ahead = value["ahead_by"].as_u64().ok_or(BAD_COMPARE)?;
    let behind = value["behind_by"].as_u64().ok_or(BAD_COMPARE)?;
    let status = if merge_base == run.base {
        if behind != 0 {
            return Err(BAD_COMPARE);
        }
        "ahead"
    } else {
        if behind == 0 {
            return Err(BAD_COMPARE);
        }
        "diverged"
    };
    // No pagination: the compare endpoint caps its commit list, and the PR
    // snapshot count independently bounds/completes the changed-file list.
    let mut seen_commits = BTreeSet::new();
    if value["status"].as_str() != Some(status)
        || value["base_commit"]["sha"].as_str() != Some(&run.base)
        || !(1..=MAX_COMPARE_COMMITS).contains(&commits.len())
        || value["total_commits"].as_u64() != Some(ahead)
        || ahead != commits.len() as u64
        || commits.last().and_then(|commit| commit["sha"].as_str()) != Some(&run.head)
        || !commits.iter().all(|commit| {
            commit["sha"].as_str().is_some_and(|sha| {
                valid_sha(sha) && sha != merge_base && sha != run.base && seen_commits.insert(sha)
            })
        })
    {
        return Err(BAD_COMPARE);
    }
    let files = value["files"]
        .as_array()
        .filter(|files| files.len() == changed_files)
        .ok_or(BAD_COMPARE)?;
    let mut paths = BTreeMap::new();
    let mut changed = Vec::with_capacity(files.len());
    for file in files {
        let path = file["filename"]
            .as_str()
            .filter(|path| valid_source_path(path))
            .ok_or(BAD_COMPARE)?;
        // Include directory prefixes so aliases and file/directory swaps cannot
        // produce an ambiguous evidence path even across the two snapshots.
        for (prefix, directory) in path
            .match_indices('/')
            .map(|(i, _)| (&path[..i], true))
            .chain([(path, false)])
        {
            if let Some((previous, was_dir)) =
                paths.insert(prefix.to_ascii_lowercase(), (prefix, directory))
                && !(directory && was_dir && previous == prefix)
            {
                return Err(BAD_COMPARE);
            }
        }
        let kind = match file["status"].as_str() {
            Some("added") => ChangeKind::Added,
            Some("modified") => ChangeKind::Modified,
            Some("removed") => ChangeKind::Deleted,
            _ => return Err(BAD_COMPARE),
        };
        if file.get("previous_filename").is_some() {
            return Err(BAD_COMPARE);
        }
        let sha = file
            .get("sha")
            .map(|sha| {
                sha.as_str()
                    .filter(|sha| valid_sha(sha))
                    .map(str::to_owned)
                    .ok_or(BAD_COMPARE)
            })
            .transpose()?;
        // GitHub omits the patch of an empty file, but also of a binary or an
        // oversized one. Only the first is accepted, once its size is known.
        let patch = match file.get("patch") {
            None if kind != ChangeKind::Modified && file["changes"].as_u64() == Some(0) => "",
            patch => patch
                .and_then(Value::as_str)
                .filter(|p| !p.is_empty() && p.len() <= MAX_DIFF_BYTES)
                .ok_or(BAD_COMPARE)?,
        };
        changed.push((
            ChangedFile {
                path: path.into(),
                kind,
                sha,
                patch: patch.strip_suffix('\n').unwrap_or(patch).into(),
            },
            file,
        ));
    }
    changed.sort_unstable_by(|(a, _), (b, _)| a.path.cmp(&b.path));

    let mut scope = SourceScope {
        run: run.clone(),
        expected_diff: String::new(),
        head_lines: BTreeMap::new(),
    };
    let mut planned = Vec::with_capacity(changed.len());
    for (file, metadata) in changed {
        let path = &file.path;
        let old = if file.kind == ChangeKind::Added {
            "/dev/null".into()
        } else {
            format!("a/{path}")
        };
        let new = if file.kind == ChangeKind::Deleted {
            "/dev/null".into()
        } else {
            format!("b/{path}")
        };
        let header = format!("diff --git a/{path} b/{path}\n--- {old}\n+++ {new}\n");
        if scope.expected_diff.len()
            + header.len()
            + file.patch.len()
            + usize::from(!file.patch.is_empty())
            > MAX_DIFF_BYTES
        {
            return Err(BAD_COMPARE);
        }
        let lines = patch::added_head_lines(&file.patch, file.kind, metadata)?;
        scope.head_lines.insert(path.clone(), lines);
        scope.expected_diff.push_str(&header);
        if !file.patch.is_empty() {
            scope.expected_diff.push_str(&file.patch);
            scope.expected_diff.push('\n');
        }
        planned.push(file);
    }
    Ok((merge_base.into(), planned, scope))
}

async fn request(
    api: &dyn GitHubApi,
    request: GitHubRequest,
    cancel: &CancellationToken,
) -> HostedResult<Value> {
    tokio::select! {
        biased;
        () = cancel.cancelled() => Err(HostedError("hosted source request cancelled")),
        response = api.request(request) => response,
    }
}

#[cfg(test)]
mod tests;
