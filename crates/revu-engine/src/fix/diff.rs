use std::{io::Read, path::Path};

use crate::{
    input::git::{Git, git_options, is_git_object_id, matches_git_blob_id},
    tools::{
        edit::MAX_FIX_FILE_BYTES,
        path::open_absolute_nofollow,
        policy::{ToolPolicy, Worktree, WriteScope},
    },
};

use super::plan::{FixPlan, Limits, safe_path};

const STATUS_LIMIT: usize = 1_048_576;

#[derive(Debug, PartialEq, Eq)]
pub struct FixFile {
    pub path: String,
    pub text: String,
    pub mode: &'static str,
}

#[derive(Debug)]
pub struct FixDiff {
    pub files: Vec<FixFile>,
    pub diff_bytes: usize,
    pub parent_tree_sha: String,
}

pub(crate) fn file_text(root: &Path, path: &str) -> Result<(&'static str, String), &'static str> {
    let target = root.join(path);
    let meta = target
        .symlink_metadata()
        .map_err(|_| "non-regular worktree file")?;
    if !meta.is_file() || target.canonicalize().ok().as_ref() != Some(&target) {
        return Err("non-regular worktree file");
    }
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt;
        let bits = meta.permissions().mode();
        if bits & 0o7000 != 0 {
            return Err("worktree mode changed");
        }
        if bits & 0o100 != 0 {
            "100755"
        } else {
            "100644"
        }
    };
    #[cfg(not(unix))]
    let mode = "100644";
    let mut bytes = Vec::new();
    open_absolute_nofollow(&target)
        .and_then(|file| {
            if !file.metadata()?.is_file() {
                return Err(std::io::ErrorKind::InvalidInput.into());
            }
            file.take(MAX_FIX_FILE_BYTES as u64 + 1)
                .read_to_end(&mut bytes)
        })
        .map_err(|_| "invalid worktree file")?;
    if bytes.len() > MAX_FIX_FILE_BYTES {
        return Err("worktree file exceeds limit");
    }
    let text = String::from_utf8(bytes).map_err(|_| "non-utf8 worktree file")?;
    if text.contains('\0') {
        return Err("nul worktree file");
    }
    Ok((mode, text))
}

fn tracked_entry(git: &Git, cwd: &Path, tree: &str, path: &str) -> Option<(&'static str, String)> {
    let literal = format!(":(literal){path}");
    let parent = git
        .bytes(
            cwd,
            &["ls-tree", "-z", tree, "--", &literal],
            git_options(1024),
        )
        .ok()??;
    let index = git
        .bytes(
            cwd,
            &["ls-files", "--stage", "-z", "--", &literal],
            git_options(1024),
        )
        .ok()??;
    let record = |bytes: Vec<u8>| -> Option<(String, String)> {
        let record = std::str::from_utf8(&bytes).ok()?.strip_suffix('\0')?;
        let (meta, actual) = record.split_once('\t')?;
        (actual == path && !record.contains('\0')).then(|| (meta.into(), actual.into()))
    };
    let (parent, _) = record(parent)?;
    let (index, _) = record(index)?;
    let mut fields = parent.split(' ');
    let mode = match fields.next()? {
        "100644" => "100644",
        "100755" => "100755",
        _ => return None,
    };
    if fields.next()? != "blob" {
        return None;
    }
    let oid = fields.next()?;
    (is_git_object_id(oid) && fields.next().is_none() && index == format!("{mode} {oid} 0"))
        .then(|| (mode, oid.to_owned()))
}

fn unfiltered(git: &Git, cwd: &Path, path: &str) -> bool {
    // Publication sends raw bytes. A Git clean filter or encoding conversion
    // would otherwise let inspection validate different bytes than we publish.
    let attributes = ["filter", "text", "eol", "working-tree-encoding", "ident"];
    let mut args = vec!["check-attr", "-z", "--stdin"];
    args.extend(attributes);
    let path_record = format!("{path}\0");
    let mut options = git_options(8_192);
    options.stdin = Some(path_record.as_bytes());
    let Ok(Some(bytes)) = git.bytes(cwd, &args, options) else {
        return false;
    };
    let Ok(records) = std::str::from_utf8(&bytes) else {
        return false;
    };
    let mut fields = records.split_terminator('\0');
    attributes.into_iter().all(|attr| {
        fields.next() == Some(path)
            && fields.next() == Some(attr)
            && matches!(fields.next(), Some("unspecified" | "unset"))
    }) && fields.next().is_none()
}

fn valid_allowlist(paths: &[String]) -> bool {
    !paths.is_empty()
        && paths.iter().all(|path| safe_path(path))
        && paths.windows(2).all(|pair| pair[0] < pair[1])
}

pub(crate) fn prepare_write_scope(
    git: &Git,
    worktree: &Worktree,
    plan: &FixPlan,
    policy: &ToolPolicy,
) -> Result<WriteScope, &'static str> {
    let invalid = "invalid fixer write scope";
    if !valid_allowlist(&plan.allowlist) {
        return Err(invalid);
    }
    let root = worktree.root();
    let tree = git
        .resolve_tree(root, "HEAD", git_options(1024))
        .map_err(|_| invalid)?;
    for path in &plan.allowlist {
        if !unfiltered(git, root, path) {
            return Err(invalid);
        }
        let (mode, text) = file_text(root, path).map_err(|_| invalid)?;
        let lines = text.lines().count() as u64;
        if !tracked_entry(git, root, &tree, path).is_some_and(|(tracked_mode, oid)| {
            mode == tracked_mode && matches_git_blob_id(text.as_bytes(), &oid)
        }) || plan
            .targets
            .iter()
            .filter(|target| target.file == *path)
            .any(|target| target.end_line.unwrap_or(target.line) > lines)
        {
            return Err(invalid);
        }
    }
    worktree
        .mint_write_scope(&plan.allowlist, policy)
        .map_err(|_| invalid)
}

pub(crate) fn allows_lines(plan: &FixPlan, path: &str, start: u64, end: u64) -> bool {
    if start == 0 || end < start {
        return false;
    }
    // Walk target intervals, never iterate across attacker-supplied line counts.
    let mut next = start;
    for target in plan.targets.iter().filter(|target| target.file == path) {
        if target.line > next {
            break;
        }
        let last = target.end_line.unwrap_or(target.line);
        if last >= end {
            return true;
        }
        next = next.max(last + 1);
    }
    false
}

pub fn inspect_fix_diff(
    git: &Git,
    cwd: &Path,
    head: &str,
    plan: &FixPlan,
    limits: Limits,
) -> Result<FixDiff, &'static str> {
    let actual = git
        .resolve_commit(cwd, "HEAD", git_options(1024))
        .map_err(|_| "invalid HEAD")?;
    if actual != head {
        return Err("worktree HEAD changed");
    }
    let tree = git
        .resolve_tree(cwd, "HEAD", git_options(1024))
        .map_err(|_| "invalid HEAD tree")?;
    if !limits.valid() {
        return Err("invalid limits");
    }
    if !valid_allowlist(&plan.allowlist) {
        return Err("invalid allowlist");
    }
    let status = git
        .bytes(
            cwd,
            &[
                "-c",
                "core.filemode=true",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
            ],
            git_options(STATUS_LIMIT),
        )
        .map_err(|_| "status output unavailable")?;
    let status = status.ok_or("status output too large")?;
    let mut changed = Vec::new();
    if !status.is_empty() {
        let status = std::str::from_utf8(&status)
            .ok()
            .and_then(|s| s.strip_suffix('\0'))
            .ok_or("invalid worktree status")?;
        for record in status.split('\0') {
            let path = record
                .strip_prefix(" M ")
                .filter(|p| safe_path(p))
                .ok_or("invalid worktree status")?;
            changed.push(path);
        }
        changed.sort_unstable();
        if changed.windows(2).any(|p| p[0] == p[1]) {
            return Err("invalid worktree status");
        }
    }
    if changed.len() > limits.max_files {
        return Err("too many files");
    }
    if changed.iter().any(|p| {
        plan.allowlist
            .binary_search_by(|allowed| allowed.as_str().cmp(p))
            .is_err()
    }) {
        return Err("path outside allowlist");
    }
    let mut files = Vec::new();
    for path in &changed {
        if !unfiltered(git, cwd, path) {
            return Err("worktree file filters unsupported");
        }
        let (tracked, oid) = tracked_entry(git, cwd, &tree, path).ok_or("invalid tracked file")?;
        let (mode, text) = file_text(cwd, path)?;
        if mode != tracked {
            return Err("worktree mode changed");
        }
        if matches_git_blob_id(text.as_bytes(), &oid) {
            return Err("invalid worktree diff");
        }
        let literal = format!(":(literal){path}");
        let patch = git
            .bytes(
                cwd,
                &[
                    "-c",
                    "core.autocrlf=false",
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--text",
                    "--unified=0",
                    "--no-color",
                    "--",
                    &literal,
                ],
                git_options(limits.max_diff_bytes),
            )
            .map_err(|_| "diff inspection failed")?
            .ok_or("diff exceeds limit")?;
        let patch = std::str::from_utf8(&patch).map_err(|_| "invalid worktree diff")?;
        let mut chunks = 0;
        for hunk in patch.lines().filter(|line| line.starts_with("@@ -")) {
            chunks += 1;
            let old = hunk[4..].split_once(' ').ok_or("invalid worktree diff")?.0;
            let (start, count) = old.split_once(',').unwrap_or((old, "1"));
            let start: u64 = start.parse().map_err(|_| "invalid worktree diff")?;
            let count: u64 = count.parse().map_err(|_| "invalid worktree diff")?;
            let end = start
                .checked_add(count.saturating_sub(1))
                .ok_or("invalid worktree diff")?;
            if start == 0 || !allows_lines(plan, path, start, end) {
                return Err("line outside fix scope");
            }
        }
        if chunks == 0 {
            return Err("invalid worktree diff");
        }
        files.push(FixFile {
            path: (*path).into(),
            text,
            mode,
        });
    }
    let diff_bytes = if changed.is_empty() {
        0
    } else {
        let literals: Vec<_> = changed.iter().map(|p| format!(":(literal){p}")).collect();
        let mut args = vec![
            "-c",
            "core.autocrlf=false",
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--binary",
            "--",
        ];
        args.extend(literals.iter().map(String::as_str));
        git.bytes(cwd, &args, git_options(limits.max_diff_bytes))
            .map_err(|_| "diff inspection failed")?
            .ok_or("diff exceeds limit")?
            .len()
    };
    if diff_bytes == 0 {
        files.clear();
    }
    Ok(FixDiff {
        files,
        diff_bytes,
        parent_tree_sha: tree,
    })
}
