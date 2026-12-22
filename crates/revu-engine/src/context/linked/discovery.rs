//! Conservative literal discovery from the old and new views of each hunk.
use crate::context::process::{Cancel, check};
use regex::Regex;
use std::{io, ops::Range, sync::LazyLock};

pub(crate) const MAX_HTTP_PATH_BYTES: usize = 160;
pub(super) const SCRIPT_EXTENSIONS: &[&str] =
    &["js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts"];

// Whole comments and literals are consumed before inspecting identifiers.
// Discovery does not evaluate escapes, expressions or interpolations.
static JS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?s)//[^\n]*|/\*.*?(?:\*/|\z)|"(?:\\.|[^"\\\n])*(?:"|\n|\z)|'(?:\\.|[^'\\\n])*(?:'|\n|\z)|[A-Za-z_$][A-Za-z0-9_$]*|\S"#).unwrap()
});
static GQL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)#[^\n]*|""".*?(?:"""|\z)|"(?:\\.|[^"\\])*(?:"|\z)|\.\.\.|[A-Za-z_][A-Za-z0-9_]*|\S"#,
    )
    .unwrap()
});

pub(super) fn changed_targets(
    file: &str,
    diff: &str,
    cancel: Cancel<'_>,
    mut add: impl FnMut(&str),
) -> io::Result<()> {
    let graphql = file.ends_with(".gql") || file.ends_with(".graphql");
    if !graphql && !is_script(file) {
        return Ok(());
    }
    for side in ['+', '-'] {
        let mut source = String::new();
        let mut changed = Vec::<Range<usize>>::new();
        for row in diff.lines() {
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
            } else if let Some(body) = row.strip_prefix(' ') {
                source.push_str(body);
                source.push('\n');
            }
        }
        if changed.is_empty() {
            continue;
        }
        let found = |name: &str, start: usize, end: usize| {
            let index = changed.partition_point(|range| range.end <= start);
            if changed.get(index).is_some_and(|range| range.start < end) {
                add(name);
            }
        };
        if graphql {
            graphql_targets(&source, 0, cancel, found)?;
        } else {
            script_targets(&source, cancel, true, found)?;
        }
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
                }
                b'$' if source.as_bytes().get(at + 1) == Some(&b'{') => {
                    *depth = 1;
                    at += 2;
                }
                _ => at += 1,
            }
        } else {
            let Some(m) = JS.find_iter(&source[at..]).next() else {
                break;
            };
            at += m.end();
            match m.as_str() {
                "{" => *depth += 1,
                "}" => *depth -= 1,
                "`" => substitutions.push(0),
                _ => {}
            }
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
fn http_path<'a>(window: [Token<'a>; 6]) -> Option<(&'a str, usize, usize, usize)> {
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
    Some((path(arg.text)?, start, arg.end(), next.end()))
}

pub(super) fn script_targets(
    source: &str,
    cancel: Cancel<'_>,
    discover_graphql: bool,
    mut found: impl FnMut(&str, usize, usize),
) -> io::Result<()> {
    let mut offset = 0;
    let mut tokens = JS.find_iter(source);
    let mut window = [Token::default(); 6];
    while let Some(m) = tokens.next() {
        check(cancel)?;
        let start = offset + m.start();
        let mut text = m.as_str();
        if text.starts_with("//") || text.starts_with("/*") {
            continue;
        }
        if text == "`" {
            let Some(end) = template_end(source, start + 1, cancel)? else {
                break;
            };
            text = &source[start..end];
            offset = end;
            tokens = JS.find_iter(&source[offset..]);
            if discover_graphql && window[5].text == "gql" && !text.contains("${") {
                graphql_targets(&text[1..text.len() - 1], start + 1, cancel, &mut found)?;
            }
        }
        window.rotate_left(1);
        window[5] = Token { text, start };
        if let Some((path, start, arg_end, call_end)) = http_path(window) {
            // Changed calls may span lines; linked consumers must be on the
            // candidate line, including the argument's following delimiter.
            if discover_graphql || !source[start..call_end].contains('\n') {
                found(path, start, arg_end);
            }
        }
    }
    check(cancel)
}

fn graphql_targets(
    source: &str,
    offset: usize,
    cancel: Cancel<'_>,
    mut found: impl FnMut(&str, usize, usize),
) -> io::Result<()> {
    let mut tokens = GQL.find_iter(source).peekable();
    let mut groups = Vec::new();
    let mut arguments = 0;
    let (mut definition, mut selection, mut top) = (false, false, true);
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
        match text {
            "query" | "mutation" if groups.is_empty() => {
                definition = true;
                skip_ignored(&mut tokens)?;
                if let Some(name) = tokens.next_if(|m| starts_name(m.as_str())) {
                    emit(name);
                }
            }
            "fragment" if groups.is_empty() => definition = true,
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
        top = false;
    }
    check(cancel)
}

fn starts_name(text: &str) -> bool {
    text.as_bytes()
        .first()
        .is_some_and(|b| b.is_ascii_alphabetic() || *b == b'_')
}
