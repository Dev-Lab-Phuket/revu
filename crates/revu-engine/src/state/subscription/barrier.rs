//! Immutable, fsynced refusal snapshots independent of native SQLite slot ownership.

use std::{
    io::{Read, Write},
    path::Path,
};

use serde::{Deserialize, Serialize};

use super::{Error, storage, timestamp};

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
    let Some(meta) = storage::private_file(path, uid)? else {
        return Ok(None);
    };
    if !(1..=256).contains(&meta.len()) {
        return Err(Error::Storage);
    }
    let mut bytes = Vec::new();
    storage::open_snapshot(path, &meta)?
        .take(257)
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
    storage::private_file(path, uid)?;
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
    storage::private_file(path, uid)?;
    file.persist(path).map_err(|_| Error::Storage)?;
    storage::directory_sync(dir)
}
