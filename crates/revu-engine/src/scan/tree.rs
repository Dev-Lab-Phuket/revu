//! Bounded, fail-closed reading of the tree at the scanned commit.

use std::{collections::BTreeMap, path::Path};

use crate::{
    diff::parse::safe_source_path,
    input::git::{Git, GitError, GitOptions, git_options, is_git_object_id, matches_git_blob_id},
};

const TREE_BYTES: usize = 3 * 1024 * 1024;
const TREE_ENTRIES: usize = 10_000;

#[derive(Debug, thiserror::Error)]
pub enum TreeError {
    #[error("invalid scan head")]
    InvalidHead,
    #[error("scan head unavailable")]
    MissingHead,
    #[error("scan tree too large")]
    TooLarge,
    #[error("unsafe scan tree entry")]
    UnsafeEntry,
    #[error(transparent)]
    Git(#[from] GitError),
}

#[derive(Debug)]
pub struct ScanTree {
    pub head: String,
    pub paths: BTreeMap<String, String>,
    pub blobs: BTreeMap<String, Vec<String>>,
}

impl ScanTree {
    pub fn read(
        git: &Git,
        root: &Path,
        head: &str,
        cancelled: &dyn Fn() -> bool,
    ) -> Result<Self, TreeError> {
        if !is_git_object_id(head) {
            return Err(TreeError::InvalidHead);
        }
        let options = GitOptions {
            cancelled: Some(cancelled),
            ..git_options(TREE_BYTES)
        };
        match git.resolve_commit(root, head, options) {
            Ok(resolved) if resolved == head => {}
            _ if cancelled() => return Err(GitError::Cancelled.into()),
            _ => return Err(TreeError::MissingHead),
        }
        let bytes = git.bytes(
            root,
            &["ls-tree", "-rz", "-r", "--full-tree", head],
            options,
        )?;
        Self::parse(head, bytes.as_deref().ok_or(TreeError::TooLarge)?)
    }

    pub fn parse(head: &str, bytes: &[u8]) -> Result<Self, TreeError> {
        if !is_git_object_id(head) {
            return Err(TreeError::InvalidHead);
        }
        if bytes.len() > TREE_BYTES {
            return Err(TreeError::TooLarge);
        }
        let text = std::str::from_utf8(bytes).map_err(|_| TreeError::UnsafeEntry)?;
        let mut paths = BTreeMap::new();
        if !text.is_empty() {
            let text = text.strip_suffix('\0').ok_or(TreeError::UnsafeEntry)?;
            for entry in text.split('\0') {
                if paths.len() >= TREE_ENTRIES {
                    return Err(TreeError::TooLarge);
                }
                let (header, path) = entry.split_once('\t').ok_or(TreeError::UnsafeEntry)?;
                let oid = header
                    .strip_prefix("100644 blob ")
                    .or_else(|| header.strip_prefix("100755 blob "))
                    .filter(|oid| is_git_object_id(oid) && oid.len() == head.len())
                    .ok_or(TreeError::UnsafeEntry)?;
                if !safe_source_path(path)
                    || paths.insert(path.to_owned(), oid.to_owned()).is_some()
                {
                    return Err(TreeError::UnsafeEntry);
                }
            }
        }
        let mut blobs: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for (path, oid) in &paths {
            blobs.entry(oid.clone()).or_default().push(path.clone());
        }
        Ok(Self {
            head: head.into(),
            paths,
            blobs,
        })
    }
}

pub(crate) fn read_blob(
    git: &Git,
    root: &Path,
    oid: &str,
    max: usize,
    cancelled: &dyn Fn() -> bool,
) -> Option<String> {
    if !is_git_object_id(oid) {
        return None;
    }
    let options = GitOptions {
        cancelled: Some(cancelled),
        ..git_options(128)
    };
    let size: usize = git
        .text(root, &["cat-file", "-s", oid], options)
        .ok()??
        .trim()
        .parse()
        .ok()?;
    if size > max {
        return None;
    }
    let bytes = git
        .bytes(
            root,
            &["cat-file", "blob", oid],
            GitOptions {
                stdout_limit: Some(max),
                ..options
            },
        )
        .ok()??;
    if bytes.len() != size || bytes.contains(&0) || !matches_git_blob_id(&bytes, oid) {
        return None;
    }
    String::from_utf8(bytes).ok()
}
