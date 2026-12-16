//! Approval-bound migration plans. Nothing other than the approved plan can be published.
mod inventory;
mod learning;
mod receipt;

use std::{
    collections::BTreeSet,
    io,
    path::{Path, PathBuf},
};

use revu_core::path::expand_path;
use serde::{Deserialize, Serialize};

use crate::{
    input::git::Git,
    memory::learnings::{LearningError, LearningStore},
    tools::evidence::digest_input,
};
use inventory::Inventory;

pub const MANIFEST: &str = ".revu/rules-migrate-v1.json";
const SCHEMA: &str =
    "https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json";

type Result<T> = std::result::Result<T, LearningError>;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadEntry {
    path: String,
    hash: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConfigChange {
    source: PathBuf,
    source_hash: String,
    destination: PathBuf,
    before_hash: (),
    after_hash: String,
    after_text: String,
    completed: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LearningChange {
    path: PathBuf,
    before_hash: Option<String>,
    after_hash: Option<String>,
    after_text: Option<String>,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Pending,
    Complete,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u8,
    repo_root: PathBuf,
    scope: String,
    status: Status,
    read_set: Vec<ReadEntry>,
    inventory_hash: String,
    learning_store: LearningChange,
    configs: Vec<ConfigChange>,
    diagnostics: Vec<String>,
}

/// Owns the rendered preview and exact output bytes together. No mutable plan is exposed.
pub struct Preview {
    manifest: Manifest,
    before_learning: Option<String>,
    prior_receipt: Option<String>,
    tracked: BTreeSet<String>,
}

impl Preview {
    pub fn render(&self) -> String {
        let mut lines = self
            .manifest
            .configs
            .iter()
            .map(|config| diff(None, Some(&config.after_text), &config.destination))
            .collect::<Vec<_>>();
        let learning = &self.manifest.learning_store;
        if learning.before_hash != learning.after_hash {
            lines.push(diff(
                self.before_learning.as_deref(),
                learning.after_text.as_deref(),
                &learning.path,
            ));
        }
        lines.extend(
            self.manifest
                .diagnostics
                .iter()
                .map(|message| format!("diagnostic: {message}")),
        );
        lines.join("\n")
    }

    pub fn publish(self, store: &LearningStore, approved: bool) -> Result<Option<usize>> {
        if !approved {
            return Ok(None);
        }
        receipt::publish(self, store).map(Some)
    }
}

pub fn prepare(root: &Path, dir: Option<&str>, store: &LearningStore) -> Result<Preview> {
    let root = repository(root)?;
    let scope = scope(&root, dir)?;
    let prior = receipt::read(&root, store)?;
    if let Some((manifest, _)) = &prior {
        if manifest.status == Status::Pending {
            return Err(error("migration recovery required"));
        }
        receipt::check_complete(manifest)?;
    }
    let inventory = Inventory::collect(&root)?;
    let configs = inventory.changes(&scope)?;
    receipt::check_store(store)?;
    let (before, _) = store.read_strict_snapshot()?;
    let mut diagnostics: BTreeSet<String> = inventory.diagnostics().collect();
    let after = before
        .as_deref()
        .map(|text| learning::rewrite(text, &inventory, &configs, &scope, &mut diagnostics))
        .transpose()?;
    let (read_set, inventory_hash) = inventory.identity()?;
    let manifest = Manifest {
        version: 1,
        repo_root: root.clone(),
        scope: relative(&root, &scope)
            .filter(|scope| !scope.is_empty())
            .unwrap_or(".")
            .to_owned(),
        status: Status::Pending,
        read_set,
        inventory_hash,
        learning_store: LearningChange {
            path: store.path().to_owned(),
            before_hash: before.as_deref().map(hash),
            after_hash: after.as_deref().map(hash),
            after_text: after,
        },
        configs,
        diagnostics: diagnostics.into_iter().collect(),
    };
    receipt::validate(&root, store, &manifest)?;
    Ok(Preview {
        manifest,
        before_learning: before,
        prior_receipt: prior.map(|(_, text)| text),
        tracked: inventory.tracked,
    })
}

/// Recover only a pending receipt. Completed receipts are checked before another preview.
pub fn recover(root: &Path, dir: Option<&str>, store: &LearningStore) -> Result<Option<usize>> {
    let root = repository(root)?;
    scope(&root, dir)?;
    receipt::recover(&root, store)
}

fn repository(root: &Path) -> Result<PathBuf> {
    let root = root.canonicalize()?;
    if std::fs::symlink_metadata(root.join(".git")).is_err() {
        return Err(error("repository root required"));
    }
    Ok(root)
}

fn scope(root: &Path, dir: Option<&str>) -> Result<PathBuf> {
    let requested = dir.filter(|dir| !dir.is_empty()).unwrap_or(".");
    // The reference interprets --dir relative to the repository, not to HOME.
    let requested = if requested.starts_with('~') {
        format!("./{requested}")
    } else {
        requested.to_owned()
    };
    let candidate = expand_path(&requested, None, root);
    let rest = candidate
        .strip_prefix(root)
        .map_err(|_| error("scope escapes repository"))?;
    let mut current = root.to_owned();
    for part in rest.components() {
        current.push(part);
        let metadata = std::fs::symlink_metadata(&current)?;
        if metadata.is_symlink() {
            return Err(error("scope must not be a symlink"));
        }
        if !metadata.is_dir() {
            return Err(error("scope must be a directory"));
        }
    }
    Ok(candidate)
}

fn relative<'a>(root: &Path, path: &'a Path) -> Option<&'a str> {
    path.strip_prefix(root).ok()?.to_str()
}

fn error(text: impl Into<String>) -> LearningError {
    LearningError::Invalid(text.into())
}

fn hash(text: &str) -> String {
    digest_input(text).sha256
}

fn git() -> Git {
    Git::default()
}

fn diff(before: Option<&str>, after: Option<&str>, path: &Path) -> String {
    fn lines(text: Option<&str>) -> Vec<&str> {
        text.unwrap_or_default().split_terminator('\n').collect()
    }
    let left = lines(before);
    let right = lines(after);
    let path = path.display();
    let mut out = vec![format!("--- {path}"), format!("+++ {path}")];
    if left.is_empty() || right.is_empty() || left.len().saturating_mul(right.len()) > 100_000 {
        out.extend(left.iter().map(|line| format!("-{line}")));
        out.extend(right.iter().map(|line| format!("+{line}")));
        return out.join("\n");
    }
    let mut table = vec![vec![0; right.len() + 1]; left.len() + 1];
    for (i, old) in left.iter().enumerate().rev() {
        for (j, new) in right.iter().enumerate().rev() {
            table[i][j] = if old == new {
                table[i + 1][j + 1] + 1
            } else {
                table[i + 1][j].max(table[i][j + 1])
            };
        }
    }
    let (mut i, mut j) = (0, 0);
    while i < left.len() || j < right.len() {
        if left.get(i) == right.get(j) {
            out.push(format!(" {}", left[i]));
            i += 1;
            j += 1;
        } else if j < right.len() && (i == left.len() || table[i][j + 1] >= table[i + 1][j]) {
            out.push(format!("+{}", right[j]));
            j += 1;
        } else {
            out.push(format!("-{}", left[i]));
            i += 1;
        }
    }
    out.join("\n")
}

fn json<T: Serialize>(value: &T) -> io::Result<String> {
    serde_json::to_string(value).map_err(io::Error::other)
}
