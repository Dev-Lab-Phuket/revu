//! Parse the four configured formats and the Actions annotation wire shape.

use std::path::Path;

use revu_core::{
    control::{has_ascii_control, js_whitespace},
    path::lexical_absolute,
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
    parse_output(tool, format, text, false, |value| {
        normalize_path(value, cwd)
    })
}

pub(super) fn parse_docker_output(
    tool: &str,
    format: Option<&str>,
    text: &str,
    valid_file: impl Fn(&str) -> bool,
) -> Result<Vec<Finding>, ParseError> {
    // Reuse the built-in static finding ceiling for hostile reports. Validate
    // a path before duplicating it into potentially many diagnostics.
    parse_output(tool, format, text, true, |value| {
        Ok(value.and_then(docker_path).filter(|path| valid_file(path)))
    })
}

fn parse_output(
    tool: &str,
    format: Option<&str>,
    text: &str,
    docker: bool,
    normalize: impl Fn(Option<&str>) -> Result<Option<String>, ParseError>,
) -> Result<Vec<Finding>, ParseError> {
    let limit = if docker {
        super::builtin::FINDING_LIMIT + 1
    } else {
        usize::MAX
    };
    let make_finding = |index, file: &str, location, code: &str, message: &str, severity| {
        if docker {
            let code = clean_report_text(code, 200, usize::MAX);
            let message = clean_report_text(message, usize::MAX, 4096);
            diagnostic(tool, index, file, location, &code, &message, severity)
        } else {
            diagnostic(tool, index, file, location, code, message, severity)
        }
    };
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
                let Some(path) = normalize(string(&file[path_key]))? else {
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
                    out.push(make_finding(
                        i + j,
                        &path,
                        location(line, end),
                        string(&row[code]).unwrap_or(default.0),
                        string(&row["message"]).unwrap_or(default.1),
                        severity,
                    ));
                    if out.len() >= limit {
                        return Ok(out);
                    }
                }
            }
        }
        "biome-json" => {
            for (i, row) in array(&value["diagnostics"]).iter().enumerate() {
                let loc = &row["location"];
                let Some(path) = normalize(string(&loc["path"]))? else {
                    continue;
                };
                out.push(make_finding(
                    i,
                    &path,
                    location(&loc["span"]["startLine"], &loc["span"]["endLine"]),
                    string(&row["category"]).unwrap_or("biome"),
                    string(&row["description"]).unwrap_or("Biome diagnostic"),
                    map_severity(string(&row["severity"])),
                ));
                if out.len() >= limit {
                    return Ok(out);
                }
            }
        }
        "sarif" => {
            for (i, run) in array(&value["runs"]).iter().enumerate() {
                for (j, row) in array(&run["results"]).iter().enumerate() {
                    let loc = &row["locations"][0]["physicalLocation"];
                    let Some(path) = normalize(string(&loc["artifactLocation"]["uri"]))? else {
                        continue;
                    };
                    out.push(make_finding(
                        i + j,
                        &path,
                        location(&loc["region"]["startLine"], &loc["region"]["endLine"]),
                        string(&row["ruleId"]).unwrap_or("sarif"),
                        string(&row["message"]["text"]).unwrap_or("SARIF result"),
                        map_severity(string(&row["level"])),
                    ));
                    if out.len() >= limit {
                        return Ok(out);
                    }
                }
            }
        }
        _ => unreachable!(),
    }
    Ok(out)
}

fn clean_report_text(text: &str, max_chars: usize, max_bytes: usize) -> String {
    let mut bytes = 0;
    text.chars()
        .filter(|c| !c.is_control())
        .take(max_chars)
        .take_while(|c| {
            bytes += c.len_utf8();
            bytes <= max_bytes
        })
        .collect()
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

pub(super) fn relative_to_cwd(value: &str, cwd: &str) -> Option<String> {
    let root = lexical_absolute(Path::new(cwd), &std::env::current_dir().ok()?);
    let full = lexical_absolute(Path::new(value), &root);
    let path = full.strip_prefix(&root).ok()?.to_str()?;
    (!path.is_empty() && !path.starts_with("..") && !path.contains("../")).then(|| path.to_owned())
}

// Do not let the URL parser or lexical normalization erase an attacker-supplied
// traversal or remote file URI before checking that it names the copied tree.
fn docker_path(value: &str) -> Option<String> {
    let decoded;
    let value = if let Some(raw) = value.strip_prefix("file://") {
        if !raw.starts_with('/') || raw.contains(['?', '#']) {
            return None;
        }
        decoded = decode_uri_path(raw).ok()?;
        decoded.as_str()
    } else {
        value
    };
    if value.chars().any(char::is_control) || value.contains('\\') {
        return None;
    }
    let path = Path::new(value);
    let path = if path.is_absolute() {
        path.strip_prefix("/app").ok()?
    } else {
        path
    };
    let mut relative = std::path::PathBuf::new();
    for part in path.components() {
        match part {
            std::path::Component::Normal(name) => relative.push(name),
            std::path::Component::CurDir => {}
            _ => return None,
        }
    }
    (!relative.as_os_str().is_empty()).then(|| relative.to_string_lossy().into_owned())
}

fn normalize_path(value: Option<&str>, cwd: &str) -> Result<Option<String>, ParseError> {
    let Some(value) = value.filter(|s| !s.is_empty() && !has_ascii_control(s)) else {
        return Ok(None);
    };
    if let Some(uri) = value.strip_prefix("file://").map(|_| value) {
        let uri = url::Url::parse(uri).map_err(|_| ParseError::Uri)?;
        return Ok(relative_to_cwd(&decode_uri_path(uri.path())?, cwd));
    }
    Ok(relative_to_cwd(value, cwd))
}

fn decode_uri_path(path: &str) -> Result<String, ParseError> {
    let bytes = path.as_bytes();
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
    String::from_utf8(decoded).map_err(|_| ParseError::Uri)
}
