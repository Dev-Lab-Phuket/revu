//! Bounded lexical filtering for the Git caller fallback; not a binding resolver.
use super::{PROVIDER_READ_CAP_BYTES, TEST, locale_cmp, process, search_row};
use crate::{
    diff::parse::safe_source_path,
    input::{pack::PackCallerSymbol, pr_provider::ProviderError, producer_consumer::Lexer},
    output::suggestion_source::read_suggestion_source,
};
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::LazyLock,
};

pub(super) static CALLER_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[\s;{}])(?:export\s+)?(?:default\s+)?(?:(?:declare|async|abstract)\s+)*(?:function(?:\s*\*\s*|\s+)|(?:class|interface|type|enum|const|let|var)\s+)([\w$]+)").unwrap()
});
static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\w$]+").unwrap());
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^\s*import\s+(?:\{([^{}]*)\}|\*\s+as\s+([\w$]+))\s+from\s+['"]([\w./$-]+)['"]\s*;?\s*$"#,
    )
    .unwrap()
});
const JS_EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];
const MAX_MATCHES: usize = 50;
const MAX_SOURCE_FILES: usize = 256;

#[derive(Default)]
pub(super) struct CallerRows<'a> {
    pub sites: Vec<(&'a str, u64)>,
    pub partial: bool,
    pub note: Option<&'static str>,
}

pub(super) fn caller_rows<'a, 'b>(
    cwd: &Path,
    raw: &'a str,
    target: &PackCallerSymbol,
    known: impl Iterator<Item = (&'b str, u64)>,
    test_chunk: bool,
    cancelled: process::Cancel<'_>,
) -> Result<CallerRows<'a>, ProviderError> {
    let mut result = CallerRows::default();
    let mut declarations: BTreeSet<_> = known.collect();
    let mut matches = BTreeMap::<_, Vec<_>>::new();
    for grep_row in raw.lines() {
        process::check(cancelled)?;
        let Some((path, line, text)) = search_row(grep_row) else {
            result.partial = true;
            continue;
        };
        let path = path.strip_prefix("./").unwrap_or(path);
        if safe_source_path(path)
            && !path
                .split('/')
                .any(|part| part.eq_ignore_ascii_case(".git"))
        {
            matches.entry(path).or_default().push((line, text));
        } else {
            result.partial = true;
        }
    }
    // A grep row cannot tell whether it begins inside a block comment or literal.
    // Scan from the start of each matching file, using one bounded source budget
    // per search and never treating a skipped or changed row as complete.
    let mut remaining = PROVIDER_READ_CAP_BYTES;
    let mut references = Vec::new();
    let mut named_export = false;
    let mut ambiguous_target = false;
    for (index, (path, mut lines)) in matches.into_iter().enumerate() {
        process::check(cancelled)?;
        if index == MAX_SOURCE_FILES || remaining == 0 {
            result.partial = true;
            break;
        }
        let Some(source) = read_suggestion_source(cwd, path, None) else {
            result.partial = true;
            continue;
        };
        let Some(left) = remaining.checked_sub(source.len()) else {
            result.partial = true;
            break;
        };
        remaining = left;
        let javascript = Path::new(path)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| JS_EXTENSIONS.contains(&ext));
        let mut lexer = Lexer::new(path.ends_with(".dart"));
        let mut masked = Vec::new();
        let mut originals = Vec::new();
        for text in source.lines() {
            process::check(cancelled)?;
            masked.push(lexer.mask(text).0);
            originals.push(text);
        }
        lines.sort_unstable();
        lines.dedup();
        let import = javascript
            .then(|| confirmed_import(cwd, path, target, &originals, &masked, cancelled))
            .transpose()?
            .flatten();
        for (line, text) in lines {
            process::check(cancelled)?;
            let index = (line - 1) as usize;
            if originals.get(index) != Some(&text) {
                result.partial = true;
                continue;
            }
            let code = &masked[index];
            let names: Vec<_> = CALLER_DECL
                .captures_iter(code)
                .filter_map(|m| m.get(1).filter(|name| name.as_str() == target.symbol))
                .collect();
            if !names.is_empty() {
                declarations.insert((path, line));
                if path == target.file && line == target.declaration_line {
                    named_export = code.trim_start().strip_prefix("export").is_some_and(|s| {
                        s.starts_with(char::is_whitespace)
                            && !s
                                .trim_start()
                                .strip_prefix("default")
                                .is_some_and(|tail| tail.starts_with(char::is_whitespace))
                    });
                }
                ambiguous_target |= names.len() > 1 && path == target.file;
            }
            if (path == target.file && target.declaration_line == 0)
                || (!test_chunk && TEST.is_match(path))
                || is_import(code)
            {
                continue;
            }
            let at_known_declaration = declarations.contains(&(path, line));
            let mut bound = false;
            let mut unbound = false;
            let mut unresolved_same_line = false;
            for token in IDENTIFIER.find_iter(code) {
                if token.as_str() != target.symbol
                    || names.iter().any(|n| n.range() == token.range())
                {
                    continue;
                }
                let imported = import
                    .as_ref()
                    .is_some_and(|binding| binding.references(code, token.start()));
                // If only the diff identifies a declaration, its identifier span
                // is unknown. Do not count arbitrary occurrences on that line.
                // A bare self-reference can keep the previous lexical behavior, but
                // a qualified reference on a declaration line needs a known import.
                let qualified = code[..token.start()].trim_end().ends_with(['.', '#']);
                unresolved_same_line |= at_known_declaration && qualified && !imported;
                unbound |=
                    !imported && (!at_known_declaration || (!names.is_empty() && !qualified));
                bound |= imported;
            }
            result.partial |= unresolved_same_line
                || at_known_declaration && names.is_empty() && !code.trim().is_empty();
            if bound || unbound {
                references.push((path, line, bound, unbound, javascript));
            }
        }
    }
    if ambiguous_target
        || declarations
            .iter()
            .filter(|(path, _)| *path == target.file)
            .count()
            > 1
    {
        result.partial = true;
        result.note = Some("ambiguous name at multiple declaration locations");
        return Ok(result);
    }
    let competing = declarations.iter().any(|(path, _)| *path != target.file);
    // An incomplete scan cannot rule out further declarations, but can still
    // supply lexical review hints without granting a budget discount.
    // Imports are the only positive binding evidence when a name has multiple sources.
    for (path, line, bound, unbound, javascript) in references {
        if competing {
            if unbound || !named_export {
                result.partial = true;
                result.note = Some("unresolved references to a name with competing declarations");
            }
            if !bound || !named_export {
                continue;
            }
        }
        result.partial |= !javascript;
        result.sites.push((path, line));
        if result.sites.len() > MAX_MATCHES {
            return Ok(CallerRows {
                partial: true,
                note: Some("ambiguous name"),
                ..Default::default()
            });
        }
    }
    result
        .sites
        .sort_by(|a, b| locale_cmp(a.0, b.0).then(a.1.cmp(&b.1)));
    Ok(result)
}

fn is_import(code: &str) -> bool {
    code.trim_start()
        .strip_prefix("import")
        .is_some_and(|tail| tail.starts_with(char::is_whitespace) || tail.starts_with(['{', '*']))
}

struct Import<'a> {
    binding: &'a str,
    namespace: bool,
}

impl Import<'_> {
    fn references(&self, code: &str, at: usize) -> bool {
        if !self.namespace {
            return self.is_use(code, at);
        }
        let Some(receiver) = code[..at].trim_end().strip_suffix('.') else {
            return false;
        };
        let receiver = receiver.trim_end();
        receiver.strip_suffix(self.binding).is_some_and(|before| {
            self.is_use(code, before.len())
                && IDENTIFIER.find_at(code, before.len()).is_some_and(|token| {
                    token.start() == before.len() && token.as_str() == self.binding
                })
        })
    }

    fn is_use(&self, code: &str, at: usize) -> bool {
        let before = code[..at].trim_end();
        let after = code[at + self.binding.len()..].trim_start();
        if self.namespace {
            return !before.ends_with(['.', '#'])
                && after.strip_prefix('.').is_some_and(|member| {
                    IDENTIFIER
                        .find(member.trim_start())
                        .is_some_and(|name| name.start() == 0)
                });
        }
        // Only simple bare calls can confirm a named import. Any other use of
        // the local name could be a shadowing declaration or parameter.
        let call_position = before.is_empty()
            || before.ends_with(['{', ';', '='])
            || before
                .strip_suffix("return")
                .is_some_and(|prefix| prefix.chars().next_back().is_none_or(char::is_whitespace));
        call_position && after.starts_with('(') && code.trim_end().ends_with(';')
    }
}

fn confirmed_import<'a>(
    cwd: &Path,
    path: &str,
    target: &PackCallerSymbol,
    originals: &[&'a str],
    masked: &[String],
    cancelled: process::Cancel<'_>,
) -> Result<Option<Import<'a>>, ProviderError> {
    let mut found = None;
    for (i, code) in masked.iter().enumerate() {
        process::check(cancelled)?;
        if !is_import(code) {
            continue;
        }
        let Some(m) = IMPORT.captures(originals[i]) else {
            continue;
        };
        let specifier = m.get(3).expect("import module capture");
        let raw = originals[i].as_bytes();
        if raw[specifier.start() - 1] != raw[specifier.end()] {
            continue;
        }
        let binding = if let Some(name) = m.get(2) {
            name.as_str()
        } else {
            let Some(name) = m.get(1).and_then(|names| {
                names
                    .as_str()
                    .split(',')
                    .map(str::trim)
                    .find(|name| *name == target.symbol)
            }) else {
                continue;
            };
            name
        };
        if imports_target(cwd, path, specifier.as_str(), &target.file) {
            if found.is_some() {
                return Ok(None);
            }
            found = Some((
                i,
                Import {
                    binding,
                    namespace: m.get(2).is_some(),
                },
            ));
        }
    }
    let Some((import_line, binding)) = found else {
        return Ok(None);
    };
    for (i, code) in masked.iter().enumerate() {
        process::check(cancelled)?;
        if i != import_line
            && IDENTIFIER.find_iter(code).any(|token| {
                token.as_str() == binding.binding && !binding.is_use(code, token.start())
            })
        {
            return Ok(None);
        }
    }
    Ok(Some(binding))
}

fn imports_target(cwd: &Path, from: &str, specifier: &str, target: &str) -> bool {
    if !specifier.starts_with("./") && !specifier.starts_with("../") {
        return false;
    }
    let mut parts: Vec<_> = from.split('/').collect();
    parts.pop();
    for part in specifier.split('/') {
        match part {
            "." => (),
            ".." if parts.pop().is_some() => (),
            ".." | "" => return false,
            _ => parts.push(part),
        }
    }
    let imported = parts.join("/");
    if imported == target {
        return true;
    }
    // An extensionless import is usable only if no sibling can also satisfy it.
    if Path::new(&imported).extension().is_some()
        || !target
            .strip_prefix(&imported)
            .and_then(|s| s.strip_prefix('.'))
            .is_some_and(|ext| JS_EXTENSIONS.contains(&ext))
    {
        return false;
    }
    let missing = |path: &str| {
        cwd.join(path)
            .symlink_metadata()
            .is_err_and(|err| err.kind() == std::io::ErrorKind::NotFound)
    };
    missing(&imported)
        && JS_EXTENSIONS
            .iter()
            .chain(["json", "node"].iter())
            .all(|ext| {
                let path = format!("{imported}.{ext}");
                path == target || missing(&path)
            })
}
