//! Conservative literal discovery from the old and new views of filtered hunks.
use crate::{
    context::process::{Cancel, check},
    diff::parse::hunk_geometry,
};
use regex::Regex;
use revu_core::types::DiffHunk;
use std::{io, ops::Range, sync::LazyLock};

pub(crate) const MAX_HTTP_PATH_BYTES: usize = 160;
pub(super) const SCRIPT_EXTENSIONS: &[&str] =
    &["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"];

// Whole comments and literals are consumed before inspecting identifiers.
// Discovery does not evaluate escapes, expressions or interpolations.
static JS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)//[^\n]*|/\*.*?(?:\*/|\z)|"(?:\\.|[^"\\\n])*(?:"|\n|\z)|'(?:\\.|[^'\\\n])*(?:'|\n|\z)|[\p{ID_Start}_$][\p{ID_Continue}$]*|=>|\S"#).unwrap()
});
// Match only a complete single-line literal, allowing escaped slashes and
// slashes or quotes inside a character class.
static JS_REGEX: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\[\\\r\n])+/[A-Za-z]*").unwrap()
});

fn regex_literal<'a>(source: &'a str, previous: &str) -> Option<&'a str> {
    // A slash after a value can be division; do not scan ahead from there.
    if matches!(
        previous,
        "" | "="
            | "=>"
            | "("
            | "["
            | "{"
            | ","
            | ":"
            | ";"
            | "!"
            | "?"
            | "&"
            | "|"
            | "return"
            | "throw"
    ) {
        return JS_REGEX.find_iter(source).next().map(|m| m.as_str());
    }
    None
}

static GQL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)#[^\n]*|""".*?(?:"""|\z)|"(?:\\.|[^"\\])*(?:"|\z)|\.\.\.|[A-Za-z_][A-Za-z0-9_]*|\S"#,
    )
    .unwrap()
});

pub(super) fn changed_targets(
    hunks: &[&DiffHunk],
    file: &str,
    graphql: bool,
    cancel: Cancel<'_>,
    mut add: impl FnMut(&str),
) -> io::Result<()> {
    for side in ['+', '-'] {
        let scan =
            |source: &str, changed: &[Range<usize>], at_file_start, add: &mut dyn FnMut(&str)| {
                if changed.is_empty() {
                    return Ok(());
                }
                let mut found = |name: &str, start: usize, end: usize| {
                    let index = changed.partition_point(|range| range.end <= start);
                    if changed.get(index).is_some_and(|range| range.start < end) {
                        add(name);
                    }
                };
                if graphql {
                    graphql_targets(source, 0, at_file_start, cancel, found)
                } else {
                    script_targets(source, file, cancel, true, |name, range, _| {
                        found(name, range.start, range.end);
                    })
                }
            };
        let mut source = String::new();
        let mut changed = Vec::<Range<usize>>::new();
        let mut next_line = None;
        let mut at_file_start = false;
        for hunk in hunks {
            check(cancel)?;
            let coordinates = hunk
                .text
                .lines()
                .next()
                .and_then(|header| hunk_geometry(header, false).ok().flatten())
                .map(|g| {
                    if side == '+' {
                        (g.new_start, g.new_count)
                    } else {
                        (g.old_start, g.old_count)
                    }
                });
            if coordinates.is_some_and(|(_, count)| count == 0) {
                continue;
            }
            let start_line = coordinates.map(|(start, _)| start);
            // A gap could open or close selections, arguments or strings.
            // Only join hunks whose visible lines are contiguous on this side.
            if !graphql || next_line.is_none() || next_line != start_line {
                scan(&source, &changed, at_file_start, &mut add)?;
                source.clear();
                changed.clear();
                at_file_start = start_line == Some(1);
            }
            let mut visible = 0;
            for row in hunk.text.lines() {
                check(cancel)?;
                if let Some(body) = row.strip_prefix(side) {
                    let start = source.len();
                    let end = start + body.len() + 1;
                    if let Some(last) = changed.last_mut().filter(|range| range.end == start) {
                        last.end = end;
                    } else {
                        changed.push(start..end);
                    }
                    source.push_str(body);
                    source.push('\n');
                    visible += 1;
                } else if let Some(body) = row.strip_prefix(' ') {
                    source.push_str(body);
                    source.push('\n');
                    visible += 1;
                }
            }
            next_line = coordinates
                .filter(|&(_, count)| count == visible)
                .map(|(start, count)| start + count);
        }
        scan(&source, &changed, at_file_start, &mut add)?;
    }
    Ok(())
}

pub(super) fn is_script(file: &str) -> bool {
    file.rsplit_once('.').is_some_and(|(_, ext)| {
        SCRIPT_EXTENSIONS
            .iter()
            .any(|candidate| ext.eq_ignore_ascii_case(candidate))
    })
}

#[derive(Clone, Copy, Default)]
struct Token<'a> {
    text: &'a str,
    start: usize,
}

impl Token<'_> {
    fn end(self) -> usize {
        self.start + self.text.len()
    }
}

// A template is one token even if a substitution contains nested templates.
// Inside substitutions, quoted strings and comments still hide delimiters.
fn template_end(source: &str, mut at: usize, cancel: Cancel<'_>) -> io::Result<Option<usize>> {
    let mut substitutions = vec![0];
    let mut previous = "";
    let mut next_check = at;
    while at < source.len() {
        if at >= next_check {
            check(cancel)?;
            next_check = at + 4096;
        }
        let depth = substitutions.last_mut().expect("inside a template");
        if *depth == 0 {
            match source.as_bytes()[at] {
                b'\\' => at += 2,
                b'`' => {
                    at += 1;
                    substitutions.pop();
                    if substitutions.is_empty() {
                        return Ok(Some(at));
                    }
                    previous = "`";
                }
                b'$' if source.as_bytes().get(at + 1) == Some(&b'{') => {
                    *depth = 1;
                    previous = "{";
                    at += 2;
                }
                _ => at += 1,
            }
        } else {
            let Some(m) = JS.find_iter(&source[at..]).next() else {
                break;
            };
            let start = at + m.start();
            at += m.end();
            let text = m.as_str();
            if text.starts_with("//") || text.starts_with("/*") {
                continue;
            }
            match text {
                "/" => {
                    if let Some(literal) = regex_literal(&source[start..], previous) {
                        at = start + literal.len();
                    }
                }
                "{" => *depth += 1,
                "}" => *depth -= 1,
                "`" => substitutions.push(0),
                _ => {}
            }
            previous = text;
        }
    }
    Ok(None)
}

fn literal(text: &str, quote: char) -> Option<&str> {
    text.strip_prefix(quote)?.strip_suffix(quote)
}

fn path(text: &str) -> Option<&str> {
    let quote = text.chars().next()?;
    if !matches!(quote, '\'' | '"' | '`') {
        return None;
    }
    let value = literal(text, quote)?;
    if value.contains(['\\', '\n', '\r']) || value.contains("${") {
        return None;
    }
    let value = value.split(['?', '#']).next()?;
    let path = if let Some(url) = value
        .strip_prefix("https://")
        .or_else(|| value.strip_prefix("http://"))
    {
        let (authority, rest) = url.split_at(url.find('/')?);
        let host = if let Some((host, port)) = authority.split_once(':') {
            if !port.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            port.parse::<u16>().ok()?;
            host
        } else {
            authority
        };
        let host = host.trim_end_matches('.');
        if host.is_empty()
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
            || ["hooks.slack.com", "hooks.slack-gov.com"]
                .iter()
                .any(|webhook_host| host.eq_ignore_ascii_case(webhook_host))
        {
            return None;
        }
        rest
    } else {
        value
    };
    // Slack-style incoming webhook paths carry a bearer secret even when
    // written relative to a base URL or passed through a proxy.
    if let Some(route) = path.strip_prefix("/services/") {
        let mut segments = route.split('/');
        if segments.next().is_some_and(|s| s.starts_with('T'))
            && segments.next().is_some_and(|s| s.starts_with('B'))
            && segments.next().is_some_and(|s| !s.is_empty())
        {
            return None;
        }
    }
    (path.starts_with('/')
        && !path.contains("//")
        && path.len() > 1
        && path.len() <= MAX_HTTP_PATH_BYTES
        && path
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/_-.~".contains(&b))
        && !path.split('/').any(|segment| matches!(segment, "." | "..")))
    .then_some(path)
}

// Two lookbehind tokens for a receiver and three lookahead tokens for a call.
fn http_path<'a>(window: [Token<'a>; 6]) -> Option<(&'a str, Range<usize>, usize)> {
    let [receiver, dot, name, open, arg, next] = window;
    if open.text != "(" || !matches!(next.text, "," | ")") {
        return None;
    }
    let method = dot.text == ".";
    let receiver_name = method.then_some(receiver.text);
    let fetch =
        name.text == "fetch" && matches!(receiver_name, None | Some("window" | "globalThis"));
    let verb = matches!(
        name.text,
        "get" | "post" | "put" | "patch" | "delete" | "head" | "options"
    ) && matches!(
        receiver_name,
        Some("axios" | "app" | "router" | "server" | "fastify")
    );
    if !fetch && !verb {
        return None;
    }
    let start = if method { receiver.start } else { name.start };
    Some((path(arg.text)?, start..next.end(), arg.start))
}

// JSX text is not JavaScript. Recognize simple tags/fragments only in JSX
// files, without interpreting attributes or attempting to validate JSX.
static JSX_TAG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A<(?:/?[A-Za-z_$][\w$.:\-]*(?:\s+[A-Za-z_$][\w$:\-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'))?)*\s*/?|/?)>"#).unwrap()
});

pub(super) fn script_targets(
    source: &str,
    file: &str,
    cancel: Cancel<'_>,
    discover_graphql: bool,
    mut found: impl FnMut(&str, Range<usize>, usize),
) -> io::Result<()> {
    let jsx = file
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("jsx") || ext.eq_ignore_ascii_case("tsx"));
    let mut offset = 0;
    let mut tokens = JS.find_iter(source);
    let mut window = [Token::default(); 6];
    let mut jsx_depth = 0usize;
    let mut jsx_expressions = Vec::<(usize, usize)>::new();
    loop {
        check(cancel)?;
        if jsx_depth != 0 {
            let Some(relative) = source[offset..].find(['<', '{']) else {
                break;
            };
            offset += relative;
            if source.as_bytes()[offset] == b'{' {
                jsx_expressions.push((jsx_depth, 1));
                jsx_depth = 0;
                offset += 1;
                tokens = JS.find_iter(&source[offset..]);
            } else if let Some(tag) = JSX_TAG.find_iter(&source[offset..]).next() {
                let text = tag.as_str();
                if text.starts_with("</") {
                    jsx_depth -= 1;
                } else if !text.ends_with("/>") {
                    jsx_depth += 1;
                }
                offset += text.len();
                if jsx_depth == 0 {
                    // Treat the completed element as a value, not a slash
                    // prefix or a continuation of tokens from before JSX.
                    window[5] = Token {
                        text: "JSX",
                        start: offset,
                    };
                    tokens = JS.find_iter(&source[offset..]);
                }
            } else {
                offset += 1;
            }
            continue;
        }
        let Some(m) = tokens.next() else { break };
        let start = offset + m.start();
        let mut text = m.as_str();
        if text.starts_with("//") || text.starts_with("/*") {
            continue;
        }
        if jsx
            && text == "<"
            && matches!(
                window[5].text,
                "" | "=" | "=>" | "(" | "[" | "{" | ":" | "?" | "," | ";" | "&" | "|" | "return" | "default"
            )
            && let Some(tag) = JSX_TAG.find_iter(&source[start..]).next()
            && !tag.as_str().starts_with("</")
            // `<T extends U>(` starts a TSX generic arrow, not an element.
            && tag.as_str().split_whitespace().nth(1) != Some("extends")
        {
            offset = start + tag.end();
            window = [Token::default(); 6];
            if tag.as_str().ends_with("/>") {
                text = "JSX";
                tokens = JS.find_iter(&source[offset..]);
            } else {
                jsx_depth = 1;
                continue;
            }
        } else if text == "}"
            && let Some((depth, braces)) = jsx_expressions.last_mut()
        {
            *braces -= 1;
            if *braces == 0 {
                jsx_depth = *depth;
                jsx_expressions.pop();
                window = [Token::default(); 6];
                offset = start + text.len();
                continue;
            }
        } else if text == "{"
            && let Some((_, braces)) = jsx_expressions.last_mut()
        {
            *braces += 1;
        } else if text == "/"
            && let Some(literal) = regex_literal(&source[start..], window[5].text)
        {
            text = literal;
            offset = start + literal.len();
            tokens = JS.find_iter(&source[offset..]);
        } else if text == "`" {
            let Some(end) = template_end(source, start + 1, cancel)? else {
                break;
            };
            text = &source[start..end];
            offset = end;
            tokens = JS.find_iter(&source[offset..]);
            if discover_graphql && window[5].text == "gql" && !text.contains("${") {
                graphql_targets(
                    &text[1..text.len() - 1],
                    start + 1,
                    true,
                    cancel,
                    |name, start, end| found(name, start..end, start),
                )?;
            }
        }
        window.rotate_left(1);
        window[5] = Token { text, start };
        if let Some((path, range, argument)) = http_path(window) {
            found(path, range, argument);
        }
    }
    check(cancel)
}

fn graphql_targets(
    source: &str,
    offset: usize,
    at_document_start: bool,
    cancel: Cancel<'_>,
    mut found: impl FnMut(&str, usize, usize),
) -> io::Result<()> {
    let mut tokens = GQL.find_iter(source).peekable();
    let mut groups = Vec::new();
    let mut arguments = 0;
    let (mut definition, mut selection) = (false, false);
    let mut top = at_document_start;
    let mut emit = |token: regex::Match<'_>| {
        let name = token.as_str();
        if name.len() <= 64 {
            found(name, offset + token.start(), offset + token.end());
        }
    };
    // Skip insignificant GraphQL punctuation/comments without collecting tokens.
    let skip_ignored = |tokens: &mut std::iter::Peekable<_>| -> io::Result<()> {
        while tokens
            .next_if(|m: &regex::Match<'_>| m.as_str() == "," || m.as_str().starts_with('#'))
            .is_some()
        {
            check(cancel)?;
        }
        Ok(())
    };
    loop {
        skip_ignored(&mut tokens)?;
        let Some(token) = tokens.next() else { break };
        check(cancel)?;
        let text = token.as_str();
        let mut completed = false;
        match text {
            "query" | "mutation" | "subscription" if groups.is_empty() => {
                skip_ignored(&mut tokens)?;
                let name = tokens.next_if(|m| starts_name(m.as_str()));
                skip_ignored(&mut tokens)?;
                // In an incomplete hunk, `query: { ... }` may just be an
                // argument. Require a visible operation header there.
                definition = at_document_start
                    || tokens
                        .peek()
                        .is_some_and(|m| matches!(m.as_str(), "(" | "{" | "@"));
                if definition && let Some(name) = name {
                    emit(name);
                }
            }
            "fragment" if groups.is_empty() => {
                skip_ignored(&mut tokens)?;
                if tokens.next_if(|m| starts_name(m.as_str())).is_some() {
                    skip_ignored(&mut tokens)?;
                    definition = tokens.next_if(|m| m.as_str() == "on").is_some();
                }
            }
            "{" => {
                if groups.is_empty() {
                    selection = definition || top;
                }
                groups.push('}');
            }
            "(" | "[" => {
                arguments += 1;
                groups.push(if text == "(" { ')' } else { ']' });
            }
            "}" | ")" | "]" => {
                if groups.pop() != text.chars().next() {
                    // A hunk may begin in a preceding definition. Discard its
                    // incomplete state so later explicit definitions can parse.
                    groups.clear();
                    arguments = 0;
                    definition = false;
                    selection = false;
                } else if text != "}" {
                    arguments -= 1;
                } else if groups.is_empty() {
                    completed = selection;
                    definition = false;
                    selection = false;
                }
            }
            "@" | "..." => {
                skip_ignored(&mut tokens)?;
                if let Some(name) = tokens.next_if(|m| starts_name(m.as_str()))
                    && text == "..."
                    && name.as_str() == "on"
                {
                    skip_ignored(&mut tokens)?;
                    tokens.next_if(|m| starts_name(m.as_str()));
                }
            }
            _ if selection && arguments == 0 && starts_name(text) => emit(token),
            _ => {}
        }
        // A shorthand query can follow a recognized, complete definition.
        top = completed;
    }
    check(cancel)
}

fn starts_name(text: &str) -> bool {
    text.as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
}
