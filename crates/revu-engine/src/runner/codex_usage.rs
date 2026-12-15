//! Validate cumulative native measurements before replacing the last usable snapshot.

use serde_json::{Map, Value};

use super::contracts::RunUsage;

pub(crate) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("Codex request protocol (usage-validation)")]
pub struct InvalidUsage;

#[derive(Default)]
pub struct NativeUsage {
    counters: Map<String, Value>,
}

impl NativeUsage {
    pub fn record(&mut self, value: &Value) -> Result<(), InvalidUsage> {
        let raw = value.as_object().ok_or(InvalidUsage)?;
        let mut merged = self.counters.clone();
        for key in ["input_tokens", "output_tokens"] {
            if let Some(value) = raw.get(key) {
                merged.insert(key.into(), value.clone());
            }
        }
        for (key, fields) in [
            (
                "input_tokens_details",
                &["cached_tokens", "cache_write_tokens"][..],
            ),
            ("output_tokens_details", &["reasoning_tokens"][..]),
        ] {
            if let Some(value) = raw.get(key) {
                let previous = merged
                    .entry(key)
                    .or_insert_with(|| Value::Object(Map::new()));
                let target = previous.as_object_mut().ok_or(InvalidUsage)?;
                let details = value.as_object().ok_or(InvalidUsage)?;
                for field in fields {
                    if let Some(value) = details.get(*field) {
                        target.insert((*field).into(), value.clone());
                    }
                }
            }
        }
        normalize(&merged)?;
        self.counters = merged;
        Ok(())
    }

    pub fn has_measurements(&self) -> bool {
        self.counters
            .values()
            .any(|v| v.as_object().is_none_or(|details| !details.is_empty()))
    }

    pub fn measured(&self) -> (RunUsage, bool) {
        normalize(&self.counters).expect("only validated usage is recorded")
    }
}

pub(crate) fn count(value: &Value) -> Option<u64> {
    if let Some(n) = value.as_u64() {
        return (n <= MAX_SAFE_INTEGER).then_some(n);
    }
    let n = value.as_f64()?;
    (n >= 0.0 && n <= MAX_SAFE_INTEGER as f64 && n.fract() == 0.0).then_some(n as u64)
}

fn number(value: Option<&Value>) -> Result<Option<u64>, InvalidUsage> {
    value.map(|v| count(v).ok_or(InvalidUsage)).transpose()
}

fn normalize(raw: &Map<String, Value>) -> Result<(RunUsage, bool), InvalidUsage> {
    let input = number(raw.get("input_tokens"))?;
    let output = number(raw.get("output_tokens"))?;
    let cached = number(
        raw.get("input_tokens_details")
            .and_then(|v| v.get("cached_tokens")),
    )?;
    let written = number(
        raw.get("input_tokens_details")
            .and_then(|v| v.get("cache_write_tokens")),
    )?;
    let reasoning = number(
        raw.get("output_tokens_details")
            .and_then(|v| v.get("reasoning_tokens")),
    )?;
    let cache_read = cached.unwrap_or_default();
    let cache_write = written.unwrap_or_default();
    let thinking = reasoning.unwrap_or_default();
    if input.is_some_and(|n| cache_read + cache_write > n) || output.is_some_and(|n| thinking > n) {
        return Err(InvalidUsage);
    }
    Ok((
        RunUsage {
            input: match (input, cached, written) {
                (Some(n), Some(c), Some(w)) => n - c - w,
                _ => 0,
            },
            cache_read,
            first_turn_cache_read: Some(cache_read),
            cache_write,
            output: output.map_or(0, |n| n - thinking),
            reasoning: thinking,
            ..RunUsage::default()
        },
        [input, output, cached, written, reasoning]
            .iter()
            .all(Option::is_some),
    ))
}
