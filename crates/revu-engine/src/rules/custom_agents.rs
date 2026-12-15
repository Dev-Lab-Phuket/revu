//! Reviewed-checkout agent instructions, scoped path matching and stable hashes.

use super::config::{PathGlob, js_sort};
use revu_core::control::js_whitespace;
use revu_core::path::is_repo_relative_path;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

pub const CUSTOM_AGENT_MAX_CODE_POINTS: usize = 10_000;
const MAX_INSTRUCTION_BYTES: usize = CUSTOM_AGENT_MAX_CODE_POINTS * 4 + 4;

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomAgent {
    pub name: String,
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub include: Vec<String>,
    #[serde(default)]
    pub exclude: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CustomAgentDiagnosticCode {
    FileUnsafe,
    FileMissing,
    FileNonregular,
    FileUnreadable,
    FileInvalidUtf8,
    FileBinary,
    InstructionsEmpty,
    InstructionsTruncated,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomAgentDiagnostic {
    pub code: CustomAgentDiagnosticCode,
    pub name: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedCustomAgent {
    pub name: String,
    pub identity: String,
    pub instructions: String,
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    pub custom_agents_hash: String,
}

#[derive(Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedCustomAgents {
    pub agents: Vec<ResolvedCustomAgent>,
    pub diagnostics: Vec<CustomAgentDiagnostic>,
}

impl CustomAgentDiagnosticCode {
    fn message(self) -> &'static str {
        match self {
            Self::FileUnsafe => "agent file escapes reviewed root",
            Self::FileMissing => "agent file is missing",
            Self::FileNonregular => "agent file is not a regular file",
            Self::FileUnreadable => "agent file is unreadable",
            Self::FileInvalidUtf8 => "agent file is not valid UTF-8",
            Self::FileBinary => "agent file contains NUL",
            Self::InstructionsEmpty => "agent instructions are empty",
            Self::InstructionsTruncated => "agent instructions truncated to 10000 code points",
        }
    }
}

pub fn resolve_custom_agents(
    agents: &[CustomAgent],
    reviewed_root: &Path,
) -> io::Result<ResolvedCustomAgents> {
    use CustomAgentDiagnosticCode::*;
    let mut result = ResolvedCustomAgents::default();
    if agents.is_empty() {
        return Ok(result);
    }
    let root = reviewed_root.canonicalize()?;
    for agent in agents {
        let mut report = |code: CustomAgentDiagnosticCode, message: Option<&str>| {
            result.diagnostics.push(CustomAgentDiagnostic {
                code,
                name: agent.name.clone(),
                message: message.unwrap_or_else(|| code.message()).into(),
            });
        };
        let owned;
        let (text, truncated) = if let Some(file) = agent.file.as_deref().filter(|p| !p.is_empty())
        {
            if !is_repo_relative_path(file) {
                report(FileUnsafe, Some("agent file is not repository-relative"));
                continue;
            }
            match read_instructions(&root, file) {
                Ok((body, truncated)) => {
                    owned = body;
                    (owned.as_str(), truncated)
                }
                Err(code) => {
                    report(code, None);
                    continue;
                }
            }
        } else {
            (agent.instructions.as_deref().unwrap_or_default(), false)
        };
        let end = text
            .char_indices()
            .nth(CUSTOM_AGENT_MAX_CODE_POINTS)
            .map(|(i, _)| i);
        if truncated || end.is_some() {
            report(InstructionsTruncated, None);
        }
        let instructions = &text[..end.unwrap_or(text.len())];
        if instructions.is_empty() {
            report(InstructionsEmpty, None);
            continue;
        }
        let name = agent.name.trim_matches(js_whitespace);
        let normalized_name = name.to_lowercase();
        let include = normalize_globs(&agent.include);
        let exclude = normalize_globs(&agent.exclude);
        let custom_agents_hash = digest(&[
            &normalized_name,
            instructions,
            &serde_json::to_string(&include).expect("strings are JSON representable"),
            &serde_json::to_string(&exclude).expect("strings are JSON representable"),
        ]);
        result.agents.push(ResolvedCustomAgent {
            name: name.into(),
            identity: format!("custom-agent:{}", digest(&[&normalized_name])),
            instructions: instructions.into(),
            include,
            exclude,
            custom_agents_hash,
        });
    }
    Ok(result)
}

fn read_instructions(root: &Path, file: &str) -> Result<(String, bool), CustomAgentDiagnosticCode> {
    use CustomAgentDiagnosticCode::*;
    let io_code = |e: io::Error| {
        if e.kind() == io::ErrorKind::NotFound {
            FileMissing
        } else {
            FileUnreadable
        }
    };
    let candidate = root.join(file);
    let target = match candidate.canonicalize() {
        Ok(target) => target,
        Err(error) => match fs::symlink_metadata(candidate) {
            Ok(meta) if !meta.is_file() => return Err(FileNonregular),
            Ok(_) => return Err(io_code(error)),
            Err(error) => return Err(io_code(error)),
        },
    };
    if !target.starts_with(root) {
        return Err(FileUnsafe);
    }
    let meta = fs::symlink_metadata(&target).map_err(io_code)?;
    if !meta.is_file() {
        return Err(FileNonregular);
    }
    let handle = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&target)
        .map_err(io_code)?;
    let meta = handle.metadata().map_err(io_code)?;
    if !meta.is_file() {
        return Err(FileNonregular);
    }
    let mut bytes = Vec::new();
    handle
        .take(meta.len().min(MAX_INSTRUCTION_BYTES as u64))
        .read_to_end(&mut bytes)
        .map_err(io_code)?;
    if bytes.contains(&0) {
        return Err(FileBinary);
    }
    let truncated = (bytes.len() as u64) < meta.len();
    let text = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(error) if truncated && error.error_len().is_none() => {
            // A bounded streaming decoder discards an incomplete final code point.
            std::str::from_utf8(&bytes[..error.valid_up_to()]).map_err(|_| FileInvalidUtf8)?
        }
        Err(_) => return Err(FileInvalidUtf8),
    };
    Ok((
        text.strip_prefix('\u{feff}').unwrap_or(text).into(),
        truncated,
    ))
}

fn normalize_globs(patterns: &[String]) -> Vec<String> {
    let mut patterns: Vec<_> = patterns
        .iter()
        .map(|p| {
            let normalized = p.trim_matches(js_whitespace).replace('\\', "/");
            let mut text = normalized.as_str();
            while let Some(rest) = text.strip_prefix("./") {
                text = rest;
            }
            text.to_owned()
        })
        .collect();
    js_sort(&mut patterns);
    patterns.dedup();
    patterns
}

fn digest(strings: &[&str]) -> String {
    let frame = serde_json::to_vec(strings).expect("strings are JSON representable");
    format!("{:x}", Sha256::digest(frame))
}

pub fn matching_paths(agent: &ResolvedCustomAgent, paths: &[String]) -> Vec<String> {
    let includes: Vec<_> = agent
        .include
        .iter()
        .filter_map(|p| PathGlob::new(p).ok())
        .collect();
    let excludes: Vec<_> = agent
        .exclude
        .iter()
        .filter_map(|p| PathGlob::new(p).ok())
        .collect();
    paths
        .iter()
        .map(|path| {
            let path = path.replace('\\', "/");
            path.strip_prefix("./").unwrap_or(&path).to_owned()
        })
        .filter(|path| {
            is_repo_relative_path(path)
                && (agent.include.is_empty() || includes.iter().any(|m| m.matches(path)))
                && !excludes.iter().any(|m| m.matches(path))
        })
        .collect()
}

pub fn matches_custom_agent(agent: &ResolvedCustomAgent, paths: &[String]) -> bool {
    !matching_paths(agent, paths).is_empty()
}
