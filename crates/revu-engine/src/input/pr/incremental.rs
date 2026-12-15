//! Compare prior evidence while retaining unverifiable paths in scope.

use super::PreparePrOptions;
use crate::diff::parse::{changed_paths, parse_unified_diff};
use crate::input::git::local::{
    PrepareContext, PrepareError, comparison_changes, comparison_hunks, required,
};
use crate::input::git::{GitError, check_cancelled, is_git_object_id};
use revu_core::input::DiffHunk;
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PrScope {
    Full,
    Incremental,
}

#[derive(Debug)]
pub(super) struct Scoped {
    pub scope: PrScope,
    pub reason: String,
    pub hunks: Vec<DiffHunk>,
    pub files: Option<Vec<String>>,
    pub delta_hunks: Option<Vec<DiffHunk>>,
    pub unverifiable: Option<BTreeSet<String>>,
}

impl Scoped {
    pub fn full(hunks: &[DiffHunk], reason: impl Into<String>) -> Self {
        Self {
            scope: PrScope::Full,
            reason: reason.into(),
            hunks: hunks.to_vec(),
            files: None,
            delta_hunks: None,
            unverifiable: None,
        }
    }
}

pub(super) struct Comparison<'a> {
    pub cwd: &'a Path,
    pub base: &'a str,
    pub head: &'a str,
    pub tree: &'a str,
    pub blobs: Option<&'a BTreeMap<String, String>>,
    pub full_hunks: &'a [DiffHunk],
}

pub(super) fn scope(
    context: PrepareContext<'_>,
    current: Comparison<'_>,
    options: &PreparePrOptions<'_>,
) -> Result<Scoped, PrepareError> {
    let Comparison {
        cwd,
        base,
        head,
        tree,
        blobs,
        full_hunks,
    } = current;
    if options.full {
        return Ok(Scoped::full(full_hunks, "full requested"));
    }
    let Some(prior) = options.incremental_from.filter(|s| !s.is_empty()) else {
        return Ok(Scoped::full(full_hunks, "no prior head"));
    };
    if options
        .reviewed_tree_oid
        .is_some_and(|s| s.eq_ignore_ascii_case(tree))
    {
        return Ok(Scoped {
            scope: PrScope::Incremental,
            reason: "unchanged rewrite".into(),
            hunks: vec![],
            files: Some(vec![]),
            delta_hunks: Some(vec![]),
            unverifiable: Some(BTreeSet::new()),
        });
    }
    let same_base = options
        .reviewed_base_sha
        .is_some_and(|s| s.eq_ignore_ascii_case(base));
    let prior = prior.to_ascii_lowercase();
    if !is_git_object_id(&prior) {
        return Ok(Scoped::full(full_hunks, "prior head unverifiable"));
    }
    let probe = context.git.bytes(
        cwd,
        &[
            "rev-parse",
            "--quiet",
            "--verify",
            &format!("{prior}^{{object}}"),
        ],
        context.options,
    );
    match probe {
        Ok(Some(_)) => {
            let range = [prior.as_str(), head];
            let delta = comparison_hunks(context, cwd, &range)?;
            let added = full_added_lines(&delta);
            let hunks = full_hunks
                .iter()
                .filter(|hunk| {
                    added.get(&hunk.file).is_some_and(|lines| {
                        hunk.added_lines
                            .iter()
                            .any(|line| lines.binary_search(line).is_ok())
                    })
                })
                .cloned()
                .collect();
            let files = changed_paths(&comparison_changes(context, cwd, &range)?);
            return Ok(Scoped {
                scope: PrScope::Incremental,
                reason: if same_base {
                    "prior head available"
                } else {
                    "tree diff, history rewritten"
                }
                .into(),
                hunks,
                files: Some(files),
                delta_hunks: Some(delta),
                unverifiable: None,
            });
        }
        Err(GitError::Exit { code: 1, .. }) => (),
        Err(error) if error.is_cancelled() => return Err(error.into()),
        _ => return Ok(Scoped::full(full_hunks, "prior head unverifiable")),
    }
    if !same_base {
        return Ok(Scoped::full(
            full_hunks,
            "reviewed merge base unavailable, prior head missing",
        ));
    }
    let Some(reviewed) = options.reviewed_blobs.filter(|map| {
        map.iter()
            .all(|(path, oid)| valid_path(path) && is_git_object_id(oid))
    }) else {
        return Ok(Scoped::full(
            full_hunks,
            "reviewed blob evidence unavailable",
        ));
    };
    let Some(blobs) = blobs else {
        return Ok(Scoped::full(
            full_hunks,
            "reviewed blob evidence unavailable",
        ));
    };
    let mut files: Vec<_> = reviewed
        .keys()
        .chain(blobs.keys())
        .filter(|path| reviewed.get(*path) != blobs.get(*path))
        .cloned()
        .collect();
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    files.dedup();
    let hunks = full_hunks
        .iter()
        .filter(|hunk| reviewed.get(&hunk.file) != blobs.get(&hunk.file))
        .cloned()
        .collect();
    let mut delta_hunks = Vec::new();
    let mut unverifiable = BTreeSet::new();
    for file in &files {
        check_cancelled(context.options.cancelled)?;
        let comparison = reviewed
            .get(file)
            .zip(blobs.get(file))
            .map(|(old, new)| compare_blobs(context, cwd, old, new))
            .transpose();
        match comparison {
            Ok(Some(hunks)) => delta_hunks.extend(hunks.into_iter().map(|mut hunk| {
                hunk.file.clone_from(file);
                hunk
            })),
            Err(PrepareError::Git(error)) if error.is_cancelled() => return Err(error.into()),
            _ => {
                unverifiable.insert(file.clone());
            }
        }
    }
    Ok(Scoped {
        scope: PrScope::Incremental,
        reason: "prior head unavailable; compared blobs".into(),
        hunks,
        files: Some(files),
        delta_hunks: Some(delta_hunks),
        unverifiable: (!unverifiable.is_empty()).then_some(unverifiable),
    })
}

fn compare_blobs(
    context: PrepareContext<'_>,
    cwd: &Path,
    old: &str,
    new: &str,
) -> Result<Vec<DiffHunk>, PrepareError> {
    let diff = required(context.git.text(
        cwd,
        &[
            "diff",
            "--no-ext-diff",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            old,
            new,
            "--",
        ],
        context.options,
    )?)?;
    Ok(parse_unified_diff(&diff)?)
}

fn valid_path(path: &str) -> bool {
    !path.contains('\\') && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
}

pub(super) fn full_added_lines(hunks: &[DiffHunk]) -> BTreeMap<String, Vec<u64>> {
    let mut lines = BTreeMap::<String, Vec<u64>>::new();
    for hunk in hunks {
        lines
            .entry(hunk.file.clone())
            .or_default()
            .extend(&hunk.added_lines);
    }
    for nums in lines.values_mut() {
        nums.sort_unstable();
        nums.dedup();
    }
    lines
}
