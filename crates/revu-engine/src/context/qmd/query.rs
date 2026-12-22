use super::{MAX_QUERIES, QMD_QUERY_MAX_BYTES};
use revu_core::{provenance::is_safe_repo_relative_path, types::ReviewInput};
use std::collections::BTreeSet;

const MAX_FILES: usize = 128;
const MAX_HUNKS: usize = 128;
const MAX_HUNK_BYTES: usize = 4096;

pub(super) fn build(input: &ReviewInput, pr_title: Option<&str>) -> (Vec<String>, bool) {
    let mut truncated = input.changed_files.len() > MAX_FILES || input.hunks.len() > MAX_HUNKS;
    let paths = path_queries(&input.changed_files);
    let allowed: BTreeSet<_> = input
        .changed_files
        .iter()
        .take(MAX_FILES)
        .filter(|path| safe_path(path))
        .map(String::as_str)
        .collect();
    let mut symbols = BTreeSet::new();
    for hunk in input
        .hunks
        .iter()
        .take(MAX_HUNKS)
        .filter(|hunk| allowed.contains(hunk.file.as_str()))
    {
        let end = hunk
            .text
            .floor_char_boundary(MAX_HUNK_BYTES.min(hunk.text.len()));
        let sample = &hunk.text[..end];
        let sample = if end < hunk.text.len() {
            truncated = true;
            sample
                .rsplit_once('\n')
                .map_or("", |(complete, _)| complete)
        } else {
            sample
        };
        let mut lines = sample.lines();
        let header = lines
            .next()
            .and_then(|line| line.strip_prefix("@@ -"))
            .and_then(|line| line.split_once(" @@"))
            .map(|(_, symbol)| symbol);
        for line in header
            .into_iter()
            .chain(lines.filter_map(|line| line.strip_prefix(['+', '-'])))
        {
            if let Some(name) = identifier(line) {
                let topic = terms(name).join(" ");
                if !topic.is_empty() {
                    symbols.insert(topic);
                }
            }
        }
    }
    // Title words may promote existing topics, but cannot introduce terms.
    let title = pr_title.filter(|_| input.pr.is_some()).unwrap_or_default();
    let title = title[..title.floor_char_boundary(256.min(title.len()))].to_ascii_lowercase();
    let title_words: BTreeSet<_> = title.split(|c: char| !c.is_ascii_alphabetic()).collect();
    let sort = |topics: BTreeSet<String>| {
        let mut topics: Vec<_> = topics.into_iter().collect();
        topics.sort_by_cached_key(|topic| {
            let words = topic.split(' ');
            std::cmp::Reverse((
                words
                    .clone()
                    .filter(|word| title_words.contains(word))
                    .count(),
                words.count(),
            ))
        });
        topics.into_iter()
    };
    symbols.retain(|topic| !paths.contains(topic));
    let mut paths = sort(paths);
    let mut symbols = sort(symbols);
    let candidates = paths
        .next()
        .into_iter()
        .chain(symbols.next())
        .chain(paths)
        .chain(symbols);
    let mut queries = Vec::new();
    let mut bytes = 0;
    for topic in candidates {
        if queries.len() == MAX_QUERIES || bytes + topic.len() > QMD_QUERY_MAX_BYTES {
            truncated = true;
            break;
        }
        bytes += topic.len();
        queries.push(topic);
    }
    (queries, truncated)
}

pub(super) fn path_queries(paths: &[String]) -> BTreeSet<String> {
    paths
        .iter()
        .take(MAX_FILES)
        .filter(|path| safe_path(path))
        .filter_map(|path| {
            let mut parts = path.rsplit('/');
            let file = parts.next()?;
            let mut words = terms(file.rsplit_once('.').map_or(file, |(stem, _)| stem));
            if words.len() < 2
                && let Some(mut module) = parts.map(terms).find(|terms| !terms.is_empty())
            {
                // The execution module is documented as the review pipeline, not execute.rs.
                if words.is_empty() && module == ["pipeline"] {
                    module.insert(0, "review".into());
                }
                for term in module {
                    if !words.contains(&term) {
                        words.push(term);
                    }
                }
                words.truncate(3);
            }
            (!words.is_empty()).then(|| words.join(" "))
        })
        .collect()
}

fn safe_path(path: &str) -> bool {
    path.len() <= 256
        && is_safe_repo_relative_path(path)
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.starts_with(['.', '-'])
                && !sensitive(part)
                && part
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
        && !["pem", "p12", "pfx", "key", "keystore"].iter().any(|ext| {
            path.rsplit_once('.')
                .is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case(ext))
        })
}

fn sensitive(value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    let compact: String = value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    [
        "secret",
        "credential",
        "authorization",
        "bearer",
        "password",
        "passwd",
        "privatekey",
        "apikey",
        "idrsa",
        "githubpat",
        "xox",
        "sklive",
        "sktest",
        "token",
    ]
    .iter()
    .any(|marker| compact.contains(marker))
        || value.contains("ghp_")
}

// Read declaration names and leading calls only, not arguments, strings, assignment
// values, comments, context lines, or arbitrary words in the diff.
fn identifier(mut line: &str) -> Option<&str> {
    line = line.trim_start();
    while let Some((first, rest)) = line.split_once(char::is_whitespace) {
        match first {
            "pub" | "pub(crate)" | "pub(super)" | "export" | "async" | "unsafe" => {
                line = rest.trim_start()
            }
            "fn" | "def" | "function" | "class" | "struct" | "enum" | "trait" | "interface"
            | "type" | "const" | "let" => {
                return rest
                    .trim_start()
                    .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                    .next();
            }
            _ => break,
        }
    }
    let (name, _) = line.split_once('(')?;
    let name = name.trim_end();
    name.bytes()
        .all(|c| c.is_ascii_alphanumeric() || c == b'_')
        .then_some(name)
}

fn terms(name: &str) -> Vec<String> {
    const GENERIC: &str = "a all and add bin change changes code common crate crates data default doc docs engine execute file fix for from get impl index input lib main mod new old output readme refactor revu run set src test tests the tool update utils with";
    if name.len() > 48 || name.bytes().any(|c| c.is_ascii_digit()) || sensitive(name) {
        return Vec::new();
    }
    let mut words = Vec::new();
    for part in name.split(|c: char| !c.is_ascii_alphabetic()) {
        let mut start = 0;
        let bytes = part.as_bytes();
        for end in 1..=bytes.len() {
            if end == bytes.len()
                || (bytes[end].is_ascii_uppercase()
                    && (bytes[end - 1].is_ascii_lowercase()
                        || bytes.get(end + 1).is_some_and(u8::is_ascii_lowercase)))
            {
                let word = part[start..end].to_ascii_lowercase();
                if (3..=24).contains(&word.len())
                    && !GENERIC.split(' ').any(|generic| generic == word)
                    && !words.contains(&word)
                {
                    words.push(word);
                    if words.len() == 3 {
                        return words;
                    }
                }
                start = end;
            }
        }
    }
    words
}
