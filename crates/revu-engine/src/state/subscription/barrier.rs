//! Immutable, fsynced refusal snapshots independent of native SQLite slot ownership.

use std::{
    io::{Read, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};

use super::{Error, timestamp};
use crate::{
    state::codex_lock::{inode, private_file, private_metadata, sync_directory},
    tools::path::open_read_nofollow,
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    version: u8,
    #[serde(rename = "resetsAt", deserialize_with = "required_reset")]
    resets_at: Option<i64>,
}

fn required_reset<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<i64>, D::Error> {
    Option::deserialize(d)
}

pub(super) fn read(path: &Path, uid: u32) -> Result<Option<i64>, Error> {
    let Some(meta) = private_file(path, uid)? else {
        return Ok(None);
    };
    if !(1..=256).contains(&meta.len()) {
        return Err(Error::Storage);
    }
    let file = open_read_nofollow(path).map_err(|_| Error::Storage)?;
    let opened = file.metadata().map_err(|_| Error::Storage)?;
    if !private_metadata(&opened, uid, false)
        || (inode(&opened), opened.len()) != (inode(&meta), meta.len())
    {
        return Err(Error::Storage);
    }
    let mut bytes = Vec::new();
    file.take(257)
        .read_to_end(&mut bytes)
        .map_err(|_| Error::Storage)?;
    if bytes.len() as u64 != meta.len() {
        return Err(Error::Storage);
    }
    let snapshot: Snapshot = serde_json::from_slice(&bytes).map_err(|_| Error::Storage)?;
    if snapshot.version != 1 || snapshot.resets_at.is_some_and(|reset| !timestamp(reset)) {
        return Err(Error::Storage);
    }
    Ok(snapshot.resets_at)
}

pub(super) fn write(path: &Path, uid: u32, resets_at: Option<i64>) -> Result<(), Error> {
    let dir = path.parent().ok_or(Error::Storage)?;
    private_file(path, uid)?;
    let mut file = tempfile::Builder::new()
        .prefix(".codex-tmp-subscription-barrier-")
        .tempfile_in(dir)
        .map_err(|_| Error::Storage)?;
    serde_json::to_writer(
        &mut file,
        &Snapshot {
            version: 1,
            resets_at,
        },
    )
    .map_err(|_| Error::Storage)?;
    file.flush()
        .and_then(|()| file.as_file().sync_all())
        .map_err(|_| Error::Storage)?;
    private_file(path, uid)?;
    file.persist(path).map_err(|_| Error::Storage)?;
    sync_directory(dir).map_err(|_| Error::Storage)
}
