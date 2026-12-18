//! JavaScript number spelling for wire JSON and decimal diagnostics.

pub const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

/// Compact JSON with JavaScript's floating-point spelling.
pub struct JsonFormatter;

impl serde_json::ser::Formatter for JsonFormatter {
    fn write_f64<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        value: f64,
    ) -> std::io::Result<()> {
        writer.write_all(stringify(value).as_bytes())
    }
}

pub fn json_stringify(value: &(impl serde::Serialize + ?Sized)) -> String {
    let mut bytes = Vec::new();
    value
        .serialize(&mut serde_json::Serializer::with_formatter(
            &mut bytes,
            JsonFormatter,
        ))
        .expect("serializable JSON");
    String::from_utf8(bytes).expect("JSON is UTF-8")
}

pub fn json_sha256(value: &impl serde::Serialize) -> String {
    use sha2::{Digest, Sha256};
    crate::digest::lower_hex(&Sha256::digest(json_stringify(value)))
}

/// The JSON.stringify spelling of finite IEEE-754 numbers.
pub fn stringify(value: f64) -> String {
    if value == 0.0 {
        return "0".into();
    }
    if (1e-6..1e21).contains(&value.abs()) {
        return value.to_string();
    }
    let scientific = format!("{value:e}");
    let (significand, exponent) = scientific.split_once('e').expect("scientific notation");
    if exponent.starts_with('-') {
        scientific
    } else {
        format!("{significand}e+{exponent}")
    }
}

// Round the represented IEEE-754 value (not the result of a rounded multiplication).
// JS toFixed rounds exact ties away from zero, unlike Rust's formatted floats.
pub fn fixed<const DIGITS: u32>(value: f64) -> String {
    // At this precision the scaled value remains within the u128 domain.
    const { assert!(DIGITS <= 16) };
    if !value.is_finite() {
        return if value.is_nan() {
            "NaN"
        } else if value.is_sign_negative() {
            "-Infinity"
        } else {
            "Infinity"
        }
        .into();
    }
    if value.abs() >= 1e21 {
        return stringify(value);
    }
    let bits = value.to_bits();
    let exp = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1_u64 << 52) - 1);
    let (mantissa, shift) = if exp == 0 {
        (fraction, -1074)
    } else {
        (fraction | (1 << 52), exp - 1075)
    };
    let scale = 10_u128.pow(DIGITS);
    let n = u128::from(mantissa) * scale;
    let rounded = if shift >= 0 {
        n << shift
    } else if shift <= -128 {
        0
    } else {
        (n + (1_u128 << (-shift - 1))) >> -shift
    };
    let sign = if value < 0.0 { "-" } else { "" };
    if DIGITS == 0 {
        return format!("{sign}{rounded}");
    }
    format!(
        "{sign}{}.{:0width$}",
        rounded / scale,
        rounded % scale,
        width = DIGITS as usize
    )
}
