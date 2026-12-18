//! Task-scoped Codex credential isolation. Never include provider values in failures.

use std::collections::HashSet;

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;

use super::{
    http::{MAX_RESPONSE_BYTES, TransportError, credential_forms},
    json_fence::fenced_json_payloads,
};

const MAX_FIELDS: usize = 100_000;
const MAX_DEPTH: u8 = 4;

/// No Debug/serialization: this is intentionally outside prompts, history and telemetry.
#[derive(Default)]
pub struct CodexSecrets {
    secrets: Vec<[String; 3]>,
}

pub fn derived_account(access: &str) -> Option<String> {
    let mut parts = access.split('.');
    parts.next()?;
    let payload = parts.next()?;
    parts.next()?;
    if parts.next().is_some() || payload.len() > 16 * 1024 {
        return None;
    }
    let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    let account = claims
        .get("https://api.openai.com/auth")?
        .get("chatgpt_account_id")?
        .as_str()?;
    ((1..=256).contains(&account.len()) && account.bytes().all(|b| (b'!'..=b'~').contains(&b)))
        .then(|| account.to_owned())
}

impl CodexSecrets {
    /// Record both the effective header identity and the JWT-derived identity, retaining
    /// earlier generations for the entire logical task.
    pub fn observe(&mut self, access: &str, refresh: &str, account_id: Option<&str>) {
        let derived = derived_account(access);
        for secret in [Some(access), Some(refresh), account_id, derived.as_deref()]
            .into_iter()
            .flatten()
        {
            if !secret.is_empty() && !self.secrets.iter().any(|forms| forms[0] == secret) {
                self.secrets.push(credential_forms(secret));
            }
        }
    }

    pub(super) fn contains_current(&self, text: &str, access: &str, account_id: &str) -> bool {
        [access, account_id]
            .into_iter()
            .filter(|secret| !secret.is_empty())
            .any(|secret| {
                self.secrets
                    .iter()
                    .find(|forms| forms[0] == secret)
                    .is_none_or(|forms| forms.iter().any(|form| text.contains(form)))
            })
    }

    /// Gate the joined outward text AND all native items, decoded argument keys and values.
    /// The caller retains already-validated usage separately and never dispatches tools on error.
    pub fn inspect(&self, joined_text: &str, native: &Value) -> Result<(), TransportError> {
        if self.secrets.is_empty() {
            return Ok(());
        }
        let mut budget = Budget {
            fields: MAX_FIELDS,
            bytes: MAX_RESPONSE_BYTES * 8,
        };
        self.text(joined_text, 0, &mut budget)?;
        self.value(native, 0, &mut budget)
    }

    fn value(&self, value: &Value, depth: u8, budget: &mut Budget) -> Result<(), TransportError> {
        budget.field()?;
        match value {
            Value::String(s) => self.text(s, depth, budget)?,
            Value::Array(items) => {
                for child in items {
                    self.value(child, depth, budget)?;
                }
            }
            Value::Object(fields) => {
                for (key, child) in fields {
                    self.text(key, depth, budget)?;
                    self.value(child, depth, budget)?;
                }
            }
            _ => (),
        }
        Ok(())
    }

    fn text(&self, text: &str, depth: u8, budget: &mut Budget) -> Result<(), TransportError> {
        budget.field()?;
        budget.bytes = budget.bytes.checked_sub(text.len()).ok_or_else(rejected)?;
        let url_decoded = decode_percent(text);
        let json_decoded = decode_escapes(text);
        if self.secrets.iter().any(|forms| {
            forms.iter().any(|form| text.contains(form))
                || url_decoded.contains(&forms[0])
                || json_decoded.contains(&forms[0])
        }) {
            return Err(rejected());
        }
        if !text.contains(['"', '{', '[']) {
            return Ok(());
        }
        let mut inspected = HashSet::new();
        for candidate in std::iter::once(text)
            .chain(fenced_json_payloads(text))
            .chain(legacy_fences(text))
        {
            if !inspected.insert(candidate) {
                continue;
            }
            if let Ok(value @ (Value::Object(_) | Value::Array(_) | Value::String(_))) =
                serde_json::from_str::<Value>(candidate)
            {
                if depth >= MAX_DEPTH {
                    return Err(rejected());
                }
                self.value(&value, depth + 1, budget)?;
            }
        }
        Ok(())
    }
}

fn legacy_fences(text: &str) -> impl Iterator<Item = &str> {
    text.match_indices("```json")
        .map(|(i, _)| i + 7)
        .chain(text.find("json").map(|i| (i + 4).min(text.len())))
        .filter_map(|i| {
            text.get(i..)?
                .split_once("```")
                .map(|(candidate, _)| candidate.trim())
        })
}

struct Budget {
    fields: usize,
    bytes: usize,
}
impl Budget {
    fn field(&mut self) -> Result<(), TransportError> {
        self.fields = self.fields.checked_sub(1).ok_or_else(rejected)?;
        Ok(())
    }
}

fn rejected() -> TransportError {
    TransportError::Protocol("Codex response failed credential isolation")
}

fn decode_percent(text: &str) -> String {
    fn hex(b: u8) -> Option<u8> {
        (b as char).to_digit(16).map(|n| n as u8)
    }
    let mut input = text.as_bytes();
    let mut out = Vec::with_capacity(input.len());
    while let Some((&byte, rest)) = input.split_first() {
        if let [b'%', hi, lo, remainder @ ..] = input
            && let (Some(hi), Some(lo)) = (hex(*hi), hex(*lo))
        {
            out.push((hi << 4) | lo);
            input = remainder;
        } else {
            out.push(byte);
            input = rest;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Scan escape spellings independent of prose quotes or SSE frame alignment.
fn decode_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                let mut probe = chars.clone();
                let mut encoded = String::from("\"\\");
                if let Some(next) = probe.next() {
                    encoded.push(next);
                    if next == 'u' {
                        encoded.extend(probe.by_ref().take(4));
                        if let Ok(unit) = u16::from_str_radix(encoded.get(3..).unwrap_or(""), 16)
                            && (0xd800..=0xdbff).contains(&unit)
                        {
                            encoded.extend(probe.by_ref().take(6));
                        }
                    }
                    encoded.push('"');
                    if let Ok(decoded) = serde_json::from_str::<String>(&encoded) {
                        out.push_str(&decoded);
                        chars = probe;
                        continue;
                    }
                }
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}
