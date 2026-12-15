//! JSON.stringify property order and number formatting without changing workspace serde features.

use std::fmt::{self, Write as _};

use serde::{Deserialize, Deserializer, Serialize, Serializer, de, ser};

use super::{ProtocolError, Result};

#[derive(Clone, Debug, PartialEq)]
pub(super) enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Self>),
    Object(Vec<(String, Self)>),
}

impl Json {
    pub(super) fn from_serializable(input: &(impl Serialize + ?Sized)) -> Result<Self> {
        Ok(Self::parse(&serde_json::to_string(input)?)?)
    }

    pub(super) fn parse(input: &str) -> serde_json::Result<Self> {
        // Decode number lexemes with Rust's correctly rounded parser. Let serde_json
        // check the grammar and decode the tree, using exact integer indices as
        // placeholders so object sorting and duplicate keys still work normally.
        // Check the original document too: replacing a number can otherwise
        // turn malformed adjacent tokens into valid JSON.
        serde_json::from_str::<de::IgnoredAny>(input)?;
        let mut numbers = Vec::new();
        let mut rewritten = String::new();
        let mut copied = 0;
        let mut bytes = input.bytes().enumerate().peekable();
        while let Some((start, byte)) = bytes.next() {
            match byte {
                b'"' => {
                    while let Some((_, byte)) = bytes.next() {
                        match byte {
                            b'"' => break,
                            b'\\' => {
                                bytes.next();
                            }
                            _ => (),
                        }
                    }
                }
                b'-' | b'0'..=b'9' => {
                    let mut end = start + 1;
                    while bytes.peek().is_some_and(|&(_, b)| {
                        matches!(b, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-')
                    }) {
                        end += 1;
                        bytes.next();
                    }
                    let token = &input[start..end];
                    let value = token
                        .parse::<f64>()
                        .ok()
                        .filter(|n| n.is_finite())
                        .ok_or_else(|| {
                            <serde_json::Error as de::Error>::custom("JSON number out of range")
                        })?;
                    rewritten.push_str(&input[copied..start]);
                    write!(rewritten, "{}", numbers.len()).expect("write to String");
                    numbers.push(value);
                    copied = end;
                }
                _ => (),
            }
        }
        if numbers.is_empty() {
            return serde_json::from_str(input);
        }
        rewritten.push_str(&input[copied..]);
        let mut value: Self = serde_json::from_str(&rewritten)?;
        value.restore_numbers(&numbers);
        Ok(value)
    }

    fn restore_numbers(&mut self, numbers: &[f64]) {
        match self {
            Self::Number(index) => *index = numbers[*index as usize],
            Self::Array(values) => values.iter_mut().for_each(|v| v.restore_numbers(numbers)),
            Self::Object(fields) => fields
                .iter_mut()
                .for_each(|(_, v)| v.restore_numbers(numbers)),
            _ => (),
        }
    }

    pub(super) fn default_string(
        &mut self,
        key: &str,
        value: impl FnOnce() -> String,
    ) -> Result<()> {
        let Self::Object(fields) = self else {
            return Err(ProtocolError::Invalid("event envelope"));
        };
        if let Some((_, field)) = fields.iter_mut().find(|(k, _)| k == key) {
            if matches!(field, Self::Null) {
                *field = Self::String(value());
            }
        } else {
            fields.push((key.into(), Self::String(value())));
        }
        Ok(())
    }

    pub(super) fn insert_string_after(&mut self, after: &str, key: &str, value: String) {
        let Self::Object(fields) = self else {
            unreachable!("typed payload is an object")
        };
        let index = fields
            .iter()
            .position(|(name, _)| name == after)
            .expect("typed payload key");
        fields.insert(index + 1, (key.into(), Self::String(value)));
    }

    pub(super) fn get_str(&self, name: &str) -> Option<&str> {
        let Self::Object(fields) = self else {
            return None;
        };
        match fields.iter().find(|(key, _)| key == name)?.1 {
            Self::String(ref value) => Some(value),
            _ => None,
        }
    }

    pub(super) fn to_value(&self) -> serde_json::Value {
        // Convert through Serde's value serializer, not its JSON number parser.
        serde_json::to_value(self).expect("ordered JSON contains only JSON values")
    }

    pub(super) fn stringify(&self) -> String {
        let mut out = String::new();
        self.write_to(&mut out);
        out
    }

    pub(super) fn write_to(&self, out: &mut String) {
        match self {
            Self::Null => out.push_str("null"),
            Self::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
            Self::Number(value) => out.push_str(&revu_core::output::js_number::stringify(*value)),
            Self::String(value) => {
                out.push_str(&serde_json::to_string(value).expect("string JSON"))
            }
            Self::Array(values) => {
                out.push('[');
                for (i, value) in values.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    value.write_to(out);
                }
                out.push(']');
            }
            Self::Object(fields) => {
                out.push('{');
                for (i, (key, value)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    out.push_str(&serde_json::to_string(key).expect("string JSON"));
                    out.push(':');
                    value.write_to(out);
                }
                out.push('}');
            }
        }
    }
}

fn array_index(key: &str) -> u32 {
    // 2^32-1 is not an array index; use it as the stable sort key for other properties.
    if key.len() > 1 && key.starts_with('0') || !key.bytes().all(|b| b.is_ascii_digit()) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        struct Visitor;
        impl<'de> de::Visitor<'de> for Visitor {
            type Value = Json;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E: de::Error>(self) -> std::result::Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E: de::Error>(self, value: bool) -> std::result::Result<Json, E> {
                Ok(Json::Bool(value))
            }
            fn visit_i64<E: de::Error>(self, value: i64) -> std::result::Result<Json, E> {
                Ok(Json::Number(value as f64))
            }
            fn visit_u64<E: de::Error>(self, value: u64) -> std::result::Result<Json, E> {
                Ok(Json::Number(value as f64))
            }
            fn visit_f64<E: de::Error>(self, value: f64) -> std::result::Result<Json, E> {
                Ok(Json::Number(value))
            }
            fn visit_str<E: de::Error>(self, value: &str) -> std::result::Result<Json, E> {
                Ok(Json::String(value.into()))
            }
            fn visit_string<E: de::Error>(self, value: String) -> std::result::Result<Json, E> {
                Ok(Json::String(value))
            }
            fn visit_seq<A: de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> std::result::Result<Json, A::Error> {
                let mut values = Vec::new();
                while let Some(value) = seq.next_element()? {
                    values.push(value);
                }
                Ok(Json::Array(values))
            }
            fn visit_map<A: de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<Json, A::Error> {
                let mut fields = Vec::<(String, Json)>::new();
                let mut positions = std::collections::HashMap::<String, usize>::new();
                while let Some((key, value)) = map.next_entry::<String, Json>()? {
                    if let Some(&index) = positions.get(&key) {
                        fields[index].1 = value;
                    } else {
                        positions.insert(key.clone(), fields.len());
                        fields.push((key, value));
                    }
                }
                fields.sort_by_key(|(key, _)| array_index(key));
                Ok(Json::Object(fields))
            }
        }
        deserializer.deserialize_any(Visitor)
    }
}

impl Serialize for Json {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Self::Null => serializer.serialize_unit(),
            Self::Bool(value) => serializer.serialize_bool(*value),
            Self::Number(value) => {
                if value.fract() == 0.0 && value.abs() <= 9_007_199_254_740_991.0 {
                    serializer.serialize_i64(*value as i64)
                } else {
                    serializer.serialize_f64(*value)
                }
            }
            Self::String(value) => serializer.serialize_str(value),
            Self::Array(values) => values.serialize(serializer),
            Self::Object(fields) => {
                use ser::SerializeMap;
                let mut map = serializer.serialize_map(Some(fields.len()))?;
                for (key, value) in fields {
                    map.serialize_entry(key, value)?;
                }
                map.end()
            }
        }
    }
}
