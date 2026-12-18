//! Optional native excerpt highlighting; source text remains owned by the viewer.
mod catalog;
#[cfg(test)]
mod tests;

pub use catalog::{
    EXCLUDED, Grammar, QuerySource, canonical_filetype, entries, filetype_for_path, grammar,
    ref_query_closure,
};

use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
    sync::mpsc::{self, Receiver, Sender},
    thread,
};
use tree_sitter::{Language, Parser, Query, QueryCursor, StreamingIterator};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Highlight {
    Comment,
    Keyword,
    String,
    Number,
    Type,
    Function,
    Variable,
}
impl Highlight {
    fn capture(name: &str) -> Option<Self> {
        match name.split('.').next()? {
            "comment" => Some(Self::Comment),
            "keyword" => Some(Self::Keyword),
            "string" | "character" => Some(Self::String),
            "number" | "float" => Some(Self::Number),
            "type" | "constructor" => Some(Self::Type),
            "function" | "method" => Some(Self::Function),
            "variable" => Some(Self::Variable),
            _ => None,
        }
    }
    pub fn style(self, theme: &crate::theme::Theme) -> ratatui::style::Style {
        use ratatui::style::{Modifier, Style};
        let (token, modifier) = match self {
            Self::Comment => ("muted", Modifier::ITALIC),
            Self::Keyword => ("accent", Modifier::BOLD),
            Self::String => ("success", Modifier::empty()),
            Self::Number => ("warning", Modifier::empty()),
            Self::Type => ("info", Modifier::empty()),
            Self::Function => ("heading", Modifier::empty()),
            Self::Variable => ("fg", Modifier::empty()),
        };
        Style::default()
            .fg(theme.terminal(token))
            .add_modifier(modifier)
    }
}
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Span {
    pub bytes: Range<usize>,
    pub style: Highlight,
}

/// Style a UTF-8 line or visual fragment without altering its bytes. The viewer
/// still owns gutter text, screen wrapping, scroll position, and range cues.
pub fn styled_line<'a>(
    source: &'a str,
    fragment: Range<usize>,
    spans: &[Span],
    theme: &crate::theme::Theme,
) -> Option<ratatui::text::Line<'a>> {
    use ratatui::text::{Line, Span as CellSpan};
    source.get(fragment.clone())?;
    let mut cells = Vec::new();
    let mut cursor = fragment.start;
    for span in spans {
        let lo = span.bytes.start.max(cursor);
        let hi = span.bytes.end.min(fragment.end);
        if lo >= hi {
            continue;
        }
        if cursor < lo {
            cells.push(CellSpan::raw(source.get(cursor..lo)?));
        }
        cells.push(CellSpan::styled(
            source.get(lo..hi)?,
            span.style.style(theme),
        ));
        cursor = hi;
    }
    if cursor < fragment.end {
        cells.push(CellSpan::raw(source.get(cursor..fragment.end)?));
    }
    Some(Line::from(cells))
}

pub struct Loaded {
    language: Language,
    queries: Vec<Query>,
}
impl Loaded {
    pub fn new(grammar: &Grammar) -> Result<Self, String> {
        if grammar.queries.is_empty() {
            return Err("required highlight queries missing".into());
        }
        let required = ref_query_closure(grammar.id).ok_or("unknown grammar")?;
        if required.iter().any(|id| {
            let name = if *id == "tsx" { "typescript" } else { *id };
            !grammar.queries.iter().any(|part| part.name == name)
        }) {
            return Err("required highlight queries missing".into());
        }
        let language = (grammar.language)();
        let mut names = BTreeSet::new();
        let queries = grammar
            .queries
            .iter()
            .map(|part| {
                if part.text.trim().is_empty() || !names.insert(part.name) {
                    return Err(format!("invalid required query {}", part.name));
                }
                let query = Query::new(&language, part.text)
                    .map_err(|error| format!("{}: {error}", part.name))?;
                if query.pattern_count() == 0 {
                    return Err(format!("empty required query {}", part.name));
                }
                Ok(query)
            })
            .collect::<Result<Vec<_>, String>>()?;
        let mut parser = Parser::new();
        parser
            .set_language(&language)
            .map_err(|error| error.to_string())?;
        Ok(Self { language, queries })
    }

    pub fn highlight(&self, source: &str) -> Vec<Span> {
        let mut parser = Parser::new();
        if parser.set_language(&self.language).is_err() {
            return Vec::new();
        }
        let Some(tree) = parser.parse(source, None) else {
            return Vec::new();
        };
        let mut captures = Vec::new();
        for query in &self.queries {
            let mut cursor = QueryCursor::new();
            let mut matched = cursor.captures(query, tree.root_node(), source.as_bytes());
            while let Some((item, index)) = matched.next() {
                let capture = item.captures()[*index];
                let bytes = capture.node.byte_range();
                if !bytes.is_empty()
                    && let Some(style) =
                        Highlight::capture(query.capture_names()[capture.index as usize])
                {
                    captures.push((bytes, style, item.pattern_index));
                }
            }
        }
        normalize(captures)
    }
}

/// Flatten overlapping captures; a more specific node wins, then the later
/// query/pattern. Offsets are into the original source, never regenerated text.
fn normalize(captures: Vec<(Range<usize>, Highlight, usize)>) -> Vec<Span> {
    let mut events: BTreeMap<usize, Vec<(bool, usize)>> = BTreeMap::new();
    for (index, (bytes, _, _)) in captures.iter().enumerate() {
        events.entry(bytes.start).or_default().push((true, index));
        events.entry(bytes.end).or_default().push((false, index));
    }
    let mut spans: Vec<Span> = Vec::new();
    let mut active = BTreeSet::new();
    let mut previous = 0;
    for (offset, changes) in events {
        if let Some(&(_, _, index)) = active.last() {
            let (_, style, _) = captures[index];
            if let Some(last) = spans
                .last_mut()
                .filter(|last| last.style == style && last.bytes.end == previous)
            {
                last.bytes.end = offset;
            } else {
                spans.push(Span {
                    bytes: previous..offset,
                    style,
                });
            }
        }
        for (start, index) in changes {
            let (bytes, _, pattern) = &captures[index];
            let rank = (std::cmp::Reverse(bytes.len()), *pattern, index);
            if start {
                active.insert(rank);
            } else {
                active.remove(&rank);
            }
        }
        previous = offset;
    }
    spans
}

enum Entry {
    Loading,
    Ready(Loaded),
    Failed,
}
type Completion = (&'static str, Result<Loaded, String>);
type Loader = fn(&Grammar) -> Result<Loaded, String>;

/// Per-viewer cache. It publishes grammar readiness only, never replacement
/// excerpts: redraw should always read the viewer's *current* selection.
pub struct Session {
    entries: BTreeMap<&'static str, Entry>,
    send: Sender<Completion>,
    receive: Receiver<Completion>,
    load: Loader,
}
impl Default for Session {
    fn default() -> Self {
        Self::with_loader(Loaded::new)
    }
}
impl Session {
    pub fn with_loader(load: Loader) -> Self {
        let (send, receive) = mpsc::channel();
        Self {
            entries: BTreeMap::new(),
            send,
            receive,
            load,
        }
    }
    pub fn poll(&mut self) -> bool {
        let mut updated = false;
        while let Ok((id, result)) = self.receive.try_recv() {
            if matches!(self.entries.get(id), Some(Entry::Loading)) {
                updated |= result.is_ok();
                self.entries
                    .insert(id, result.map_or(Entry::Failed, Entry::Ready));
            }
        }
        updated
    }
    /// `None` means render the same excerpt as plain text for this frame.
    pub fn spans(&mut self, path: &str, source: &str) -> Option<Vec<Span>> {
        let grammar = grammar(filetype_for_path(path)?)?;
        match self.entries.entry(grammar.id) {
            std::collections::btree_map::Entry::Occupied(entry) => match entry.get() {
                Entry::Ready(loaded) => Some(loaded.highlight(source)),
                _ => None,
            },
            std::collections::btree_map::Entry::Vacant(entry) => {
                let (send, load) = (self.send.clone(), self.load);
                let started = thread::Builder::new()
                    .name(format!("revu-parser-{}", grammar.id))
                    .spawn(move || {
                        let _ = send.send((grammar.id, load(grammar)));
                    });
                entry.insert(if started.is_ok() {
                    Entry::Loading
                } else {
                    Entry::Failed
                });
                None
            }
        }
    }
}
