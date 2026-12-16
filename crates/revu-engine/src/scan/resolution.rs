//! Reanchor prior findings using only bounded, reproducible Git evidence.

use std::{
    collections::{BTreeMap, HashMap},
    ops::Range,
    path::Path,
};

use crate::{
    diff::parse::{hunk_geometry, parse_unified_diff, safe_source_path},
    input::{
        git::{Git, GitOptions, git_options, is_git_object_id},
        reviewed_source::REVIEWED_SOURCE_BYTES,
    },
    state::db::scan::{ScanFindingRow, ScanLocation},
};

use super::tree::{ScanTree, read_blob};

const MAX_ANCHORS: usize = 8;
const MAX_FATE_BYTES: usize = 3 * 1024 * 1024;
const MAX_MAP_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECORDS: usize = 5_000;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PathFate {
    Renamed(String),
    Deleted,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Resolution {
    Unchanged,
    Moved(ScanLocation),
    Fixed,
    Unavailable,
}

pub struct Evidence<'a> {
    pub git: &'a Git,
    pub root: &'a Path,
    pub tree: &'a ScanTree,
    pub cancelled: &'a dyn Fn() -> bool,
}

// Store only validated line counts and compact hunk geometry, never blob text.
#[derive(Default)]
pub(crate) struct EvidenceCache {
    lines: HashMap<String, Option<u64>>,
    maps: HashMap<String, HashMap<String, Option<RangeMap>>>,
    pairs: usize,
}

const MAX_CACHED_MAPS: usize = 128;
const MAX_CACHED_BLOBS: usize = 16_384;

impl Evidence<'_> {
    pub fn fates(&self, rows: &[&ScanFindingRow]) -> BTreeMap<String, BTreeMap<String, PathFate>> {
        let mut by_anchor = BTreeMap::new();
        for row in rows {
            if !self.tree.paths.contains_key(&row.finding.current.path)
                && is_git_object_id(&row.last_seen_head)
            {
                *by_anchor
                    .entry(row.last_seen_head.as_str())
                    .or_insert(0usize) += 1;
            }
        }
        let mut anchors: Vec<_> = by_anchor.into_iter().collect();
        anchors.sort_by_key(|(anchor, count)| (std::cmp::Reverse(*count), *anchor));
        let options = GitOptions {
            cancelled: Some(self.cancelled),
            ..git_options(MAX_FATE_BYTES)
        };
        anchors
            .into_iter()
            .take(MAX_ANCHORS)
            .filter_map(|(anchor, _)| {
                if self
                    .git
                    .resolve_commit(self.root, anchor, options)
                    .ok()?
                    .as_str()
                    != anchor
                {
                    return None;
                }
                let bytes = self
                    .git
                    .bytes(
                        self.root,
                        &[
                            "-c",
                            "diff.renames=true",
                            "-c",
                            "diff.renameLimit=20000",
                            "diff",
                            "--no-ext-diff",
                            "--find-renames=50%",
                            "--name-status",
                            "-z",
                            anchor,
                            &self.tree.head,
                            "--",
                        ],
                        options,
                    )
                    .ok()??;
                parse_fates(&bytes).map(|fates| (anchor.to_owned(), fates))
            })
            .collect()
    }

    pub fn resolve(
        &self,
        location: &ScanLocation,
        fate: Option<&PathFate>,
        complete: bool,
    ) -> Resolution {
        self.resolve_cached(&mut EvidenceCache::default(), location, fate, complete)
    }

    pub(crate) fn resolve_cached(
        &self,
        cache: &mut EvidenceCache,
        old: &ScanLocation,
        fate: Option<&PathFate>,
        complete: bool,
    ) -> Resolution {
        if (self.cancelled)() {
            return Resolution::Unavailable;
        }
        let end = old.end_line.unwrap_or(old.line);
        if !is_git_object_id(&old.blob)
            || !safe_source_path(&old.path)
            || old.line == 0
            || end < old.line
        {
            return Resolution::Unavailable;
        }
        let mut path = old.path.as_str();
        if !self.tree.paths.contains_key(path) {
            if let Some(PathFate::Renamed(target)) = fate {
                if !safe_source_path(target) {
                    return Resolution::Unavailable;
                }
                path = target;
            } else {
                match self.tree.blobs.get(&old.blob).map(Vec::as_slice) {
                    Some([only]) => path = only,
                    None | Some([]) if complete && fate == Some(&PathFate::Deleted) => {
                        return if self
                            .lines(cache, &old.blob)
                            .is_some_and(|lines| end <= lines)
                        {
                            Resolution::Fixed
                        } else {
                            Resolution::Unavailable
                        };
                    }
                    _ => return Resolution::Unavailable,
                }
            }
        }
        let Some(oid) = self.tree.paths.get(path) else {
            return Resolution::Unavailable;
        };
        let Some(new_lines) = self.lines(cache, oid) else {
            return Resolution::Unavailable;
        };
        if oid == &old.blob {
            if end > new_lines {
                return Resolution::Unavailable;
            }
            if path == old.path {
                return Resolution::Unchanged;
            }
            return Resolution::Moved(ScanLocation {
                path: path.into(),
                ..old.clone()
            });
        }
        if !self
            .lines(cache, &old.blob)
            .is_some_and(|count| end <= count)
        {
            return Resolution::Unavailable;
        }
        if cache.pairs >= MAX_CACHED_MAPS
            && !cache
                .maps
                .get(&old.blob)
                .is_some_and(|maps| maps.contains_key(oid))
        {
            cache.maps.clear();
            cache.pairs = 0;
        }
        let map = cache
            .maps
            .entry(old.blob.clone())
            .or_default()
            .entry(oid.clone())
            .or_insert_with(|| {
                cache.pairs += 1;
                self.range_map(&old.blob, oid)
            });
        let Some(map) = map else {
            return Resolution::Unavailable;
        };
        match map.reanchor(old.line, end, new_lines) {
            Some(Anchor::Deleted) if complete => Resolution::Fixed,
            Some(Anchor::Mapped(line, last)) => Resolution::Moved(ScanLocation {
                path: path.into(),
                blob: oid.clone(),
                line,
                end_line: old.end_line.map(|_| last),
            }),
            _ => Resolution::Unavailable,
        }
    }

    fn lines(&self, cache: &mut EvidenceCache, oid: &str) -> Option<u64> {
        if let Some(count) = cache.lines.get(oid) {
            return *count;
        }
        let count = read_blob(
            self.git,
            self.root,
            oid,
            REVIEWED_SOURCE_BYTES,
            self.cancelled,
        )
        .map(|text| line_count(&text));
        if cache.lines.len() == MAX_CACHED_BLOBS {
            cache.lines.clear();
        }
        cache.lines.insert(oid.into(), count);
        count
    }

    fn range_map(&self, old: &str, new: &str) -> Option<RangeMap> {
        let options = GitOptions {
            cancelled: Some(self.cancelled),
            ..git_options(MAX_MAP_BYTES)
        };
        let bytes = self
            .git
            .bytes(
                self.root,
                &[
                    "diff",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--no-color",
                    "-U0",
                    "--inter-hunk-context=0",
                    old,
                    new,
                ],
                options,
            )
            .ok()??;
        RangeMap::parse(std::str::from_utf8(&bytes).ok()?)
    }
}

struct RangeMap(Vec<Hunk>);

struct Hunk {
    old: Range<u64>,
    new_start: u64,
    deletion: bool,
    shift_after: i64,
}

enum Anchor {
    Deleted,
    Mapped(u64, u64),
}

impl RangeMap {
    fn parse(text: &str) -> Option<Self> {
        let parsed = parse_unified_diff(text).ok()?;
        if parsed.is_empty() || text.contains('\0') {
            return None;
        }
        let mut hunks = Vec::with_capacity(parsed.len());
        let (mut old_end, mut new_end, mut shift) = (0, 0, 0i64);
        for entry in parsed {
            let mut rows = entry.text.lines();
            let hunk = hunk_geometry(rows.next()?, false).ok()??;
            let (mut removed, mut added) = (0, 0);
            for row in rows {
                match row.as_bytes().first() {
                    Some(b'-') => removed += 1,
                    Some(b'+') => added += 1,
                    Some(b'\\') => {}
                    _ => return None,
                }
            }
            if hunk.old_start < old_end
                || hunk.new_start < new_end
                || removed != hunk.old_count
                || added != hunk.new_count
                || (removed == 0 && added == 0)
            {
                return None;
            }
            old_end = hunk.old_start + removed;
            new_end = hunk.new_start + added;
            shift = shift.checked_add(i64::try_from(added).ok()? - i64::try_from(removed).ok()?)?;
            hunks.push(Hunk {
                old: hunk.old_start..old_end,
                new_start: hunk.new_start.max(1),
                deletion: added == 0,
                shift_after: shift,
            });
        }
        Some(Self(hunks))
    }

    fn reanchor(&self, start: u64, end: u64, new_lines: u64) -> Option<Anchor> {
        let first = self.index(start);
        if self
            .0
            .get(first)
            .is_some_and(|h| h.old.contains(&start) && h.deletion)
        {
            let mut covered = start;
            for h in &self.0[first..] {
                if !h.deletion || !h.old.contains(&covered) {
                    break;
                }
                covered = h.old.end;
                if covered > end {
                    return Some(Anchor::Deleted);
                }
            }
            return None;
        }
        for h in self.0[first..].iter().take_while(|h| h.old.start <= end) {
            if !h.old.is_empty()
                && (h.deletion || h.old.end.min(end + 1) - h.old.start.max(start) > 1)
            {
                return None;
            }
            // Only hunk boundaries can change the ordering of mapped lines.
            for line in [
                h.old.start.saturating_sub(1),
                h.old.start,
                h.old.end.saturating_sub(1),
            ] {
                if (start..end).contains(&line) && self.line(line)? >= self.line(line + 1)? {
                    return None;
                }
            }
        }
        let (line, last) = (self.line(start)?, self.line(end)?);
        (line > 0 && line <= last && last <= new_lines).then_some(Anchor::Mapped(line, last))
    }

    fn index(&self, line: u64) -> usize {
        self.0
            .partition_point(|h| h.old.end <= line && h.old.start < line)
    }

    fn line(&self, line: u64) -> Option<u64> {
        let idx = self.index(line);
        if let Some(h) = self.0.get(idx).filter(|h| h.old.contains(&line)) {
            return Some(h.new_start);
        }
        let shift = idx.checked_sub(1).map_or(0, |i| self.0[i].shift_after);
        line.checked_add_signed(shift)
    }
}

pub fn parse_fates(bytes: &[u8]) -> Option<BTreeMap<String, PathFate>> {
    if bytes.len() > MAX_FATE_BYTES {
        return None;
    }
    let text = std::str::from_utf8(bytes).ok()?;
    let mut fates = BTreeMap::new();
    if text.is_empty() {
        return Some(fates);
    }
    let mut fields = text.strip_suffix('\0')?.split('\0');
    let mut seen = std::collections::HashSet::new();
    let mut count = 0;
    while let Some(status) = fields.next() {
        count += 1;
        if count > MAX_RECORDS {
            return None;
        }
        let (&kind, suffix) = status.as_bytes().split_first()?;
        if !kind.is_ascii_uppercase() || !suffix.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let from = fields.next().filter(|path| safe_source_path(path))?;
        if !seen.insert(from) {
            return None;
        }
        match kind {
            b'R' | b'C' => {
                if !(1..=3).contains(&suffix.len()) {
                    return None;
                }
                let to = fields.next().filter(|path| safe_source_path(path))?;
                if kind == b'R' {
                    fates.insert(from.to_owned(), PathFate::Renamed(to.to_owned()));
                }
            }
            b'D' if suffix.is_empty() => {
                fates.insert(from.to_owned(), PathFate::Deleted);
            }
            _ => {}
        }
    }
    Some(fates)
}

fn line_count(text: &str) -> u64 {
    text.split_terminator('\n').count() as u64
}
