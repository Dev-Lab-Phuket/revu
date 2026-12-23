use super::{
    super::{
        contracts::{
            Blob, ChangeKind, HostedError, HostedResult, MAX_SOURCE_BYTES, SourceFile, valid_sha,
        },
        transport::{GitHubApi, GitHubRequest},
    },
    ChangedFile, request,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry as MapEntry};
use tokio_util::sync::CancellationToken;

// Bound directory fanout even for intentionally deep changes. Cache only tree
// metadata, never substitute a broader recursive listing or a checkout.
const MAX_TREES: usize = 256;
const MAX_TREE_ENTRIES: usize = 50_000;
const BAD_OBJECT: HostedError = HostedError("invalid or unsupported hosted GitHub object");
const SOURCE_CAP: HostedError = HostedError("hosted GitHub source exceeds size limit");
const TREE_CAP: HostedError = HostedError("hosted GitHub tree traversal exceeds limit");

pub(super) struct Broker<'a> {
    api: &'a dyn GitHubApi,
    cancel: &'a CancellationToken,
    trees: BTreeMap<String, BTreeMap<String, Option<Entry>>>,
    remaining: usize,
    remaining_entries: usize,
}

#[derive(Clone)]
struct Entry {
    name: String,
    sha: String,
    mode: Mode,
    size: Option<usize>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum Mode {
    Directory,
    Regular,
    Executable,
    Unsupported,
}

impl<'a> Broker<'a> {
    pub(super) fn new(api: &'a dyn GitHubApi, cancel: &'a CancellationToken) -> Self {
        Self {
            api,
            cancel,
            trees: BTreeMap::new(),
            remaining: MAX_SOURCE_BYTES,
            remaining_entries: MAX_TREE_ENTRIES,
        }
    }

    pub(super) async fn files(
        mut self,
        merge_base: &str,
        head: &str,
        changes: Vec<ChangedFile>,
    ) -> HostedResult<Vec<SourceFile>> {
        let old_tree = self.root(merge_base).await?;
        let new_tree = self.root(head).await?;
        let mut planned = Vec::with_capacity(changes.len());
        for change in changes {
            let before = self.resolve(&old_tree, &change.path).await?;
            let after = self.resolve(&new_tree, &change.path).await?;
            let comparison_entry = match (&change.kind, &before, &after) {
                (ChangeKind::Added, None, Some(after)) => after,
                (ChangeKind::Deleted, Some(before), None) => before,
                // Both entries are regular files (see resolve), so the only
                // possible mode change here is the executable bit.
                (ChangeKind::Modified, Some(before), Some(after)) if before.sha != after.sha => {
                    after
                }
                _ => return Err(BAD_OBJECT),
            };
            if change
                .sha
                .as_ref()
                .is_some_and(|sha| *sha != comparison_entry.sha)
            {
                return Err(BAD_OBJECT);
            }
            // Without a patch, only an empty file has complete diff evidence.
            if change.patch.is_empty() && comparison_entry.size != Some(0) {
                return Err(BAD_OBJECT);
            }
            for entry in before.iter().chain(&after) {
                self.remaining = self
                    .remaining
                    .checked_sub(entry.size.ok_or(BAD_OBJECT)?)
                    .ok_or(SOURCE_CAP)?;
            }
            planned.push((change, before, after));
        }
        let mut files = Vec::with_capacity(planned.len());
        for (change, before, after) in planned {
            files.push(SourceFile {
                path: change.path,
                kind: change.kind,
                before: self.blob(before).await?,
                after: self.blob(after).await?,
                patch: change.patch,
            });
        }
        Ok(files)
    }

    async fn root(&self, commit: &str) -> HostedResult<String> {
        let value = request(
            self.api,
            GitHubRequest::Commit { sha: commit.into() },
            self.cancel,
        )
        .await?;
        if value["sha"].as_str() != Some(commit) {
            return Err(BAD_OBJECT);
        }
        sha(&value["tree"]["sha"])
    }

    async fn resolve(&mut self, root: &str, path: &str) -> HostedResult<Option<Entry>> {
        let mut tree = root.to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            if !self.trees.contains_key(&tree) {
                if self.trees.len() >= MAX_TREES {
                    return Err(TREE_CAP);
                }
                let response = request(
                    self.api,
                    GitHubRequest::Tree { sha: tree.clone() },
                    self.cancel,
                )
                .await?;
                self.trees.insert(
                    tree.clone(),
                    parse_tree(&tree, &response, &mut self.remaining_entries)?,
                );
            }
            let Some(entry) = self.trees[&tree].get(&part.to_ascii_lowercase()) else {
                return Ok(None);
            };
            let entry = entry
                .as_ref()
                .filter(|entry| entry.name == part)
                .ok_or(BAD_OBJECT)?;
            if parts.peek().is_none() {
                return if matches!(entry.mode, Mode::Regular | Mode::Executable)
                    && entry.size.is_some()
                {
                    Ok(Some(entry.clone()))
                } else {
                    Err(BAD_OBJECT)
                };
            }
            if entry.mode != Mode::Directory {
                return Err(BAD_OBJECT);
            }
            tree.clone_from(&entry.sha);
        }
        Err(BAD_OBJECT)
    }

    async fn blob(&self, entry: Option<Entry>) -> HostedResult<Option<Blob>> {
        let Some(entry) = entry else {
            return Ok(None);
        };
        let value = request(
            self.api,
            GitHubRequest::Blob {
                sha: entry.sha.clone(),
            },
            self.cancel,
        )
        .await?;
        let size = entry.size.ok_or(BAD_OBJECT)?;
        if value["sha"].as_str() != Some(&entry.sha)
            || value["encoding"].as_str() != Some("base64")
            || value["size"].as_u64() != Some(size as u64)
        {
            return Err(BAD_OBJECT);
        }
        let raw = value["content"].as_str().ok_or(BAD_OBJECT)?;
        let content_base64 = canonical_blob_encoding(raw, size)?;
        Ok(Some(Blob {
            sha: entry.sha,
            content_base64,
        }))
    }
}

fn parse_tree(
    expected: &str,
    value: &Value,
    remaining: &mut usize,
) -> HostedResult<BTreeMap<String, Option<Entry>>> {
    if value["sha"].as_str() != Some(expected) || value["truncated"].as_bool() != Some(false) {
        return Err(BAD_OBJECT);
    }
    let tree = value["tree"].as_array().ok_or(BAD_OBJECT)?;
    *remaining = remaining.checked_sub(tree.len()).ok_or(TREE_CAP)?;
    let mut entries = BTreeMap::new();
    let mut names = BTreeSet::new();
    for entry in tree {
        let name = entry["path"]
            .as_str()
            .filter(|p| (1..=255).contains(&p.len()) && !p.contains(['/', '\0']))
            .ok_or(BAD_OBJECT)?;
        let kind = entry["type"].as_str().ok_or(BAD_OBJECT)?;
        let mode = entry["mode"].as_str().ok_or(BAD_OBJECT)?;
        let parsed = Entry {
            name: name.into(),
            sha: sha(&entry["sha"])?,
            mode: match (kind, mode) {
                ("tree", "040000") => Mode::Directory,
                ("blob", "100644") => Mode::Regular,
                ("blob", "100755") => Mode::Executable,
                _ => Mode::Unsupported,
            },
            size: entry["size"].as_u64().and_then(|n| usize::try_from(n).ok()),
        };
        // Case ambiguity matters only for reviewed paths, but an exact duplicate
        // anywhere cannot occur in a complete nonrecursive tree response.
        if !names.insert(name) {
            return Err(BAD_OBJECT);
        }
        match entries.entry(name.to_ascii_lowercase()) {
            MapEntry::Vacant(slot) => {
                slot.insert(Some(parsed));
            }
            MapEntry::Occupied(mut slot) => {
                slot.insert(None);
            }
        }
    }
    Ok(entries)
}

fn sha(value: &Value) -> HostedResult<String> {
    value
        .as_str()
        .filter(|sha| valid_sha(sha))
        .map(str::to_owned)
        .ok_or(BAD_OBJECT)
}

fn canonical_blob_encoding(raw: &str, size: usize) -> HostedResult<String> {
    let encoded_len = size.div_ceil(3) * 4;
    let padding = (3 - size % 3) % 3;
    let mut encoded = String::with_capacity(encoded_len);
    for byte in raw.bytes().filter(|&byte| byte != b'\n') {
        if encoded.len() >= encoded_len
            || if encoded.len() < encoded_len - padding {
                !byte.is_ascii_alphanumeric() && !matches!(byte, b'+' | b'/')
            } else {
                byte != b'='
            }
        {
            return Err(BAD_OBJECT);
        }
        encoded.push(char::from(byte));
    }
    if encoded.len() != encoded_len {
        return Err(BAD_OBJECT);
    }
    // Unused bits in the last symbol must be zero in canonical base64.
    if padding != 0 {
        const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let last = encoded.as_bytes()[encoded_len - padding - 1];
        let unused_mask = if padding == 2 { 0b1111 } else { 0b11 };
        if !ALPHABET
            .iter()
            .position(|&symbol| symbol == last)
            .is_some_and(|i| i & unused_mask == 0)
        {
            return Err(BAD_OBJECT);
        }
    }
    // The worker decodes and independently verifies Git's blob object identity.
    Ok(encoded)
}
