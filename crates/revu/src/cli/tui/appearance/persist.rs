use rustix::fs::{FlockOperation, Mode, OFlags, flock, open};
use std::{
    fs::{self, File, Metadata, Permissions},
    io::{self, Read, Write},
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::Path,
};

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
    let parent = path
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).map_err(display)?;
    // Lock the directory, not the replaced inode, so concurrent saves serialize across renames.
    let directory = File::open(parent).map_err(display)?;
    flock(&directory, FlockOperation::LockExclusive).map_err(display)?;
    let snapshot = Snapshot::read(path).map_err(display)?;
    let text = std::str::from_utf8(&snapshot.bytes).map_err(|_| UNSUPPORTED)?;
    let next = edit_theme(text, name)?;
    if next == text {
        return Ok(());
    }
    if snapshot
        .metadata
        .as_ref()
        .is_some_and(|entry| entry.permissions().readonly())
    {
        return Err("config target is not writable".into());
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(display)?;
    if let Some(metadata) = &snapshot.metadata {
        temp.as_file()
            .set_permissions(Permissions::from_mode(metadata.mode() & 0o777))
            .map_err(display)?;
    }
    temp.write_all(next.as_bytes()).map_err(display)?;
    temp.as_file().sync_all().map_err(display)?;
    before_commit();
    let current_parent = fs::metadata(parent).map_err(|_| CHANGED)?;
    let initial_parent = directory.metadata().map_err(display)?;
    if (initial_parent.dev(), initial_parent.ino()) != (current_parent.dev(), current_parent.ino())
        || !snapshot.matches(&Snapshot::read(path).map_err(|_| CHANGED)?)
    {
        return Err(CHANGED.into());
    }
    temp.persist(path).map_err(display)?;
    let _ = directory.sync_all();
    Ok(())
}

fn display(error: impl std::fmt::Display) -> String {
    error.to_string()
}
struct Snapshot {
    metadata: Option<Metadata>,
    bytes: Vec<u8>,
}
impl Snapshot {
    fn read(path: &Path) -> io::Result<Self> {
        let fd = match open(
            path,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => fd,
            Err(rustix::io::Errno::NOENT) => {
                return Ok(Self {
                    metadata: None,
                    bytes: Vec::new(),
                });
            }
            Err(error) => return Err(error.into()),
        };
        let mut file = File::from(fd);
        let metadata = file.metadata()?;
        if !metadata.is_file() {
            return Err(io::Error::other("config target must be a regular file"));
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)?;
        Ok(Self {
            metadata: Some(metadata),
            bytes,
        })
    }
    fn matches(&self, other: &Self) -> bool {
        let identity = |m: &Metadata| {
            (
                m.dev(),
                m.ino(),
                m.mode(),
                m.len(),
                m.mtime(),
                m.mtime_nsec(),
            )
        };
        self.metadata.as_ref().map(identity) == other.metadata.as_ref().map(identity)
            && self.bytes == other.bytes
    }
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
