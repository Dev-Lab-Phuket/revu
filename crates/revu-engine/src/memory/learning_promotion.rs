//! Build a promotion preview and bind the exact learning and config revisions to publication.

use std::collections::BTreeMap;
use std::io;
use std::path::Path;

use revu_core::{
    path::is_repo_relative_path,
    rules::config::{RepoConfigSource, resolve_repo_config},
    types::{Learning, LearningKind},
};
use serde_yaml_ng::{Mapping, Value};

use crate::rules::repo_write::{ConfigRevision, RepoWritePreview};

use super::learnings::{LearningError, LearningStore, learning_record_hash};

pub struct LearningPromotion {
    id: String,
    hash: String,
    preview: RepoWritePreview,
    pub warning: Option<&'static str>,
}

impl LearningPromotion {
    pub fn diff(&self) -> String {
        self.preview.promotion_diff()
    }

    pub fn publish(self, store: &LearningStore, yes: bool) -> Result<(), LearningError> {
        self.preview
            .publish_promotion(store, &self.id, &self.hash, yes)
    }
}

pub fn preview_learning_promotion(
    root: &Path,
    learning: &Learning,
) -> Result<LearningPromotion, LearningError> {
    let root = root.canonicalize()?;
    let pattern = learning.pattern.replace('\\', "/");
    if !is_repo_relative_path(&pattern) {
        return Err(invalid(
            "learning pattern cannot be represented beneath selected config directory",
        ));
    }
    let mut inputs = BTreeMap::new();
    let selected = resolve_repo_config(&pattern, |path| {
        let candidate = root.join(path);
        let parent = candidate.parent().expect("configuration parent");
        match parent.canonicalize() {
            Ok(parent) if !parent.starts_with(&root) => {
                return Err(io::Error::other("promotion target escapes repository"));
            }
            Ok(_) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        let revision = ConfigRevision::read(candidate)?;
        let text = revision
            .bytes()
            .map(|bytes| std::str::from_utf8(bytes).map(str::to_owned))
            .transpose()
            .map_err(io::Error::other)?;
        inputs.insert(path.to_owned(), revision);
        Ok(text)
    })?;
    if let Some(config) = &selected
        && config.source == RepoConfigSource::Yaml
        && !config.path.ends_with(".revu.yaml")
    {
        return Err(invalid(format!(
            "applicable {} blocks promotion; migrate it to .revu.yaml first",
            config.path
        )));
    }
    let dir = selected.as_ref().map_or("", |config| &config.dir);
    let (target, relative_pattern) = if dir.is_empty() {
        (".revu.yaml".into(), pattern.as_str())
    } else {
        let relative = pattern
            .strip_prefix(dir)
            .and_then(|rest| rest.strip_prefix('/'))
            .filter(|path| is_repo_relative_path(path))
            .ok_or_else(|| {
                invalid("learning pattern cannot be represented beneath selected config directory")
            })?;
        (format!("{dir}/.revu.yaml"), relative)
    };
    let revision = inputs
        .remove(&target)
        .ok_or_else(|| invalid("promotion target revision unavailable"))?;
    let before = revision
        .bytes()
        .and_then(|bytes| std::str::from_utf8(bytes).ok())
        .unwrap_or_default();
    let source = selected
        .as_ref()
        .filter(|config| config.source == RepoConfigSource::Coderabbit)
        .map(|config| config.text.as_str());
    let after = append_rule(before, source, relative_pattern, &learning.statement)?;
    Ok(LearningPromotion {
        id: learning.id.clone(), hash: learning_record_hash(learning),
        preview: RepoWritePreview::new(&root, &target, revision, inputs.into_values().collect(), after)?,
        warning: (learning.kind == LearningKind::Exception).then_some(
            "Promotion is for durable rules; time-bounded exceptions should remain learnings and be removed when obsolete.",
        ),
    })
}

fn append_rule(
    before: &str,
    source: Option<&str>,
    pattern: &str,
    statement: &str,
) -> Result<String, LearningError> {
    fn parse(text: &str) -> Result<Mapping, LearningError> {
        let document: Option<Mapping> = serde_yaml_ng::from_str(text)
            .map_err(|error| invalid(format!("invalid YAML: {error}")))?;
        Ok(document.unwrap_or_default())
    }
    let mut doc = parse(before)?;
    let reviews = Value::from("reviews");
    if before.is_empty()
        && let Some(source) = source
        && let Some(value) = parse(source)?.remove(&reviews)
    {
        doc.insert(reviews.clone(), value);
    }
    let reviews = doc
        .entry(reviews)
        .or_insert_with(|| Value::Mapping(Mapping::new()));
    let entries = reviews
        .as_mapping_mut()
        .ok_or_else(|| invalid("reviews must be a mapping"))?
        .entry(Value::from("path_instructions"))
        .or_insert_with(|| Value::Sequence(Vec::new()))
        .as_sequence_mut()
        .ok_or_else(|| invalid("reviews.path_instructions must be an array"))?;
    let path_key = Value::from("path");
    let instruction_key = Value::from("instructions");
    let duplicate = entries.iter().any(|entry| {
        entry.get(&path_key).and_then(Value::as_str) == Some(pattern)
            && entry.get(&instruction_key).and_then(Value::as_str) == Some(statement)
    });
    if duplicate && !before.is_empty() {
        return Ok(before.into());
    }
    let pair = Value::Mapping(Mapping::from_iter([
        (path_key, Value::from(pattern)),
        (instruction_key, Value::from(statement)),
    ]));
    if !duplicate {
        entries.push(pair.clone());
    }
    let yaml = |value: &Value| {
        serde_yaml_ng::to_string(value).map_err(|error| invalid(format!("invalid YAML: {error}")))
    };
    let flow = |value: &str| -> Result<String, LearningError> {
        let raw = yaml(&Value::from(value))?;
        // Flow collections require quoting delimiters even when a block scalar does not.
        if raw.lines().count() != 1
            || (raw.trim_end() == value && value.contains([',', '[', ']', '{', '}']))
        {
            return serde_json::to_string(value).map_err(|error| invalid(error.to_string()));
        }
        Ok(raw.trim_end().into())
    };
    let one_rule = || -> Result<String, LearningError> {
        Ok(format!(
            "{{ path: {}, instructions: {} }}",
            flow(pattern)?,
            flow(statement)?
        ))
    };
    let source = source.unwrap_or_default().trim();
    match (before.trim(), source) {
        ("", "" | "reviews: {}") | ("reviews: {}", _) => {
            return Ok(format!(
                "reviews: {{ path_instructions: [ {} ] }}\n",
                one_rule()?
            ));
        }
        ("", "reviews:\n  path_instructions: []") | ("reviews:\n  path_instructions: []", _) => {
            return Ok(format!(
                "reviews:\n  path_instructions: [ {} ]\n",
                one_rule()?
            ));
        }
        _ => (),
    }
    if !before.is_empty()
        && !duplicate
        && let Some(edited) = append_to_block_sequence(before, &pair, &doc)?
    {
        return Ok(edited);
    }
    serde_yaml_ng::to_string(&doc).map_err(|error| invalid(format!("invalid YAML: {error}")))
}

// Preserve comments and unrelated source bytes for the ordinary block layout. Verify the
// structural change against the whole YAML document before accepting the splice.
fn append_to_block_sequence(
    before: &str,
    entry: &Value,
    expected: &Mapping,
) -> Result<Option<String>, LearningError> {
    let mut offset = 0;
    let mut reviews = false;
    let mut insertion = None;
    let mut indent = None;
    for line in before.split_inclusive('\n') {
        let text = line.trim_end();
        let body = text.trim_start_matches(' ');
        let spaces = text.len() - body.len();
        if !body.is_empty() && !body.starts_with('#') {
            if spaces == 0 {
                if reviews && insertion.is_some() {
                    break;
                }
                reviews = body
                    .strip_prefix("reviews:")
                    .is_some_and(|tail| tail.trim().is_empty() || tail.trim().starts_with('#'));
            } else if reviews && spaces == 2 {
                if insertion.is_some() {
                    break;
                }
                if body
                    .strip_prefix("path_instructions:")
                    .is_some_and(|tail| tail.trim().is_empty() || tail.trim().starts_with('#'))
                {
                    insertion = Some(offset + line.len());
                }
            } else if let Some(pos) = insertion.as_mut()
                && spaces > 2
            {
                if body.starts_with("- ") {
                    indent.get_or_insert(spaces);
                }
                *pos = offset + line.len();
            }
        }
        offset += line.len();
    }
    let Some((pos, indent)) = insertion.zip(indent) else {
        return Ok(None);
    };
    let rule = serde_yaml_ng::to_string(&Value::Sequence(vec![entry.clone()]))
        .map_err(|error| invalid(error.to_string()))?;
    let eol = if before.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    let mut edited = before[..pos].to_owned();
    if !edited.ends_with('\n') {
        edited.push_str(eol);
    }
    for line in rule.lines() {
        edited.push_str(&" ".repeat(indent));
        edited.push_str(line);
        edited.push_str(eol);
    }
    edited.push_str(&before[pos..]);
    Ok(
        (serde_yaml_ng::from_str::<Mapping>(&edited).as_ref().ok() == Some(expected))
            .then_some(edited),
    )
}

fn invalid(message: impl Into<String>) -> LearningError {
    LearningError::Invalid(message.into())
}
