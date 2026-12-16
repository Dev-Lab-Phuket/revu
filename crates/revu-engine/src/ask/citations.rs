//! Parse the model's untrusted answer and validate evidence in the owned checkout.

use std::{
    collections::HashMap,
    io::{self, Read},
    path::{Path, PathBuf},
};

use revu_core::{
    control::{has_control, has_unsafe_text_control, js_whitespace},
    output::wire::AskCitation,
};
use serde_json::Value;

use crate::tools::path::open_absolute_nofollow;

const ANSWER_MAX: usize = 4_000;
const CITATIONS_MAX: usize = 16;
const FILE_MAX: u64 = 2 * 1024 * 1024;
const TOTAL_MAX: u64 = 8 * 1024 * 1024;

pub(super) struct Answer {
    pub text: String,
    pub truncated: bool,
    pub candidates: Vec<Value>,
}

pub(super) fn parse(text: &str) -> Option<Answer> {
    let text = text.trim_matches(js_whitespace);
    let payload = if text.starts_with("```") {
        let (opening, rest) = text.strip_prefix("```json")?.split_once('\n')?;
        if !opening
            .strip_suffix('\r')
            .unwrap_or(opening)
            .bytes()
            .all(|b| matches!(b, b' ' | b'\t'))
        {
            return None;
        }
        rest.strip_suffix("\r\n```")
            .or_else(|| rest.strip_suffix("\n```"))?
    } else {
        text
    };
    let Value::Object(mut object) = serde_json::from_str(payload).ok()? else {
        return None;
    };
    let Value::String(answer) = object.remove("answer")? else {
        return None;
    };
    let candidates = match object.remove("citations") {
        None => Vec::new(),
        Some(Value::Array(items)) => items,
        _ => return None,
    };
    if !object.is_empty() {
        return None;
    }
    let mut answer = sanitize(&answer);
    let truncated = answer.char_indices().nth(ANSWER_MAX).map(|(i, _)| i);
    if let Some(index) = truncated {
        answer.truncate(index);
    }
    Some(Answer {
        text: answer,
        truncated: truncated.is_some(),
        candidates,
    })
}

pub(super) fn sanitize(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .chars()
        .filter(|ch| !has_unsafe_text_control(ch.encode_utf8(&mut [0; 4])))
        .collect()
}

pub(super) fn validate(items: Vec<Value>, cwd: &Path) -> io::Result<(Vec<AskCitation>, u64)> {
    let root = cwd.canonicalize()?;
    let mut files = HashMap::new();
    let mut used = 0;
    let count = items.len();
    let valid: Vec<_> = items
        .into_iter()
        .take(CITATIONS_MAX)
        .filter_map(|raw| {
            let mut item = candidate(raw)?;
            item.path = check(&root, &item, &mut files, &mut used)?;
            Some(item)
        })
        .collect();
    let dropped = (count - valid.len()) as u64;
    Ok((valid, dropped))
}

fn candidate(raw: Value) -> Option<AskCitation> {
    let Value::Object(mut object) = raw else {
        return None;
    };
    let Value::String(path) = object.remove("path")? else {
        return None;
    };
    if !valid_path_text(&path) {
        return None;
    }
    let line = line_number(object.remove("line")?)?;
    let end_line = match object.remove("end_line") {
        None => None,
        Some(value) => Some(line_number(value).filter(|&end| end >= line)?),
    };
    let quote = match object.remove("quote") {
        None => None,
        Some(Value::String(quote)) => {
            let quote = sanitize(&quote);
            if quote.chars().count() > 500 {
                return None;
            }
            Some(quote)
        }
        _ => return None,
    };
    object.is_empty().then_some(AskCitation {
        path,
        line,
        end_line,
        quote,
    })
}

fn valid_path_text(path: &str) -> bool {
    !path.is_empty() && !has_control(path) && path.chars().count() <= 1_024
}

fn line_number(value: Value) -> Option<u64> {
    let n = value.as_f64()?;
    // Every supported line number is well below this exactly represented boundary.
    (n >= 1.0 && n < u64::MAX as f64 && n.fract() == 0.0).then_some(n as u64)
}

fn check(
    root: &Path,
    item: &AskCitation,
    files: &mut HashMap<PathBuf, String>,
    used: &mut u64,
) -> Option<String> {
    let path = Path::new(&item.path);
    if path.is_absolute() || item.path.split(['/', '\\']).any(|part| part == "..") {
        return None;
    }
    let file = root
        .join(path.components().collect::<PathBuf>())
        .canonicalize()
        .ok()?;
    let relative = file.strip_prefix(root).ok()?.to_str()?;
    if !valid_path_text(relative) || relative.starts_with("..") {
        return None;
    }
    if !files.contains_key(&file) {
        let info = file.metadata().ok()?;
        let limit = FILE_MAX.min(TOTAL_MAX - *used);
        if limit == 0 || !info.is_file() || info.len() > limit {
            return None;
        }
        let reader = open_absolute_nofollow(&file).ok()?;
        let info = reader.metadata().ok()?;
        if !info.is_file() || info.len() > limit {
            return None;
        }
        // Charge the read before checking evidence (and even after a partial I/O error).
        let mut contents = Vec::new();
        let mut reader = reader.take(limit);
        let result = reader.read_to_end(&mut contents);
        *used += contents.len() as u64;
        result.ok()?;
        if reader.limit() == 0 && reader.get_ref().metadata().ok()?.len() > limit {
            return None;
        }
        files.insert(
            file.clone(),
            String::from_utf8_lossy(&contents).replace("\r\n", "\n"),
        );
    }
    let start = usize::try_from(item.line - 1).ok()?;
    let end = usize::try_from(item.end_line.unwrap_or(item.line)).ok()?;
    let text = &files[&file];
    if text.is_empty() {
        return None;
    }
    let from = if start == 0 {
        0
    } else {
        let (separator, _) = text.match_indices('\n').nth(start - 1)?;
        let from = separator + 1;
        if from == text.len() {
            return None;
        }
        from
    };
    let through = text[from..]
        .split_inclusive('\n')
        .scan(from, |offset, line| {
            *offset += line.len();
            Some(*offset - usize::from(line.ends_with('\n')))
        })
        .nth(end - start - 1)?;
    if let Some(quote) = &item.quote
        && !text[from..through].contains(quote)
    {
        return None;
    }
    Some(relative.to_owned())
}
