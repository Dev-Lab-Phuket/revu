//! Read reviewed Git blob contents without following symlinks in the snapshot.
use super::suggestion::{
    SuggestionHunk, SuggestionSource, ValidatedSuggestion, eligible, valid_oid, valid_path,
    validate_indexed_suggestion,
};
use revu_core::types::Finding;
use rustix::fs::{CWD, Mode, OFlags, openat};
use sha1::Sha1;
use sha2::{Digest, Sha256};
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
    read_source(root, path, expected_blob, |_, _| {})
}

fn read_source(
    root: &Path,
    path: &str,
    expected_blob: Option<&str>,
    mut opened: impl FnMut(&Path, bool),
) -> Option<String> {
    if !valid_path(path) || expected_blob.is_some_and(|blob| !valid_oid(blob)) {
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
    if !before.is_file() || before.len() > MAX_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(before.len() as usize + 1);
    (&file)
        .take(before.len() + 1)
        .read_to_end(&mut bytes)
        .ok()?;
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
    if let Some(expected) = expected_blob {
        let header = format!("blob {}\0", bytes.len());
        fn digest<D: Digest>(header: &str, bytes: &[u8]) -> String {
            let mut h = D::new();
            h.update(header);
            h.update(bytes);
            h.finalize().iter().map(|b| format!("{b:02x}")).collect()
        }
        let actual = if expected.len() == 40 {
            digest::<Sha1>(&header, &bytes)
        } else {
            digest::<Sha256>(&header, &bytes)
        };
        if actual != expected {
            return None;
        }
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
    prepare_with_source(input, |path, blob| {
        read_suggestion_source(input.cwd, path, Some(blob))
    })
}

fn prepare_with_source(
    input: &PrepareSuggestionsInput<'_>,
    mut read: impl FnMut(&str, &str) -> Option<String>,
) -> PreparedSuggestions {
    let mut prepared = PreparedSuggestions::default();
    let mut sources = BTreeMap::new();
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
        let source = sources
            .entry((f.file.as_str(), blob.as_str()))
            .or_insert_with(|| read(&f.file, blob).map(SuggestionSource::new));
        let Some(source) = source else {
            count("unreadable");
            continue;
        };
        match validate_indexed_suggestion(
            f,
            source,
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
    fn wire_comments_reuses_verified_sources_and_failed_reads() {
        let head = "a".repeat(40);
        let blob = "b".repeat(40);
        let findings: Vec<Finding> = [("src/a", 1), ("src/b", 1), ("src/a", 2), ("src/b", 2)]
            .into_iter()
            .enumerate()
            .map(|(i, (file, line))| {
                serde_json::from_value(serde_json::json!({
                    "id": i.to_string(), "source": "correctness", "kind": "bug",
                    "severity": "high", "file": file, "line": line,
                    "title": "Fix", "body": "Fix", "suggestion_base": if line == 1 { "first" } else { "last" },
                    "suggestion": "updated", "confidence": 0.8, "fingerprint": i.to_string(),
                    "verdict": "real"
                })).unwrap()
            })
            .collect();
        let input = PrepareSuggestionsInput {
            cwd: Path::new("."),
            head_sha: &head,
            current_head_sha: &head,
            inline: &findings,
            full_hunks: &BTreeMap::new(),
            added_lines: &BTreeMap::new(),
            head_blobs: Some(&BTreeMap::from([
                ("src/a".into(), blob.clone()),
                ("src/b".into(), blob.clone()),
            ])),
        };
        let mut reads = Vec::new();
        let prepared = prepare_with_source(&input, |path, oid| {
            assert_eq!(oid, blob);
            reads.push(path.to_owned());
            (path == "src/a").then(|| "first\nlast\n".into())
        });
        assert_eq!(reads, ["src/a", "src/b"]);
        assert_eq!(prepared.suggestions.len(), 2);
        assert_eq!(prepared.suggestions["0"].start(), 1);
        assert_eq!(prepared.suggestions["2"].start(), 2);
        assert_eq!(
            prepared.diagnostic.as_deref(),
            Some("Inline suggestions: diff_only=2, unreadable=2.")
        );
    }

    #[test]
    fn wire_comments_pins_ancestor_and_rejects_mutation() {
        let work = tempfile::tempdir().unwrap();
        let root = work.path().join("review");
        let outside = work.path().join("outside");
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::create_dir(&outside).unwrap();
        fs::write(root.join("sub/code"), "reviewed").unwrap();
        fs::write(outside.join("code"), "unreviewed").unwrap();
        let read = read_source(&root, "sub/code", None, |part, leaf| {
            if part == Path::new("sub") && !leaf {
                fs::rename(root.join("sub"), root.join("original")).unwrap();
                symlink(&outside, root.join("sub")).unwrap();
            }
        });
        assert_eq!(read.as_deref(), Some("reviewed"));
        assert_eq!(read_suggestion_source(&root, "sub/code", None), None);
        let read = read_source(&root, "original/code", None, |_, leaf| {
            if leaf {
                fs::write(root.join("original/code"), "content changed").unwrap();
            }
        });
        assert_eq!(read, None);
    }
}
