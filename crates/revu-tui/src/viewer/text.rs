use crate::theme::Theme;
use ratatui::{
    style::{Modifier, Style},
    text::{Line, Span},
};

/// A logical presentation row; wrap and clip without losing semantic styling.
#[derive(Clone, Debug, Default)]
pub struct StyledLine {
    pub text: String,
    pub fg: Option<&'static str>,
    pub bg: Option<&'static str>,
    pub bold: bool,
    wrapping: Wrapping,
}

#[derive(Clone, Copy, Debug, Default)]
enum Wrapping {
    #[default]
    Prose,
    Preserve,
    Quote,
}

impl From<String> for StyledLine {
    fn from(text: String) -> Self {
        Self {
            text,
            ..Self::default()
        }
    }
}

impl From<&str> for StyledLine {
    fn from(text: &str) -> Self {
        text.to_owned().into()
    }
}

impl StyledLine {
    pub fn fg(mut self, token: &'static str) -> Self {
        self.fg = Some(token);
        self
    }
    pub fn selected(mut self) -> Self {
        self.fg = Some("selection_fg");
        self.bg = Some("selection_bg");
        self
    }
    pub fn bold(mut self, bold: bool) -> Self {
        self.bold = bold;
        self
    }
    /// Evidence and editable values must retain spaces at physical row boundaries.
    pub fn preserve_whitespace(mut self) -> Self {
        self.wrapping = Wrapping::Preserve;
        self
    }
    /// Mark quote rows, even when colour is unavailable.
    pub fn quoted(mut self) -> Self {
        self.wrapping = Wrapping::Quote;
        self
    }
    pub fn wrap(&self, limit: usize) -> Vec<Self> {
        let rows = match self.wrapping {
            Wrapping::Prose => wrap(&self.text, limit),
            Wrapping::Preserve => wrap_preserving(&self.text, limit, ""),
            Wrapping::Quote => {
                // Leave room for the payload even in a very narrow terminal.
                let prefix = match limit {
                    0..=1 => "",
                    2..=3 => ">",
                    _ => "> ",
                };
                wrap_preserving(&self.text, limit, prefix)
            }
        };
        rows.into_iter()
            .map(|text| Self {
                text,
                wrapping: Wrapping::Preserve,
                ..self.clone()
            })
            .collect()
    }
    pub fn render(&self, theme: Option<&Theme>, limit: usize) -> Line<'static> {
        let mut text = clip(
            &self
                .text
                .chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>(),
            limit,
            false,
        );
        let mut style = Style::default();
        if let Some(theme) = theme {
            style = style.fg(theme.terminal(self.fg.unwrap_or("fg")));
            if let Some(bg) = self.bg {
                style = style.bg(theme.terminal(bg));
                text = pad(&text, limit);
            }
        }
        if self.bold {
            style = style.add_modifier(Modifier::BOLD);
        }
        Line::from(Span::styled(text, style))
    }
}

pub fn styled_rows(lines: &[StyledLine], limit: usize) -> Vec<StyledLine> {
    lines.iter().flat_map(|line| line.wrap(limit)).collect()
}

pub fn width(text: &str) -> usize {
    Span::raw(text).width()
}

pub fn clip(text: &str, limit: usize, ellipsis: bool) -> String {
    if limit == 0 {
        return String::new();
    }
    let span = Span::raw(text);
    if span.width() <= limit {
        return text.into();
    }
    let limit = limit - usize::from(ellipsis);
    let mut used = 0;
    let mut out = String::new();
    for cell in span.styled_graphemes(Style::default()) {
        used += width(cell.symbol);
        if used > limit {
            break;
        }
        out.push_str(cell.symbol);
    }
    if ellipsis {
        out.push('…');
    }
    out
}

pub fn wrap(text: &str, limit: usize) -> Vec<String> {
    if limit == 0 {
        return vec![];
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = Vec::new();
    for segment in normalized.split('\n') {
        if width(segment) <= limit {
            out.push(segment.into());
            continue;
        }
        let before = out.len();
        let content = segment.trim_start_matches(' ');
        let indent = segment.len() - content.len();
        out.extend(std::iter::repeat_n(" ".repeat(limit), indent / limit));
        let mut cells = indent % limit;
        let mut line = " ".repeat(cells);
        for (index, word) in content.split(' ').enumerate() {
            // The first word starts immediately after the indentation, even if
            // it needs to be hard-wrapped into the remaining cells.
            if index > 0 && cells > 0 {
                if cells + 1 + width(word) > limit {
                    out.push(std::mem::take(&mut line));
                    cells = 0;
                } else {
                    line.push(' ');
                    cells += 1;
                }
            }
            let span = Span::raw(word);
            for cell in span.styled_graphemes(Style::default()) {
                let w = width(cell.symbol);
                if w > limit {
                    continue;
                }
                if cells + w > limit {
                    out.push(std::mem::take(&mut line));
                    cells = 0;
                }
                line.push_str(cell.symbol);
                cells += w;
            }
        }
        if !line.is_empty() || out.len() == before {
            out.push(line);
        }
    }
    out
}

// Unlike prose wrapping, split evidence only at grapheme boundaries. Each
// continuation keeps the structural prefix (if any) and semantic style,
// separating the prefix when a grapheme needs the full viewport.
fn wrap_preserving(text: &str, limit: usize, prefix: &str) -> Vec<String> {
    let budget = limit.saturating_sub(width(prefix));
    if budget == 0 {
        return vec![];
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = Vec::new();
    for segment in normalized.split('\n') {
        // Tabs have no stable terminal cell width: display them as spaces. Never
        // send other control characters to the terminal.
        let safe: String = segment
            .replace('\t', "    ")
            .chars()
            .filter(|ch| !ch.is_control())
            .collect();
        let before = out.len();
        let mut line = prefix.to_owned();
        let mut cells = 0;
        for cell in Span::raw(safe).styled_graphemes(Style::default()) {
            let w = width(cell.symbol);
            if w > limit {
                continue;
            }
            if w > budget {
                // The grapheme fits the viewport, but not alongside the marker.
                if line != prefix {
                    out.push(std::mem::replace(&mut line, prefix.to_owned()));
                }
                out.push(prefix.to_owned());
                out.push(cell.symbol.to_owned());
                cells = 0;
                continue;
            }
            if cells + w > budget {
                out.push(std::mem::replace(&mut line, prefix.to_owned()));
                cells = 0;
            }
            line.push_str(cell.symbol);
            cells += w;
        }
        if line != prefix || out.len() == before {
            out.push(line);
        }
    }
    out
}

pub(super) fn pad(text: &str, min: usize) -> String {
    format!("{text}{}", " ".repeat(min.saturating_sub(width(text))))
}

#[cfg(test)]
#[test]
fn tui_render_styled_wrap_preserves_indentation_and_style() {
    let text = format!("    {}", "x".repeat(80));
    let line = StyledLine::from(text.clone()).selected().bold(true);
    for (limit, count) in [(80, 2), (84, 1), (3, 28)] {
        let rows = styled_rows(std::slice::from_ref(&line), limit);
        assert_eq!(rows.len(), count);
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<String>(),
            text
        );
        for row in rows {
            assert!(width(&row.text) <= limit);
            assert_eq!(row.fg, line.fg);
            assert_eq!(row.bg, line.bg);
            assert!(row.bold);
        }
    }
    let text = "    界e\u{301}👩‍💻";
    let rows = wrap(text, 4);
    assert_eq!(rows.concat(), text);
    assert!(rows.iter().all(|row| width(row) <= 4));
}

#[cfg(test)]
#[test]
fn tui_render_evidence_wrap_preserves_whitespace_and_graphemes() {
    let x = "x".repeat(80);
    for (text, limit, expected) in [
        (format!("{x}    y"), 80, vec![x, "    y".into()]),
        (
            "ab         c".into(),
            4,
            vec!["ab  ".into(), "    ".into(), "   c".into()],
        ),
        (
            "abc    ".into(),
            3,
            vec!["abc".into(), "   ".into(), " ".into()],
        ),
        (
            "       ".into(),
            3,
            vec!["   ".into(), "   ".into(), " ".into()],
        ),
        (
            "a 界e\u{301}👩‍💻  ".into(),
            4,
            vec!["a 界".into(), "e\u{301}👩‍💻 ".into(), " ".into()],
        ),
        (
            " x\r\n\r y\n".into(),
            4,
            vec![" x".into(), "".into(), " y".into(), "".into()],
        ),
        ("a\t\x1bb".into(), 4, vec!["a   ".into(), " b".into()]),
    ] {
        let line = StyledLine::from(text)
            .preserve_whitespace()
            .fg("diff_add")
            .bold(true);
        let rows = line.wrap(limit);
        assert_eq!(
            rows.iter().map(|r| r.text.clone()).collect::<Vec<_>>(),
            expected
        );
        assert!(
            rows.iter()
                .all(|r| width(&r.text) <= limit && r.fg == Some("diff_add") && r.bold)
        );
    }
    for (text, limit, expected) in [
        ("中文", 2, vec![">", "中", ">", "文"]),
        ("中文", 3, vec![">中", ">文"]),
        (
            "a 界e\u{301}👩‍💻  ",
            2,
            vec![">a", "> ", ">", "界", ">e\u{301}", ">", "👩‍💻", "> ", "> "],
        ),
        (
            "a 界e\u{301}👩‍💻  ",
            3,
            vec![">a ", ">界", ">e\u{301}", ">👩‍💻", ">  "],
        ),
        ("界\r\n\r文\n", 2, vec![">", "界", ">", ">", "文", ">"]),
        ("界\r\n\r文\n", 3, vec![">界", ">", ">文", ">"]),
        ("界e\u{301}👩‍💻", 1, vec!["e\u{301}"]),
    ] {
        let line = StyledLine::from(text).quoted().fg("muted").bold(true);
        let rows = line.wrap(limit);
        assert_eq!(
            rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(),
            expected,
            "quote at width {limit}: {text:?}"
        );
        assert!(
            rows.iter()
                .all(|row| { width(&row.text) <= limit && row.fg == Some("muted") && row.bold })
        );
        if limit > 1 {
            let payload: String = rows
                .iter()
                .map(|row| row.text.strip_prefix('>').unwrap_or(&row.text))
                .collect();
            assert_eq!(payload, text.replace(['\r', '\n'], ""));
        }
    }
    // Ordinary prose still wraps at word boundaries.
    assert_eq!(wrap("one two three", 7), vec!["one two", "three"]);
}
