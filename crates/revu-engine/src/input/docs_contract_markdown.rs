//! Positioned GFM structure for documentation claims.
use std::collections::BTreeSet;

use markdown::{ParseOptions, mdast::Node, to_mdast};
use regex::Regex;
use revu_core::control::js_whitespace;

const MAX_BYTES: usize = 256 * 1024;
const MAX_VISITS: usize = 8192;

pub fn markdown_prose_lines(
    rows: &[(u64, &str)],
    excluded: &Regex,
    mut omit: impl FnMut(&'static str, usize),
) -> BTreeSet<u64> {
    match extract(rows, excluded, &mut omit) {
        Ok(lines) => lines,
        Err(reason) => {
            omit(reason, 1);
            BTreeSet::new()
        }
    }
}

fn trim(text: &str) -> &str {
    text.trim_matches(js_whitespace)
}

fn extract(
    rows: &[(u64, &str)],
    excluded: &Regex,
    omit: &mut impl FnMut(&'static str, usize),
) -> Result<BTreeSet<u64>, &'static str> {
    let mut bytes = 0;
    for (index, &(line, text)) in rows.iter().enumerate() {
        if line != index as u64 + 1 {
            return Err("markdown_position_unmapped");
        }
        bytes += text.len() + usize::from(index > 0);
        if bytes > MAX_BYTES {
            return Err("markdown_bytes");
        }
    }
    let mut source = rows.iter().map(|row| row.1).collect::<Vec<_>>().join("\n");
    if let Some(marker) = rows
        .first()
        .map(|row| row.1.trim_end_matches(js_whitespace))
        .filter(|marker| matches!(*marker, "---" | "+++"))
    {
        let end = rows
            .iter()
            .enumerate()
            .skip(1)
            .find(|(_, row)| trim(row.1) == marker)
            .map(|(index, _)| index)
            .ok_or("unterminated_front_matter")?;
        let length = rows[..=end]
            .iter()
            .map(|row| row.1.len() + 1)
            .sum::<usize>()
            .min(source.len());
        // markdown-rs reports byte columns, so preserve byte widths rather than UTF-16 widths.
        let masked = source.as_bytes()[..length]
            .iter()
            .map(|&byte| {
                if matches!(byte, b'\r' | b'\n') {
                    char::from(byte)
                } else {
                    ' '
                }
            })
            .collect::<String>();
        source.replace_range(..length, &masked);
    }
    let mut blank_after = vec![rows.len() + 1; rows.len()];
    let mut next_blank = rows.len() + 1;
    for (index, row) in rows.iter().enumerate().rev() {
        blank_after[index] = next_blank;
        if trim(row.1).is_empty() {
            next_blank = index + 1;
        }
    }
    let tree = to_mdast(&source, &ParseOptions::gfm()).map_err(|_| "markdown_parse_failed")?;
    let mut validation = vec![&tree];
    let mut visits = 0;
    let mut hidden_from = rows.len() + 1;
    while let Some(node) = validation.pop() {
        visits += 1;
        if visits > MAX_VISITS {
            return Err("markdown_traversal_limit");
        }
        let (start, _) = span(node, rows)?;
        if let Node::Html(html) = node
            && html
                .value
                .rsplit_once("<!--")
                .is_some_and(|(_, tail)| !tail.contains("-->"))
        {
            hidden_from = hidden_from.min(start);
        }
        validation.extend(children(node));
    }
    if hidden_from <= rows.len() {
        omit("markdown_unterminated_comment", 1);
    }
    let mut scopes = vec![Scope::default()];
    let mut work = vec![(&tree, 0)];
    let mut eligible = BTreeSet::new();
    while let Some((node, index)) = work.pop() {
        let (start, end) = span(node, rows)?;
        let scope = &mut scopes[index];
        match node {
            Node::Root(_) | Node::Blockquote(_) => {
                let child_scope = if matches!(node, Node::Blockquote(_)) {
                    let inherited = scope.excluded();
                    scopes.push(Scope {
                        inherited,
                        ..Scope::default()
                    });
                    scopes.len() - 1
                } else {
                    index
                };
                work.extend(
                    children(node)
                        .iter()
                        .rev()
                        .map(|child| (child, child_scope)),
                );
            }
            Node::List(_) | Node::Html(_) => {
                scope.adjacent_until = if trim(rows[end - 1].1).is_empty() {
                    end
                } else {
                    blank_after[end - 1]
                };
                if matches!(node, Node::List(_)) {
                    omit("unsupported_list_structure", 1);
                }
            }
            Node::Heading(heading) => {
                let inline = inspect_inline(node, rows, true)?;
                while scope
                    .headings
                    .last()
                    .is_some_and(|&(depth, _)| depth >= heading.depth)
                {
                    scope.headings.pop();
                }
                scope
                    .headings
                    .push((heading.depth, excluded.is_match(&inline.visible)));
            }
            Node::Paragraph(_) if !scope.excluded() => {
                let inline = inspect_inline(node, rows, false)?;
                for line in start..=end {
                    if line >= hidden_from
                        || inline.blocked.contains(&line)
                        || !inline.ordinary.contains(&line)
                    {
                        continue;
                    }
                    if line < scope.adjacent_until {
                        omit("markdown_adjacent_structure", 1);
                    } else {
                        eligible.insert(line as u64);
                    }
                }
            }
            _ => {}
        }
    }
    Ok(eligible)
}

#[derive(Default)]
struct Scope {
    inherited: bool,
    headings: Vec<(u8, bool)>,
    adjacent_until: usize,
}
impl Scope {
    fn excluded(&self) -> bool {
        self.inherited || self.headings.iter().any(|&(_, excluded)| excluded)
    }
}

fn children(node: &Node) -> &[Node] {
    node.children().map_or(&[], Vec::as_slice)
}

fn span(node: &Node, rows: &[(u64, &str)]) -> Result<(usize, usize), &'static str> {
    let reason = "markdown_position_unmapped";
    let pos = node.position().ok_or(reason)?;
    let valid_point = |line: usize, column: usize| {
        line > 0
            && rows
                .get(line - 1)
                .is_some_and(|row| column > 0 && column <= row.1.len() + 1)
    };
    if pos.end.line < pos.start.line
        || !valid_point(pos.start.line, pos.start.column)
        || !valid_point(pos.end.line, pos.end.column)
    {
        return Err(reason);
    }
    Ok((pos.start.line, pos.end.line))
}

#[derive(Default)]
struct Inline {
    visible: String,
    ordinary: BTreeSet<usize>,
    blocked: BTreeSet<usize>,
}

fn inspect_inline(
    node: &Node,
    rows: &[(u64, &str)],
    heading: bool,
) -> Result<Inline, &'static str> {
    let mut inline = Inline::default();
    let mut pending: Vec<_> = children(node).iter().rev().collect();
    while let Some(child) = pending.pop() {
        let (start, end) = span(child, rows)?;
        match child {
            Node::InlineCode(code) if start == end => inline.visible.push_str(&code.value),
            Node::Link(_) | Node::LinkReference(_) if heading => {
                pending.extend(children(child).iter().rev())
            }
            Node::Image(image) if heading => inline.visible.push_str(&image.alt),
            Node::ImageReference(image) if heading => inline.visible.push_str(&image.alt),
            Node::Html(_)
            | Node::Link(_)
            | Node::LinkReference(_)
            | Node::Image(_)
            | Node::ImageReference(_)
            | Node::FootnoteReference(_) => inline.blocked.extend(start..=end),
            Node::InlineCode(code) => {
                inline.blocked.extend(start..=end);
                inline.visible.push_str(&code.value);
            }
            Node::Text(text) => {
                inline.visible.push_str(&text.value);
                if text.value.bytes().any(|byte| byte.is_ascii_alphabetic()) {
                    let pos = child.position().ok_or("markdown_position_unmapped")?;
                    for line in start..=end {
                        let raw = rows[line - 1].1.as_bytes();
                        let left = if line == start {
                            pos.start.column - 1
                        } else {
                            0
                        };
                        let right = if line == end {
                            pos.end.column - 1
                        } else {
                            raw.len()
                        };
                        if raw
                            .get(left..right)
                            .is_some_and(|bytes| bytes.iter().any(u8::is_ascii_alphabetic))
                        {
                            inline.ordinary.insert(line);
                        }
                    }
                }
            }
            _ => pending.extend(children(child).iter().rev()),
        }
    }
    Ok(inline)
}
