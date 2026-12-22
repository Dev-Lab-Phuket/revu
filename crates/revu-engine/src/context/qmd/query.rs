use super::{MAX_QUERIES, QMD_QUERY_MAX_BYTES};
use revu_core::{provenance::is_safe_repo_relative_path, types::ReviewInput};
use std::collections::{BTreeMap, BTreeSet};

const MAX_FILES: usize = 128;
const MAX_HUNKS: usize = 128;
const MAX_HUNK_BYTES: usize = 4096;

type Topics<'a> = BTreeMap<String, BTreeSet<&'a str>>;

pub(super) struct Topic<'a> {
    pub text: String,
    pub files: BTreeSet<&'a str>,
}

pub(super) fn build(input: &ReviewInput) -> (Vec<Topic<'_>>, bool) {
    let hunk_files: BTreeSet<_> = input.hunks.iter().map(|hunk| hunk.file.as_str()).collect();
    let mut files = input
        .changed_files
        .iter()
        .filter(|path| hunk_files.is_empty() || hunk_files.contains(path.as_str()));
    let mut paths = Topics::new();
    let mut allowed = BTreeSet::new();
    for path in files
        .by_ref()
        .take(MAX_FILES)
        .filter(|path| safe_path(path))
    {
        allowed.insert(path.as_str());
        for (topic, sources) in path_queries(std::slice::from_ref(path)) {
            paths.entry(topic).or_default().extend(sources);
        }
    }
    let mut truncated = files.next().is_some() || input.hunks.len() > MAX_HUNKS;
    let mut symbols = Topics::new();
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
                    symbols.entry(topic).or_default().insert(hunk.file.as_str());
                }
            }
        }
    }
    symbols.retain(|topic, files| {
        if let Some(paths) = paths.get_mut(topic) {
            paths.append(files);
            false
        } else {
            true
        }
    });
    let mut paths = ordered_topics(paths);
    let mut symbols = ordered_topics(symbols);
    let candidates = paths
        .next()
        .into_iter()
        .chain(symbols.next())
        .chain(paths)
        .chain(symbols);
    let mut queries = Vec::new();
    let mut bytes = 0;
    for topic in candidates {
        if queries.len() == MAX_QUERIES || bytes + topic.text.len() > QMD_QUERY_MAX_BYTES {
            truncated = true;
            break;
        }
        bytes += topic.text.len();
        queries.push(topic);
    }
    (queries, truncated)
}

fn ordered_topics(topics: Topics<'_>) -> impl Iterator<Item = Topic<'_>> {
    let mut topics: Vec<_> = topics
        .into_iter()
        .map(|(text, files)| Topic { text, files })
        .collect();
    // Prefer more specific topics; the stable sort keeps ties alphabetical.
    topics.sort_by_key(|topic| std::cmp::Reverse(topic.text.split(' ').count()));
    topics.into_iter()
}

fn path_queries(paths: &[String]) -> Topics<'_> {
    paths
        .iter()
        .take(MAX_FILES)
        .filter(|path| safe_path(path))
        .filter_map(|path| {
            let mut parts = path.rsplit('/');
            let file = parts.next()?;
            let mut words = terms(file.rsplit_once('.').map_or(file, |(stem, _)| stem));
            if words.len() < 2
                && let Some(module) = parts.map(terms).find(|terms| !terms.is_empty())
            {
                for term in module {
                    if !words.contains(&term) {
                        words.push(term);
                    }
                }
                words.truncate(3);
            }
            (!words.is_empty()).then(|| (words.join(" "), path.as_str()))
        })
        .fold(Topics::new(), |mut topics, (text, file)| {
            topics.entry(text).or_default().insert(file);
            topics
        })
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

// Read declaration names and leading calls. Without cross-line state, a line
// inside a multiline comment or string can look like code.
fn identifier(mut line: &str) -> Option<&str> {
    line = line.trim_start();
    while let Some((first, rest)) = line.split_once(char::is_whitespace) {
        let rest = rest.trim_start();
        match first {
            "pub" | "pub(crate)" | "pub(super)" | "export" | "async" | "unsafe" => line = rest,
            // In `const fn name` and `const unsafe fn name`, `const` is only a modifier.
            "const" if rest.starts_with("fn ") || rest.starts_with("unsafe fn ") => line = rest,
            "fn" | "def" | "function" | "class" | "struct" | "enum" | "trait" | "interface"
            | "type" | "const" | "let" => {
                return rest
                    .strip_prefix("mut ")
                    .unwrap_or(rest)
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

#[cfg(test)]
#[test]
fn qmd_query_identifier_skips_rust_modifiers() {
    for (line, name) in [
        ("let mut pending_events = vec![];", "pending_events"),
        ("let mutable_events = 1;", "mutable_events"),
        ("pub const fn pending_events() -> u8 {", "pending_events"),
        ("const unsafe fn pending_events() {", "pending_events"),
        ("pub const PENDING_EVENTS: u8 = 1;", "PENDING_EVENTS"),
    ] {
        assert_eq!(identifier(line), Some(name), "{line}");
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::types::{DiffHunk, ReviewMode};

    fn ledger_input() -> ReviewInput {
        ReviewInput {
            repo: "fixture/ledgers".into(),
            cwd: "/fixture".into(),
            mode: ReviewMode::Branch,
            pr: None,
            base_sha: "base".into(),
            head_sha: "head".into(),
            hunks: vec![],
            changed_files: [
                "alpha_ledger.ts",
                "beta_ledger.ts",
                "charlie_ledger.ts",
                "delta_ledger.ts",
                "zebra_ledger.ts",
            ]
            .map(String::from)
            .into(),
            author_instructions: None,
            source_snapshot: None,
        }
    }

    #[test]
    fn qmd_query_uses_only_files_with_hunks() {
        let mut input = ledger_input();
        input.hunks.push(DiffHunk {
            file: "zebra_ledger.ts".into(),
            text: "@@ -1 +1 @@\n-1\n+2\n".into(),
            new_start: 1,
            new_lines: 1,
            added_lines: vec![1],
        });

        let (topics, truncated) = build(&input);
        let texts: Vec<_> = topics.iter().map(|topic| topic.text.as_str()).collect();
        assert_eq!(texts, ["zebra ledger"]);
        assert!(!truncated);
    }

    #[test]
    fn qmd_query_uses_file_topics_when_there_are_no_hunks() {
        let input = ledger_input();
        let (topics, truncated) = build(&input);
        let texts: Vec<_> = topics.iter().map(|topic| topic.text.as_str()).collect();
        assert_eq!(texts, ["alpha ledger", "beta ledger", "charlie ledger"]);
        assert!(truncated);
    }
}
