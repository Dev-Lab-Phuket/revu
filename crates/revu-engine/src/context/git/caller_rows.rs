//! Bounded lexical filtering for the Git caller fallback; not a binding resolver.
use super::{PROVIDER_READ_CAP_BYTES, TEST, locale_cmp, process, search_row};
use crate::{
    diff::parse::safe_source_path,
    input::{pack::PackCallerSymbol, pr_provider::ProviderError, producer_consumer::Lexer},
    output::suggestion_source::read_source_with_budget,
};
use regex::Regex;
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::LazyLock,
};

static CALLER_DECL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|[\s;{}])(?:export\s+)?(?:default\s+)?(?:(?:declare|async|abstract)\s+)*(?:function(?:\s*\*\s*|\s+)|(?:class|interface|type|enum|const|let|var)\s+)([\w$]+)").unwrap()
});
static IDENTIFIER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\w$]+").unwrap());
static IMPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^\s*import\s+(?:\{([^{}]*)\}|\*\s+as\s+([\w$]+))\s+from\s+['"]([\w./$-]+)['"]\s*(?:;|$)"#,
    )
    .unwrap()
});
const JS_EXTENSIONS: &[&str] = &["ts", "tsx", "js", "jsx", "mts", "cts", "mjs", "cjs"];
const MAX_MATCHES: usize = 50;
const MAX_SOURCE_FILES: usize = 256;

#[derive(Default)]
pub(super) struct CallerRows<'a> {
    pub sites: Vec<(&'a str, u64)>,
    pub sources: BTreeMap<&'a str, String>,
    pub partial: bool,
}

pub(super) fn caller_rows<'a>(
    cwd: &Path,
    raw: &'a str,
    target: &PackCallerSymbol,
    test_chunk: bool,
    cancelled: process::Cancel<'_>,
) -> Result<CallerRows<'a>, ProviderError> {
    let mut result = CallerRows::default();
    let mut matches = BTreeMap::<_, Vec<_>>::new();
    for grep_row in raw.lines() {
        process::check(cancelled)?;
        let Some((path, line, text)) = search_row(grep_row) else {
            result.partial = true;
            continue;
        };
        let path = path.strip_prefix("./").unwrap_or(path);
        if !safe_source_path(path)
            || path
                .split('/')
                .any(|part| part.eq_ignore_ascii_case(".git"))
        {
            result.partial = true;
        } else if (path != target.file || target.declaration_line != 0)
            && (test_chunk || !TEST.is_match(path))
        {
            matches.entry(path).or_default().push((line, text));
        }
    }
    // A grep row can begin inside a block comment. Scan only matching files,
    // with one source budget per search, and reuse them for the excerpts.
    let mut remaining = PROVIDER_READ_CAP_BYTES;
    let mut references = Vec::new();
    for (index, (path, lines)) in matches.into_iter().enumerate() {
        process::check(cancelled)?;
        if index == MAX_SOURCE_FILES || remaining == 0 {
            result.partial = true;
            break;
        }
        let Some(source) = read_source_with_budget(cwd, path, &mut remaining) else {
            result.partial = true;
            continue;
        };
        let originals: Vec<_> = source.lines().collect();
        let mut hits = BTreeSet::new();
        for (line, text) in lines {
            process::check(cancelled)?;
            if usize::try_from(line - 1)
                .ok()
                .and_then(|i| originals.get(i))
                != Some(&text)
            {
                result.partial = true;
            } else {
                hits.insert(line);
            }
        }
        let javascript = Path::new(path)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| JS_EXTENSIONS.contains(&ext));
        let mut lexer = Lexer::new(path.ends_with(".dart"));
        let mut bindings = BTreeSet::new();
        let first = references.len();
        for (i, text) in originals.into_iter().enumerate() {
            process::check(cancelled)?;
            let line = i as u64 + 1;
            let masked = lexer.mask(text).0;
            let mut code = masked.as_str();
            let hit = hits.contains(&line);
            if javascript && is_static_import(code) {
                if hit && let Some(binding) = matching_import(cwd, path, target, text) {
                    bindings.insert(binding);
                }
                // Keep any real code following a static import on the same line.
                code = code.split_once(';').map_or("", |(_, tail)| tail);
            }
            if !hit && bindings.is_empty() {
                continue;
            }
            let declarations: Vec<_> = CALLER_DECL
                .captures_iter(code)
                .filter_map(|m| m.get(1))
                .map(|name| name.range())
                .collect();
            let mut name_match = false;
            let mut import_match = false;
            for token in IDENTIFIER.find_iter(code) {
                if declarations.contains(&token.range()) {
                    continue;
                }
                name_match |= token.as_str() == target.symbol && hit;
                import_match |= is_import_reference(&bindings, code, &token, &target.symbol);
                if import_match {
                    break;
                }
            }
            if name_match || import_match {
                references.push((path, line, import_match));
            }
        }
        if references.len() != first {
            result.sources.insert(path, source);
        }
    }
    // Explicit local imports make a better excerpt, not a coverage claim.
    references.sort_by(|a, b| {
        b.2.cmp(&a.2)
            .then_with(|| locale_cmp(a.0, b.0))
            .then(a.1.cmp(&b.1))
    });
    result.partial |= references.len() > MAX_MATCHES;
    result.sites = references
        .into_iter()
        .take(MAX_MATCHES)
        .map(|(path, line, _)| (path, line))
        .collect();
    Ok(result)
}

fn is_static_import(code: &str) -> bool {
    code.trim_start()
        .strip_prefix("import")
        .is_some_and(|tail| {
            (tail.starts_with(char::is_whitespace) || tail.starts_with(['{', '*']))
                && !tail.trim_start().starts_with(['(', '.'])
        })
}

fn is_import_reference(
    bindings: &BTreeSet<(&str, bool)>,
    code: &str,
    token: &regex::Match<'_>,
    target: &str,
) -> bool {
    if bindings.is_empty() {
        return false;
    }
    let before = code[..token.start()].trim_end();
    if let Some(prefix) = before.strip_suffix('.') {
        let receiver = prefix.trim_end();
        let prefix =
            receiver.trim_end_matches(|c: char| c.is_alphanumeric() || matches!(c, '_' | '$'));
        token.as_str() == target
            && bindings.contains(&(&receiver[prefix.len()..], true))
            && !prefix.trim_end().ends_with(['.', '#'])
    } else {
        bindings.contains(&(token.as_str(), false))
            && !before.ends_with('#')
            && code[token.end()..].trim_start().starts_with('(')
    }
}

fn matching_import<'a>(
    cwd: &Path,
    path: &str,
    target: &PackCallerSymbol,
    text: &'a str,
) -> Option<(&'a str, bool)> {
    let m = IMPORT.captures(text)?;
    let specifier = m.get(3)?;
    let raw = text.as_bytes();
    if raw[specifier.start() - 1] != raw[specifier.end()]
        || !imports_target(cwd, path, specifier.as_str(), &target.file)
    {
        return None;
    }
    let namespace = m.get(2);
    let binding = if let Some(name) = namespace {
        name.as_str()
    } else {
        m.get(1)?.as_str().split(',').find_map(|names| {
            let mut words = names.split_whitespace();
            let name = words.next()?;
            if name != target.symbol {
                return None;
            }
            match (words.next(), words.next(), words.next()) {
                (None, None, None) => Some(name),
                (Some("as"), Some(alias), None) => Some(alias),
                _ => None,
            }
        })?
    };
    Some((binding, namespace.is_some()))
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
    // An extensionless import is useful only if no sibling can also satisfy it.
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
