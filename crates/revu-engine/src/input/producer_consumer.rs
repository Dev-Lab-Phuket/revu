//! Diff-only producer/consumer hints: lexical references, not resolved calls.
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::LazyLock,
};

use regex::Regex;
use revu_core::input::{
    ReviewInput,
    declarations::{DeclarationParse, parse_declarations},
};

use super::chunk::{js_cmp, locale_cmp};

const PROMPT: &str = include_str!("../../../../prompts/producer-consumer.md");
static IDENTIFIER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[A-Za-z_$][A-Za-z0-9_$]*").unwrap());
static EXPORTED: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?m)^[ \t]*export\s+(?:default\s+)?(?:(?:declare|async|abstract)\s+)*(?:(?:function|class|interface|type|const\s+enum|enum|namespace|const|let|var)\s+|module[ \t]+)([A-Za-z_$][A-Za-z0-9_$]*)").unwrap()
});
static CONST_ENUM: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^\s*export\s+(?:declare\s+)?const\s+enum\s+([A-Za-z_$][A-Za-z0-9_$]*)").unwrap()
});

struct Row<'a> {
    file: &'a str,
    line: u64,
    text: String,
    added: bool,
    literal_open: bool,
}

pub fn render_producer_consumer_pairs(input: &ReviewInput) -> String {
    let selected: BTreeSet<_> = input.changed_files.iter().map(String::as_str).collect();
    let mut rows = BTreeMap::new();
    for hunk in input
        .hunks
        .iter()
        .filter(|hunk| selected.contains(hunk.file.as_str()))
    {
        let added: BTreeSet<_> = hunk.added_lines.iter().copied().collect();
        let mut line = hunk.new_start;
        for text in hunk.text.split('\n') {
            let text = text.strip_suffix('\r').unwrap_or(text);
            if !matches!(text.as_bytes().first(), Some(b'+' | b' ')) {
                continue;
            }
            *rows
                .entry((hunk.file.as_str(), line, &text[1..]))
                .or_insert(false) |= text.starts_with('+') && added.contains(&line);
            line = line.saturating_add(1);
        }
    }
    let mut rows: Vec<_> = rows
        .into_iter()
        .map(|((file, line, text), added)| Row {
            file,
            line,
            text: text.to_owned(),
            added,
            literal_open: false,
        })
        .collect();
    rows.sort_by(|a, b| {
        js_cmp(a.file, b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| locale_cmp(&a.text, &b.text))
    });
    for file in rows.chunk_by_mut(|a, b| a.file == b.file) {
        let dart = file[0].file.ends_with(".dart");
        let mut lexer = Lexer::new(dart);
        for row in file {
            (row.text, row.literal_open) = lexer.mask(&row.text);
        }
    }
    let mut references: BTreeMap<&str, Vec<&Row<'_>>> = BTreeMap::new();
    for row in rows.iter().filter(|row| row.added) {
        let names: BTreeSet<_> = IDENTIFIER
            .find_iter(&row.text)
            .map(|token| token.as_str())
            .collect();
        for name in names {
            references.entry(name).or_default().push(row);
        }
    }
    let mut pairs = Vec::new();
    let mut seen = BTreeSet::new();
    let prompt = PROMPT.trim();
    let mut bytes = prompt.len() - "{{pairs}}".len();
    for span in rows.chunk_by(|a, b| a.file == b.file && a.line.checked_add(1) == Some(b.line)) {
        for (index, name) in producers(span) {
            let producer = &span[index];
            if !producer.added {
                continue;
            }
            for &consumer in references.get(name.as_str()).into_iter().flatten() {
                if consumer.file == producer.file {
                    continue;
                }
                let pair = format!(
                    "{}:{} {name} -> {}:{}",
                    producer.file, producer.line, consumer.file, consumer.line
                );
                if !seen.insert(pair.clone()) {
                    continue;
                }
                let size = pair.len() + usize::from(!pairs.is_empty());
                if bytes + size > 2000 {
                    continue;
                }
                bytes += size;
                pairs.push(pair);
                if pairs.len() == 20 {
                    return prompt.replacen("{{pairs}}", &pairs.join("\n"), 1);
                }
            }
        }
    }
    if pairs.is_empty() {
        String::new()
    } else {
        prompt.replacen("{{pairs}}", &pairs.join("\n"), 1)
    }
}

#[derive(Default)]
struct Context {
    delimiter: u8,
    object: bool,
    conditionals: usize,
    control: bool,
}
#[derive(Default)]
struct Code {
    depth: usize,
    previous: String,
    control: bool,
    contexts: Vec<Context>,
    braces: Vec<bool>,
}
struct Literal {
    quote: u8,
    width: usize,
    raw: bool,
}
enum Frame {
    Code(Code),
    Literal(Literal),
}
pub(crate) struct Lexer {
    dart: bool,
    frames: Vec<Frame>,
    comment: usize,
    continued_quote: Option<u8>,
}

const COMPOUND: &[&str] = &[
    ">>>=", "===", "!==", "**=", "<<=", ">>=", ">>>", "??=", "&&=", "||=", "=>", "??", "?.", "++",
    "--", "&&", "||", "**", "<<", ">>", "<=", ">=", "==", "!=", "+=", "-=", "*=", "/=", "%=", "&=",
    "|=", "^=",
];
fn expression_start(token: &str) -> bool {
    (COMPOUND.contains(&token) && !matches!(token, "?." | "++" | "--"))
        || matches!(
            token,
            "=" | "+"
                | "-"
                | "*"
                | "/"
                | "%"
                | "<"
                | ">"
                | "!"
                | "~"
                | "&"
                | "|"
                | "^"
                | "?"
                | ":"
                | "("
                | "["
                | ","
                | ";"
                | "{"
        )
}
fn identifier(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$')
}

impl Lexer {
    pub(crate) fn new(dart: bool) -> Self {
        Self {
            dart,
            frames: vec![Frame::Code(Code::default())],
            comment: 0,
            continued_quote: None,
        }
    }

    pub(crate) fn mask(&mut self, text: &str) -> (String, bool) {
        let source = text.as_bytes();
        let mut masked = source.to_vec();
        let mut completions = Vec::new();
        let mut open = false;
        let mut i = 0;
        if let Some(quote) = self.continued_quote.take() {
            let (end, closed, continued) = scan_string(source, 0, quote);
            masked[..end].fill(b' ');
            i = end;
            if closed {
                completions.push(end - 1);
            } else {
                open = true;
                self.continued_quote = continued.then_some(quote);
            }
        }
        while i < source.len() {
            let ch = source[i];
            let next = source.get(i + 1).copied().unwrap_or_default();
            if self.comment > 0 {
                if self.dart && ch == b'/' && next == b'*' {
                    self.comment += 1;
                    masked[i..i + 2].fill(b' ');
                    i += 2;
                } else if ch == b'*' && next == b'/' {
                    self.comment -= 1;
                    masked[i..i + 2].fill(b' ');
                    i += 2;
                } else {
                    masked[i] = b' ';
                    i += 1;
                }
                continue;
            }
            match self.frames.last_mut().unwrap() {
                Frame::Literal(literal) => {
                    let width = literal.width;
                    if !literal.raw && ch == b'\\' {
                        let end = (i + 2).min(source.len());
                        masked[i..end].fill(b' ');
                        i = end;
                    } else if ch == literal.quote
                        && source
                            .get(i..i + width)
                            .is_some_and(|bytes| bytes.iter().all(|&b| b == ch))
                    {
                        masked[i..i + width].fill(b' ');
                        i += width;
                        completions.push(i - 1);
                        self.frames.pop();
                    } else if !literal.raw && ch == b'$' && next == b'{' {
                        masked[i] = b' ';
                        i += 2;
                        self.frames.push(Frame::Code(Code {
                            depth: 1,
                            ..Code::default()
                        }));
                    } else if self.dart
                        && !literal.raw
                        && ch == b'$'
                        && (next.is_ascii_alphabetic() || next == b'_')
                    {
                        masked[i] = b' ';
                        i += 1;
                        while source
                            .get(i)
                            .is_some_and(|&byte| byte.is_ascii_alphanumeric() || byte == b'_')
                        {
                            i += 1;
                        }
                    } else {
                        masked[i] = b' ';
                        i += 1;
                    }
                }
                Frame::Code(code) => {
                    if ch == b'/' && next == b'/' {
                        masked[i..].fill(b' ');
                        break;
                    }
                    if ch == b'/' && next == b'*' {
                        self.comment = 1;
                        masked[i..i + 2].fill(b' ');
                        i += 2;
                        continue;
                    }
                    if !self.dart
                        && ch == b'/'
                        && (code.previous.is_empty()
                            || expression_start(&code.previous)
                            || matches!(
                                code.previous.as_str(),
                                "return" | "throw" | "case" | "yield" | "block-end"
                            ))
                    {
                        code.previous = "value".into();
                        let (end, closed) = scan_regex(source, i + 1);
                        masked[i..end].fill(b' ');
                        i = end;
                        if closed {
                            completions.push(i - 1);
                        } else {
                            open = true;
                        }
                        continue;
                    }
                    let raw = self.dart && ch == b'r' && matches!(next, b'\'' | b'"');
                    if ch == b'`' || self.dart && (raw || matches!(ch, b'\'' | b'"')) {
                        code.previous = "value".into();
                        let quote_at = i + usize::from(raw);
                        let quote = source[quote_at];
                        let width = if self.dart
                            && quote != b'`'
                            && source.get(quote_at..quote_at + 3) == Some(&[quote; 3][..])
                        {
                            3
                        } else {
                            1
                        };
                        let end = quote_at + width;
                        masked[i..end].fill(b' ');
                        i = end;
                        self.frames
                            .push(Frame::Literal(Literal { quote, width, raw }));
                        continue;
                    }
                    if matches!(ch, b'\'' | b'"') {
                        code.previous = "value".into();
                        let (end, closed, continued) = scan_string(source, i + 1, ch);
                        masked[i..end].fill(b' ');
                        i = end;
                        if closed {
                            completions.push(i - 1);
                        } else {
                            open = true;
                            self.continued_quote = continued.then_some(ch);
                        }
                        continue;
                    }
                    let tail = &text[i..];
                    let character = tail.chars().next().unwrap();
                    if revu_core::control::js_whitespace(character) {
                        i += character.len_utf8();
                        continue;
                    }
                    if let Some(operator) = COMPOUND
                        .iter()
                        .find(|&&operator| tail.starts_with(operator))
                    {
                        code.previous = (*operator).into();
                        code.control = false;
                        i += operator.len();
                        continue;
                    }
                    if identifier(ch) {
                        let start = i;
                        while source.get(i).copied().is_some_and(identifier) {
                            i += 1;
                        }
                        let token = &text[start..i];
                        code.control = token == "await" && code.previous == "for" && code.control
                            || matches!(
                                token,
                                "if" | "while" | "for" | "with" | "switch" | "catch"
                            ) && !matches!(code.previous.as_str(), "." | "?.");
                        code.previous = token.into();
                        continue;
                    }
                    i += character.len_utf8();
                    if code_token(code, character) {
                        self.frames.pop();
                    }
                }
            }
        }
        open |= self
            .frames
            .iter()
            .any(|frame| matches!(frame, Frame::Literal(_)));
        if matches!(
            self.frames.last(),
            Some(Frame::Literal(Literal {
                quote: b'\'' | b'"',
                width: 1,
                ..
            }))
        ) {
            self.frames.pop();
        }
        let mut text = String::from_utf8(masked).expect("mask preserves UTF-8 boundaries");
        for index in completions.into_iter().rev() {
            text.replace_range(index..index + 1, "§");
        }
        (text, open)
    }
}

fn scan_string(source: &[u8], mut i: usize, quote: u8) -> (usize, bool, bool) {
    while i < source.len() {
        match source[i] {
            b'\\' if i + 1 == source.len() => return (i + 1, false, true),
            b'\\' => i += 2,
            byte if byte == quote => return (i + 1, true, false),
            _ => i += 1,
        }
    }
    (i, false, false)
}
fn scan_regex(source: &[u8], mut i: usize) -> (usize, bool) {
    let mut class = false;
    while i < source.len() {
        match source[i] {
            b'\\' => {
                i = (i + 2).min(source.len());
                continue;
            }
            b'[' => class = true,
            b']' => class = false,
            b'/' if !class => {
                i += 1;
                while source.get(i).is_some_and(u8::is_ascii_alphabetic) {
                    i += 1;
                }
                return (i, true);
            }
            _ => {}
        }
        i += 1;
    }
    (i, false)
}

fn code_token(code: &mut Code, ch: char) -> bool {
    if code.contexts.is_empty() {
        code.contexts.push(Context::default());
    }
    let context = code.contexts.last_mut().unwrap();
    let previous = code.previous.as_str();
    let mut next = ch.to_string();
    match ch {
        '?' => context.conditionals += 1,
        ':' if context.conditionals > 0 => context.conditionals -= 1,
        ':' if !context.object => next = "block-end".into(),
        '(' | '[' => code.contexts.push(Context {
            delimiter: ch as u8,
            control: ch == '(' && code.control,
            ..Context::default()
        }),
        ')' | ']' => {
            let control = context.control;
            if context.delimiter == if ch == ')' { b'(' } else { b'[' } {
                code.contexts.pop();
            }
            if ch == ')' && control {
                next = "block-end".into();
            }
        }
        '{' => {
            let object = expression_start(previous) && !matches!(previous, "=>" | ";" | "{")
                || matches!(previous, "return" | "yield");
            code.braces.push(object);
            code.contexts.push(Context {
                delimiter: b'{',
                object,
                ..Context::default()
            });
            if code.depth > 0 {
                code.depth += 1;
            }
        }
        '}' => {
            next = if code.braces.pop().unwrap_or(false) {
                "value"
            } else {
                "block-end"
            }
            .into();
            if context.delimiter == b'{' {
                code.contexts.pop();
            }
            if code.depth > 0 {
                code.depth -= 1;
                if code.depth == 0 {
                    return true;
                }
            }
        }
        _ => {}
    }
    code.previous = next;
    code.control = false;
    false
}

fn declaration_keyword(name: &str) -> bool {
    matches!(
        name,
        "const"
            | "let"
            | "var"
            | "function"
            | "class"
            | "interface"
            | "type"
            | "enum"
            | "namespace"
            | "module"
            | "import"
            | "as"
            | "export"
            | "default"
            | "declare"
            | "async"
            | "abstract"
            | "public"
            | "private"
            | "protected"
    )
}

fn producers(span: &[Row<'_>]) -> Vec<(usize, String)> {
    let file = span[0].file;
    let source = span
        .iter()
        .map(|row| row.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let dart = file.ends_with(".dart");
    let ts = [".ts", ".mts", ".cts", ".tsx"]
        .iter()
        .any(|ext| file.ends_with(ext));
    let mut result = Vec::new();
    if let DeclarationParse::Ok { declarations } = parse_declarations(file, &source) {
        for item in declarations.into_iter().filter(|item| item.exported) {
            let text = span[item.start - 1..item.end]
                .iter()
                .map(|row| row.text.as_str())
                .collect::<Vec<_>>()
                .join("\n");
            let name = CONST_ENUM
                .captures(&text)
                .map_or(item.name, |captures| captures[1].to_owned());
            result.push((item.start - 1, name));
        }
    } else {
        for captures in EXPORTED.captures_iter(&source) {
            let name = &captures[1];
            let offset = captures.get(0).unwrap().start();
            if !declaration_keyword(name) {
                result.push((
                    source[..offset].bytes().filter(|&ch| ch == b'\n').count(),
                    name.to_owned(),
                ));
            }
        }
        if !ts && !dart {
            for (index, row) in span.iter().enumerate() {
                if let Some(name) = public_name(file, &row.text) {
                    result.push((index, name));
                }
            }
        }
    }
    if ts || dart {
        collect_members(span, dart, &mut result);
    }
    result.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| locale_cmp(&a.1, &b.1)));
    result
}

fn public_name(file: &str, text: &str) -> Option<String> {
    if let DeclarationParse::Ok { declarations } = parse_declarations(file, text) {
        return declarations
            .into_iter()
            .find(|d| d.exported)
            .map(|d| d.name);
    }
    static PRIVATE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b(?:private|protected)\b").unwrap());
    static MEMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^public\s+(?:(?:static|final|readonly|async|abstract|override|virtual)\s+)*(?:[A-Za-z_$][\w$]*(?:<[^;=(){}]+>)?\??\s+)([A-Za-z_$][\w$]*)\s*(?:[;=(:]|=>)").unwrap()
    });
    static EXPLICIT: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:export\s+(?:default\s+)?|public\s+)(?:(?:static|async|abstract|declare|readonly)\s+)*(?:(?:function|class|interface|type|const\s+enum|enum|namespace|module|const|let|var)\s+)?([A-Za-z_$][\w$]*)").unwrap()
    });
    static DART: LazyLock<Vec<Regex>> = LazyLock::new(|| {
        [
        r"^(?:(?:abstract|base|final|sealed|interface|mixin)\s+)*(?:class|enum|mixin|typedef)\s+([A-Za-z]\w*)",
        r"^(?:(?:static|late|final|const|external)\s+)*(?:[A-Za-z_]\w*(?:<[^;=(){}]+>)?\??\s+)(?:get\s+)?([A-Za-z]\w*)\s*(?:[;=({]|=>)",
        r"^(?:(?:static|external)\s+)*([A-Za-z]\w*)\s*\([^;{}]*\)\s*(?:async\s*)?(?:=>|\{)",
    ].into_iter().map(|pattern| Regex::new(pattern).unwrap()).collect()
    });
    static CONTROL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^(?:if|for|while|switch|catch|do|try|finally|assert|return|throw|new|await|else|case)\b").unwrap()
    });
    let line = text.trim_matches(revu_core::control::js_whitespace);
    if line.starts_with("//")
        || line.starts_with("/*")
        || line.starts_with(['*', '#'])
        || PRIVATE.is_match(line)
    {
        return None;
    }
    if let Some(captures) = MEMBER.captures(line) {
        return Some(captures[1].to_owned());
    }
    if let Some(captures) = EXPLICIT
        .captures(line)
        .filter(|captures| !declaration_keyword(&captures[1]))
    {
        return Some(captures[1].to_owned());
    }
    if !file.ends_with(".dart") || CONTROL.is_match(line) {
        return None;
    }
    DART.iter()
        .find_map(|pattern| pattern.captures(line).map(|m| m[1].to_owned()))
}

fn collect_members(span: &[Row<'_>], dart: bool, output: &mut Vec<(usize, String)>) {
    static TS_HEADER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*export\s+(?:default\s+)?(?:abstract\s+)?(?:class|interface)\b").unwrap()
    });
    static DART_HEADER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:(?:abstract|base|final|sealed|interface)\s+)*(?:class|enum|mixin)\b")
            .unwrap()
    });
    static MEMBER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:(?:public|static|readonly|declare|abstract|override|accessor|async)\s+)*([A-Za-z_$][\w$]*)\??\s*(?::|=|;|(?:<[^;=(){}]+>\s*)?\()").unwrap()
    });
    static FIELD: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:(?:public|private|protected|static|readonly|declare|abstract|override|accessor)\s+)*#?[A-Za-z_$][\w$]*[?!]?\s*([:=;]|$)").unwrap()
    });
    static BOUNDARY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\s*(?:(?:public|private|protected|static|readonly|declare|abstract|override|accessor|async)\s+)*#?[A-Za-z_$][\w$]*[?!]?\s*([:=;]|(?:<[^;=(){}]+>\s*)?\()").unwrap()
    });
    static ASSIGN_TAIL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\b(?:await|new|typeof|void|delete|instanceof|in|satisfies|as|yield)$").unwrap()
    });
    static TYPE_TAIL: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\b(?:typeof|keyof|readonly|infer|extends)$").unwrap());
    let (mut balance, mut minimum) = (0_i64, 0_i64);
    for byte in span.iter().flat_map(|row| row.text.bytes()) {
        if byte == b'{' {
            balance += 1;
        }
        if byte == b'}' {
            balance -= 1;
            minimum = minimum.min(balance);
        }
    }
    let mut depth = -minimum;
    let (mut parens, mut brackets, mut angles) = (0_u32, 0_u32, 0_u32);
    let mut public = None;
    let (mut pending_public, mut initializer, mut field) = (false, false, false);
    let mut previous = "";
    let is_boundary = |regex: &Regex, line: &str| {
        regex
            .captures(line)
            .and_then(|capture| capture.get(1))
            .is_some_and(|m| m.as_str() != "=" || line.as_bytes().get(m.end()) != Some(&b'>'))
    };
    for (index, row) in span.iter().enumerate() {
        let line = row.text.as_str();
        let header = if dart { &*DART_HEADER } else { &*TS_HEADER };
        if depth == 0 && header.is_match(line) {
            pending_public = true;
        }
        let top = public == Some(depth) && parens == 0 && brackets == 0;
        if !dart
            && (field || initializer)
            && top
            && angles == 0
            && index.checked_sub(1).is_none_or(|i| !span[i].literal_open)
            && (previous.chars().last().is_some_and(|ch| {
                ch.is_ascii_alphanumeric() || matches!(ch, '_' | '$' | ')' | '}' | ']' | '§')
            }) || field
                && previous
                    .strip_suffix('>')
                    .is_some_and(|text| !text.is_empty() && !text.ends_with('=')))
            && !(if initializer {
                &ASSIGN_TAIL
            } else {
                &TYPE_TAIL
            })
            .is_match(previous)
            && is_boundary(&BOUNDARY, line)
        {
            field = false;
            initializer = false;
        }
        if dart
            && parens == 0
            && (public == Some(depth)
                || depth == 0
                    && (span[0].line == 1
                        || line
                            .chars()
                            .next()
                            .is_some_and(|ch| !revu_core::control::js_whitespace(ch))))
        {
            if let Some(name) = public_name(row.file, line) {
                output.push((index, name));
            }
        } else if !dart
            && !initializer
            && !field
            && public == Some(depth)
            && parens == 0
            && let Some(m) = MEMBER.captures(line).filter(|m| &m[1] != "constructor")
        {
            output.push((index, m[1].to_owned()));
        }
        if !dart && top && !field && !initializer && is_boundary(&FIELD, line) {
            field = true;
        }
        for (column, byte) in line.bytes().enumerate() {
            let top = public == Some(depth) && parens == 0 && brackets == 0;
            if field && !initializer {
                match byte {
                    b'<' => angles += 1,
                    b'>' if column == 0 || line.as_bytes()[column - 1] != b'=' => {
                        angles = angles.saturating_sub(1)
                    }
                    b'=' if top
                        && angles == 0
                        && line.as_bytes().get(column + 1) != Some(&b'>') =>
                    {
                        initializer = true;
                        field = false;
                    }
                    _ => {}
                }
            }
            match byte {
                b'[' => brackets += 1,
                b']' => brackets = brackets.saturating_sub(1),
                b'(' => parens += 1,
                b')' => parens = parens.saturating_sub(1),
                b';' if top && angles == 0 => {
                    field = false;
                    initializer = false;
                }
                b'{' => {
                    depth += 1;
                    if pending_public {
                        public = Some(depth);
                        pending_public = false;
                    }
                }
                b'}' => depth -= 1,
                _ => {}
            }
        }
        if !line.trim().is_empty() {
            previous = line.trim_end();
        }
        if public.is_some_and(|public| depth < public) {
            public = None;
            initializer = false;
            field = false;
            angles = 0;
        }
    }
}
