//! Owner-local credential storage shared with the TypeScript runner.
use std::{
    ffi::{OsStr, OsString},
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const MAX_BYTES: usize = 16_384;
pub const DEFAULT_AUTH_FILE: &str = ".config/revu/auth-owner/openai-codex.json";

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum CodexExecutionContext {
    OwnerLocal,
    Hosted,
    MultiUser,
    OnBehalf,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CredentialError {
    #[error(
        "Codex authentication requires host-owned owner-local execution; hosted, multi-user and on-behalf use is refused"
    )]
    Context,
    #[error("Codex auth_file must be an absolute host-trusted path or ~/ path")]
    Path,
    #[error(
        "Codex auth_file uses an unsafe or reserved path; explicitly configure a private host-owned store such as ~/.config/revu/auth-owner/openai-codex.json outside repositories and Codex/Pi locations; the unlocked G1 auth/ namespace is refused and never migrated"
    )]
    Reserved,
    #[error(
        "Codex auth storage unavailable or unsafe; verify ownership, a private directory (0700; chmod 700) and single-link regular file (0600; chmod 600); no symlinks or repository paths"
    )]
    Storage,
    #[error("Invalid Codex credentials; run revu auth login openai-codex")]
    Corrupt,
    #[error("Codex credential file exceeds 16 KiB; run revu auth login openai-codex")]
    Oversized,
    #[error("Codex auth storage changed during inspection; retry status")]
    Changed,
    #[error(
        "Cannot persist Codex credentials durably; check private storage and re-login if needed"
    )]
    Persist,
    #[error("Cannot clean private Codex credential temporary file durably; retry auth operation")]
    Cleanup,
    #[error("Cannot persist Codex logout durably; check private storage and retry logout")]
    Logout,
}

// No Debug: none of the record or generation is safe for display.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexCredentials {
    pub access: String,
    pub refresh: String,
    #[serde(serialize_with = "serialize_expiry")]
    pub expires: f64,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "optional_account"
    )]
    pub account_id: Option<String>,
}

fn serialize_expiry<S: serde::Serializer>(expires: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    if *expires >= 0.0 && *expires < 1e16 && expires.fract() == 0.0 {
        serializer.serialize_u64(*expires as u64)
    } else {
        serializer.serialize_f64(*expires)
    }
}

fn optional_account<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

impl CodexCredentials {
    pub(crate) fn validated_bytes(&self) -> Result<Vec<u8>, CredentialError> {
        if self
            .access
            .trim_matches(revu_core::control::js_whitespace)
            .is_empty()
            || self
                .refresh
                .trim_matches(revu_core::control::js_whitespace)
                .is_empty()
            || !self.expires.is_finite()
            || self.expires < 0.0
            || self.account_id.as_ref().is_some_and(|id| {
                id.trim_matches(revu_core::control::js_whitespace)
                    .is_empty()
                    || id.encode_utf16().count() > 256
                    || id.bytes().any(|b| b < 32 || b == 127)
            })
        {
            return Err(CredentialError::Corrupt);
        }
        let body = serde_json::to_vec(self).map_err(|_| CredentialError::Corrupt)?;
        if body.len() > MAX_BYTES {
            return Err(CredentialError::Oversized);
        }
        Ok(body)
    }
}

#[derive(Clone)]
pub struct CodexCredentialSnapshot {
    pub credentials: CodexCredentials,
    generation: [u8; 32],
}

impl CodexCredentialSnapshot {
    pub fn same_generation(&self, other: &Self) -> bool {
        self.generation == other.generation
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum PersistenceStep {
    Write,
    FileSync,
    Rename,
    DirectorySync,
    Unlink,
}

#[derive(Clone)]
pub struct CodexCredentialStore {
    path: PathBuf,
    uid: u32,
    #[cfg(feature = "test-support")]
    fault: Option<fn(PersistenceStep) -> bool>,
}

impl CodexCredentialStore {
    pub fn new(
        auth_file: &Path,
        home: &Path,
        repositories: &[PathBuf],
        context: CodexExecutionContext,
    ) -> Result<Self, CredentialError> {
        if context != CodexExecutionContext::OwnerLocal {
            return Err(CredentialError::Context);
        }
        if !home.is_absolute() || repositories.iter().any(|root| !root.is_absolute()) {
            return Err(CredentialError::Path);
        }
        let expanded;
        let path = if let Ok(relative) = auth_file.strip_prefix("~") {
            if relative.as_os_str().is_empty() {
                return Err(CredentialError::Path);
            }
            expanded = home.join(relative);
            &expanded
        } else {
            auth_file
        };
        if !path.is_absolute() {
            return Err(CredentialError::Path);
        }
        let path = normalize(path);
        if path.file_name().is_none() {
            return Err(CredentialError::Reserved);
        }
        let folded = fold(&path);
        let home = fold(&normalize(home));
        if [
            ".codex",
            ".pi",
            ".config/codex",
            ".config/pi",
            ".config/revu/auth",
        ]
        .iter()
        .any(|p| folded.starts_with(home.join(p)))
            || folded.iter().any(|part| {
                let s = part.to_string_lossy();
                matches!(&*s, ".codex" | ".pi")
                    || s.starts_with(".codex-tmp-")
                    || [".lock", ".lock-journal", ".lock-wal", ".lock-shm"]
                        .iter()
                        .any(|suffix| s.ends_with(suffix))
            })
            || repositories
                .iter()
                .any(|root| folded.starts_with(fold(&normalize(root))))
        {
            return Err(CredentialError::Reserved);
        }
        Ok(Self {
            path,
            uid: rustix::process::getuid().as_raw(),
            #[cfg(feature = "test-support")]
            fault: None,
        })
    }

    #[cfg(feature = "test-support")]
    pub fn with_fault(mut self, fault: fn(PersistenceStep) -> bool) -> Self {
        self.fault = Some(fault);
        self
    }

    fn fault(&self, _step: PersistenceStep) -> io::Result<()> {
        #[cfg(feature = "test-support")]
        if self.fault.is_some_and(|f| f(_step)) {
            return Err(io::Error::other("fixture fault"));
        }
        Ok(())
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub(crate) fn directory(&self) -> &Path {
        self.path.parent().expect("validated credential path")
    }
    pub(crate) fn lock_path(&self) -> PathBuf {
        suffix(&self.path, ".lock")
    }

    /// Check metadata only; corrupt contents can still be explicitly replaced or removed.
    pub fn identity(&self) -> Result<Option<(u64, u64)>, CredentialError> {
        if !self.prepare(false)? {
            return Ok(None);
        }
        let credentials = self.private_file(&self.path)?;
        Ok(self
            .private_file(&self.lock_path())?
            .or(credentials)
            .as_ref()
            .map(inode))
    }

    pub fn prepare(&self, create: bool) -> Result<bool, CredentialError> {
        let directory = self.directory();
        let ancestors: Vec<_> = directory.ancestors().collect();
        for path in ancestors.iter().rev().copied() {
            let meta = match metadata(path)? {
                Some(meta) => meta,
                None if !create => return Ok(false),
                None => {
                    match fs::DirBuilder::new().mode(0o700).create(path) {
                        Ok(()) => (),
                        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => (),
                        Err(_) => return Err(CredentialError::Storage),
                    }
                    metadata(path)?.ok_or(CredentialError::Storage)?
                }
            };
            if !meta.is_dir()
                || ![0, self.uid].contains(&meta.uid())
                || meta.mode() & 0o022 != 0
                || (path == directory && (meta.uid() != self.uid || meta.mode() & 0o7777 != 0o700))
            {
                return Err(CredentialError::Storage);
            }
            if metadata(&path.join(".git"))?.is_some() {
                return Err(CredentialError::Reserved);
            }
        }
        if create {
            for parent in ancestors.iter().skip(1) {
                sync_directory(parent).map_err(|_| CredentialError::Storage)?;
            }
        }
        Ok(true)
    }

    pub(crate) fn private_file(&self, path: &Path) -> Result<Option<Metadata>, CredentialError> {
        if path.parent() != Some(self.directory()) {
            return Err(CredentialError::Storage);
        }
        let meta = metadata(path)?;
        if let Some(meta) = &meta {
            self.validate_metadata(meta, false)?;
        }
        Ok(meta)
    }

    fn validate_metadata(
        &self,
        meta: &Metadata,
        allow_unlinked: bool,
    ) -> Result<(), CredentialError> {
        if meta.is_file()
            && meta.uid() == self.uid
            && meta.mode() & 0o7777 == 0o600
            && (meta.nlink() == 1 || (allow_unlinked && meta.nlink() == 0))
        {
            Ok(())
        } else {
            Err(CredentialError::Storage)
        }
    }

    pub fn snapshot(&self) -> Result<Option<CodexCredentialSnapshot>, CredentialError> {
        for _ in 0..3 {
            match self.read_once() {
                Err(CredentialError::Changed) => continue,
                result => return result,
            }
        }
        Err(CredentialError::Changed)
    }

    fn read_once(&self) -> Result<Option<CodexCredentialSnapshot>, CredentialError> {
        if !self.prepare(false)? || self.private_file(&self.path)?.is_none() {
            return Ok(None);
        }
        let file = match open_read(&self.path) {
            Ok(file) => file,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(_) => return Err(CredentialError::Storage),
        };
        let meta = file.metadata().map_err(|_| CredentialError::Storage)?;
        self.validate_metadata(&meta, true)?;
        if meta.nlink() == 0 {
            return Err(CredentialError::Changed);
        }
        if meta.len() > MAX_BYTES as u64 {
            return Err(CredentialError::Oversized);
        }
        let mut bytes = Vec::new();
        (&file)
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| CredentialError::Storage)?;
        if bytes.len() > MAX_BYTES {
            return Err(CredentialError::Oversized);
        }
        let credentials: CodexCredentials =
            serde_json::from_slice(&bytes).map_err(|_| CredentialError::Corrupt)?;
        credentials.validated_bytes()?;
        let mut hash = Sha256::new();
        for value in [
            meta.dev(),
            meta.ino(),
            meta.ctime() as u64,
            meta.ctime_nsec() as u64,
            meta.mtime() as u64,
            meta.mtime_nsec() as u64,
        ] {
            hash.update(value.to_le_bytes());
        }
        hash.update(&bytes);
        Ok(Some(CodexCredentialSnapshot {
            credentials,
            generation: hash.finalize().into(),
        }))
    }

    fn temporary_prefix(&self) -> Result<String, CredentialError> {
        let meta = self
            .private_file(&self.lock_path())?
            .ok_or(CredentialError::Storage)?;
        let identity = format!("{}:{}", meta.dev(), meta.ino());
        Ok(format!(".codex-tmp-{:x}-", Sha256::digest(identity)))
    }

    pub(crate) fn recover_locked(&self) -> Result<(), CredentialError> {
        let prefix = self.temporary_prefix()?;
        let mut artifacts = Vec::new();
        for entry in fs::read_dir(self.directory()).map_err(|_| CredentialError::Cleanup)? {
            let entry = entry.map_err(|_| CredentialError::Cleanup)?;
            if entry
                .file_name()
                .to_str()
                .and_then(|s| s.strip_prefix(&prefix))
                .is_some_and(is_uuid)
            {
                self.private_file(&entry.path())?;
                artifacts.push(entry.path());
            }
        }
        for artifact in artifacts {
            fs::remove_file(artifact).map_err(|_| CredentialError::Cleanup)?;
        }
        sync_directory(self.directory()).map_err(|_| CredentialError::Cleanup)
    }

    pub(crate) fn write_locked(
        &self,
        credentials: &CodexCredentials,
    ) -> Result<(), CredentialError> {
        let body = credentials.validated_bytes()?;
        self.prepare(false)?;
        self.private_file(&self.path)?;
        let temp = self
            .directory()
            .join(format!("{}{}", self.temporary_prefix()?, random_uuid()?));
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&temp)
            .map_err(|_| CredentialError::Persist)?;
        let mut renamed = false;
        let result = (|| {
            self.validate_metadata(&file.metadata()?, false)
                .map_err(io::Error::other)?;
            self.fault(PersistenceStep::Write)?;
            file.write_all(&body)?;
            self.fault(PersistenceStep::FileSync)?;
            file.sync_all()?;
            drop(file);
            self.fault(PersistenceStep::Rename)?;
            fs::rename(&temp, &self.path)?;
            renamed = true;
            self.fault(PersistenceStep::DirectorySync)?;
            sync_directory(self.directory())
        })();
        if !renamed {
            fs::remove_file(temp)
                .and_then(|()| sync_directory(self.directory()))
                .map_err(|_| CredentialError::Cleanup)?;
        }
        result.map_err(|_| CredentialError::Persist)
    }

    pub(crate) fn logout_locked(&self) -> Result<(), CredentialError> {
        self.prepare(false)?;
        if self.private_file(&self.path)?.is_some() {
            self.fault(PersistenceStep::Unlink)
                .and_then(|()| fs::remove_file(&self.path))
                .map_err(|_| CredentialError::Logout)?;
        }
        self.fault(PersistenceStep::DirectorySync)
            .and_then(|()| sync_directory(self.directory()))
            .map_err(|_| CredentialError::Logout)
    }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
            _ => (),
        }
    }
    out
}
fn fold(path: &Path) -> PathBuf {
    PathBuf::from(path.to_string_lossy().to_lowercase())
}
fn metadata(path: &Path) -> Result<Option<Metadata>, CredentialError> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(CredentialError::Storage),
    }
}
pub(crate) fn inode(meta: &Metadata) -> (u64, u64) {
    (meta.dev(), meta.ino())
}
pub(crate) fn suffix(path: &Path, suffix: impl AsRef<OsStr>) -> PathBuf {
    let mut out = OsString::from(path);
    out.push(suffix);
    out.into()
}
pub(crate) fn open_read(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
}
pub(crate) fn sync_directory(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(path)?
        .sync_all()
}
fn random_uuid() -> Result<String, CredentialError> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| CredentialError::Persist)?;
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let mut out = String::with_capacity(36);
    for (i, b) in b.into_iter().enumerate() {
        if [4, 6, 8, 10].contains(&i) {
            out.push('-');
        }
        use std::fmt::Write as _;
        let _ = write!(out, "{b:02x}");
    }
    Ok(out)
}
fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.as_bytes()[14] == b'4'
        && matches!(s.as_bytes()[19], b'8' | b'9' | b'a' | b'b')
        && s.bytes().enumerate().all(|(i, b)| {
            if [8, 13, 18, 23].contains(&i) {
                b == b'-'
            } else {
                b.is_ascii_digit() || (b'a'..=b'f').contains(&b)
            }
        })
}
