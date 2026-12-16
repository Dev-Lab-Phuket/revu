//! Parse the four configured formats and the Actions annotation wire shape.

use std::path::{Component, Path, PathBuf};

use revu_core::{
    control::{has_ascii_control, js_whitespace},
    types::{Finding, FindingKind, FindingSource, Severity, Verdict},
};
use serde_json::Value;

use crate::vcs::Annotation;

#[derive(Debug, thiserror::Error)]
pub enum ParseError {
    #[error("missing static format")]
    MissingFormat,
    #[error("unknown static format: {0}")]
    UnknownFormat(String),
    #[error("{0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid file URI")]
    Uri,
}

pub fn parse_static_output(
    tool: &str,
    format: Option<&str>,
    text: &str,
    cwd: &str,
) -> Result<Vec<Finding>, ParseError> {
    let format = format.ok_or(ParseError::MissingFormat)?;
    if !matches!(
        format,
        "eslint-json" | "biome-json" | "rubocop-json" | "sarif"
    ) {
        return Err(ParseError::UnknownFormat(super::bound(format)));
    }
    if text.trim_matches(js_whitespace).is_empty() {
        return Ok(vec![]);
    }
    let value: Value = serde_json::from_str(text)?;
    let mut out = Vec::new();
    match format {
        "eslint-json" | "rubocop-json" => {
            let eslint = format == "eslint-json";
            let (files, path_key, list, code, default) = if eslint {
                (
                    &value,
                    "filePath",
                    "messages",
                    "ruleId",
                    ("eslint", "ESLint finding"),
                )
            } else {
                (
                    &value["files"],
                    "path",
                    "offenses",
                    "cop_name",
                    ("rubocop", "RuboCop offense"),
                )
            };
            for (i, file) in array(files).iter().enumerate() {
                let Some(path) = normalize_path(string(&file[path_key]), cwd)? else {
                    continue;
                };
                for (j, row) in array(&file[list]).iter().enumerate() {
                    let (line, end, severity) = if eslint {
                        (
                            &row["line"],
                            &row["endLine"],
                            if row["severity"].as_f64() == Some(2.0) {
                                Severity::High
                            } else {
                                Severity::Medium
                            },
                        )
                    } else {
                        (
                            &row["location"]["line"],
                            &row["location"]["last_line"],
                            map_severity(string(&row["severity"])),
                        )
                    };
                    out.push(diagnostic(
                        tool,
                        i + j,
                        &path,
                        location(line, end),
                        string(&row[code]).unwrap_or(default.0),
                        string(&row["message"]).unwrap_or(default.1),
                        severity,
                    ));
                }
            }
        }
        "biome-json" => {
            for (i, row) in array(&value["diagnostics"]).iter().enumerate() {
                let loc = &row["location"];
                let Some(path) = normalize_path(string(&loc["path"]), cwd)? else {
                    continue;
                };
                out.push(diagnostic(
                    tool,
                    i,
                    &path,
                    location(&loc["span"]["startLine"], &loc["span"]["endLine"]),
                    string(&row["category"]).unwrap_or("biome"),
                    string(&row["description"]).unwrap_or("Biome diagnostic"),
                    map_severity(string(&row["severity"])),
                ));
            }
        }
        "sarif" => {
            for (i, run) in array(&value["runs"]).iter().enumerate() {
                for (j, row) in array(&run["results"]).iter().enumerate() {
                    let loc = &row["locations"][0]["physicalLocation"];
                    let Some(path) = normalize_path(string(&loc["artifactLocation"]["uri"]), cwd)?
                    else {
                        continue;
                    };
                    out.push(diagnostic(
                        tool,
                        i + j,
                        &path,
                        location(&loc["region"]["startLine"], &loc["region"]["endLine"]),
                        string(&row["ruleId"]).unwrap_or("sarif"),
                        string(&row["message"]["text"]).unwrap_or("SARIF result"),
                        map_severity(string(&row["level"])),
                    ));
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(out)
}

pub fn parse_check_run_annotations(
    tool: &str,
    annotations: &[Annotation],
    cwd: &str,
) -> Result<Vec<Finding>, ParseError> {
    let mut out = Vec::new();
    for (index, row) in annotations.iter().enumerate() {
        let Some(path) = normalize_path(Some(&row.path), cwd)? else {
            continue;
        };
        let code = row.annotation_level.as_deref().unwrap_or("annotation");
        out.push(diagnostic(
            tool,
            index,
            &path,
            (row.start_line.or(row.end_line).unwrap_or(1), row.end_line),
            code,
            row.message
                .as_deref()
                .unwrap_or("Static analysis annotation"),
            map_severity(Some(code)),
        ));
    }
    Ok(out)
}

fn array(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}
fn string(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty())
}
fn location(line: &Value, end: &Value) -> (u64, Option<u64>) {
    (line.as_u64().unwrap_or(1), end.as_u64())
}

fn map_severity(value: Option<&str>) -> Severity {
    match value {
        Some("failure" | "error" | "fatal") => Severity::High,
        Some("warning" | "warn" | "notice") => Severity::Medium,
        _ => Severity::Low,
    }
}

fn diagnostic(
    tool: &str,
    index: usize,
    file: &str,
    (line, end): (u64, Option<u64>),
    code: &str,
    message: &str,
    severity: Severity,
) -> Finding {
    // File-level diagnostics can use zero; findings require one-based locations.
    let line = line.max(1);
    Finding {
        id: format!("{tool}:{index}:{file}:{line}:{code}"),
        source: FindingSource::Static,
        kind: FindingKind::Lint,
        severity,
        file: file.into(),
        line,
        end_line: end.filter(|line| *line != 0),
        rule_id: Some(format!("static:{tool}:{code}")),
        title: message.into(),
        body: message.into(),
        suggestion: None,
        suggestion_base: None,
        confidence: 1.0,
        fingerprint: None,
        custom_agent_name: None,
        verdict: Verdict::NA,
        seen_in: None,
        verifier_reason: None,
    }
}

fn lexical_absolute(path: &Path) -> PathBuf {
    let mut result = PathBuf::from("/");
    for part in path.components() {
        match part {
            Component::ParentDir => {
                result.pop();
            }
            Component::Normal(part) => result.push(part),
            _ => (),
        }
    }
    result
}

pub(super) fn relative_to_cwd(value: &str, cwd: &str) -> Option<String> {
    let root = lexical_absolute(&std::env::current_dir().ok()?.join(cwd));
    let full = lexical_absolute(&root.join(value));
    let path = full.strip_prefix(&root).ok()?.to_str()?;
    (!path.is_empty() && !path.starts_with("..") && !path.contains("../")).then(|| path.to_owned())
}

fn normalize_path(value: Option<&str>, cwd: &str) -> Result<Option<String>, ParseError> {
    let Some(value) = value.filter(|s| !s.is_empty() && !has_ascii_control(s)) else {
        return Ok(None);
    };
    if let Some(uri) = value.strip_prefix("file://").map(|_| value) {
        let uri = url::Url::parse(uri).map_err(|_| ParseError::Uri)?;
        let bytes = uri.path().as_bytes();
        let mut decoded = Vec::with_capacity(bytes.len());
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                let hex = bytes
                    .get(i + 1..i + 3)
                    .and_then(|s| std::str::from_utf8(s).ok())
                    .ok_or(ParseError::Uri)?;
                decoded.push(u8::from_str_radix(hex, 16).map_err(|_| ParseError::Uri)?);
                i += 3;
            } else {
                decoded.push(bytes[i]);
                i += 1;
            }
        }
        let path = std::str::from_utf8(&decoded).map_err(|_| ParseError::Uri)?;
        return Ok(relative_to_cwd(path, cwd));
    }
    Ok(relative_to_cwd(value, cwd))
}
