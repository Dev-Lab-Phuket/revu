//! Snapshot-checked replacement for host config editors.
use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};
use std::{
    fs::{self, File, Metadata, Permissions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
};

pub(super) struct ConfigFile<'a> {
    path: &'a Path,
    parent: &'a Path,
    directory: File,
}

impl<'a> ConfigFile<'a> {
    pub(super) fn open(path: &'a Path, create_parent: bool) -> io::Result<Self> {
        let parent = path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if create_parent {
            fs::create_dir_all(parent)?;
        }
        Ok(Self {
            path,
            parent,
            directory: File::open(parent)?,
        })
    }

    pub(super) fn lock(&self) -> io::Result<()> {
        // Lock the directory, not the replaced inode, so saves serialize across renames.
        Ok(flock(&self.directory, FlockOperation::LockExclusive)?)
    }

    pub(super) fn snapshot(&self) -> io::Result<Snapshot> {
        Snapshot::read(self.path)
    }

    pub(super) fn replace_locked(
        &self,
        snapshot: &Snapshot,
        next: &str,
        before_commit: impl FnOnce(),
        changed: &'static str,
    ) -> io::Result<()> {
        let mut temp = tempfile::NamedTempFile::new_in(self.parent)?;
        if let Some(metadata) = &snapshot.metadata {
            temp.as_file()
                .set_permissions(Permissions::from_mode(metadata.mode() & 0o777))?;
        }
        temp.write_all(next.as_bytes())?;
        temp.as_file().sync_all()?;
        before_commit();
        let current_parent = fs::metadata(self.parent).map_err(|_| io::Error::other(changed))?;
        let initial_parent = self.directory.metadata()?;
        if (initial_parent.dev(), initial_parent.ino())
            != (current_parent.dev(), current_parent.ino())
            || !snapshot.matches(&self.snapshot().map_err(|_| io::Error::other(changed))?)
        {
            return Err(io::Error::other(changed));
        }
        temp.persist(self.path)?;
        let _ = self.directory.sync_all();
        Ok(())
    }
}

pub(super) struct Snapshot {
    metadata: Option<Metadata>,
    bytes: Vec<u8>,
}

impl Snapshot {
    pub(super) fn exists(&self) -> bool {
        self.metadata.is_some()
    }

    pub(super) fn text(&self) -> Result<&str, std::str::Utf8Error> {
        std::str::from_utf8(&self.bytes)
    }

    fn read(path: &Path) -> io::Result<Self> {
        let fd = match open(
            path,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::NOENT) => {
                return Ok(Self {
                    metadata: None,
                    bytes: Vec::new(),
                });
            }
            Err(error) => return Err(error.into()),
        };
        let mut file = File::from(fd);
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other("config target must be a regular file"));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(Self {
            metadata: Some(metadata),
            bytes,
        })
    }

    fn matches(&self, other: &Self) -> bool {
        let identity = |m: &Metadata| {
            (
                m.dev(),
                m.ino(),
                m.mode(),
                m.len(),
                m.mtime(),
                m.mtime_nsec(),
            )
        };
        self.metadata.as_ref().map(identity) == other.metadata.as_ref().map(identity)
            && self.bytes == other.bytes
    }
}
