//! Opt-in application prompt capture. Redaction is not exhaustive; files remain sensitive.

use std::fs::{self, DirBuilder, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use revu_core::provenance::MAX_REVIEWER_ATTEMPTS;
use serde::Serialize;
use sha2::{Digest, Sha256};

pub const DEBUG_PROMPT_MAX_BYTES: usize = 1024 * 1024;
pub const DEBUG_RUN_MAX_BYTES: usize = 8 * 1024 * 1024;
const DEBUG_MANIFEST_MAX_BYTES: usize = 2048;
pub const DEBUG_ARTIFACT_WARNING: &str =
    "Debug artifact capture unavailable; review continues unchanged.";

#[derive(Clone, Copy, Debug)]
pub struct ApplicationPrompt<'a> {
    pub task_id: &'a str,
    pub attempt: usize,
    pub prompt: &'a str,
}

pub struct DebugArtifactSink {
    path: PathBuf,
    run_id: String,
    safe_root: bool,
    initialized: bool,
    disabled: bool,
    used: usize,
}

impl DebugArtifactSink {
    /// Pure path construction. Call `capture` only on dispatch of an opted-in attempt.
    pub fn new(state_path: &Path, run_id: &str, review_root: Option<&Path>) -> Self {
        let path = state_path
            .parent()
            .unwrap_or_else(|| Path::new(""))
            .join("diagnostics")
            .join(run_id);
        // Never normalize away an ancestor before checking for symlinks. Reject ambiguous roots.
        let safe_root = state_path.is_absolute()
            && state_path.file_name().is_some()
            && !state_path
                .components()
                .any(|part| part == Component::ParentDir)
            && review_root.is_none_or(|root| {
                root.is_absolute()
                    && !root.components().any(|part| part == Component::ParentDir)
                    && !path.starts_with(root)
            });
        Self {
            path,
            run_id: run_id.into(),
            safe_root,
            initialized: false,
            disabled: false,
            used: 0,
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Fail open even when a caller-provided warning callback panics or returns an error.
    pub fn capture<R>(&mut self, attempt: ApplicationPrompt<'_>, warn: impl FnOnce(&str) -> R) {
        if !self.disabled && self.try_capture(attempt).is_err() {
            self.disabled = true;
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = warn(DEBUG_ARTIFACT_WARNING);
            }));
        }
    }

    fn try_capture(&mut self, input: ApplicationPrompt<'_>) -> io::Result<()> {
        let id = self.run_id.as_bytes();
        if !self.safe_root
            || id.len() > 128
            || !id.first().is_some_and(u8::is_ascii_alphanumeric)
            || !id
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(b))
            || !(1..=512).contains(&input.task_id.len())
            || !input
                .task_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
            || !(1..=MAX_REVIEWER_ATTEMPTS).contains(&input.attempt)
        {
            return Err(unsafe_path());
        }
        let key = format!("{}-{}", digest(input.task_id), input.attempt);
        let basename = format!("{key}.prompt.txt");
        let redacted = redact(input.prompt);
        let remaining = DEBUG_RUN_MAX_BYTES.saturating_sub(self.used + DEBUG_MANIFEST_MAX_BYTES);
        let mut end = redacted.len().min(DEBUG_PROMPT_MAX_BYTES).min(remaining);
        while !redacted.is_char_boundary(end) {
            end -= 1;
        }
        let text = &redacted[..end];
        let omitted = remaining == 0;
        let manifest = Manifest {
            schema: 1,
            run_id: &self.run_id,
            task_id: input.task_id,
            attempt: input.attempt,
            status: if omitted { "omitted" } else { "captured" },
            original_application_digest: digest(input.prompt),
            original_application_bytes: input.prompt.len(),
            redacted: input.prompt != redacted,
            truncated: !omitted && text != redacted,
            exact: !omitted && input.prompt == text,
            reason: omitted.then_some("run-byte-limit"),
            basename: (!omitted).then_some(basename.as_str()),
            artifact_digest: (!omitted).then(|| digest(text)),
            artifact_bytes: (!omitted).then_some(text.len()),
        };
        let json = serde_json::to_vec(&manifest).map_err(io::Error::other)?;
        if json.len() > DEBUG_MANIFEST_MAX_BYTES || self.used + json.len() > DEBUG_RUN_MAX_BYTES {
            return Err(unsafe_path());
        }
        if !self.initialized {
            let root = self.path.parent().ok_or_else(unsafe_path)?;
            directory(root, true)?;
            if fs::symlink_metadata(root)?.permissions().mode() & 0o777 != 0o700 {
                return Err(unsafe_path());
            }
            mkdir(&self.path)?;
            self.initialized = true;
        }
        self.used += json.len() + text.len();
        if let Some(basename) = manifest.basename {
            exclusive(&self.path.join(basename), text.as_bytes())?;
        }
        exclusive(&self.path.join(format!("{key}.json")), &json)
    }
}

#[derive(Serialize)]
struct Manifest<'a> {
    schema: u8,
    run_id: &'a str,
    task_id: &'a str,
    attempt: usize,
    status: &'static str,
    original_application_digest: String,
    original_application_bytes: usize,
    redacted: bool,
    truncated: bool,
    exact: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    basename: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_digest: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_bytes: Option<usize>,
}

fn digest(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

// Keep in sync with the transport redactor (also used by state retention).
fn redact(text: &str) -> String {
    static BEARER: LazyLock<Regex> = LazyLock::new(|| {
        let space = r"\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
        Regex::new(&format!(r"(?i-u:Bearer)[{space}]+[^{space}]+")).expect("valid bearer pattern")
    });
    static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?-u:\b)(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}",
            r"|github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}",
            r"|(?:sk|rk)_live_[A-Za-z0-9]{24,256}|sk-[A-Za-z0-9_-]{16,}",
            r"|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?-u:\b)",
        ))
        .expect("valid token pattern")
    });
    let text = BEARER.replace_all(text, "Bearer [REDACTED]");
    TOKEN.replace_all(&text, "[REDACTED]").into_owned()
}

fn unsafe_path() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "unsafe diagnostic capture")
}

fn directory(path: &Path, create: bool) -> io::Result<()> {
    let mut current = PathBuf::new();
    for part in path.components() {
        current.push(part);
        match fs::symlink_metadata(&current) {
            Ok(stat) if stat.is_dir() => (),
            Ok(_) => return Err(unsafe_path()),
            Err(err) if create && err.kind() == io::ErrorKind::NotFound => mkdir(&current)?,
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

fn mkdir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    DirBuilder::new().mode(0o700).create(path)
}

fn exclusive(path: &Path, bytes: &[u8]) -> io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    // The state root is owner-controlled. Concurrent same-owner ancestor swaps are out of scope.
    directory(path.parent().ok_or_else(unsafe_path)?, false)?;
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)?;
    if !file.metadata()?.is_file() {
        return Err(unsafe_path());
    }
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    file.write_all(bytes)
}
