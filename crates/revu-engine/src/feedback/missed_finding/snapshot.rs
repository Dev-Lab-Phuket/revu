use std::time::Duration;

use crate::input::git::{Git, GitOptions, is_git_object_id, tree_fields};
use crate::memory::learnings::clip_utf16;
use crate::runner::http::redact_secrets;

use super::*;

const MAX_BLOB: usize = 1024 * 1024;
const MAX_EXCERPT: usize = 12000;

pub(super) fn sha(oid: &str) -> bool {
    oid.len() == 40 && is_git_object_id(oid)
}

pub(super) fn read(
    repo: &str,
    commit: &str,
    location: MissLocation<'_>,
) -> Result<Value, LearningError> {
    let env = [(
        "PATH".into(),
        std::env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into()),
    )]
    .into();
    let git = Git::new(&env);
    let read = |args: &[&str], limit| {
        let mut command = vec![
            "--no-pager",
            "--no-replace-objects",
            "--no-lazy-fetch",
            "--no-optional-locks",
        ];
        command.extend_from_slice(args);
        git.bytes(
            Path::new(repo),
            &command,
            GitOptions {
                stdout_limit: Some(limit),
                timeout: Some(Duration::from_secs(5)),
                ..GitOptions::default()
            },
        )
        .map_err(|_| invalid("snapshot unavailable"))?
        .ok_or_else(|| invalid("snapshot exceeds bounded read"))
    };
    let literal = format!(":(literal){}", location.file);
    let entry = read(&["ls-tree", "-z", commit, "--", &literal], 4096)?;
    let oid = std::str::from_utf8(&entry)
        .ok()
        .and_then(|entry| tree_fields(entry.strip_suffix('\0')?))
        .filter(|(mode, kind, oid, path)| {
            matches!(*mode, "100644" | "100755")
                && *kind == "blob"
                && sha(oid)
                && *path == location.file
        })
        .map(|(_, _, oid, _)| oid)
        .ok_or_else(|| invalid("snapshot path is not a regular blob"))?;
    let size = read(&["cat-file", "-s", oid], 100)?;
    if std::str::from_utf8(&size)
        .ok()
        .and_then(|size| size.trim().parse::<usize>().ok())
        .filter(|size| *size <= MAX_BLOB)
        .is_none()
    {
        return Err(invalid("snapshot exceeds bounded read"));
    }
    let blob = read(&["cat-file", "blob", oid], MAX_BLOB)?;
    let source = std::str::from_utf8(&blob).map_err(|_| invalid("binary snapshot refused"))?;
    if source.contains('\0') {
        return Err(invalid("binary snapshot refused"));
    }
    let source = source.strip_prefix('\u{feff}').unwrap_or(source);
    let lines: Vec<_> = source.split_terminator('\n').collect();
    let first = usize::try_from(location.line - 1).map_err(invalid)?;
    let end = usize::try_from(location.end()).map_err(invalid)?;
    if end > lines.len() {
        return Err(invalid("snapshot line range invalid"));
    }
    let before = first.saturating_sub(3);
    let after = (end + 3).min(lines.len());
    let mut excerpt = redact_secrets(&lines[before..after].join("\n"));
    if excerpt.encode_utf16().count() > MAX_EXCERPT {
        let label = format!("[Reported lines {}-{end}]\n", location.line);
        let target = redact_secrets(&lines[first..end].join("\n"));
        let budget = MAX_EXCERPT - label.len();
        let target_len = target.encode_utf16().count();
        if target_len > budget {
            let marker = "\n[Reported range truncated]";
            excerpt = format!(
                "{label}{}{marker}",
                clip_utf16(&target, budget - marker.len())
            );
        } else {
            let context = redact_secrets(&format!(
                "\n[Surrounding context]\n{}\n{}",
                lines[before..first].join("\n"),
                lines[end..after].join("\n")
            ));
            excerpt = format!(
                "{label}{target}{}",
                clip_utf16(&context, budget - target_len)
            );
        }
    }
    Ok(json!({"blob_oid": oid, "excerpt": excerpt}))
}
