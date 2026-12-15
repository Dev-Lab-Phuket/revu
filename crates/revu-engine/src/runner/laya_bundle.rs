//! Local bundle verification: setup hashes every byte as it is copied; installed
//! verification checks manifest identity and sizes before opening a native session.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const DEFAULT_MODEL_DIR: &str = "~/.cache/revu/laya-onnx/typed-decisions";
pub const ARTIFACTS: [&str; 5] = [
    "laya.onnx",
    "laya.onnx.data",
    "laya_config.json",
    "tokenizer/tokenizer.json",
    "tokenizer/tokenizer_config.json",
];
const MANIFEST: &str = "revu-model.json";
const SOURCE_MANIFEST: &str = "manifest.json";
const METADATA_LIMIT: u64 = 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Provenance {
    pub exporter_commit: String,
    pub revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_dir: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FileEntry {
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Manifest {
    pub version: u32,
    pub model_id: String,
    pub source: Provenance,
    pub max_len: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_max_len: Option<usize>,
    pub files: BTreeMap<String, FileEntry>,
}

#[derive(Clone, Debug)]
pub struct VerifiedBundle {
    dir: PathBuf,
    manifest: Manifest,
}

impl VerifiedBundle {
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn manifest(&self) -> &Manifest {
        &self.manifest
    }
}

#[derive(Clone, Debug)]
pub enum BundleStatus {
    Unconfigured,
    Missing,
    Invalid,
    Valid(VerifiedBundle),
}

impl BundleStatus {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Unconfigured => "unconfigured",
            Self::Missing => "missing",
            Self::Invalid => "invalid",
            Self::Valid(_) => "valid",
        }
    }
}

pub fn inspect_bundle(dir: Option<&Path>, is_default: bool) -> BundleStatus {
    let Some(dir) = dir else {
        return BundleStatus::Unconfigured;
    };
    match fs::symlink_metadata(dir) {
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return if is_default {
                BundleStatus::Unconfigured
            } else {
                BundleStatus::Missing
            };
        }
        Err(_) => return BundleStatus::Invalid,
        Ok(_) => {}
    }
    match verify_bundle(dir) {
        Ok(bundle) => BundleStatus::Valid(bundle),
        Err(_) => BundleStatus::Invalid,
    }
}

pub fn derive_model_id<'a>(hashes: impl IntoIterator<Item = &'a str>) -> String {
    let joined = hashes.into_iter().collect::<Vec<_>>().join("\n");
    format!(
        "laya-onnx:typed-decisions@{:.12}",
        format!("{:x}", Sha256::digest(joined))
    )
}

pub fn verify_bundle(dir: &Path) -> io::Result<VerifiedBundle> {
    let root = fs::canonicalize(dir)?;
    let raw = read_json(&root, MANIFEST)?;
    validate_optional_length(&raw)?;
    if raw
        .pointer("/source/source_dir")
        .is_some_and(serde_json::Value::is_null)
    {
        return Err(invalid("invalid Laya provenance"));
    }
    let manifest: Manifest = serde_json::from_value(raw).map_err(invalid)?;
    validate_entries(&manifest.files)?;
    if manifest.version != 1 || manifest.model_id != model_id(&manifest.files) {
        return Err(invalid("invalid Laya manifest version or model ID"));
    }
    validate_provenance(&manifest.source)?;
    for artifact in ARTIFACTS {
        let size = open_artifact(&root, artifact)?.metadata()?.len();
        if size != manifest.files[artifact].size {
            return Err(invalid(format!("Laya artifact size mismatch: {artifact}")));
        }
    }
    if read_model_lengths(&root)? != (manifest.max_len, manifest.head_max_len) {
        return Err(invalid("laya_config.json disagrees with revu-model.json"));
    }
    Ok(VerifiedBundle {
        dir: root,
        manifest,
    })
}

/// Owns setup's staging directory until publication or failure.
pub struct StagedBundle {
    staging: tempfile::TempDir,
    destination: PathBuf,
    bundle: VerifiedBundle,
}

impl StagedBundle {
    pub fn bundle(&self) -> &VerifiedBundle {
        &self.bundle
    }

    pub fn discard(self) -> io::Result<()> {
        self.staging.close()
    }

    pub fn publish(self) -> io::Result<VerifiedBundle> {
        if let Err(error) = require_absent(&self.destination)
            .and_then(|()| fs::rename(self.staging.path(), &self.destination))
        {
            self.discard()?;
            return Err(error);
        }
        // Disarm cleanup after the successful rename; the old name is no longer ours.
        let _ = self.staging.keep();
        Ok(VerifiedBundle {
            dir: self.destination,
            ..self.bundle
        })
    }
}

pub fn stage_bundle(source: &Path, destination: &Path) -> io::Result<StagedBundle> {
    let source = fs::canonicalize(source).map_err(|error| {
        io::Error::new(
            error.kind(),
            format!("local Laya source {}: {error}", source.display()),
        )
    })?;
    if !source.is_dir() {
        return Err(invalid("local Laya source must be a directory"));
    }
    let destination = std::path::absolute(destination)?;
    require_absent(&destination)?;
    let provenance = read_source_manifest(&source)?;
    let parent = destination
        .parent()
        .ok_or_else(|| invalid("Laya destination has no parent"))?;
    let mut directories = fs::DirBuilder::new();
    directories.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        directories.mode(0o700);
    }
    directories.create(parent)?;
    let staging = tempfile::Builder::new()
        .prefix(".revu-laya-")
        .tempdir_in(parent)?;
    let bundle = match copy_bundle(staging.path(), &source, provenance) {
        Ok(bundle) => bundle,
        Err(error) => {
            staging.close()?;
            return Err(error);
        }
    };
    Ok(StagedBundle {
        staging,
        destination,
        bundle,
    })
}

fn copy_bundle(
    staging: &Path,
    source: &Path,
    provenance: Provenance,
) -> io::Result<VerifiedBundle> {
    let mut files = BTreeMap::new();
    for artifact in ARTIFACTS {
        let path = staging.join(artifact);
        fs::create_dir_all(path.parent().expect("artifact has parent"))?;
        let input = open_artifact(source, artifact)?;
        let output = File::create_new(&path)?;
        files.insert(artifact.to_owned(), copy_and_digest(input, output)?);
    }
    let (max_len, head_max_len) = read_model_lengths(&fs::canonicalize(staging)?)?;
    let manifest = Manifest {
        version: 1,
        model_id: model_id(&files),
        source: provenance,
        max_len,
        head_max_len,
        files,
    };
    let mut file = File::create_new(staging.join(MANIFEST))?;
    serde_json::to_writer_pretty(&mut file, &manifest).map_err(io::Error::other)?;
    file.write_all(b"\n")?;
    verify_bundle(staging)
}

fn read_source_manifest(root: &Path) -> io::Result<Provenance> {
    let raw = read_json(root, SOURCE_MANIFEST).map_err(|error| {
        io::Error::new(error.kind(), format!("local Laya source requires manifest.json with exporter commit and model revision: {error}"))
    })?;
    let revision = |nested: &str, flat: &str| {
        raw.pointer(nested)
            .filter(|value| !value.is_null())
            .or_else(|| raw.get(flat))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_owned()
    };
    let source = Provenance {
        exporter_commit: revision("/exporter/revision", "exporter_commit"),
        revision: revision("/checkpoint/revision", "revision"),
        source_dir: Some(root.to_string_lossy().into_owned()),
    };
    validate_provenance(&source).map_err(|_| {
        invalid("local Laya source manifest requires usable exporter commit and model revision")
    })?;
    Ok(source)
}

fn read_model_lengths(root: &Path) -> io::Result<(usize, Option<usize>)> {
    #[derive(Deserialize)]
    struct Lengths {
        max_len: usize,
        head_max_len: Option<usize>,
    }
    let raw = read_json(root, "laya_config.json")?;
    validate_optional_length(&raw)?;
    let lengths: Lengths = serde_json::from_value(raw).map_err(invalid)?;
    if lengths.max_len < 1024 || lengths.head_max_len == Some(0) {
        return Err(invalid("invalid laya_config.json lengths"));
    }
    Ok((lengths.max_len, lengths.head_max_len))
}

fn validate_optional_length(raw: &serde_json::Value) -> io::Result<()> {
    if raw
        .get("head_max_len")
        .is_some_and(serde_json::Value::is_null)
    {
        return Err(invalid("invalid Laya head_max_len"));
    }
    Ok(())
}

fn model_id(files: &BTreeMap<String, FileEntry>) -> String {
    derive_model_id(ARTIFACTS.iter().map(|name| files[*name].sha256.as_str()))
}

fn hex(text: &str) -> bool {
    text.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f'))
}

fn validate_provenance(source: &Provenance) -> io::Result<()> {
    if [&source.exporter_commit, &source.revision]
        .into_iter()
        .all(|v| (7..=64).contains(&v.len()) && hex(v))
        && !source.source_dir.as_deref().is_some_and(str::is_empty)
    {
        return Ok(());
    }
    Err(invalid("invalid Laya provenance"))
}

fn validate_entries(files: &BTreeMap<String, FileEntry>) -> io::Result<()> {
    if files.len() != ARTIFACTS.len()
        || ARTIFACTS.iter().any(|name| {
            !files.get(*name).is_some_and(|entry| {
                (1..=(1_u64 << 53) - 1).contains(&entry.size)
                    && entry.sha256.len() == 64
                    && hex(&entry.sha256)
            })
        })
    {
        return Err(invalid("invalid Laya manifest artifact digest entries"));
    }
    Ok(())
}

fn read_json(root: &Path, name: &str) -> io::Result<serde_json::Value> {
    let mut data = Vec::new();
    open_artifact(root, name)?
        .take(METADATA_LIMIT + 1)
        .read_to_end(&mut data)?;
    if data.len() as u64 > METADATA_LIMIT {
        return Err(invalid(format!("Laya metadata too large: {name}")));
    }
    serde_json::from_slice(&data).map_err(|error| invalid(format!("invalid {name}: {error}")))
}

fn artifact_path(root: &Path, name: &str) -> io::Result<PathBuf> {
    let mut path = root.to_path_buf();
    let mut parts = name.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        let kind = fs::symlink_metadata(&path)?.file_type();
        if (parts.peek().is_some() && !kind.is_dir()) || (parts.peek().is_none() && !kind.is_file())
        {
            return Err(invalid(format!(
                "unsafe or non-regular Laya artifact: {name}"
            )));
        }
    }
    let resolved = fs::canonicalize(&path)?;
    if resolved != path || !resolved.starts_with(root) {
        return Err(invalid(format!("unsafe Laya artifact: {name}")));
    }
    Ok(resolved)
}

fn open_artifact(root: &Path, name: &str) -> io::Result<File> {
    let path = artifact_path(root, name)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    if !file.metadata()?.is_file() {
        return Err(invalid(format!(
            "Laya artifact is not a regular file: {name}"
        )));
    }
    Ok(file)
}

fn copy_and_digest(mut source: impl Read, mut target: impl Write) -> io::Result<FileEntry> {
    let mut hash = Sha256::new();
    let mut size = 0;
    let mut buffer = [0; 64 * 1024];
    loop {
        let n = source.read(&mut buffer)?;
        if n == 0 {
            break;
        }
        target.write_all(&buffer[..n])?;
        hash.update(&buffer[..n]);
        size += n as u64;
    }
    Ok(FileEntry {
        size,
        sha256: format!("{:x}", hash.finalize()),
    })
}

fn require_absent(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!("Laya destination already exists: {}", path.display()),
        )),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn invalid(error: impl std::fmt::Display) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decisions_bundle_copy_hashes_all_bytes_past_the_first_chunk() {
        let source = vec![b'a'; 64 * 1024 + 1];
        let mut target = Vec::new();
        let entry = copy_and_digest(&source[..], &mut target).unwrap();
        assert_eq!(target, source);
        assert_eq!(entry.size, source.len() as u64);
        assert_eq!(entry.sha256, format!("{:x}", Sha256::digest(source)));
    }
}
