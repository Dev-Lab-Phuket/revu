use super::{graphql::graphql_targets, http_path::path};
use crate::context::process::{Cancel, check};
use regex::Regex;
use std::{io, ops::Range, sync::LazyLock};

pub(in super::super) const SCRIPT_EXTENSIONS: &[&str] =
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

pub(in super::super) fn is_script(file: &str) -> bool {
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

pub(in super::super) fn script_targets(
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
