use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};

use crate::runner::decision_types::DecisionAnswer;

const MAX_BYTES: usize = 3600;
const EPSILON: f64 = 1e-6;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DecisionState {
    pub state: Map<String, Value>,
    pub digest: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DecisionCalibration {
    pub model: String,
    pub question: String,
    pub options: Vec<String>,
    pub instructions_version: String,
    pub temperature: f64,
}

pub fn canonical_json(value: &Value) -> String {
    fn write(value: &Value, out: &mut String) {
        match value {
            Value::Array(values) => {
                out.push('[');
                for (i, value) in values.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write(value, out);
                }
                out.push(']');
            }
            Value::Object(map) => {
                let mut keys: Vec<_> = map.keys().collect();
                keys.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
                out.push('{');
                for (i, key) in keys.into_iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).expect("JSON string"));
                    out.push(':');
                    write(&map[key], out);
                }
                out.push('}');
            }
            Value::Number(number) => {
                if let Some(value) = number.as_f64() {
                    out.push_str(ryu_js::Buffer::new().format(value));
                } else {
                    out.push_str("null");
                }
            }
            _ => out.push_str(&value.to_string()),
        }
    }
    let mut out = String::new();
    write(value, &mut out);
    out
}

pub fn build_decision_state(
    source: &Map<String, Value>,
    instructions: &str,
    instructions_version: &str,
    criteria: &Map<String, Value>,
) -> Option<DecisionState> {
    let mut payload = json!({"state": source, "instructions": instructions, "criteria": criteria});
    for key in ["changed_lines", "hunk_headers", "rule_ids"] {
        if canonical_json(&payload).len() <= MAX_BYTES {
            break;
        }
        let Some(values) = payload["state"][key]
            .as_array()
            .filter(|a| !a.is_empty())
            .cloned()
        else {
            continue;
        };
        let (mut low, mut high) = (0, values.len());
        while low < high {
            let middle = low + (high - low).div_ceil(2);
            payload["state"][key] = Value::Array(values[..middle].to_vec());
            if canonical_json(&payload).len() <= MAX_BYTES {
                low = middle;
            } else {
                high = middle - 1;
            }
        }
        payload["state"][key] = Value::Array(values[..low].to_vec());
    }
    if canonical_json(&payload).len() > MAX_BYTES {
        return None;
    }
    let state = payload["state"].take();
    let mut digest = Sha256::new();
    digest.update(canonical_json(&state));
    digest.update(b"\0");
    digest.update(instructions_version);
    let Value::Object(state) = state else {
        return None;
    };
    Some(DecisionState {
        state,
        digest: format!("{:x}", digest.finalize()),
    })
}

pub const CALIBRATION_FILE: &str = "decisions/calibration.json";

pub fn read_decision_calibration(config_dir: &Path) -> Vec<DecisionCalibration> {
    load_decision_calibration(&config_dir.join(CALIBRATION_FILE)).unwrap_or_default()
}

#[derive(Debug, thiserror::Error)]
pub enum DecisionCalibrationError {
    #[error(transparent)]
    Read(#[from] std::io::Error),
    #[error(transparent)]
    Parse(#[from] serde_json::Error),
}

pub fn load_decision_calibration(
    path: &Path,
) -> Result<Vec<DecisionCalibration>, DecisionCalibrationError> {
    use serde_json::value::RawValue;
    let bytes = std::fs::read(path)?;
    // A valid JSON document need not contain usable calibration rows. Keep rows
    // independent so an unrepresentable number in one row cannot discard the rest.
    let document = serde_json::from_slice::<&RawValue>(&bytes)?;
    let entries = if document.get().starts_with('{') {
        #[derive(Deserialize)]
        struct Wrapped<'a> {
            #[serde(borrow)]
            entries: Option<&'a RawValue>,
        }
        serde_json::from_str::<Wrapped<'_>>(document.get())
            .ok()
            .and_then(|file| file.entries)
    } else {
        Some(document)
    };
    Ok(entries
        .and_then(|raw| serde_json::from_str::<Vec<&RawValue>>(raw.get()).ok())
        .unwrap_or_default()
        .into_iter()
        .filter_map(|row| {
            let value = serde_json::from_str::<Value>(row.get()).ok()?;
            if !value.is_object() {
                return None;
            }
            serde_json::from_value::<DecisionCalibration>(value).ok()
        })
        .filter(|row| row.temperature.is_finite() && row.temperature > 0.0)
        .collect())
}

pub fn calibration_for<'a>(
    rows: &'a [DecisionCalibration],
    model: &str,
    question: &str,
    options: &[String],
    version: &str,
) -> Option<&'a DecisionCalibration> {
    let mut options = options.iter().collect::<Vec<_>>();
    options.sort_unstable();
    rows.iter().find(|row| {
        if row.model != model || row.question != question || row.instructions_version != version {
            return false;
        }
        let mut row_options = row.options.iter().collect::<Vec<_>>();
        row_options.sort_unstable();
        row_options == options
    })
}

pub fn calibration_digest(rows: &[DecisionCalibration]) -> String {
    format!("{:x}", Sha256::digest(canonical_json(&json!(rows))))
}

pub fn calibrate_answer(
    answer: &DecisionAnswer,
    calibration: Option<&DecisionCalibration>,
) -> Option<DecisionAnswer> {
    let temperature = calibration?.temperature.clamp(0.05, 20.0);
    Some(match answer {
        DecisionAnswer::Noul { p_true } => {
            let p = p_true.clamp(EPSILON, 1.0 - EPSILON);
            let logit = (p / (1.0 - p)).ln() / temperature;
            DecisionAnswer::Noul {
                p_true: 1.0 / (1.0 + (-logit).exp()),
            }
        }
        DecisionAnswer::Choice { probs } => {
            let mut weights = probs
                .iter()
                .map(|(key, p)| (key.clone(), (p.max(EPSILON).ln() / temperature).exp()))
                .collect::<std::collections::BTreeMap<_, _>>();
            let total: f64 = weights.values().sum();
            for weight in weights.values_mut() {
                *weight /= total;
            }
            DecisionAnswer::Choice { probs: weights }
        }
    })
}
