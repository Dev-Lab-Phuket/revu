//! JSON.stringify property order and number spelling.

use std::fmt;

use revu_core::{output::js_number::JsonFormatter, types::wire_number};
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
        serde_json::from_str(input)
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
        let mut bytes = Vec::new();
        self.serialize(&mut serde_json::Serializer::with_formatter(
            &mut bytes,
            JsonFormatter,
        ))
        .expect("ordered JSON contains only JSON values");
        String::from_utf8(bytes).expect("JSON is UTF-8")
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
            Self::Number(value) => wire_number(value, serializer),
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
