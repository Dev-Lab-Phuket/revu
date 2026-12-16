//! Preview-bound publication of `.revu.yaml` and existing `.revu.yml` files.

use crate::memory::learnings::{
    LearningError, LearningStore, learning_record_hash, with_filesystem_lock,
};
use crate::rules::config::CONFIG_BYTES;
use revu_core::path::is_repo_relative_path;
use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

const NAMES: [&str; 4] = [
    ".revu.yaml",
    ".revu.yml",
    ".coderabbit.yaml",
    ".coderabbit.yml",
];
const INIT_BODY: &str = "$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n";

/// An absent or regular reviewed input. Keep one in the preview for each input
/// (including an absent input that would win lookup if it appeared).
#[derive(Debug, PartialEq, Eq)]
pub struct ConfigRevision {
    path: PathBuf,
    bytes: Option<Vec<u8>>,
}

impl ConfigRevision {
    pub fn read(path: PathBuf) -> io::Result<Self> {
        let bytes = read_regular(&path)?;
        Ok(Self { path, bytes })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn bytes(&self) -> Option<&[u8]> {
        self.bytes.as_deref()
    }

    fn unchanged(&self) -> io::Result<()> {
        if read_regular(&self.path)? != self.bytes {
            return Err(io::Error::other(format!(
                "repository config changed: {}; preview again",
                self.path.display()
            )));
        }
        Ok(())
    }
}

#[derive(Debug)]
pub struct RepoWritePreview {
    target: ConfigRevision,
    inputs: Vec<ConfigRevision>,
    parents: Vec<(PathBuf, Metadata)>,
    after: String,
    init: bool,
}

impl RepoWritePreview {
    pub fn init(root: &Path) -> io::Result<Self> {
        let root = std::path::absolute(root)?;
        let parents = ancestors(&root)
            .map_err(|_| io::Error::other(format!("unsafe repository: {}", root.display())))?;
        let inputs = absent_configs(&root)?;
        Ok(Self {
            target: ConfigRevision {
                path: root.join(NAMES[0]),
                bytes: None,
            },
            inputs,
            parents,
            after: INIT_BODY.into(),
            init: true,
        })
    }

    /// Bind caller-rendered YAML to the target and to the exact inputs used to
    /// render it. Supply the same snapshots used by the migration/promotion planner.
    pub fn new(
        root: &Path,
        relative_target: &str,
        target: ConfigRevision,
        inputs: Vec<ConfigRevision>,
        after: String,
    ) -> io::Result<Self> {
        let root = root.canonicalize()?;
        let path = Path::new(relative_target);
        if !is_repo_relative_path(relative_target)
            || !matches!(
                path.file_name().and_then(|name| name.to_str()),
                Some(".revu.yaml" | ".revu.yml")
            )
            || root.join(path) != target.path
        {
            return Err(io::Error::other("invalid repository config target"));
        }
        let parent = target.path.parent().expect("target parent");
        if !parent.canonicalize()?.starts_with(&root) {
            return Err(io::Error::other("promotion target escapes repository"));
        }
        let parents = ancestors(parent)?;
        Ok(Self {
            target,
            inputs,
            parents,
            after,
            init: false,
        })
    }

    pub fn path(&self) -> &Path {
        self.target.path()
    }

    pub fn init_diff(&self) -> String {
        let path = self.path().display();
        format!(
            "--- {path}\n+++ {path}\n+{}",
            self.after.replace('\n', "\n+")
        )
    }

    /// The reference promotion format uses full before/after lines, not hunks.
    pub fn promotion_diff(&self) -> String {
        let path = self.path().display();
        let before = String::from_utf8_lossy(self.target.bytes().unwrap_or_default());
        let header = format!("--- {path}\n+++ {path}\n");
        if before == self.after {
            return header;
        }
        let prefix_lines = |text: &str, prefix| {
            let lines = text.split('\n').peekable();
            let mut result = String::new();
            let mut lines = lines;
            while let Some(line) = lines.next() {
                result.push(prefix);
                if lines.peek().is_some() {
                    result.push_str(line.strip_suffix('\r').unwrap_or(line));
                    result.push('\n');
                } else {
                    result.push_str(line);
                }
            }
            result
        };
        format!(
            "{header}{}\n{}",
            prefix_lines(&before, '-'),
            prefix_lines(&self.after, '+')
        )
    }

    /// Promotion takes explicit `--yes` only. Call after displaying the diff.
    pub fn publish_promotion(
        self,
        store: &LearningStore,
        learning_id: &str,
        expected_hash: &str,
        yes: bool,
    ) -> Result<(), LearningError> {
        if !yes {
            return Err(LearningError::Invalid("promotion not confirmed".into()));
        }
        if self.init || self.path().file_name().and_then(|name| name.to_str()) != Some(NAMES[0]) {
            return Err(LearningError::Invalid("invalid promotion target".into()));
        }
        store.with_lock(|lock| {
            self.check_parents()?;
            with_filesystem_lock(self.path(), || {
                let (_, rows) = store.read_strict_snapshot_locked(lock)?;
                if !rows
                    .iter()
                    .any(|row| row.id == learning_id && learning_record_hash(row) == expected_hash)
                {
                    return Err(LearningError::Invalid(
                        "learning changed; refresh and retry".into(),
                    ));
                }
                Ok(self.publish_inner()?)
            })
        })
    }

    /// Declines do not take a lock, create a temporary file, or change the target.
    /// Init and migration are responsible for obtaining the reference consent
    /// and displaying their respective diffs before invoking this boundary.
    pub fn publish(self, approved: bool) -> Result<bool, LearningError> {
        if !approved {
            return Ok(false);
        }
        self.check_parents()?;
        if self.init {
            self.publish_inner()?;
        } else {
            with_filesystem_lock(self.path(), || Ok(self.publish_inner()?))?;
        }
        Ok(true)
    }

    fn check_parents(&self) -> io::Result<()> {
        for (path, before) in &self.parents {
            let after = fs::symlink_metadata(path)?;
            if !after.is_dir()
                || before.ino() != after.ino()
                || before.dev() != after.dev()
                || before.mode() != after.mode()
            {
                return Err(io::Error::other(format!(
                    "repository config parent changed: {}",
                    path.display()
                )));
            }
        }
        Ok(())
    }

    fn publish_inner(&self) -> io::Result<()> {
        let parent = self.path().parent().expect("target parent");
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        temp.write_all(self.after.as_bytes())?;
        temp.as_file().sync_all()?;
        self.check_parents()?;
        if self.init {
            absent_configs(parent)?;
        }
        self.target.unchanged()?;
        for input in &self.inputs {
            input.unchanged()?;
        }
        if self.target.bytes.is_some() {
            temp.persist(self.path()).map_err(|err| err.error)?;
        } else {
            temp.persist_noclobber(self.path())
                .map_err(|err| err.error)?;
        }
        File::open(parent)?.sync_all()
    }
}

fn ancestors(path: &Path) -> io::Result<Vec<(PathBuf, Metadata)>> {
    let mut paths: Vec<_> = path.ancestors().collect();
    paths.reverse();
    paths
        .into_iter()
        .map(|path| {
            let metadata = fs::symlink_metadata(path)?;
            if !metadata.is_dir() {
                return Err(io::Error::other(format!(
                    "unsafe directory: {}",
                    path.display()
                )));
            }
            Ok((path.to_owned(), metadata))
        })
        .collect()
}

fn absent_configs(root: &Path) -> io::Result<Vec<ConfigRevision>> {
    NAMES
        .iter()
        .map(|name| {
            let path = root.join(name);
            match fs::symlink_metadata(&path) {
                Err(error) if error.kind() == io::ErrorKind::NotFound => {
                    Ok(ConfigRevision { path, bytes: None })
                }
                Err(error) => Err(error),
                Ok(_) if name.starts_with(".coderabbit.") => Err(io::Error::other(format!(
                    "CodeRabbit config already exists: {}; run revu rules migrate",
                    path.display()
                ))),
                Ok(_) => Err(io::Error::other(format!(
                    "repository config already exists: {}",
                    path.display()
                ))),
            }
        })
        .collect()
}

fn read_regular(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
    {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > CONFIG_BYTES as u64 {
        return Err(io::Error::other(
            "configuration is not a bounded regular file",
        ));
    }
    let mut bytes = Vec::new();
    file.take(CONFIG_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > CONFIG_BYTES {
        return Err(io::Error::other("configuration exceeds the read limit"));
    }
    Ok(Some(bytes))
}
