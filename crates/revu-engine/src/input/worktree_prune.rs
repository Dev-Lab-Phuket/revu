//! Nonrecursive cleanup of stale, empty review worktree directories.

use std::{
    fs::{self, Metadata},
    io,
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};

const MIN_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Debug, Default, PartialEq, Eq)]
pub struct WorktreePrune {
    pub preview: Vec<PathBuf>,
    pub removed: Vec<PathBuf>,
    pub skipped: Vec<(PathBuf, &'static str)>,
    pub failed: Vec<(PathBuf, io::ErrorKind, String)>,
}

pub fn worktree_candidates(parent: &Path) -> io::Result<Vec<PathBuf>> {
    let mut paths = Vec::new();
    for entry in fs::read_dir(parent)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.as_encoded_bytes();
        if (name.starts_with(b"revu-pr-") || name.starts_with(b"revu-worktree-"))
            && entry.file_type()?.is_dir()
        {
            paths.push(entry.path());
        }
    }
    paths.sort();
    Ok(paths)
}

pub fn prune_worktrees(parent: &Path, now: SystemTime, dry_run: bool) -> io::Result<WorktreePrune> {
    prune_with(parent, now, dry_run, |path| fs::remove_dir(path))
}

fn prune_with(
    parent: &Path,
    now: SystemTime,
    dry_run: bool,
    mut remove: impl FnMut(&Path) -> io::Result<()>,
) -> io::Result<WorktreePrune> {
    let mut result = WorktreePrune::default();
    for path in worktree_candidates(parent)? {
        if let Err(reason) = eligible(&path, now) {
            result.skipped.push((path, reason));
            continue;
        }
        if dry_run {
            result.preview.push(path);
            continue;
        }
        match remove(&path) {
            Ok(()) => result.removed.push(path),
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                result.skipped.push((path, "already gone"));
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::DirectoryNotEmpty | io::ErrorKind::AlreadyExists
                ) =>
            {
                result.skipped.push((path, "became active"));
            }
            Err(err) => result.failed.push((path, err.kind(), err.to_string())),
        }
    }
    Ok(result)
}

fn directory(path: &Path) -> Result<(Metadata, SystemTime), &'static str> {
    let meta = fs::symlink_metadata(path).map_err(|_| "unavailable")?;
    if !meta.is_dir() {
        return Err("unavailable");
    }
    let mtime = meta.modified().map_err(|_| "unavailable")?;
    Ok((meta, mtime))
}

fn eligible(path: &Path, now: SystemTime) -> Result<(), &'static str> {
    let (before, mtime) = directory(path)?;
    let stale = |mtime| now.duration_since(mtime).is_ok_and(|age| age >= MIN_AGE);
    if !stale(mtime) {
        return Err("under 24h");
    }
    if fs::read_dir(path)
        .map_err(|_| "unavailable")?
        .next()
        .transpose()
        .map_err(|_| "unavailable")?
        .is_some()
    {
        return Err("not empty");
    }
    let (current, current_mtime) = directory(path)?;
    if current_mtime != mtime || !same_directory(&before, &current) {
        return Err("changed during inspection");
    }
    if !stale(current_mtime) {
        return Err("under 24h");
    }
    Ok(())
}

#[cfg(unix)]
fn same_directory(left: &Metadata, right: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    left.dev() == right.dev() && left.ino() == right.ino()
}

// Fail closed on targets where stable std does not expose directory identity.
#[cfg(not(unix))]
fn same_directory(_left: &Metadata, _right: &Metadata) -> bool {
    false
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn admin_state_prune_reports_races_and_continues_after_permission_failure() {
        let root = tempfile::tempdir().unwrap();
        let now = SystemTime::now() + MIN_AGE + MIN_AGE;
        for name in ["active", "denied", "empty", "gone"] {
            fs::create_dir(root.path().join(format!("revu-pr-{name}"))).unwrap();
        }
        let result = prune_with(root.path(), now, false, |path| {
            match path.file_name().unwrap().to_str().unwrap() {
                "revu-pr-active" => fs::write(path.join("file"), b"active").unwrap(),
                "revu-pr-denied" => return Err(io::ErrorKind::PermissionDenied.into()),
                "revu-pr-gone" => fs::remove_dir(path).unwrap(),
                _ => (),
            }
            fs::remove_dir(path)
        })
        .unwrap();
        assert_eq!(result.removed, [root.path().join("revu-pr-empty")]);
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.failed[0].1, io::ErrorKind::PermissionDenied);
        assert_eq!(
            result.skipped,
            [
                (root.path().join("revu-pr-active"), "became active"),
                (root.path().join("revu-pr-gone"), "already gone"),
            ]
        );
        assert!(root.path().join("revu-pr-denied").is_dir());
        assert!(root.path().join("revu-pr-active/file").is_file());
    }
}
