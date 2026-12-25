//! Package source without resolving repository-controlled links or preserving ownership.
use std::{
    ffi::OsStr,
    fs::File,
    io::{self, Read, Seek, Write},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Path, PathBuf},
};

use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, openat, readlinkat, statat};
use tokio_util::sync::CancellationToken;

const MAX_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 100_000;
const FLAGS: OFlags = OFlags::RDONLY
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC);
const BLOCK: usize = 512;

// Anonymous temporary storage keeps the archive off the host heap and lets Docker
// consume it directly on stdin. Complete validation precedes container creation.
pub(super) fn prepare(root: &Path, cancel: &CancellationToken) -> io::Result<File> {
    let mut file = tempfile::tempfile()?;
    archive(root, &mut file, MAX_BYTES, MAX_ENTRIES, cancel)?;
    file.rewind()?;
    Ok(file)
}

fn archive(
    root: &Path,
    output: impl Write,
    max_bytes: u64,
    max_entries: usize,
    cancel: &CancellationToken,
) -> io::Result<()> {
    let root = crate::tools::path::open_absolute_nofollow(root)?;
    let mut tar = Bounded {
        output,
        remaining: max_bytes,
        cancel,
    };
    let mut stack = vec![(Dir::read_from(&root)?, PathBuf::new())];
    let mut count = 0;
    while let Some((dir, parent)) = stack.last_mut() {
        check_cancel(cancel)?;
        let Some(entry) = dir.read() else {
            stack.pop();
            continue;
        };
        let entry = entry?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b".." | b".git") {
            continue;
        }
        let fd = dir.fd()?;
        let stat = statat(fd, name, AtFlags::SYMLINK_NOFOLLOW)?;
        let kind = FileType::from_raw_mode(stat.st_mode);
        if !matches!(
            kind,
            FileType::Directory | FileType::RegularFile | FileType::Symlink
        ) {
            continue;
        }
        count += 1;
        if count > max_entries {
            return Err(io::Error::other("checkout archive exceeds the entry limit"));
        }
        let relative = parent.join(OsStr::from_bytes(name.to_bytes()));
        let path = relative.as_os_str().as_bytes();
        match kind {
            FileType::Directory => {
                let child = openat(fd, name, FLAGS | OFlags::DIRECTORY, Mode::empty())?;
                tar.entry(path, b'5', b"", 0o755, 0, io::empty())?;
                stack.push((Dir::new(child)?, relative));
            }
            FileType::RegularFile => {
                let file = File::from(openat(fd, name, FLAGS, Mode::empty())?);
                let meta = file.metadata()?;
                if !meta.is_file() {
                    return Err(io::Error::other("checkout changed while archiving"));
                }
                if meta.len() > max_bytes {
                    return Err(size_error());
                }
                let mode = if meta.mode() & 0o111 != 0 {
                    0o755
                } else {
                    0o644
                };
                tar.entry(path, b'0', b"", mode, meta.len(), file)?;
            }
            FileType::Symlink => {
                let target = readlinkat(fd, name, Vec::new())?;
                tar.entry(path, b'2', target.to_bytes(), 0o777, 0, io::empty())?;
            }
            _ => unreachable!(),
        }
    }
    tar.write_all(&[0; 2 * BLOCK])
}

// A write-only ustar subset: regular files, directories and symbolic links.
// GNU long-name/link records preserve arbitrary Unix names beyond 100 bytes.
// No extended metadata, hardlinks, or host-supplied tar headers are accepted.
impl<W: Write> Bounded<'_, W> {
    fn entry(
        &mut self,
        path: &[u8],
        kind: u8,
        link: &[u8],
        mode: u32,
        size: u64,
        data: impl Read,
    ) -> io::Result<()> {
        for (value, extension) in [(path, b'L'), (link, b'K')] {
            if value.len() > 100 {
                let length = value.len() as u64 + 1;
                self.record(
                    b"././@LongLink",
                    extension,
                    b"",
                    0o644,
                    length,
                    value.chain(io::repeat(0).take(1)),
                )?;
            }
        }
        self.record(
            &path[..path.len().min(100)],
            kind,
            &link[..link.len().min(100)],
            mode,
            size,
            data,
        )
    }

    fn record(
        &mut self,
        path: &[u8],
        kind: u8,
        link: &[u8],
        mode: u32,
        size: u64,
        data: impl Read,
    ) -> io::Result<()> {
        let mut header = [0u8; BLOCK];
        header[..path.len()].copy_from_slice(path);
        octal(&mut header[100..108], u64::from(mode));
        octal(&mut header[108..116], 0);
        octal(&mut header[116..124], 0);
        octal(&mut header[124..136], size);
        octal(&mut header[136..148], 0);
        header[148..156].fill(b' ');
        header[156] = kind;
        header[157..157 + link.len()].copy_from_slice(link);
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        let checksum: u64 = header.iter().map(|&byte| u64::from(byte)).sum();
        octal(&mut header[148..155], checksum);
        self.write_all(&header)?;
        if io::copy(&mut data.take(size), self)? != size {
            return Err(io::Error::other("checkout changed while archiving"));
        }
        let padding = (BLOCK - (size % BLOCK as u64) as usize) % BLOCK;
        self.write_all(&[0; BLOCK][..padding])
    }
}

fn octal(field: &mut [u8], value: u64) {
    let digits = field.len() - 1;
    let text = format!("{value:0digits$o}");
    field[..digits].copy_from_slice(text.as_bytes());
    field[digits] = 0;
}

fn check_cancel(cancel: &CancellationToken) -> io::Result<()> {
    if cancel.is_cancelled() {
        Err(io::Error::other("checkout archive cancelled"))
    } else {
        Ok(())
    }
}

fn size_error() -> io::Error {
    io::Error::other("checkout archive exceeds the byte limit")
}

struct Bounded<'a, W> {
    output: W,
    remaining: u64,
    cancel: &'a CancellationToken,
}

impl<W: Write> Write for Bounded<'_, W> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        check_cancel(self.cancel)?;
        if bytes.len() as u64 > self.remaining {
            return Err(size_error());
        }
        let written = self.output.write(bytes)?;
        self.remaining -= written as u64;
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.output.flush()
    }
}

#[cfg(test)]
mod tests;
