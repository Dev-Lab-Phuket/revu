//! Conservative per-hunk classification for incremental fix verification.

use crate::diff::parse::hunk_geometry;
use revu_core::types::DiffHunk;
use std::collections::{BTreeMap, BTreeSet};

const MAX_CHANGES: usize = 20;
const FIX_MARGIN: u64 = 10;

/// Location established by fix-check preparation, in the new revision.
#[derive(Clone, Copy, Debug)]
pub struct FixLocation<'a> {
    pub new_path: &'a str,
    pub next_start: u64,
    pub next_end: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeltaClass {
    FixLocal,
    Substantive,
}

/// Rows align with the input slice, including repeated hunks.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DeltaClassification {
    pub classes: Vec<DeltaClass>,
}

impl DeltaClassification {
    pub fn light_override(&self, hunk_index: usize) -> bool {
        self.classes.get(hunk_index) == Some(&DeltaClass::FixLocal)
    }
}

pub fn classify_delta_hunks(hunks: &[DiffHunk], fixes: &[FixLocation<'_>]) -> DeltaClassification {
    let mut by_file = BTreeMap::<&str, Vec<_>>::new();
    for fix in fixes {
        by_file.entry(fix.new_path).or_default().push(fix);
    }
    DeltaClassification {
        classes: hunks
            .iter()
            .map(|hunk| {
                classify(by_file.get(hunk.file.as_str()).is_some_and(|fixes| {
                    changed_positions(hunk).is_some_and(|positions| {
                        positions.iter().all(|&line| {
                            fixes.iter().any(|fix| {
                                line >= fix.next_start.saturating_sub(FIX_MARGIN)
                                    && line <= fix.next_end.saturating_add(FIX_MARGIN)
                            })
                        })
                    })
                }))
            })
            .collect(),
    }
}

pub fn classify_scoped_delta_hunks(
    scoped: &[DiffHunk],
    delta: &[DiffHunk],
    fixes: &[FixLocation<'_>],
    unverifiable_files: &BTreeSet<String>,
) -> DeltaClassification {
    let classes = classify_delta_hunks(delta, fixes);
    let mut by_file = BTreeMap::<&str, Vec<_>>::new();
    for (index, hunk) in delta.iter().enumerate() {
        by_file
            .entry(&hunk.file)
            .or_default()
            .push((hunk.new_start, hunk_end(hunk), index));
    }
    // Prefix maxima make disjoint hunks cheap to skip without reordering the queries.
    for spans in by_file.values_mut() {
        spans.sort_unstable();
        let mut max_end = 0;
        for (_, end, _) in spans {
            max_end = max_end.max(*end);
            *end = max_end;
        }
    }
    DeltaClassification {
        classes: scoped
            .iter()
            .map(|hunk| {
                if unverifiable_files.contains(&hunk.file) {
                    return DeltaClass::Substantive;
                }
                let Some(spans) = by_file.get(hunk.file.as_str()) else {
                    return DeltaClass::Substantive;
                };
                let first = spans.partition_point(|&(_, max_end, _)| max_end < hunk.new_start);
                let end = hunk_end(hunk);
                let overlapping = spans[first..]
                    .iter()
                    .take_while(|&&(start, _, _)| start <= end)
                    .map(|&(_, _, index)| index)
                    .filter(|&index| hunk_end(&delta[index]) >= hunk.new_start);
                classify(scope_is_fix_local(hunk, overlapping, delta, &classes))
            })
            .collect(),
    }
}

fn classify(local: bool) -> DeltaClass {
    if local {
        DeltaClass::FixLocal
    } else {
        DeltaClass::Substantive
    }
}

fn hunk_end(hunk: &DiffHunk) -> u64 {
    hunk.new_start
        .saturating_add(hunk.new_lines.saturating_sub(1))
}

fn scope_is_fix_local(
    hunk: &DiffHunk,
    overlapping: impl Iterator<Item = usize>,
    delta: &[DiffHunk],
    classes: &DeltaClassification,
) -> bool {
    let Some(changes) = changed_positions(hunk) else {
        return false;
    };
    let mut positions = Vec::new();
    for index in overlapping {
        if !classes.light_override(index) {
            return false;
        }
        positions.extend(changed_positions(&delta[index]).expect("classified fix-local hunk"));
        if positions.len() > MAX_CHANGES {
            return false;
        }
    }
    changes.iter().all(|line| positions.contains(line))
}

fn changed_positions(hunk: &DiffHunk) -> Option<Vec<u64>> {
    let mut rows = hunk.text.lines();
    let mut line = hunk_geometry(rows.next()?, false).ok()??.new_start;
    let mut positions = Vec::new();
    for row in rows {
        match row.as_bytes().first() {
            Some(b'+') => {
                positions.push(line);
                line += 1;
            }
            Some(b'-') => positions.push(line),
            Some(b'\\') => (),
            _ => line += 1,
        }
        if positions.len() > MAX_CHANGES {
            return None;
        }
    }
    (!positions.is_empty()).then_some(positions)
}
