//! Persistable tool input evidence and a separate, ephemeral target list.

use std::collections::BTreeMap;

use revu_core::{
    provenance::{
        MAX_PROVENANCE_PATH_BYTES, MAX_PROVENANCE_TOOL_EVIDENCE, MAX_PROVENANCE_TOOL_NAME_LENGTH,
        is_safe_evidence_symbol, is_safe_repo_relative_path,
    },
    runner::{RunInputDigest, ToolEvidence, ToolStatus},
};
use serde_json::{Value, to_string};
use sha2::{Digest, Sha256};

const DETAIL_RUN_BYTES: usize = 4_096;
const TARGET_LIMIT: usize = 512;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ToolTarget {
    pub name: String,
    pub path: Option<String>,
    pub symbol: Option<String>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct EvidenceDetail<'a> {
    pub path: Option<&'a str>,
    pub symbol: Option<&'a str>,
}

#[derive(Default)]
pub struct EvidenceRecorder {
    entries: Vec<ToolEvidence>,
    targets: Vec<ToolTarget>,
    detail_bytes: usize,
    truncated: bool,
    targets_truncated: bool,
}

impl std::fmt::Debug for EvidenceRecorder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EvidenceRecorder")
            .field("entry_count", &self.entries.len())
            .field("truncated", &self.truncated)
            .finish_non_exhaustive()
    }
}

impl EvidenceRecorder {
    pub fn entries(&self) -> &[ToolEvidence] {
        &self.entries
    }

    pub fn truncated(&self) -> bool {
        self.truncated
    }

    pub fn tool_targets(&self) -> &[ToolTarget] {
        &self.targets
    }

    pub fn tool_targets_truncated(&self) -> bool {
        self.targets_truncated
    }

    pub fn record(
        &mut self,
        name: &str,
        input: &Value,
        status: ToolStatus,
        detail: EvidenceDetail<'_>,
        credential: Option<&str>,
    ) {
        let name = normalize_name(name);
        let target = target(name, input, detail);
        if self.entries.len() < MAX_PROVENANCE_TOOL_EVIDENCE {
            let mut canonical = String::new();
            write_canonical(input, &mut canonical);
            let digest = digest_input(&canonical);
            let mut retained = BTreeMap::new();
            if let Some(target) = &target {
                for (key, value, cap) in [
                    ("path", target.path.as_deref(), MAX_PROVENANCE_PATH_BYTES),
                    ("symbol", target.symbol.as_deref(), 128),
                ] {
                    if let Some(value) = value
                        && value.len() <= cap.min(DETAIL_RUN_BYTES - self.detail_bytes)
                        && !credential.is_some_and(|secret| {
                            !secret.is_empty()
                                && crate::runner::http::contains_credential(value, secret)
                        })
                    {
                        self.detail_bytes += value.len();
                        retained.insert(key.to_owned(), value.to_owned());
                    }
                }
            }
            let omitted = retained.is_empty()
                || input
                    .as_object()
                    .is_some_and(|input| input.len() > retained.len());
            self.entries.push(ToolEvidence {
                name: name.into(),
                status,
                input_bytes: digest.bytes,
                input_sha256: digest.sha256,
                input: (!retained.is_empty()).then_some(retained),
                input_omitted: omitted.then_some(true),
                input_truncated: None,
            });
            self.truncated |= self.detail_bytes >= DETAIL_RUN_BYTES;
        } else {
            self.truncated = true;
        }
        if let Some(target) = target {
            if self.targets.len() < TARGET_LIMIT {
                self.targets.push(target);
            } else {
                self.targets_truncated = true;
            }
        }
    }
}

pub fn digest_input(input: &str) -> RunInputDigest {
    RunInputDigest {
        bytes: input.len() as u64,
        sha256: revu_core::digest::lower_hex(&Sha256::digest(input.as_bytes())),
    }
}

fn normalize_name(name: &str) -> &str {
    match name {
        "read_file" => "read",
        "edit_file" => "edit",
        other
            if other.len() <= MAX_PROVENANCE_TOOL_NAME_LENGTH
                && other.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
                && other.bytes().all(|b| {
                    b.is_ascii_lowercase() || b.is_ascii_digit() || b"_.:-".contains(&b)
                }) =>
        {
            other
        }
        _ => "unknown",
    }
}

fn target(name: &str, input: &Value, detail: EvidenceDetail<'_>) -> Option<ToolTarget> {
    let search = name == "grep" || name.ends_with("_ctx_search");
    let impact = name.ends_with("gitnexus_impact");
    let context = name.ends_with("gitnexus_context");
    let read_edit = matches!(name, "read" | "edit");
    if !(read_edit || search || impact || context) {
        return None;
    }
    let mut target = ToolTarget {
        name: name.into(),
        path: None,
        symbol: None,
    };
    let Some(input) = input.as_object() else {
        return Some(target);
    };
    let field = |key| input.get(key).and_then(Value::as_str);
    let path = detail.path.or({
        if read_edit || search {
            field("path")
        } else if context {
            field("file")
        } else {
            None
        }
    });
    let symbol = detail.symbol.or({
        if search {
            field("pattern")
        } else if impact {
            input
                .get("target")
                .filter(|v| !v.is_null())
                .or(input.get("symbol"))
                .and_then(Value::as_str)
        } else if context {
            field("name")
        } else {
            None
        }
    });
    target.path = path
        .filter(|path| is_safe_repo_relative_path(path))
        .map(str::to_owned);
    target.symbol = symbol
        .filter(|symbol| is_safe_evidence_symbol(symbol))
        .map(str::to_owned);
    Some(target)
}

fn write_canonical(value: &Value, output: &mut String) {
    match value {
        Value::Object(object) => {
            let mut entries: Vec<_> = object.iter().collect();
            entries.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
            output.push('{');
            for (index, (key, value)) in entries.into_iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                output.push_str(&to_string(key).expect("serializing a string cannot fail"));
                output.push(':');
                write_canonical(value, output);
            }
            output.push('}');
        }
        Value::Array(values) => {
            output.push('[');
            for (index, value) in values.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_canonical(value, output);
            }
            output.push(']');
        }
        Value::Number(number) => {
            let number = number
                .as_f64()
                .expect("JSON numbers are representable as f64");
            if number == 0.0 {
                output.push('0');
            } else if (1e-6..1e21).contains(&number.abs()) {
                output.push_str(&number.to_string());
            } else {
                let scientific = format!("{number:e}");
                let (value, exponent) = scientific.split_once('e').expect("scientific number");
                output.push_str(value);
                output.push('e');
                if !exponent.starts_with('-') {
                    output.push('+');
                }
                output.push_str(exponent);
            }
        }
        _ => output.push_str(&value.to_string()),
    }
}
