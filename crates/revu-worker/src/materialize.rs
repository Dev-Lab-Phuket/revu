mod patch;

use WorkerFailure::{InvalidSource, LimitExceeded, UnsupportedSource};
use base64::{Engine, engine::general_purpose::STANDARD};
use revu_hosted_protocol::{
    Blob, ChangeKind, MAX_DIFF_BYTES, MAX_FILES, MAX_SOURCE_BYTES, SourceInput, WorkerEvidence,
    WorkerFailure, valid_sha, valid_source_path,
};
use sha1::{Digest, Sha1};
use std::{collections::BTreeMap, fmt::Write};

type Result<T> = std::result::Result<T, WorkerFailure>;

pub fn materialize(mut input: SourceInput) -> Result<WorkerEvidence> {
    if !input.run.is_valid() || !valid_sha(&input.merge_base) || input.merge_base == input.run.head
    {
        return Err(InvalidSource);
    }
    if input.files.is_empty() || input.files.len() > MAX_FILES {
        return Err(LimitExceeded);
    }
    input.files.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    let mut paths = BTreeMap::new();
    let mut remaining = MAX_SOURCE_BYTES;
    let mut diff = String::new();
    for file in input.files {
        if !valid_source_path(&file.path) {
            return Err(UnsupportedSource);
        }
        // Refuse case aliases and file/directory collisions, including prefixes.
        for (prefix, directory) in file
            .path
            .match_indices('/')
            .map(|(i, _)| (&file.path[..i], true))
            .chain([(&file.path[..], false)])
        {
            if let Some((old, old_dir)) =
                paths.insert(prefix.to_ascii_lowercase(), (prefix.to_owned(), directory))
                && (!directory || !old_dir || old != prefix)
            {
                return Err(UnsupportedSource);
            }
        }
        let (old, new) = match (file.kind, &file.before, &file.after) {
            (ChangeKind::Added, None, Some(_)) => {
                ("/dev/null".to_owned(), format!("b/{}", file.path))
            }
            (ChangeKind::Deleted, Some(_), None) => {
                (format!("a/{}", file.path), "/dev/null".to_owned())
            }
            (ChangeKind::Modified, Some(_), Some(_)) => {
                (format!("a/{}", file.path), format!("b/{}", file.path))
            }
            _ => return Err(InvalidSource),
        };
        let mut header = String::new();
        writeln!(
            &mut header,
            "diff --git a/{0} b/{0}\n--- {old}\n+++ {new}",
            file.path
        )
        .map_err(|_| InvalidSource)?;
        let hunks = file.patch.strip_suffix('\n').unwrap_or(&file.patch);
        if diff
            .len()
            .saturating_add(header.len())
            .saturating_add(hunks.len())
            .saturating_add(usize::from(!hunks.is_empty()))
            > MAX_DIFF_BYTES
        {
            return Err(LimitExceeded);
        }
        let before = blob(file.before, &mut remaining)?;
        let after = blob(file.after, &mut remaining)?;
        // An added or deleted empty file has no hunks and no content to show.
        let empty = file.kind != ChangeKind::Modified && before.is_empty() && after.is_empty();
        if hunks.is_empty() != empty
            || (!empty && (before == after || !patch::matches(hunks, &before, &after)))
        {
            return Err(InvalidSource);
        }
        diff.push_str(&header);
        if !empty {
            diff.push_str(hunks);
            diff.push('\n');
        }
    }
    Ok(WorkerEvidence {
        run: input.run,
        diff,
    })
}

fn blob(blob: Option<Blob>, remaining: &mut usize) -> Result<String> {
    let Some(blob) = blob else {
        return Ok(String::new());
    };
    if !valid_sha(&blob.sha) {
        return Err(InvalidSource);
    }
    let encoded = blob.content_base64.as_bytes();
    let unpadded = encoded
        .strip_suffix(b"==")
        .or_else(|| encoded.strip_suffix(b"="))
        .unwrap_or(encoded);
    if !encoded.len().is_multiple_of(4) {
        return Err(InvalidSource);
    }
    let decoded_len = encoded.len() / 4 * 3 - (encoded.len() - unpadded.len());
    *remaining = remaining.checked_sub(decoded_len).ok_or(LimitExceeded)?;
    let decoded = STANDARD.decode(encoded).map_err(|_| InvalidSource)?;
    if decoded.len() != decoded_len {
        return Err(InvalidSource);
    }
    let mut digest = Sha1::new();
    digest.update(format!("blob {}\0", decoded.len()));
    digest.update(&decoded);
    if !digest
        .finalize()
        .iter()
        .zip(blob.sha.as_bytes().as_chunks::<2>().0)
        .all(|(byte, hex)| {
            const DIGITS: &[u8] = b"0123456789abcdef";
            *hex == [DIGITS[(byte >> 4) as usize], DIGITS[(byte & 15) as usize]]
        })
    {
        return Err(InvalidSource);
    }
    let text = String::from_utf8(decoded).map_err(|_| UnsupportedSource)?;
    if text
        .bytes()
        .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\n'))
    {
        return Err(UnsupportedSource);
    }
    Ok(text)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use revu_hosted_protocol::{RunIdentity, SourceFile};

    pub fn run() -> RunIdentity {
        RunIdentity {
            run_id: "00000000-0000-4000-8000-000000000001".into(),
            installation_id: 1,
            repository_id: 2,
            pr: 3,
            base: "a".repeat(40),
            head: "b".repeat(40),
        }
    }

    fn input() -> SourceInput {
        SourceInput {
            run: run(),
            merge_base: "a".repeat(40),
            files: vec![SourceFile {
                path: "x.txt".into(),
                kind: ChangeKind::Added,
                before: None,
                after: Some(Blob {
                    sha: "ce013625030ba8dba906f756967f9e9ca394464a".into(),
                    content_base64: "aGVsbG8K".into(),
                }),
                patch: "@@ -0,0 +1 @@\n+hello".into(),
            }],
        }
    }

    #[test]
    fn verifies_pinned_blob_and_renders_exact_independent_shape() {
        let source = input();
        let evidence = materialize(source.clone()).unwrap();
        assert_eq!(evidence.run, source.run);
        assert_eq!(
            evidence.diff,
            "diff --git a/x.txt b/x.txt\n--- /dev/null\n+++ b/x.txt\n@@ -0,0 +1 @@\n+hello\n"
        );
        let mut changed = source.clone();
        changed.files[0].after.as_mut().unwrap().sha = "c".repeat(40);
        assert_eq!(materialize(changed), Err(InvalidSource));
        let mut changed = source;
        changed.files[0].patch = "@@ -0,0 +1 @@\n+forged".into();
        assert_eq!(materialize(changed), Err(InvalidSource));
    }

    #[test]
    fn empty_files_render_as_headers_but_never_hide_content() {
        let empty = Blob {
            sha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391".into(),
            content_base64: String::new(),
        };
        let mut added = input();
        added.files[0].after = Some(empty.clone());
        added.files[0].patch.clear();
        assert_eq!(
            materialize(added.clone()).unwrap().diff,
            "diff --git a/x.txt b/x.txt\n--- /dev/null\n+++ b/x.txt\n"
        );
        let mut deleted = added.clone();
        deleted.files[0].kind = ChangeKind::Deleted;
        deleted.files[0].before = deleted.files[0].after.take();
        assert_eq!(
            materialize(deleted).unwrap().diff,
            "diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ /dev/null\n"
        );
        let mut unchanged = added.clone();
        unchanged.files[0].kind = ChangeKind::Modified;
        unchanged.files[0].before = Some(empty);
        assert_eq!(materialize(unchanged), Err(InvalidSource));
        let mut forged = added;
        forged.files[0].patch = "@@ -0,0 +1 @@\n+forged".into();
        assert_eq!(materialize(forged), Err(InvalidSource));
        let mut hidden = input();
        hidden.files[0].patch.clear();
        assert_eq!(materialize(hidden), Err(InvalidSource));
    }

    #[test]
    fn max_size_diff_can_end_with_an_empty_addition() {
        let first = "diff --git a/x.txt b/x.txt\n--- /dev/null\n+++ b/x.txt\n";
        let hunk = "@@ -0,0 +1 @@\n+";
        let last = "diff --git a/z.txt b/z.txt\n--- /dev/null\n+++ b/z.txt\n";
        let text = "x".repeat(MAX_DIFF_BYTES - first.len() - hunk.len() - last.len() - 1);
        let contents = format!("{text}\n");
        let mut digest = Sha1::new();
        digest.update(format!("blob {}\0", contents.len()));
        digest.update(&contents);

        let mut source = input();
        source.files[0].patch = format!("{hunk}{text}");
        source.files[0].after = Some(Blob {
            sha: digest
                .finalize()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
            content_base64: STANDARD.encode(&contents),
        });
        source.files.push(SourceFile {
            path: "z.txt".into(),
            kind: ChangeKind::Added,
            before: None,
            after: Some(Blob {
                sha: "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391".into(),
                content_base64: String::new(),
            }),
            patch: String::new(),
        });
        let evidence = materialize(source).unwrap();
        assert_eq!(evidence.diff.len(), MAX_DIFF_BYTES);
        assert_eq!(evidence.diff, format!("{first}{hunk}{contents}{last}"));
    }

    #[test]
    fn rejects_case_collisions_unsafe_paths_and_caps() {
        let mut source = input();
        let mut alias = source.files[0].clone();
        alias.path = "X.TXT".into();
        source.files.push(alias);
        assert_eq!(materialize(source), Err(UnsupportedSource));
        let mut source = input();
        source.files[0].path = "../escape".into();
        assert_eq!(materialize(source), Err(UnsupportedSource));
        let mut source = input();
        source.files[0].patch = "+".repeat(MAX_DIFF_BYTES);
        assert_eq!(materialize(source), Err(LimitExceeded));
        assert_eq!(
            blob(input().files.remove(0).after, &mut 5),
            Err(LimitExceeded)
        );
    }
}
