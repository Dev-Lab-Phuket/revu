use std::{
    fs::{self, File, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

const LIMIT: u64 = 128 * 1024;

pub(super) struct Directory {
    pub(super) path: PathBuf,
    // Include absent ancestors so a newly introduced directory is detectable.
    ancestors: Vec<Option<(u64, u64)>>,
}

impl Directory {
    pub(super) fn read(path: PathBuf) -> io::Result<Self> {
        let ancestors = inspect_directories(&path, false)?;
        Ok(Self { path, ancestors })
    }

    pub(super) fn exists(&self) -> bool {
        self.ancestors.last().is_some_and(Option::is_some)
    }

    pub(super) fn unchanged(&self) -> io::Result<bool> {
        Ok(inspect_directories(&self.path, false)? == self.ancestors)
    }

    pub(super) fn create(&self) -> io::Result<Self> {
        // Earlier entries may have created shared, previously absent ancestors.
        let before = inspect_directories(&self.path, false)?;
        if before.last() != self.ancestors.last()
            || self
                .ancestors
                .iter()
                .zip(&before)
                .any(|(old, new)| old.is_some() && old != new)
        {
            return Err(io::Error::other(format!(
                "skill changed during installation: {}",
                self.path.display()
            )));
        }
        let ancestors = inspect_directories(&self.path, true)?;
        Ok(Self {
            path: self.path.clone(),
            ancestors,
        })
    }

    pub(super) fn body(&self) -> PathBuf {
        self.path.join("SKILL.md")
    }
    pub(super) fn receipt(&self) -> PathBuf {
        self.path.join(".revu-skill.json")
    }
}

fn inspect_directories(path: &Path, create: bool) -> io::Result<Vec<Option<(u64, u64)>>> {
    let mut ancestors: Vec<_> = path.ancestors().collect();
    ancestors.reverse();
    let mut identities = Vec::with_capacity(ancestors.len());
    for ancestor in ancestors {
        let mut entry = metadata(ancestor)?;
        if entry.is_none() && create {
            fs::create_dir(ancestor)?;
            entry = metadata(ancestor)?;
        }
        identities.push(match entry {
            Some(meta) if meta.is_dir() => Some((meta.dev(), meta.ino())),
            Some(_) => {
                return Err(io::Error::other(format!(
                    "unsafe skill directory: {}",
                    ancestor.display()
                )));
            }
            None if !create => None,
            None => {
                return Err(io::Error::other(format!(
                    "skill directory changed: {}",
                    ancestor.display()
                )));
            }
        });
    }
    Ok(identities)
}

fn metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

#[derive(PartialEq, Eq)]
struct Revision {
    dev: u64,
    ino: u64,
    size: u64,
    mode: u32,
    mtime: (i64, i64),
    ctime: (i64, i64),
}

impl Revision {
    fn read(path: &Path, meta: &Metadata) -> io::Result<Self> {
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(io::Error::other(format!(
                "unsafe skill file: {}",
                path.display()
            )));
        }
        if meta.len() > LIMIT {
            return Err(io::Error::other(format!(
                "skill file too large: {}",
                path.display()
            )));
        }
        Ok(Self {
            dev: meta.dev(),
            ino: meta.ino(),
            size: meta.len(),
            mode: meta.mode(),
            mtime: (meta.mtime(), meta.mtime_nsec()),
            ctime: (meta.ctime(), meta.ctime_nsec()),
        })
    }
}

#[derive(PartialEq, Eq)]
pub(super) struct Snapshot {
    revision: Revision,
    pub(super) bytes: Vec<u8>,
}

impl Snapshot {
    pub(super) fn read(path: &Path) -> io::Result<Option<Self>> {
        let Some(meta) = metadata(path)? else {
            return Ok(None);
        };
        let revision = Revision::read(path, &meta)?;
        let conflict = || io::Error::other(format!("skill file changed: {}", path.display()));
        let mut file = File::open(path)?;
        if Revision::read(path, &file.metadata()?)? != revision {
            return Err(conflict());
        }
        let mut bytes = Vec::new();
        (&mut file).take(LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > LIMIT {
            return Err(io::Error::other(format!(
                "skill file too large: {}",
                path.display()
            )));
        }
        if Revision::read(path, &file.metadata()?)? != revision
            || Revision::read(path, &fs::symlink_metadata(path)?)? != revision
        {
            return Err(conflict());
        }
        Ok(Some(Self { revision, bytes }))
    }

    pub(super) fn unchanged(path: &Path, before: &Option<Self>) -> io::Result<bool> {
        Ok(&Self::read(path)? == before)
    }
}

pub(super) struct Stage {
    path: PathBuf,
    file: File,
    revision: Option<Revision>,
}

impl Stage {
    pub(super) fn new(directory: &Path, body: &[u8]) -> io::Result<Self> {
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        for _ in 0..32 {
            let index = SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let path = directory.join(format!(".revu-skill-{}-{index}.tmp", std::process::id()));
            match OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
            {
                Ok(file) => {
                    let mut stage = Self {
                        path,
                        file,
                        revision: None,
                    };
                    stage
                        .file
                        .set_permissions(fs::Permissions::from_mode(0o600))?;
                    stage.file.write_all(body)?;
                    stage.revision = Some(Revision::read(&stage.path, &stage.file.metadata()?)?);
                    return Ok(stage);
                }
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error),
            }
        }
        Err(io::Error::other("could not stage skill file"))
    }

    pub(super) fn publish(self, target: &Path, replace: bool) -> io::Result<()> {
        let current = Revision::read(&self.path, &fs::symlink_metadata(&self.path)?)?;
        if self.revision.as_ref() != Some(&current) {
            return Err(io::Error::other(format!(
                "staged skill file changed: {}",
                self.path.display()
            )));
        }
        if replace {
            fs::rename(&self.path, target)
        } else {
            fs::hard_link(&self.path, target)
        }
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if let (Ok(opened), Ok(current)) = (self.file.metadata(), fs::symlink_metadata(&self.path))
            && (opened.dev(), opened.ino()) == (current.dev(), current.ino())
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
