use std::{
    fs::{self, File, Metadata, Permissions},
    io::{Read, Write},
    path::Path,
};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    policy::{ToolContext, ordinary_mode},
    read::open_regular,
};

pub const MAX_FIX_FILE_BYTES: usize = 1_048_576;
const TEXT_LIMIT: usize = 64 * 1024;

pub fn run(input: &Value, ctx: &ToolContext<'_>, cancel: &CancellationToken) -> Value {
    edit(
        input,
        ctx,
        cancel,
        |file, bytes| file.write_all(bytes),
        |a, b| fs::rename(a, b),
    )
}

// The host may inject local filesystem failures without granting the model extra authority.
pub fn edit(
    input: &Value,
    ctx: &ToolContext<'_>,
    cancel: &CancellationToken,
    write: impl FnOnce(&mut File, &[u8]) -> std::io::Result<()>,
    replace: impl FnOnce(&Path, &Path) -> std::io::Result<()>,
) -> Value {
    let result = (|| {
        if cancel.is_cancelled() {
            return Err("ABORTED");
        }
        let path = input["path"].as_str().ok_or("invalid input")?;
        let old = input["old_text"].as_str().ok_or("invalid input")?;
        let new = input["new_text"].as_str().ok_or("invalid input")?;
        let lower = path.to_ascii_lowercase();
        if matches!(lower.as_str(), ".revu.yaml" | ".coderabbit.yaml")
            || matches!(lower.split('/').next(), Some(".github" | "engine"))
        {
            return Err("PATH_DENIED");
        }
        let safe = ctx.resolve_edit(path).map_err(|_| "PATH_DENIED")?;
        let target = ctx.worktree().root().join(path);
        if safe.real_path != target || safe.path != path {
            return Err("PATH_DENIED");
        }
        let before = target.symlink_metadata().map_err(|_| "IO_FAILED")?;
        if !before.is_file() || !ordinary_mode(&before) {
            return Err("PATH_DENIED");
        }
        if old.is_empty() || old.contains('\0') || new.contains('\0') {
            return Err("CONTENT_INVALID");
        }
        if old.len() > TEXT_LIMIT
            || new.len() > TEXT_LIMIT
            || before.len() > MAX_FIX_FILE_BYTES as u64
        {
            return Err("FILE_TOO_LARGE");
        }
        let file = open_regular(&target).map_err(|_| "IO_FAILED")?;
        if !same_metadata(&before, &file.metadata().map_err(|_| "IO_FAILED")?) {
            return Err("STALE_CONTENT");
        }
        let bytes = read_bounded(file)?;
        if bytes.len() > MAX_FIX_FILE_BYTES {
            return Err("FILE_TOO_LARGE");
        }
        let source = std::str::from_utf8(&bytes).map_err(|_| "CONTENT_INVALID")?;
        if source.contains('\0') {
            return Err("CONTENT_INVALID");
        }
        let first = source.find(old).ok_or("STALE_CONTENT")?;
        // Search from the next character, not the end of the match, to detect overlap.
        let next = first
            + source[first..]
                .chars()
                .next()
                .ok_or("CONTENT_INVALID")?
                .len_utf8();
        if source[next..].contains(old) {
            return Err("STALE_CONTENT");
        }
        if bytes.len() - old.len() + new.len() > MAX_FIX_FILE_BYTES {
            return Err("FILE_TOO_LARGE");
        }
        if cancel.is_cancelled() {
            return Err("ABORTED");
        }
        if old == new {
            return Ok(false);
        }
        let updated = format!("{}{new}{}", &source[..first], &source[first + old.len()..]);
        let mut temp = tempfile::Builder::new()
            .prefix(".revu-edit-")
            .tempfile_in(target.parent().ok_or("IO_FAILED")?)
            .map_err(|_| "IO_FAILED")?;
        temp.as_file()
            .set_permissions(permissions(&before))
            .map_err(|_| "IO_FAILED")?;
        write(temp.as_file_mut(), updated.as_bytes()).map_err(|_| "IO_FAILED")?;
        let again = ctx.resolve_edit(path).map_err(|_| "STALE_CONTENT")?;
        if again.real_path != target {
            return Err("STALE_CONTENT");
        }
        let after = target.symlink_metadata().map_err(|_| "IO_FAILED")?;
        if !same_metadata(&before, &after) {
            return Err("STALE_CONTENT");
        }
        let recheck = open_regular(&target).map_err(|_| "IO_FAILED")?;
        if !same_metadata(&before, &recheck.metadata().map_err(|_| "IO_FAILED")?)
            || read_bounded(recheck)? != bytes
        {
            return Err("STALE_CONTENT");
        }
        if cancel.is_cancelled() {
            return Err("ABORTED");
        }
        replace(temp.path(), &target).map_err(|_| "IO_FAILED")?;
        Ok(true)
    })();
    match result {
        Ok(changed) => json!({"ok":true,"changed":changed}),
        Err(error) => json!({"ok":false,"error":if cancel.is_cancelled() {"ABORTED"} else {error}}),
    }
}

fn read_bounded(file: File) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    file.take(MAX_FIX_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "IO_FAILED")?;
    Ok(bytes)
}

fn same_metadata(before: &Metadata, after: &Metadata) -> bool {
    if !after.is_file()
        || before.len() != after.len()
        || before.permissions() != after.permissions()
        || before.modified().ok() != after.modified().ok()
    {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        before.dev() == after.dev()
            && before.ino() == after.ino()
            && before.ctime() == after.ctime()
            && before.ctime_nsec() == after.ctime_nsec()
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn permissions(metadata: &Metadata) -> Permissions {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Permissions::from_mode(metadata.permissions().mode() & 0o777)
    }
    #[cfg(not(unix))]
    {
        metadata.permissions()
    }
}
