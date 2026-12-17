use std::collections::BTreeMap;

use crate::output::fix_prompt::{FixPromptInput, render_fix_prompt};

pub(crate) const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub max_files: usize,
    pub max_diff_bytes: usize,
}

impl Limits {
    pub(crate) fn valid(self) -> bool {
        [self.max_files, self.max_diff_bytes]
            .into_iter()
            .all(|value| (1..=MAX_SAFE_INTEGER).contains(&(value as u64)))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FixTarget {
    pub fingerprint: String,
    pub file: String,
    pub line: u64,
    pub end_line: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct FixPlan {
    pub targets: Vec<FixTarget>,
    pub allowlist: Vec<String>,
    pub prompt: String,
}

pub(crate) fn lowercase_sha(value: &str) -> bool {
    value.len() == 40
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

pub(crate) fn safe_path(path: &str) -> bool {
    let root = path.split('/').next().unwrap_or_default();
    !path.contains('\\')
        && !path.bytes().any(|b| b.is_ascii_control())
        && !path.starts_with('~')
        && !matches!(path.as_bytes(), [drive, b':', ..] if drive.is_ascii_alphabetic())
        && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
        && ![
            ".git",
            ".github",
            "engine",
            ".revu.yaml",
            ".coderabbit.yaml",
        ]
        .iter()
        .any(|denied| root.eq_ignore_ascii_case(denied))
}

pub fn build_fix_plan(input: &FixPromptInput<'_>) -> Result<FixPlan, &'static str> {
    let mut targets = BTreeMap::new();
    for finding in input.findings {
        let fingerprint = finding
            .fingerprint
            .as_deref()
            .filter(|s| lowercase_sha(s))
            .ok_or("invalid fix target fingerprint")?;
        if !safe_path(&finding.file) {
            return Err("invalid fix target path");
        }
        if !(1..=MAX_SAFE_INTEGER).contains(&finding.line) {
            return Err("invalid fix target line");
        }
        if finding
            .end_line
            .is_some_and(|end| !(finding.line..=MAX_SAFE_INTEGER).contains(&end))
        {
            return Err("invalid fix target end line");
        }
        let target = FixTarget {
            fingerprint: fingerprint.into(),
            file: finding.file.clone(),
            line: finding.line,
            end_line: finding.end_line,
        };
        if targets
            .insert(fingerprint, (target.clone(), finding))
            .is_some_and(|(last, _)| target != last)
        {
            return Err("conflicting fix target fingerprint");
        }
    }
    if targets.is_empty() {
        return Err("fix plan requires at least one target");
    }
    let mut selected: Vec<_> = targets.into_values().collect();
    selected.sort_by(|(a, _), (b, _)| {
        (
            &a.file,
            a.line,
            a.end_line.unwrap_or(a.line),
            &a.fingerprint,
        )
            .cmp(&(
                &b.file,
                b.line,
                b.end_line.unwrap_or(b.line),
                &b.fingerprint,
            ))
    });
    let (targets, findings): (Vec<_>, Vec<_>) = selected
        .into_iter()
        .map(|(target, finding)| (target, finding.clone()))
        .unzip();
    let mut allowlist: Vec<_> = targets.iter().map(|target| target.file.clone()).collect();
    allowlist.dedup();
    let prompt = render_fix_prompt(&FixPromptInput {
        findings: &findings,
        ..*input
    });
    Ok(FixPlan {
        targets,
        allowlist,
        prompt,
    })
}
