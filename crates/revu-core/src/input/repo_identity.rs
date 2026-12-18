//! Stable repository identity derived from a canonical root and its origin.

use crate::path::parse_github_origin;
use sha1::{Digest, Sha1};
use std::path::Path;

pub fn repo_key(root: &Path, origin: Option<&str>) -> String {
    if let Some(key) = origin.and_then(|url| parse_github_origin(url).ok()) {
        return key;
    }
    let digest = crate::digest::lower_hex(&Sha1::digest(root.to_string_lossy().as_bytes()));
    format!("local/{}", &digest[..12])
}
