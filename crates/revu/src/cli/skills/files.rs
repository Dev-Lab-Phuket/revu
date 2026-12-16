use revu_engine::tools::path::open_absolute_nofollow;
use std::{
    fs::{self, Metadata, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};

const LIMIT: u64 = 128 * 1024;

pub(super) fn directories(path: &Path, create: bool) -> io::Result<bool> {
    if let Some(parent) = path.parent()
        && !directories(parent, create)?
    {
        return Ok(false);
    }
    let mut info = metadata(path)?;
    if info.is_none() && create {
        match fs::create_dir(path) {
            Ok(()) => (),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
            Err(error) => return Err(error),
        }
        info = Some(fs::symlink_metadata(path)?);
    }
    match info {
        Some(info) if info.is_dir() => Ok(true),
        None => Ok(false),
        _ => Err(io::Error::other(format!(
            "unsafe skill directory: {}",
            path.display()
        ))),
    }
}

fn metadata(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(info) => Ok(Some(info)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(super) fn snapshot(path: &Path) -> io::Result<Option<Metadata>> {
    let info = metadata(path)?;
    if let Some(info) = &info {
        regular(path, info)?;
    }
    Ok(info)
}

fn regular(path: &Path, info: &Metadata) -> io::Result<()> {
    if !info.is_file() || info.nlink() != 1 {
        return Err(io::Error::other(format!(
            "unsafe skill file: {}",
            path.display()
        )));
    }
    Ok(())
}

fn identity(info: &Metadata) -> (u64, u64) {
    (info.dev(), info.ino())
}

fn changed(path: &Path) -> io::Error {
    io::Error::other(format!("skill file changed: {}", path.display()))
}

pub(super) fn read(path: &Path) -> io::Result<Option<String>> {
    let Some(before) = snapshot(path)? else {
        return Ok(None);
    };
    let file = open_absolute_nofollow(path)?;
    let opened = file.metadata()?;
    regular(path, &opened)?;
    if identity(&opened) != identity(&before) {
        return Err(changed(path));
    }
    let mut bytes = Vec::new();
    if opened.len() > LIMIT || file.take(LIMIT + 1).read_to_end(&mut bytes)? as u64 > LIMIT {
        return Err(io::Error::other(format!(
            "skill file too large: {}",
            path.display()
        )));
    }
    Ok(Some(String::from_utf8_lossy(&bytes).into_owned()))
}

pub(super) fn unchanged(path: &Path, before: Option<&Metadata>) -> io::Result<()> {
    let revision = |info: &Metadata| (identity(info), info.mtime(), info.mtime_nsec(), info.len());
    if snapshot(path)?.as_ref().map(revision) != before.map(revision) {
        return Err(changed(path));
    }
    Ok(())
}

pub(super) fn write(path: &Path, text: &str) -> io::Result<()> {
    let parent = path.parent().expect("skill file parent");
    directories(parent, false)?;
    let mut options = OpenOptions::new();
    // Exclusive creation fails if the leaf exists, including a symlink.
    options.write(true).create_new(true).mode(0o600);
    let Some(before) = snapshot(path)? else {
        return options.open(path)?.write_all(text.as_bytes());
    };
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let index = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let temporary = parent.join(format!(".revu-skill-{}-{index}.tmp", std::process::id()));
    let mut file = options.open(&temporary)?;
    let result = file.write_all(text.as_bytes()).and_then(|()| {
        directories(parent, false)?;
        unchanged(path, Some(&before))?;
        fs::rename(&temporary, path)
    });
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}
