use serde_json::Value;

use crate::runner::http::redact_secrets;

pub(in crate::state) fn projection(value: &mut Value) {
    match value {
        Value::String(text) => *text = redact_secrets(text),
        Value::Array(items) => items.iter_mut().for_each(projection),
        Value::Object(fields) => fields.values_mut().for_each(projection),
        _ => (),
    }
}
