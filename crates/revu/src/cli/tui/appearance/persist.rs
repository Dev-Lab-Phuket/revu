use crate::cli::config_file::ConfigFile;
use std::path::Path;

const UNSUPPORTED: &str = "unsupported TOML theme layout";
const CHANGED: &str = "config changed; theme not written";

pub(super) fn write_theme(
    path: &Path,
    name: &str,
    before_commit: impl FnOnce(),
) -> Result<(), String> {
    if !revu_tui::theme::valid_name(name) {
        return Err("invalid theme name".into());
    }
    let config = ConfigFile::open(path, true).map_err(display)?;
    config.lock().map_err(display)?;
    let snapshot = config.snapshot().map_err(display)?;
    let text = snapshot.text().map_err(|_| UNSUPPORTED)?;
    let next = edit_theme(text, name)?;
    if next == text {
        return Ok(());
    }
    config
        .replace_locked(&snapshot, &next, before_commit, CHANGED)
        .map_err(display)
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn edit_theme(text: &str, name: &str) -> Result<String, String> {
    let parse = |text: &str| toml::from_str::<toml::Table>(text).map_err(|_| UNSUPPORTED);
    // Keep original separators for publication; only the parser sees bare CR as a newline.
    let parse = |text: &str| parse(&normalize_separators(text));
    let before = parse(text)?;
    let mut expected = before.clone();
    let settings = expected
        .entry("tui")
        .or_insert_with(|| toml::Value::Table(toml::Table::new()));
    settings
        .as_table_mut()
        .ok_or(UNSUPPORTED)?
        .insert("theme".to_owned(), toml::Value::String(name.to_owned()));
    let mut next = text.to_owned();
    let mut offset = 0;
    let mut section = None;
    let mut inside = false;
    let mut insert_at = text.len();
    let mut value = None;
    let mut newline = lines(text)
        .map(|(_, end)| end)
        .find(|end| !end.is_empty())
        .unwrap_or("\n");
    for (line, end) in lines(text) {
        let content = line.trim_start();
        if content.starts_with('[') {
            if inside {
                insert_at = offset;
            }
            let header = content.split('#').next().unwrap_or_default().trim_end();
            if header == "[tui]" {
                if section.replace(offset).is_some() {
                    return Err(UNSUPPORTED.into());
                }
                if !end.is_empty() {
                    newline = end;
                }
                inside = true;
            } else {
                inside = false;
                let header = header.trim_start_matches(['[', ' ']);
                if header.starts_with("\"tui\"")
                    || header.starts_with("'tui'")
                    || header.starts_with("tui.")
                    || header.starts_with("tui ")
                {
                    return Err(UNSUPPORTED.into());
                }
            }
        } else if let Some((key, rest)) = content.split_once('=') {
            let key = key.trim_end();
            if key == "tui.theme" || (inside && key == "theme") {
                let prefix = rest.trim_start();
                let literal = prefix
                    .strip_prefix('"')
                    .and_then(|s| s.split_once('"'))
                    .ok_or(UNSUPPORTED)?;
                let tail = literal.1.trim_start();
                if literal.0.contains('\\')
                    || (!tail.is_empty() && !tail.starts_with('#'))
                    || value.is_some()
                {
                    return Err(UNSUPPORTED.into());
                }
                let start = offset + (line.len() - prefix.len()) + 1;
                value = Some(start..start + literal.0.len());
            } else if (inside && matches!(key, "\"theme\"" | "'theme'"))
                || matches!(key, "tui" | "\"tui\"" | "'tui'")
            {
                return Err(UNSUPPORTED.into());
            }
        }
        offset += line.len() + end.len();
    }
    if let Some(range) = value {
        next.replace_range(range, name);
    } else if section.is_some() {
        if before.get("tui").and_then(|v| v.get("theme")).is_some() {
            return Err(UNSUPPORTED.into());
        }
        let prefix = if text[..insert_at].ends_with(['\r', '\n']) {
            ""
        } else {
            newline
        };
        let suffix = if insert_at < text.len() { newline } else { "" };
        next.insert_str(insert_at, &format!("{prefix}theme = \"{name}\"{suffix}"));
    } else {
        if before.get("tui").and_then(|v| v.get("theme")).is_some() {
            return Err(UNSUPPORTED.into());
        }
        if !text.is_empty() && !text.ends_with(['\r', '\n']) {
            next.push_str(newline);
        }
        next.push_str(&format!("[tui]{newline}theme = \"{name}\""));
        if text.is_empty() {
            next.push_str(newline);
        }
    }
    if parse(&next)? != expected {
        return Err(UNSUPPORTED.into());
    }
    Ok(next)
}

fn lines(mut rest: &str) -> impl Iterator<Item = (&str, &str)> {
    std::iter::from_fn(move || {
        if rest.is_empty() {
            return None;
        }
        let length = rest.find(['\r', '\n']).unwrap_or(rest.len());
        let (body, suffix) = rest.split_at(length);
        let separator = if suffix.starts_with("\r\n") {
            2
        } else {
            usize::from(!suffix.is_empty())
        };
        let (end, next) = suffix.split_at(separator);
        rest = next;
        Some((body, end))
    })
}

fn normalize_separators(text: &str) -> String {
    let mut chars = text.chars().peekable();
    let mut out = String::with_capacity(text.len());
    let mut quote: Option<(char, bool)> = None;
    let mut comment = false;
    while let Some(ch) = chars.next() {
        if let Some((delimiter, multiline)) = quote {
            out.push(ch);
            if ch == '\\' && delimiter == '"' {
                if let Some(escaped) = chars.next() {
                    out.push(escaped);
                }
            } else if ch == delimiter {
                if !multiline {
                    quote = None;
                } else if chars.peek() == Some(&ch) && chars.clone().nth(1) == Some(ch) {
                    while chars.peek() == Some(&ch) {
                        out.push(chars.next().expect("peeked"));
                    }
                    quote = None;
                }
            }
        } else if matches!(ch, '\r' | '\n') {
            comment = false;
            out.push(if ch == '\r' && chars.peek() != Some(&'\n') {
                '\n'
            } else {
                ch
            });
        } else {
            out.push(ch);
            if comment {
                continue;
            }
            if ch == '#' {
                comment = true;
            } else if matches!(ch, '\'' | '"') {
                let multiline = chars.peek() == Some(&ch) && chars.clone().nth(1) == Some(ch);
                if multiline {
                    out.extend(chars.by_ref().take(2));
                }
                quote = Some((ch, multiline));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests;
