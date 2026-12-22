//! Conservative literal discovery from the old and new views of filtered hunks.
use crate::{
    context::process::{Cancel, check},
    diff::parse::hunk_geometry,
};
use revu_core::types::DiffHunk;
use std::{io, ops::Range};

mod graphql;
mod http_path;
mod script;

use graphql::graphql_targets;
pub(crate) use http_path::MAX_HTTP_PATH_BYTES;
pub(super) use script::{SCRIPT_EXTENSIONS, is_script, script_targets};

pub(super) fn changed_targets(
    hunks: &[&DiffHunk],
    file: &str,
    graphql: bool,
    cancel: Cancel<'_>,
    mut add: impl FnMut(&str),
) -> io::Result<()> {
    for side in ['+', '-'] {
        let scan =
            |source: &str, changed: &[Range<usize>], at_file_start, add: &mut dyn FnMut(&str)| {
                if changed.is_empty() {
                    return Ok(());
                }
                let touches_change = |start, end| {
                    let index = changed.partition_point(|range| range.end <= start);
                    changed.get(index).is_some_and(|range| range.start < end)
                };
                if graphql {
                    graphql_targets(source, 0, at_file_start, cancel, |name, start, end| {
                        if touches_change(start, end) {
                            add(name);
                        }
                    })
                } else {
                    let mut candidates = Vec::new();
                    let comment_end =
                        script_targets(source, file, cancel, true, |name, range, _| {
                            if touches_change(range.start, range.end) {
                                candidates.push((name.to_owned(), range.start));
                            }
                        })?;
                    for (name, start) in candidates {
                        if start >= comment_end {
                            add(&name);
                        }
                    }
                    Ok(())
                }
            };
        let mut source = String::new();
        let mut changed = Vec::<Range<usize>>::new();
        let mut next_line = None;
        let mut at_file_start = false;
        for hunk in hunks {
            check(cancel)?;
            let coordinates = hunk
                .text
                .lines()
                .next()
                .and_then(|header| hunk_geometry(header, false).ok().flatten())
                .map(|g| {
                    if side == '+' {
                        (g.new_start, g.new_count)
                    } else {
                        (g.old_start, g.old_count)
                    }
                });
            if coordinates.is_some_and(|(_, count)| count == 0) {
                continue;
            }
            let start_line = coordinates.map(|(start, _)| start);
            // A gap could open or close selections, arguments or strings.
            // Only join hunks whose visible lines are contiguous on this side.
            if !graphql || next_line.is_none() || next_line != start_line {
                scan(&source, &changed, at_file_start, &mut add)?;
                source.clear();
                changed.clear();
                at_file_start = start_line == Some(1);
            }
            let mut visible = 0;
            for row in hunk.text.lines() {
                check(cancel)?;
                if let Some(body) = row.strip_prefix(side) {
                    let start = source.len();
                    let end = start + body.len() + 1;
                    if let Some(last) = changed.last_mut().filter(|range| range.end == start) {
                        last.end = end;
                    } else {
                        changed.push(start..end);
                    }
                    source.push_str(body);
                    source.push('\n');
                    visible += 1;
                } else if let Some(body) = row.strip_prefix(' ') {
                    source.push_str(body);
                    source.push('\n');
                    visible += 1;
                }
            }
            next_line = coordinates
                .filter(|&(_, count)| count == visible)
                .map(|(start, count)| start + count);
        }
        scan(&source, &changed, at_file_start, &mut add)?;
    }
    Ok(())
}
