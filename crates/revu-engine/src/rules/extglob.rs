//! Compile picomatch-style extglob operators for the shared path matcher.

use fancy_regex::{Regex, RegexBuilder};

const GLOBSTAR: &str = r"(?:(?!(?:\A|/)\.{1,2}(?:/|\z))[^\r\n\u{2028}\u{2029}])*?";
const ONE_CHAR: &str = r"(?=[^\r\n\u{2028}\u{2029}])";
const NO_DOTS: &str = r"(?!\.{1,2}(?:/|\z))";

/// Leave patterns without extglobs on the existing glob matcher. Escapes,
/// quotes and character classes are skipped by both the detector and compiler.
pub(super) fn compile(pattern: &str) -> Option<Result<Regex, String>> {
    if !tokens(pattern).any(|(_, token)| operator(token)) {
        return None;
    }
    Some(
        expression(pattern, Position::Start, true, false, 0).and_then(|body| {
            RegexBuilder::new(&format!(r"\A(?:{body})\z"))
                .backtrack_limit(100_000)
                .delegate_size_limit(2 * 1024 * 1024)
                .build()
                .map_err(|error| error.to_string())
        }),
    )
}

fn operator(token: &str) -> bool {
    matches!(token, "@(" | "+(" | "?(" | "*(" | "!(")
}

fn tokens(mut value: &str) -> impl Iterator<Item = (usize, &str)> {
    let mut at = 0;
    std::iter::from_fn(move || {
        let ch = value.chars().next()?;
        let size = match ch {
            '\\' => 1 + value[1..].chars().next().map_or(0, char::len_utf8),
            '"' => value[1..].find('"').map_or(value.len(), |i| i + 2),
            '[' => class_end(value).unwrap_or(1),
            '@' | '+' | '?' | '*' | '!'
                if value[1..].starts_with('(') && !value[2..].starts_with('?') =>
            {
                2
            }
            _ => ch.len_utf8(),
        };
        let (token, rest) = value.split_at(size);
        let start = at;
        at += size;
        value = rest;
        Some((start, token))
    })
}

fn class_end(value: &str) -> Option<usize> {
    let mut rest = &value[1..];
    if rest.starts_with('^') {
        rest = &rest[1..];
    }
    if rest.starts_with(']') {
        rest = &rest[1..];
    }
    while let Some(ch) = rest.chars().next() {
        match ch {
            ']' => return Some(value.len() - rest.len() + 1),
            '\\' => rest = &rest[1 + rest[1..].chars().next().map_or(0, char::len_utf8)..],
            '[' if rest.starts_with("[:") && rest.contains(":]") => {
                rest = &rest[rest.find(":]").unwrap() + 2..];
            }
            _ => rest = &rest[ch.len_utf8()..],
        }
    }
    None
}

fn close_group(value: &str, open: &str) -> Option<usize> {
    let mut depth = 0;
    let close = if open == "{" { "}" } else { ")" };
    for (offset, token) in tokens(value) {
        if token == open || (open == "(" && operator(token)) {
            depth += 1;
        } else if token == close {
            if depth == 0 {
                return Some(offset);
            }
            depth -= 1;
        }
    }
    None
}

fn split_group<'a>(value: &'a str, separator: &str) -> Vec<&'a str> {
    let (mut parens, mut braces, mut start) = (0usize, 0usize, 0);
    let mut branches = Vec::new();
    for (offset, token) in tokens(value) {
        match token {
            "(" => parens += 1,
            ")" => parens = parens.saturating_sub(1),
            "{" => braces += 1,
            "}" => braces = braces.saturating_sub(1),
            _ if operator(token) => parens += 1,
            _ if token == separator && parens == 0 && braces == 0 => {
                branches.push(&value[start..offset]);
                start = offset + 1;
            }
            _ => (),
        }
    }
    branches.push(&value[start..]);
    branches
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Position {
    Start,
    Segment,
    Branch,
    Dot,
    Group,
    Other,
}

fn expression(
    mut value: &str,
    mut position: Position,
    terminal: bool,
    in_negation: bool,
    depth: usize,
) -> Result<String, String> {
    if depth > 64 {
        return Err("extglob nesting limit exceeded".into());
    }
    let mut out = String::new();
    while let Some((_, token)) = tokens(value).next() {
        let rest = &value[token.len()..];
        if (operator(token) || matches!(token, "(" | "{"))
            && let Some(end) = close_group(rest, if token == "{" { "{" } else { "(" })
        {
            let body = &rest[..end];
            let suffix = &rest[end + 1..];
            let at_end = terminal && suffix.is_empty();
            let sep = if token == "{" { "," } else { "|" };
            let branches = split_group(body, sep);
            if token == "{" && branches.len() == 1 {
                if let Some((a, b)) = body.split_once("..")
                    && let ([a], [b]) = (a.as_bytes(), b.as_bytes())
                    && a.is_ascii_alphanumeric()
                    && b.is_ascii_alphanumeric()
                {
                    out.push_str(&format!(
                        "[{}-{}]",
                        char::from(*a.min(b)),
                        char::from(*a.max(b))
                    ));
                } else {
                    out.push_str(&regex::escape(&value[..token.len() + end + 1]));
                }
                value = suffix;
                position = Position::Other;
                continue;
            }
            if position == Position::Start && matches!(token, "+(" | "?(" | "*(" | "!(") {
                out.push_str(ONE_CHAR);
            }
            let safety = if matches!(token, "+(" | "*(") {
                repetition(&branches)
            } else {
                Repetition::Normal
            };
            let normal = matches!(safety, Repetition::Normal);
            match safety {
                Repetition::Literal => {
                    if position == Position::Start {
                        out.clear();
                    }
                    out.push_str(&regex::escape(&value[..token.len() + end + 1]));
                }
                Repetition::Characters(chars) => out.push_str(&format!("[{chars}]*")),
                Repetition::Normal => {
                    let negate = token == "!(";
                    let branch_count = branches.len();
                    let combined = branches
                        .into_iter()
                        .enumerate()
                        .map(|(index, branch)| {
                            expression(
                                branch,
                                Position::Branch,
                                at_end && !negate && index + 1 == branch_count,
                                in_negation || negate,
                                depth + 1,
                            )
                        })
                        .collect::<Result<Vec<_>, _>>()?
                        .join("|");
                    if negate {
                        let across_slashes = body.len() > 1 && body.contains('/');
                        let tail = if body.contains('*')
                            && suffix
                                .strip_prefix('.')
                                .is_some_and(|s| !s.is_empty() && !s.contains(['\\', '/', '.']))
                        {
                            expression(suffix, Position::Other, terminal, in_negation, depth + 1)?
                        } else if at_end || across_slashes {
                            r"\z".into()
                        } else {
                            String::new()
                        };
                        let star = if across_slashes { GLOBSTAR } else { "[^/]*?" };
                        out.push_str(&format!("(?!(?:{combined}){tail}){star}"));
                    } else {
                        let quantifier = match token {
                            "+(" => "+",
                            "*(" => "*",
                            "?(" => "?",
                            _ => "",
                        };
                        out.push_str(&format!("(?:{combined}){quantifier}"));
                    }
                }
            }
            position = if normal && token != "!(" && token != "{" {
                Position::Group
            } else {
                Position::Other
            };
            value = suffix;
            continue;
        }
        value = rest;
        match token {
            "/" if rest.starts_with("**/") => {
                let mut suffix = &rest[3..];
                while let Some(next) = suffix.strip_prefix("**/") {
                    suffix = next;
                }
                if suffix == "**" && terminal && !in_negation {
                    out.push_str(&format!("(?:/{NO_DOTS}{GLOBSTAR})?"));
                    break;
                }
                out.push_str(&format!("/(?:{NO_DOTS}{GLOBSTAR}/)?"));
                value = suffix;
                position = Position::Segment;
                continue;
            }
            "/" if rest == "**" && (terminal || in_negation) => {
                if in_negation {
                    out.push_str(&format!("/{NO_DOTS}{GLOBSTAR}"));
                } else {
                    out.push_str(&format!("(?:/{NO_DOTS}{GLOBSTAR})?"));
                }
                break;
            }
            "/" => {
                out.push('/');
                position = Position::Segment;
                continue;
            }
            "*" => {
                let stars = rest.bytes().take_while(|&b| b == b'*').count();
                value = &rest[stars..];
                let at_boundary = matches!(
                    position,
                    Position::Start | Position::Segment | Position::Branch | Position::Group
                );
                if stars > 0 && at_boundary && value.starts_with('/') {
                    if position == Position::Branch {
                        out.push_str(&format!("{GLOBSTAR}/"));
                    } else {
                        out.push_str(&format!("(?:{GLOBSTAR}/)?"));
                    }
                    value = &value[1..];
                    position = Position::Segment;
                    continue;
                }
                if stars > 0
                    && at_boundary
                    && value.is_empty()
                    && (matches!(position, Position::Start | Position::Group)
                        || terminal
                        || in_negation)
                {
                    out.push_str(GLOBSTAR);
                } else {
                    if matches!(
                        position,
                        Position::Start | Position::Segment | Position::Dot
                    ) {
                        out.push_str(if position == Position::Dot {
                            r"(?!\.?(/|\z))"
                        } else {
                            NO_DOTS
                        });
                        out.push_str(ONE_CHAR);
                    }
                    out.push_str("[^/]*?");
                    if terminal && value.is_empty() {
                        out.push_str("/?");
                    }
                }
            }
            "?" | "+" if position == Position::Group => out.push_str(token),
            "?" => out.push_str("[^/]"),
            "." if matches!(
                position,
                Position::Start | Position::Segment | Position::Branch
            ) =>
            {
                out.push_str(r"\.");
                position = Position::Dot;
                continue;
            }
            _ if token.starts_with('[') && token.len() > 1 => {
                let body = &token[1..token.len() - 1];
                let class = if let Some(body) = body.strip_prefix('^') {
                    format!("[^/{body}]")
                } else {
                    token.to_owned()
                };
                if body
                    .chars()
                    .any(|c| matches!(c, '^' | '-' | '\\' | '[' | ']'))
                {
                    out.push_str(&class);
                } else {
                    out.push_str(&format!("(?:{}|{class})", regex::escape(token)));
                }
                if terminal && rest.is_empty() {
                    out.push_str("/?");
                }
            }
            _ => {
                let literal = token
                    .strip_prefix('\\')
                    .filter(|s| !s.is_empty())
                    .or_else(|| {
                        token
                            .strip_prefix('"')
                            .map(|s| s.strip_suffix('"').unwrap_or(s))
                    })
                    .unwrap_or(token);
                out.push_str(&regex::escape(literal));
            }
        }
        position = Position::Other;
    }
    Ok(out)
}

enum Repetition {
    Normal,
    Literal,
    Characters(String),
}

fn plain_branch(value: &str) -> Option<String> {
    let value = value.trim();
    let value = value
        .strip_prefix("@(")
        .and_then(|s| s.strip_suffix(')'))
        .filter(|s| !s.contains(['\\', '(', ')', '[', ']', '{', '}', '|']))
        .unwrap_or(value);
    let mut chars = value.chars();
    let mut out = String::new();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => out.push(chars.next()?),
            '?' | '*' | '+' | '@' | '!' | '(' | ')' | '[' | ']' | '{' | '}' => return None,
            _ => out.push(ch),
        }
    }
    Some(out)
}

fn single_char(value: &str) -> Option<char> {
    let value = plain_branch(value)?;
    let mut chars = value.chars();
    let ch = chars.next()?;
    (ch.len_utf16() == 1 && chars.next().is_none()).then_some(ch)
}

fn star_sequence(mut value: &str) -> Option<Vec<char>> {
    let mut chars = Vec::new();
    while let Some(body) = value.strip_prefix("*(") {
        let end = close_group(body, "(")?;
        chars.push(single_char(&body[..end])?);
        value = &body[end + 1..];
    }
    (value.is_empty() && !chars.is_empty()).then_some(chars)
}

// Match the reference's literal fallback for risky repeated groups. Flatten
// groups of single-character stars instead of emitting nested quantifiers.
fn repetition(branches: &[&str]) -> Repetition {
    let mut repeats = std::collections::BTreeSet::new();
    let (mut saw_stars, mut combinable) = (false, true);
    let mut chars = String::new();
    for branch in branches.iter().map(|branch| branch.trim()) {
        if branches.len() > 1
            && (branch.is_empty() || branch.bytes().all(|c| matches!(c, b'*' | b'?')))
        {
            return Repetition::Literal;
        }
        let plain = plain_branch(branch);
        if branches.len() > 1
            && let Some(plain) = &plain
            && let Some(ch) = plain.chars().next()
            && plain.chars().all(|c| c == ch)
            && !repeats.insert(ch)
        {
            return Repetition::Literal;
        }
        if let Some(sequence) = star_sequence(branch) {
            saw_stars = true;
            for ch in sequence {
                chars.push_str(&regex::escape(&ch.to_string()));
            }
        } else if let Some(ch) = single_char(branch) {
            chars.push_str(&regex::escape(&ch.to_string()));
        } else {
            combinable = false;
            if let Some(body) = branch
                .strip_prefix("+(")
                .or_else(|| branch.strip_prefix("*("))
                && close_group(body, "(").is_some_and(|end| end + 1 == body.len())
            {
                return Repetition::Literal;
            }
        }
    }
    match (saw_stars, combinable) {
        (true, true) => Repetition::Characters(chars),
        (true, false) => Repetition::Literal,
        _ => Repetition::Normal,
    }
}
