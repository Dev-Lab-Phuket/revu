use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    io::Read,
    path::{Component, Path},
    sync::LazyLock,
};

use regex::Regex;
use rustix::fs::{CWD, Mode, OFlags, openat};
use serde_json::Value;

pub const PACKAGE_LOCK_MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, Eq, PartialEq)]
pub enum InventoryStatus {
    Complete,
    Partial,
    Unavailable,
}

/// Only the approved canonical lockfile reader (or the fixed probe) can mint this token.
#[derive(Clone)]
pub struct PublicPackage {
    pub(super) name: String,
    pub(super) version: String,
}

#[derive(Clone)]
pub struct PackageInventory {
    pub status: InventoryStatus,
    packages: BTreeMap<String, BTreeMap<String, PublicPackage>>,
}

impl PackageInventory {
    pub fn resolve(&self, name: &str, version: Option<&str>) -> Option<&PublicPackage> {
        let versions = self.packages.get(name)?;
        match version.filter(|version| !version.is_empty()) {
            Some(version) => versions.get(version),
            None if versions.len() == 1 => versions.values().next(),
            None => None,
        }
    }
}

pub fn collect_public_packages(root: &Path, approved: &HashSet<String>) -> PackageInventory {
    let mut result = PackageInventory {
        status: InventoryStatus::Unavailable,
        packages: BTreeMap::new(),
    };
    let Some(lock) = read_lock(root) else {
        return result;
    };
    if !lock["lockfileVersion"]
        .as_f64()
        .is_some_and(|n| n == 2. || n == 3.)
    {
        return result;
    }
    let Some(packages) = lock["packages"].as_object() else {
        return result;
    };
    result.status = InventoryStatus::Complete;
    for (path, entry) in packages {
        let Some(name) = lock_package_name(path).filter(|p| approved.contains(*p)) else {
            continue;
        };
        if !entry.is_object() || entry["link"] == true {
            continue;
        }
        let Some(version) = entry["version"].as_str().filter(|v| valid_version(v)) else {
            result.status = InventoryStatus::Partial;
            continue;
        };
        if entry["resolved"].as_str()
            != Some(&format!(
                "https://registry.npmjs.org/{name}/-/{name}-{version}.tgz"
            ))
        {
            result.status = InventoryStatus::Partial;
            continue;
        }
        result
            .packages
            .entry(name.into())
            .or_default()
            .entry(version.into())
            .or_insert_with(|| PublicPackage {
                name: name.into(),
                version: version.into(),
            });
    }
    result
}

fn read_lock(root: &Path) -> Option<Value> {
    let root = root.canonicalize().ok()?;
    let path = root.join("package-lock.json").canonicalize().ok()?;
    let relative = path.strip_prefix(&root).ok()?;
    if relative.as_os_str().is_empty() {
        return None;
    }
    // Bind the canonical path beneath root without following replacement symlinks.
    let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
    let mut parent = openat(CWD, "/", flags | OFlags::DIRECTORY, Mode::empty()).ok()?;
    for component in path.parent()?.components() {
        match component {
            Component::RootDir => (),
            Component::Normal(part) => {
                parent = openat(&parent, part, flags | OFlags::DIRECTORY, Mode::empty()).ok()?
            }
            _ => return None,
        }
    }
    let file = File::from(openat(&parent, path.file_name()?, flags, Mode::empty()).ok()?);
    let stat = file.metadata().ok()?;
    if !stat.is_file() || stat.len() > PACKAGE_LOCK_MAX_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(PACKAGE_LOCK_MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > PACKAGE_LOCK_MAX_BYTES {
        return None;
    }
    serde_json::from_str(&String::from_utf8_lossy(&bytes)).ok()
}

fn lock_package_name(path: &str) -> Option<&str> {
    let (prefix, name) = path.rsplit_once('/')?;
    (prefix.rsplit('/').next() == Some("node_modules") && valid_name(name)).then_some(name)
}

pub(super) fn valid_name(name: &str) -> bool {
    let valid_first = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    name.len() <= 214
        && name.bytes().next().is_some_and(valid_first)
        && name.bytes().all(|b| valid_first(b) || b"._-".contains(&b))
}

fn valid_version(version: &str) -> bool {
    static VERSION: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?\z").expect("valid regex")
    });
    version.len() <= 100 && VERSION.is_match(version)
}
