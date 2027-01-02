//! Recover the advertised base object, never substitute a fetched ref tip.

use crate::input::git::local::{PrepareError, required};
use crate::input::git::{Git, GitError, GitOptions, check_cancelled, is_git_object_id};
use std::path::Path;
use std::time::Duration;

pub const FETCH_TIMEOUT: Duration = Duration::from_secs(60);

pub fn ensure_base_commit(
    git: &Git,
    cwd: &Path,
    oid: &str,
    reference: &str,
    timeout: Duration,
    options: GitOptions<'_>,
) -> Result<(), PrepareError> {
    let git = &git.for_pull_request();
    let oid = oid.to_ascii_lowercase();
    if !is_git_object_id(&oid) {
        return Err(GitError::InvalidObjectId.into());
    }
    if has_commit(git, cwd, &oid, options)? {
        return Ok(());
    }
    let fetch = |target| {
        git.bytes(
            cwd,
            &[
                "fetch",
                "--no-tags",
                "--no-write-fetch-head",
                "--quiet",
                git.fetch_address(),
                target,
            ],
            GitOptions {
                timeout: Some(timeout),
                ..options
            },
        )
    };
    match fetch(&oid) {
        Ok(Some(_)) => (),
        Err(error) if error.is_cancelled() => return Err(error.into()),
        _ => {
            if reference.is_empty()
                || reference.starts_with('-')
                || reference.contains("..")
                || !reference
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._/-".contains(&b))
            {
                return Err(PrepareError::Message(format!(
                    "unsafe PR base ref: {reference}"
                )));
            }
            required(fetch(reference)?)?;
        }
    }
    check_cancelled(options.cancelled)?;
    if has_commit(git, cwd, &oid, options)? {
        return Ok(());
    }
    Err(PrepareError::Message(format!(
        "PR checkout is missing required base commit {oid}"
    )))
}

pub(super) fn has_commit(
    git: &Git,
    cwd: &Path,
    oid: &str,
    options: GitOptions<'_>,
) -> Result<bool, GitError> {
    match git.bytes(
        cwd,
        &["cat-file", "-e", &format!("{oid}^{{commit}}")],
        options,
    ) {
        Ok(Some(_)) => Ok(true),
        Err(error) if error.is_cancelled() => Err(error),
        _ => Ok(false),
    }
}
