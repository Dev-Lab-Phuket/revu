//! Read reviewed Git blob contents without following symlinks in the snapshot.
use super::suggestion::{
    SuggestionHunk, ValidatedSuggestion, eligible, valid_path, validate_suggestion,
};
use crate::input::git::{is_git_object_id, matches_git_blob_id};
use revu_core::types::Finding;
use rustix::fs::{CWD, Mode, OFlags, openat};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
    os::unix::fs::MetadataExt,
    path::{Component, Path},
};

const MAX_BYTES: u64 = 1024 * 1024;

pub fn read_suggestion_source(
    root: &Path,
    path: &str,
    expected_blob: Option<&str>,
) -> Option<String> {
    read_source(root, path, expected_blob, None, MAX_BYTES, |_, _| {})
}

/// Read a tool's own output file, whose size can exceed the source limit.
pub(crate) fn read_source_up_to(root: &Path, path: &str, max: u64) -> Option<String> {
    read_source(root, path, None, None, max, |_, _| {})
}

pub(crate) fn read_source_with_budget(
    root: &Path,
    path: &str,
    remaining: &mut usize,
) -> Option<String> {
    read_source(root, path, None, Some(remaining), MAX_BYTES, |_, _| {})
}

fn read_source(
    root: &Path,
    path: &str,
    expected_blob: Option<&str>,
    remaining: Option<&mut usize>,
    max: u64,
    mut opened: impl FnMut(&Path, bool),
) -> Option<String> {
    if !valid_path(path) || expected_blob.is_some_and(|blob| !is_git_object_id(blob)) {
        return None;
    }
    let root = root.canonicalize().ok()?;
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let mut parent = openat(CWD, "/", flags | OFlags::DIRECTORY, Mode::empty()).ok()?;
    for component in root.components().chain(
        Path::new(path)
            .components()
            .take(Path::new(path).components().count() - 1),
    ) {
        match component {
            Component::RootDir => (),
            Component::Normal(part) => {
                parent = openat(&parent, part, flags | OFlags::DIRECTORY, Mode::empty()).ok()?;
                opened(Path::new(part), false);
            }
            _ => return None,
        }
    }
    let leaf = Path::new(path).file_name()?;
    let file = File::from(openat(&parent, leaf, flags, Mode::empty()).ok()?);
    let before = file.metadata().ok()?;
    if !before.is_file() || before.len() > max {
        return None;
    }
    let read_limit = if let Some(remaining) = remaining {
        // Reserve bytes on the opened regular file before reading, even if
        // validation or decoding subsequently fails.
        *remaining = remaining.checked_sub(before.len() as usize)?;
        before.len()
    } else {
        before.len() + 1
    };
    let mut bytes = Vec::with_capacity(read_limit as usize);
    (&file).take(read_limit).read_to_end(&mut bytes).ok()?;
    opened(Path::new(leaf), true);
    let after = file.metadata().ok()?;
    let stamp = |m: &std::fs::Metadata| {
        (
            m.len(),
            m.mtime(),
            m.mtime_nsec(),
            m.ctime(),
            m.ctime_nsec(),
            m.ino(),
            m.dev(),
        )
    };
    if bytes.len() as u64 != before.len() || stamp(&before) != stamp(&after) {
        return None;
    }
    if expected_blob.is_some_and(|oid| !matches_git_blob_id(&bytes, oid)) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

pub struct PrepareSuggestionsInput<'a> {
    pub cwd: &'a Path,
    pub head_sha: &'a str,
    pub current_head_sha: &'a str,
    pub inline: &'a [Finding],
    pub full_hunks: &'a BTreeMap<String, Vec<SuggestionHunk>>,
    pub added_lines: &'a BTreeMap<String, BTreeSet<u64>>,
    pub head_blobs: Option<&'a BTreeMap<String, String>>,
}
#[derive(Debug, Default)]
pub struct PreparedSuggestions {
    pub suggestions: BTreeMap<String, ValidatedSuggestion>,
    pub diagnostic: Option<String>,
}

pub fn prepare_inline_suggestions(input: &PrepareSuggestionsInput<'_>) -> PreparedSuggestions {
    let mut prepared = PreparedSuggestions::default();
    let mut counts = BTreeMap::<&str, usize>::new();
    let mut count = |key| *counts.entry(key).or_default() += 1;
    let empty = BTreeSet::new();
    for f in input.inline {
        let Some(fingerprint) = &f.fingerprint else {
            continue;
        };
        if !eligible(f) || (f.suggestion.is_none() && f.suggestion_base.is_none()) {
            continue;
        }
        if input.current_head_sha != input.head_sha {
            count("stale_head");
            continue;
        }
        if f.suggestion.is_none() || f.suggestion_base.is_none() {
            count("missing");
            continue;
        }
        let Some(blob) = input
            .head_blobs
            .and_then(|blobs| blobs.get(&f.file))
            .filter(|s| !s.is_empty())
        else {
            count("blob_missing");
            continue;
        };
        let Some(source) = read_suggestion_source(input.cwd, &f.file, Some(blob)) else {
            count("unreadable");
            continue;
        };
        match validate_suggestion(
            f,
            &source,
            input.head_sha,
            input
                .full_hunks
                .get(&f.file)
                .map(Vec::as_slice)
                .unwrap_or_default(),
            input.added_lines.get(&f.file).unwrap_or(&empty),
        ) {
            Ok(s) => {
                if !s.committable() {
                    count("diff_only");
                }
                prepared.suggestions.insert(fingerprint.clone(), s);
            }
            Err(e) => count(e.as_str()),
        }
    }
    if !counts.is_empty() {
        prepared.diagnostic = Some(format!(
            "Inline suggestions: {}.",
            counts
                .iter()
                .map(|(reason, n)| format!("{reason}={n}"))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    prepared
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn wire_comments_pins_ancestor_and_rejects_mutation() {
        let work = tempfile::tempdir().unwrap();
        let root = work.path().join("review");
        let outside = work.path().join("outside");
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(root.join("sub/code"), "reviewed").unwrap();
        fs::write(outside.join("code"), "unreviewed").unwrap();
        let read = read_source(&root, "sub/code", None, None, MAX_BYTES, |part, leaf| {
            if part == Path::new("sub") && !leaf {
                fs::rename(root.join("sub"), root.join("original")).unwrap();
                symlink(&outside, root.join("sub")).unwrap();
            }
        });
        assert_eq!(read.as_deref(), Some("reviewed"));
        assert_eq!(read_suggestion_source(&root, "sub/code", None), None);
        let read = read_source(&root, "original/code", None, None, MAX_BYTES, |_, leaf| {
            if leaf {
                fs::write(root.join("original/code"), "content changed").unwrap();
            }
        });
        assert_eq!(read, None);
    }
}
