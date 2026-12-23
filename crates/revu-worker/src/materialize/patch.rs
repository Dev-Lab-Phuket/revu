//! Validate the supplied hunks by walking both complete, immutable blobs.

const NO_NEWLINE: &str = "\\ No newline at end of file";

pub(super) fn matches(patch: &str, mut before: &str, mut after: &str) -> bool {
    let mut patch = patch.split('\n').peekable();
    let (mut old_cursor, mut new_cursor) = (0usize, 0usize);
    let mut has_hunk = false;
    while let Some(header) = patch.next() {
        let Some(((old_start, old_count), (new_start, new_count))) = header_ranges(header) else {
            return false;
        };
        let (Some(old_gap), Some(new_gap)) = (
            old_start.checked_sub(old_cursor),
            new_start.checked_sub(new_cursor),
        ) else {
            return false;
        };
        if old_gap != new_gap || (has_hunk && old_gap == 0) {
            return false;
        }
        for _ in 0..old_gap {
            if !matches!((take_line(&mut before), take_line(&mut after)), (Some(a), Some(b)) if a == b)
            {
                return false;
            }
        }
        let (mut old, mut new) = (old_count, new_count);
        let mut edited = false;
        while old > 0 || new > 0 {
            let Some(line) = patch.next() else {
                return false;
            };
            let Some((&tag, _)) = line.as_bytes().split_first() else {
                return false;
            };
            if !matches!(tag, b' ' | b'-' | b'+') {
                return false;
            }
            let no_newline = patch.peek() == Some(&NO_NEWLINE);
            if no_newline {
                patch.next();
            }
            let payload = &line[1..];
            if tag != b'+' {
                if old == 0 || !matches_line(take_line(&mut before), payload, no_newline) {
                    return false;
                }
                old -= 1;
            }
            if tag != b'-' {
                if new == 0 || !matches_line(take_line(&mut after), payload, no_newline) {
                    return false;
                }
                new -= 1;
            }
            edited |= tag != b' ';
        }
        if !edited {
            return false;
        }
        let (Some(next_old), Some(next_new)) = (
            old_start.checked_add(old_count),
            new_start.checked_add(new_count),
        ) else {
            return false;
        };
        (old_cursor, new_cursor) = (next_old, next_new);
        has_hunk = true;
    }
    has_hunk && before == after
}

fn take_line<'a>(rest: &mut &'a str) -> Option<&'a str> {
    if rest.is_empty() {
        return None;
    }
    let stop = rest.find('\n').map_or(rest.len(), |i| i + 1);
    let (line, remaining) = rest.split_at(stop);
    *rest = remaining;
    Some(line)
}

fn matches_line(line: Option<&str>, payload: &str, no_newline: bool) -> bool {
    line.is_some_and(|line| match line.strip_suffix('\n') {
        Some(line) => !no_newline && line == payload,
        None => no_newline && line == payload,
    })
}

type Range = (usize, usize);

fn header_ranges(header: &str) -> Option<(Range, Range)> {
    let (range, section) = header.strip_prefix("@@ -")?.split_once(" @@")?;
    if !section.is_empty() && !section.starts_with(' ') {
        return None;
    }
    if section.bytes().any(|b| b.is_ascii_control() && b != b'\t') {
        return None;
    }
    let (old, new) = range.split_once(" +")?;
    Some((parse_range(old)?, parse_range(new)?))
}

fn parse_range(value: &str) -> Option<Range> {
    fn number(s: &str) -> Option<usize> {
        if s.is_empty()
            || (s.len() > 1 && s.starts_with('0'))
            || !s.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        s.parse().ok()
    }
    let (start, count) = match value.split_once(',') {
        Some((start, count)) => (number(start)?, number(count)?),
        None => (number(value)?, 1),
    };
    Some((
        if count == 0 {
            start
        } else {
            start.checked_sub(1)?
        },
        count,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_multi_hunk_coverage_and_unchanged_gaps() {
        let before = "first\nold\ngap\ntail\n";
        let after = "first\nnew\ngap\ntail\nlast\n";
        let one = "@@ -2 +2 @@\n-old\n+new";
        let both = format!("{one}\n@@ -4,0 +5 @@\n+last");
        assert!(matches(&both, before, after));
        assert!(!matches(one, before, after));
        assert!(!matches(&both.replace("-4,0", "-3,0"), before, after));
        assert!(!matches(&both, &before.replace("gap", "other"), after));
        assert!(!matches(&both.replace("-old", "-forged"), before, after));
        assert!(!matches(&format!("{both}\n\n"), before, after));
    }

    #[test]
    fn exact_eof_and_no_newline_markers() {
        assert!(matches(
            "@@ -1 +0,0 @@\n-old\n\\ No newline at end of file",
            "old",
            ""
        ));
        assert!(matches(
            "@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new",
            "old",
            "new\n"
        ));
        assert!(!matches("@@ -1 +0,0 @@\n-old", "old", ""));
        assert!(!matches(
            "@@ -1 +0,0 @@\n-old\n\\ No newline at end of file",
            "old\n",
            ""
        ));
        assert!(!matches(
            "@@ -0,0 +1 @@\n+new\n\\ No newline at end of file\n\\ No newline at end of file",
            "",
            "new"
        ));
    }
}
