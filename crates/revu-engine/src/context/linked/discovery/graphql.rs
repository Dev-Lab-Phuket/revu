use crate::context::process::{Cancel, check};
use regex::Regex;
use std::{io, sync::LazyLock};

static GQL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"(?s)#[^\n]*|""".*?(?:"""|\z)|"(?:\\.|[^"\\])*(?:"|\z)|\.\.\.|[A-Za-z_][A-Za-z0-9_]*|\S"#,
    )
    .unwrap()
});

pub(super) fn graphql_targets(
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
