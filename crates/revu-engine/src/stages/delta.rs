//! Conservative per-hunk classification for incremental fix verification.

use crate::diff::parse::hunk_geometry;
use revu_core::types::DiffHunk;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, BTreeSet, BinaryHeap},
};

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

/// Rows align with the input slice, including repeated hunks. Missing classes
/// never earn a light override; gate safety floors still apply to known rows.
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
    let mut by_file = BTreeMap::<&str, Vec<(u64, u64)>>::new();
    for fix in fixes.iter().filter(|fix| fix.next_start <= fix.next_end) {
        by_file.entry(fix.new_path).or_default().push((
            fix.next_start.saturating_sub(FIX_MARGIN),
            fix.next_end.saturating_add(FIX_MARGIN),
        ));
    }
    for spans in by_file.values_mut() {
        spans.sort_unstable();
        let mut max_end = 0;
        for (_, end) in spans {
            max_end = max_end.max(*end);
            *end = max_end;
        }
    }
    DeltaClassification {
        classes: hunks
            .iter()
            .map(|hunk| {
                classify(by_file.get(hunk.file.as_str()).is_some_and(|spans| {
                    changed_positions(hunk).is_some_and(|positions| {
                        positions.iter().all(|&line| {
                            spans
                                .partition_point(|&(start, _)| start <= line)
                                .checked_sub(1)
                                .is_some_and(|index| line <= spans[index].1)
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
    let mut by_file = BTreeMap::<&str, DeltaSpans>::new();
    for (index, hunk) in delta.iter().enumerate() {
        by_file
            .entry(&hunk.file)
            .or_default()
            .rows
            .push((hunk.new_start, hunk_end(hunk), index));
    }
    for spans in by_file.values_mut() {
        spans.rows.sort_unstable();
    }
    let mut order: Vec<_> = scoped.iter().enumerate().collect();
    order.sort_unstable_by_key(|(_, hunk)| (hunk.file.as_str(), hunk.new_start));
    let mut out = vec![DeltaClass::Substantive; scoped.len()];
    for (index, hunk) in order {
        if unverifiable_files.contains(&hunk.file) {
            continue;
        }
        if let Some(spans) = by_file.get_mut(hunk.file.as_str()) {
            out[index] = classify_scope(hunk, spans.overlapping(hunk), delta, &classes);
        }
    }
    DeltaClassification { classes: out }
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

#[derive(Default)]
struct DeltaSpans {
    rows: Vec<(u64, u64, usize)>,
    next: usize,
    active: BTreeSet<(u64, usize)>,
    ends: BinaryHeap<Reverse<(u64, u64, usize)>>,
}

impl DeltaSpans {
    // Queries for a file arrive in start order. Retire expired intervals once;
    // filter by start as query ends need not be monotonic.
    fn overlapping(&mut self, hunk: &DiffHunk) -> impl Iterator<Item = usize> + '_ {
        let end = hunk_end(hunk);
        while let Some(&(start, stop, index)) = self.rows.get(self.next) {
            if start > end {
                break;
            }
            self.next += 1;
            if stop >= hunk.new_start {
                self.active.insert((start, index));
                self.ends.push(Reverse((stop, start, index)));
            }
        }
        while let Some(&Reverse((stop, start, index))) = self.ends.peek() {
            if stop >= hunk.new_start {
                break;
            }
            self.ends.pop();
            self.active.remove(&(start, index));
        }
        self.active
            .range(..=(end, usize::MAX))
            .map(|&(_, index)| index)
    }
}

fn classify_scope(
    hunk: &DiffHunk,
    overlapping: impl Iterator<Item = usize>,
    delta: &[DiffHunk],
    classes: &DeltaClassification,
) -> DeltaClass {
    let mut change_count = 0;
    let mut positions = BTreeSet::new();
    for (count, index) in overlapping.enumerate() {
        if count >= MAX_CHANGES || !classes.light_override(index) {
            return DeltaClass::Substantive;
        }
        let Some(changes) = changed_positions(&delta[index]) else {
            return DeltaClass::Substantive;
        };
        change_count += changes.len();
        if change_count > MAX_CHANGES {
            return DeltaClass::Substantive;
        }
        positions.extend(changes);
    }
    classify(
        !positions.is_empty()
            && changed_positions(hunk)
                .is_some_and(|changes| changes.iter().all(|line| positions.contains(line))),
    )
}

fn changed_positions(hunk: &DiffHunk) -> Option<Vec<u64>> {
    let mut rows = hunk.text.lines();
    let header = hunk_geometry(rows.next()?, false).ok()??;
    if header.new_start != hunk.new_start || header.new_count != hunk.new_lines {
        return None;
    }
    let mut line = header.new_start;
    let (mut old, mut new) = (header.old_count, header.new_count);
    let mut positions = Vec::new();
    for row in rows {
        match row.as_bytes().first() {
            Some(b'+') => {
                new = new.checked_sub(1)?;
                positions.push(line);
                line += 1;
            }
            Some(b'-') => {
                old = old.checked_sub(1)?;
                positions.push(line);
            }
            Some(b' ') => {
                old = old.checked_sub(1)?;
                new = new.checked_sub(1)?;
                line += 1;
            }
            Some(b'\\') if row == "\\ No newline at end of file" => (),
            _ => return None,
        }
        if positions.len() > MAX_CHANGES {
            return None;
        }
    }
    (old == 0 && new == 0 && !positions.is_empty()).then_some(positions)
}
