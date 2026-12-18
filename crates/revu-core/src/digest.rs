//! Byte-exact hexadecimal encoding for stable digest identities.

/// Encode each byte as two lowercase hex digits, including leading zeroes.
pub fn lower_hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::lower_hex;
    use sha1::Sha1;
    use sha2::{Digest, Sha256};

    #[test]
    fn lower_hex_preserves_digest_bytes() {
        assert_eq!(lower_hex(&[]), "");
        assert_eq!(lower_hex(&[0, 1, 0x0a, 0xb0, 0xff]), "00010ab0ff");
        assert_eq!(
            lower_hex(&Sha1::digest(b"abc")),
            "a9993e364706816aba3e25717850c26c9cd0d89d"
        );
        assert_eq!(
            lower_hex(&Sha256::digest(b"abc")),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
