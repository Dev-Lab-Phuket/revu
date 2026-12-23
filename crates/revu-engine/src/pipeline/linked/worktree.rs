//! Verify a linked checkout against its primary's own worktree registry.

use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use revu_core::path::lexical_absolute;

use crate::input::git::{Git, GitOptions};

/// Derive a candidate only; do not ask the invoking checkout to attest to its own identity.
pub(super) fn candidate(root: &Path) -> Option<PathBuf> {
    let admin = pointer(root, ".git", b"gitdir: ")?.canonicalize().ok()?;
    (admin.parent()?.file_name()? == "worktrees").then_some(admin)
}

pub(super) fn primary_uses(primary: &Path, common: &Path) -> bool {
    let dot_git = primary.join(".git");
    // Only the trusted primary may use a directory symlink for its .git.
    if let Ok(path) = dot_git.canonicalize()
        && path.is_dir()
    {
        path == common
    } else {
        pointer(primary, ".git", b"gitdir: ")
            .and_then(|path| path.canonicalize().ok())
            .is_some_and(|path| path == common)
    }
}

pub(super) enum Registration {
    Verified,
    Rejected,
    Unavailable,
}

pub(super) fn registered(
    git: &Git,
    root: &Path,
    primary: &Path,
    admin: &Path,
    cancelled: &dyn Fn() -> bool,
) -> Registration {
    let Some(common) = admin.parent().and_then(Path::parent) else {
        return Registration::Rejected;
    };
    let dot_git = root.join(".git");
    if !primary_uses(primary, common)
        || !pointer(admin, "commondir", b"")
            .and_then(|path| path.canonicalize().ok())
            .is_some_and(|path| path == common)
        || !pointer(admin, "gitdir", b"").is_some_and(|path| {
            // Resolve relative registrations lexically as well: canonicalizing
            // alone would let a stale registered path redirect to another checkout.
            lexical_absolute(&path, admin) == dot_git && refers_to(&path, &dot_git)
        })
    {
        return Registration::Rejected;
    }
    // Query from the trusted primary, never from the candidate checkout. Reject
    // duplicate claims (including stale registrations) rather than picking one.
    let Ok(Some(listing)) = git.bytes(
        primary,
        &["worktree", "list", "--porcelain", "-z"],
        GitOptions {
            stdout_limit: Some(256 * 1024),
            stderr_limit: Some(16 * 1024),
            timeout: Some(Duration::from_secs(2)),
            cancelled: Some(cancelled),
            ..GitOptions::default()
        },
    ) else {
        return Registration::Unavailable;
    };
    let fields: Vec<_> = listing.split(|&byte| byte == 0).collect();
    let mut records = fields
        .split(|field| field.is_empty())
        .filter(|record| !record.is_empty());
    let Some(first) = records.next() else {
        return Registration::Rejected;
    };
    // With a separate Git directory, Git may name the common directory here.
    // The configured primary's own .git pointer was checked by the caller.
    if !record_path(first).is_some_and(|path| refers_to(path, primary) || refers_to(path, common))
        || first.contains(&b"bare".as_slice())
    {
        return Registration::Rejected;
    }
    let mut matching = false;
    for record in records {
        if let Some(path) = record_path(record)
            && path.canonicalize().is_ok_and(|path| path == root)
        {
            if matching
                || path != root
                || record
                    .iter()
                    .any(|&field| field == b"prunable" || field.starts_with(b"prunable "))
            {
                return Registration::Rejected;
            }
            matching = true;
        }
    }
    if matching {
        Registration::Verified
    } else {
        Registration::Rejected
    }
}

fn record_path<'a>(record: &[&'a [u8]]) -> Option<&'a Path> {
    use std::os::unix::ffi::OsStrExt;
    let field = record.first()?;
    Some(Path::new(std::ffi::OsStr::from_bytes(
        field.strip_prefix(b"worktree ")?,
    )))
}

fn refers_to(path: &Path, expected: &Path) -> bool {
    path.file_name() == expected.file_name()
        && path
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
            .as_deref()
            == expected.parent()
}

fn pointer(directory: &Path, file: &str, prefix: &[u8]) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    let path = directory.join(file);
    if !fs::symlink_metadata(&path).ok()?.is_file() {
        return None;
    }
    const LIMIT: usize = 8192;
    let mut bytes = Vec::new();
    File::open(path)
        .ok()?
        .take(LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > LIMIT {
        return None;
    }
    let value = bytes.strip_prefix(prefix)?;
    let value = value.strip_suffix(b"\n").unwrap_or(value);
    let value = value.strip_suffix(b"\r").unwrap_or(value);
    if value.is_empty() || value.iter().any(|byte| matches!(byte, 0 | b'\r' | b'\n')) {
        return None;
    }
    Some(directory.join(std::ffi::OsStr::from_bytes(value)))
}
