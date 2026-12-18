//! The intentionally restricted TypeScript/JavaScript lexical declaration surface.
use crate::control::js_whitespace as js_space;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::HashSet, sync::LazyLock};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeclarationKind {
    Function,
    Class,
    Interface,
    Type,
    Enum,
    Variable,
    Import,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Declaration {
    pub id: String,
    pub kind: DeclarationKind,
    pub name: String,
    pub start: usize,
    pub end: usize,
    pub exported: bool,
    pub signature: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "kebab-case")]
pub enum DeclarationParse {
    Ok { declarations: Vec<Declaration> },
    Unsupported,
    NoDeclarations,
}

const WS: &str =
    r"[\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]";
static DECLARATION: LazyLock<Regex> = LazyLock::new(|| {
    grammar(
        r"^(?:(export)\s+)?(?:(default)\s+)?(?:(?:declare|async|abstract)\s+)*(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)",
    )
});
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    grammar(
        r#"^import\s+(?:(?:[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^{}]*\}))?|\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^{}]*\})\s+from\s+)?["']([^"']+)["'];\s*$"#,
    )
});
static START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:export|declare|async|abstract|function|class|interface|type|enum|const|let|var|import)(?:$|[^A-Za-z0-9_$])").unwrap()
});
static BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    grammar(
        r"^(?:export\s+)?(?:default\s+)?(?:declare\s+|async\s+|abstract\s+)*(?:function|class|interface|enum)(?-u:\b)",
    )
});
static IMPORT_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^import(?-u:\b)").unwrap());

fn grammar(pattern: &str) -> Regex {
    Regex::new(&pattern.replace(r"\s", WS)).unwrap()
}
fn trim(s: &str) -> &str {
    s.trim_matches(js_space)
}

pub fn declaration_id(path: &str, kind: DeclarationKind, name: &str) -> String {
    let identity =
        serde_json::to_vec(&("revu-declaration/v1", path, kind, name)).expect("string tuple");
    crate::digest::lower_hex(&Sha256::digest(identity))
}

pub fn parse_declarations(path: &str, source: &str) -> DeclarationParse {
    if !matches!(
        path.rsplit('.')
            .next()
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "ts" | "js" | "mts" | "cts" | "mjs" | "cjs"
    ) || source.contains(['@', '<', '>', '`'])
    {
        return DeclarationParse::Unsupported;
    }
    match parse(path, source) {
        Some(declarations) if !declarations.is_empty() => DeclarationParse::Ok { declarations },
        Some(_) if trim(source).is_empty() => DeclarationParse::NoDeclarations,
        _ => DeclarationParse::Unsupported,
    }
}

fn parse(path: &str, source: &str) -> Option<Vec<Declaration>> {
    let mut declarations = Vec::new();
    let mut ids = HashSet::new();
    let mut mask = Mask::default();
    let mut stack = Vec::new();
    let mut start = 0;
    let mut cleaned = String::new();
    let mut original = String::new();
    let mut lines = source.split('\n').peekable();
    let mut index = 0;
    while let Some(line) = lines.next() {
        index += 1;
        let line = if lines.peek().is_some() {
            line.strip_suffix('\r').unwrap_or(line)
        } else {
            line
        };
        let masked = mask.line(line)?;
        if trim(&cleaned).is_empty() && !trim(&masked).is_empty() {
            start = index;
            original.clear();
        }
        if !trim(&cleaned).is_empty()
            && stack.is_empty()
            && pending_semicolon(trim(&cleaned))
            && START.is_match(trim(&masked))
        {
            return None;
        }
        cleaned.push_str(&masked);
        cleaned.push('\n');
        original.push_str(line);
        original.push('\n');
        let mut complete = None;
        for (column, c) in masked.chars().enumerate() {
            if complete.is_some() && !js_space(c) {
                return None;
            }
            track_brackets(&mut stack, c)?;
            if stack.is_empty() && (c == ';' || c == '}' && BLOCK.is_match(trim(&cleaned))) {
                complete = Some(column);
            }
        }
        if let Some(column) = complete {
            // The reference scans code points but applies its final slice in UTF-16 units.
            if masked
                .encode_utf16()
                .skip(column + 1)
                .any(|unit| !char::from_u32(unit.into()).is_some_and(js_space))
            {
                return None;
            }
            let entry = statement(path, trim(&cleaned), trim(&original), start, index)?;
            if !ids.insert(entry.id.clone()) {
                return None;
            }
            declarations.push(entry);
            cleaned.clear();
            original.clear();
        }
    }
    (!mask.block_comment && mask.quote.is_none() && stack.is_empty() && trim(&cleaned).is_empty())
        .then_some(declarations)
}

fn pending_semicolon(cleaned: &str) -> bool {
    !cleaned.ends_with([
        '=', ',', ':', '?', '+', '-', '*', '/', '%', '&', '|', '^', '!', '~', '(', '<', '[', '{',
    ]) && (DECLARATION
        .captures(cleaned)
        .is_some_and(|m| matches!(&m[3], "const" | "let" | "var" | "type"))
        || IMPORT_START.is_match(cleaned))
}

fn statement(
    path: &str,
    cleaned: &str,
    source: &str,
    start: usize,
    end: usize,
) -> Option<Declaration> {
    use DeclarationKind::*;
    let (kind, name, exported, signature) = if let Some(m) = IMPORT.captures(source) {
        (Import, m.get(1)?.as_str(), false, source.to_owned())
    } else {
        let m = DECLARATION.captures(cleaned)?;
        let exported = m.get(1).is_some();
        let kind = match &m[3] {
            "function" => Function,
            "class" => Class,
            "interface" => Interface,
            "type" => Type,
            "enum" => Enum,
            _ => Variable,
        };
        if m.get(2).is_some() && (!exported || !matches!(kind, Function | Class)) {
            return None;
        }
        let closing = if matches!(kind, Function | Class | Interface | Enum) {
            '}'
        } else {
            ';'
        };
        if !cleaned.ends_with(closing) {
            return None;
        }
        let name = m.get(4)?;
        let surface = match kind {
            Type => source.to_owned(),
            Function => surface_prefix(source, cleaned, body_start(cleaned)?),
            Variable => {
                let mut stack = Vec::new();
                for c in cleaned.chars() {
                    if c == ',' && stack.is_empty() {
                        return None;
                    }
                    track_brackets(&mut stack, c)?;
                }
                format!("{};", surface_prefix(source, cleaned, name.end()))
            }
            _ => surface_prefix(source, cleaned, name.end()),
        };
        (kind, name.as_str(), exported, surface)
    };
    (!signature.is_empty()).then(|| Declaration {
        id: declaration_id(path, kind, name),
        kind,
        name: name.into(),
        start,
        end,
        exported,
        signature,
    })
}

fn surface_prefix(source: &str, cleaned: &str, end: usize) -> String {
    let units = cleaned[..end].encode_utf16().count();
    trim(&String::from_utf16_lossy(
        &source.encode_utf16().take(units).collect::<Vec<_>>(),
    ))
    .into()
}
fn body_start(cleaned: &str) -> Option<usize> {
    let mut depth = 0;
    for (i, c) in cleaned.char_indices().rev() {
        match c {
            '}' => depth += 1,
            '{' => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}
fn track_brackets(stack: &mut Vec<char>, c: char) -> Option<()> {
    match c {
        '{' => stack.push('}'),
        '(' => stack.push(')'),
        '[' => stack.push(']'),
        '}' | ')' | ']' if stack.pop() != Some(c) => return None,
        _ => {}
    }
    Some(())
}

#[derive(Default)]
struct Mask {
    block_comment: bool,
    quote: Option<char>,
}
impl Mask {
    fn line(&mut self, line: &str) -> Option<String> {
        let mut masked = String::with_capacity(line.len());
        let mut chars = line.chars().peekable();
        while let Some(c) = chars.next() {
            let next = chars.peek().copied();
            if self.block_comment {
                spaces(&mut masked, c.len_utf16());
                if c == '*' && next == Some('/') {
                    self.block_comment = false;
                    masked.push(' ');
                    chars.next();
                }
            } else if let Some(quote) = self.quote {
                if c == '\\' {
                    let consumed = chars.next().map_or(1, char::len_utf16);
                    spaces(&mut masked, 1 + consumed);
                } else if c == quote {
                    self.quote = None;
                    masked.push('x');
                } else {
                    spaces(&mut masked, c.len_utf16());
                }
            } else if c == '/' {
                match next {
                    Some('*') => {
                        self.block_comment = true;
                        masked.push_str("  ");
                        chars.next();
                    }
                    Some('/') => {
                        spaces(&mut masked, 1 + chars.map(char::len_utf16).sum::<usize>());
                        break;
                    }
                    _ => return None,
                }
            } else if matches!(c, '\'' | '"') {
                self.quote = Some(c);
                masked.push(' ');
            } else {
                masked.push(c);
            }
        }
        Some(masked)
    }
}
fn spaces(result: &mut String, count: usize) {
    result.extend(std::iter::repeat_n(' ', count));
}
