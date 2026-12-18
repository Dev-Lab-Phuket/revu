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
    pub fn wrap(&self, limit: usize) -> Vec<Self> {
        wrap(&self.text, limit)
            .into_iter()
            .map(|text| Self {
                text,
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
