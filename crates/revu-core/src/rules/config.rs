use serde::{Deserialize, Serialize};
use std::io;

pub const REPO_CONFIG_FILES: [&str; 4] = [
    ".revu.yaml",
    ".revu.yml",
    ".coderabbit.yaml",
    ".coderabbit.yml",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RepoConfigSource {
    Yaml,
    Coderabbit,
}

impl RepoConfigSource {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Yaml => "yaml",
            Self::Coderabbit => "coderabbit",
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct RepoConfig {
    pub path: String,
    pub dir: String,
    pub source: RepoConfigSource,
    pub text: String,
    pub ignored: Vec<String>,
}

pub fn resolve_repo_config(
    file: &str,
    mut read: impl FnMut(&str) -> io::Result<Option<String>>,
) -> io::Result<Option<RepoConfig>> {
    let normalized = file.replace('\\', "/");
    let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
    let mut parts: Vec<_> = normalized.split('/').collect();
    parts.pop();
    for depth in (0..=parts.len()).rev() {
        let dir = parts[..depth].join("/");
        let paths = REPO_CONFIG_FILES.map(|name| {
            if dir.is_empty() {
                name.into()
            } else {
                format!("{dir}/{name}")
            }
        });
        let mut present = Vec::new();
        for (index, path) in paths.into_iter().enumerate() {
            if let Some(text) = read(&path)? {
                present.push((index, path, text));
            }
        }
        let mut present = present.into_iter();
        if let Some((index, path, text)) = present.next() {
            return Ok(Some(RepoConfig {
                path,
                dir,
                text,
                source: if index < 2 {
                    RepoConfigSource::Yaml
                } else {
                    RepoConfigSource::Coderabbit
                },
                ignored: present.map(|(_, p, _)| p).collect(),
            }));
        }
    }
    Ok(None)
}
