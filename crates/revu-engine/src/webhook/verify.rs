use std::path::Path;
#[cfg(unix)]
use std::{fs, io::Read};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use jsonwebtoken::{Algorithm, DecodingKey, crypto};

#[derive(thiserror::Error, Debug)]
#[error("webhook secret_file must be a readable, private, non-empty regular file (not a symlink)")]
pub struct WebhookSecretError;

// Omit Debug so a handler or configuration diagnostic cannot reveal the key.
pub struct WebhookSecret(DecodingKey);

impl WebhookSecret {
    pub fn from_bytes(bytes: &[u8]) -> Self {
        Self(DecodingKey::from_secret(bytes))
    }
}

pub fn load_webhook_secret(path: &Path) -> Result<WebhookSecret, WebhookSecretError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

        let before = fs::symlink_metadata(path).map_err(|_| WebhookSecretError)?;
        if !before.is_file() {
            return Err(WebhookSecretError);
        }
        let mut file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
            .map_err(|_| WebhookSecretError)?;
        let opened = file.metadata().map_err(|_| WebhookSecretError)?;
        if !opened.is_file()
            || (opened.dev(), opened.ino()) != (before.dev(), before.ino())
            || opened.mode() & 0o077 != 0
            || opened.mode() & 0o400 == 0
        {
            return Err(WebhookSecretError);
        }
        let mut bytes = Vec::new();
        file.read_to_end(&mut bytes)
            .map_err(|_| WebhookSecretError)?;
        let text = String::from_utf8_lossy(&bytes);
        let text = text.trim_end_matches(['\r', '\n']);
        if text
            .trim_matches(revu_core::control::js_whitespace)
            .is_empty()
        {
            return Err(WebhookSecretError);
        }
        Ok(WebhookSecret::from_bytes(text.as_bytes()))
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Err(WebhookSecretError)
    }
}

pub fn verify_signature(body: &[u8], signature: Option<&str>, secret: &WebhookSecret) -> bool {
    let Some(hex) = signature.and_then(|value| value.strip_prefix("sha256=")) else {
        return false;
    };
    if hex.len() != 64 || !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return false;
    }
    let mut bytes = [0u8; 32];
    for (byte, pair) in bytes.iter_mut().zip(hex.as_bytes().as_chunks::<2>().0) {
        let nibble = |n: u8| {
            if n.is_ascii_digit() {
                n - b'0'
            } else {
                n.to_ascii_lowercase() - b'a' + 10
            }
        };
        *byte = (nibble(pair[0]) << 4) | nibble(pair[1]);
    }
    // The existing RustCrypto HS256 verifier checks the MAC in constant time.
    crypto::verify(
        &URL_SAFE_NO_PAD.encode(bytes),
        body,
        &secret.0,
        Algorithm::HS256,
    )
    .unwrap_or(false)
}
