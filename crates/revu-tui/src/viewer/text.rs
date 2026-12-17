use ratatui::{style::Style, text::Span};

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
        let mut line = String::new();
        let mut cells = 0;
        for word in segment.split(' ') {
            if cells > 0 && cells + 1 + width(word) > limit {
                out.push(std::mem::take(&mut line));
                cells = 0;
            } else if cells > 0 {
                line.push(' ');
                cells += 1;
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

pub(super) fn physical(
    lines: impl IntoIterator<Item = impl AsRef<str>>,
    width: usize,
) -> Vec<String> {
    lines
        .into_iter()
        .flat_map(|line| wrap(line.as_ref(), width))
        .collect()
}

pub(super) fn pad(text: &str, min: usize) -> String {
    format!("{text}{}", " ".repeat(min.saturating_sub(width(text))))
}
