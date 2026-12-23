//! Controller-side hunk parser for independent changed-line evidence.

use super::{BAD_COMPARE, ChangeKind, HostedResult};
use serde_json::Value;
use std::collections::BTreeSet;

pub(super) fn added_head_lines(
    patch: &str,
    kind: ChangeKind,
    file: &Value,
) -> HostedResult<BTreeSet<u32>> {
    if patch
        .bytes()
        .any(|b| b.is_ascii_control() && !matches!(b, b'\t' | b'\n'))
    {
        return Err(BAD_COMPARE);
    }
    let additions = file["additions"].as_u64().ok_or(BAD_COMPARE)?;
    let deletions = file["deletions"].as_u64().ok_or(BAD_COMPARE)?;
    if file["changes"].as_u64() != additions.checked_add(deletions)
        || (additions == 0 && deletions == 0) != patch.is_empty()
        || (kind == ChangeKind::Modified && patch.is_empty())
        || (kind == ChangeKind::Added && deletions != 0)
        || (kind == ChangeKind::Deleted && additions != 0)
    {
        return Err(BAD_COMPARE);
    }
    let mut head = BTreeSet::new();
    if patch.is_empty() {
        return Ok(head);
    }
    let mut lines = patch.split('\n').peekable();
    let mut removed = 0;
    let (mut old_end, mut new_end) = (0, 0);
    let (mut old_eof, mut new_eof) = (false, false);
    let mut has_hunk = false;
    while let Some(header) = lines.next() {
        let header = header.strip_prefix("@@ -").ok_or(BAD_COMPARE)?;
        let (ranges, suffix) = header.split_once(" @@").ok_or(BAD_COMPARE)?;
        if !suffix.is_empty() && !suffix.starts_with(' ') {
            return Err(BAD_COMPARE);
        }
        let (old_range, new_range) = ranges.split_once(" +").ok_or(BAD_COMPARE)?;
        let (mut old, to_old) = range(old_range)?;
        let (mut new, to_new) = range(new_range)?;
        if old < old_end
            || new < new_end
            || old - old_end != new - new_end
            || (has_hunk && old == old_end)
            || old_eof
            || new_eof
            || (kind == ChangeKind::Added && (old != 0 || to_old != 0))
            || (kind == ChangeKind::Deleted && (new != 0 || to_new != 0))
        {
            return Err(BAD_COMPARE);
        }
        let mut changed = false;
        while old < to_old || new < to_new {
            let row = lines.next().ok_or(BAD_COMPARE)?;
            let (uses_old, uses_new) = match row.as_bytes().first() {
                Some(b' ') => (true, true),
                Some(b'-') => {
                    removed += 1;
                    changed = true;
                    (true, false)
                }
                Some(b'+') => {
                    head.insert(new.checked_add(1).ok_or(BAD_COMPARE)?);
                    changed = true;
                    (false, true)
                }
                _ => return Err(BAD_COMPARE),
            };
            if (uses_old && (old == to_old || old_eof)) || (uses_new && (new == to_new || new_eof))
            {
                return Err(BAD_COMPARE);
            }
            old += u32::from(uses_old);
            new += u32::from(uses_new);
            if lines.next_if_eq(&"\\ No newline at end of file").is_some() {
                old_eof |= uses_old;
                new_eof |= uses_new;
            }
        }
        if !changed {
            return Err(BAD_COMPARE);
        }
        (old_end, new_end) = (to_old, to_new);
        has_hunk = true;
    }
    if removed != deletions || head.len() as u64 != additions {
        return Err(BAD_COMPARE);
    }
    Ok(head)
}

/// Translate Git's range to zero-based half-open offsets. An empty range
/// starts at the offset after the preceding line (zero at start of file).
fn range(value: &str) -> HostedResult<(u32, u32)> {
    let (start, count) = value.split_once(',').unwrap_or((value, "1"));
    let start = number(start)?;
    let count = number(count)?;
    let offset = if count == 0 {
        start
    } else {
        start.checked_sub(1).ok_or(BAD_COMPARE)?
    };
    Ok((offset, offset.checked_add(count).ok_or(BAD_COMPARE)?))
}

fn number(value: &str) -> HostedResult<u32> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(BAD_COMPARE);
    }
    value.parse().map_err(|_| BAD_COMPARE)
}
