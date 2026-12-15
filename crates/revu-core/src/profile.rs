//! Deterministic profile selection and scoped sizing.
use crate::config::{Config, ConfigError};
use crate::types::{
    CorrectnessModel, DiffHunk, EffectiveProfile, ProfileSource, ReviewTestsPolicy, Reviewer,
    ReviewerSamples, RiskPriority, RiskReport, Status, VerifierEffort,
};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::collections::{BTreeSet, HashSet};

const OVERRIDE_KEYS: [&str; 5] = [
    "samples",
    "chunk_max_files",
    "chunk_max_lines",
    "max_tool_reads",
    "reviewers",
];

#[derive(Deserialize)]
struct ProfileConfig {
    reviewers: Vec<Reviewer>,
    samples: Value,
    chunk_max_files: u64,
    chunk_max_lines: u64,
    max_tool_reads: u64,
    verifier_effort: VerifierEffort,
    correctness_model: CorrectnessModel,
    verify: bool,
}

pub fn is_stronger_profile(requested: Option<&str>, reviewed: Option<&str>) -> bool {
    fn strength(name: &str) -> Option<u8> {
        Some(match name {
            "triage" => 0,
            "quick" => 1,
            "standard" | "scan" => 2,
            "deep" => 3,
            _ => return None,
        })
    }
    matches!((requested.and_then(strength), reviewed.and_then(strength)), (Some(a), Some(b)) if a > b)
}

fn built_in(name: &str) -> Option<ProfileConfig> {
    use Reviewer::*;
    let quick = matches!(name, "quick" | "triage");
    let deep = name == "deep";
    let (files, lines, reads) = match name {
        "standard" | "scan" => (12, 800, 25),
        "deep" => (6, 400, 50),
        "quick" => (30, 2500, 8),
        "triage" => (30, 2500, 0),
        _ => return None,
    };
    Some(ProfileConfig {
        reviewers: if quick {
            vec![Correctness]
        } else if deep {
            vec![Correctness, Guidelines, Security]
        } else {
            vec![Correctness, Guidelines]
        },
        samples: if deep {
            serde_json::json!({"correctness": 2})
        } else {
            Value::from(1)
        },
        chunk_max_files: files,
        chunk_max_lines: lines,
        max_tool_reads: reads,
        verifier_effort: if deep {
            VerifierEffort::Medium
        } else {
            VerifierEffort::Low
        },
        correctness_model: if quick {
            CorrectnessModel::CorrectnessTests
        } else {
            CorrectnessModel::Correctness
        },
        verify: name != "triage",
    })
}

#[derive(Clone, Copy, Debug)]
pub struct ReviewScope<'a> {
    pub changed_files: &'a [String],
    pub hunks: &'a [DiffHunk],
}
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ReviewInputSize {
    pub files: usize,
    pub diff_lines: usize,
}

pub struct ResolveProfileInput<'a> {
    pub config: &'a Config,
    /// The selected repository after root runtime configuration overrides have been applied.
    pub repo: Option<&'a Value>,
    pub cli_profile: Option<&'a str>,
    pub risk: Option<&'a RiskReport>,
    pub provider: Option<&'a str>,
    pub explicit_review_overrides: Option<&'a [&'a str]>,
    pub input: Option<ReviewScope<'a>>,
    pub automatic: bool,
    pub security_files: &'a [String],
    pub ladder: bool,
}
impl<'a> ResolveProfileInput<'a> {
    pub fn new(config: &'a Config) -> Self {
        Self {
            config,
            repo: None,
            cli_profile: None,
            risk: None,
            provider: None,
            explicit_review_overrides: None,
            input: None,
            automatic: false,
            security_files: &[],
            ladder: false,
        }
    }
}

pub fn explicit_review_overrides(raw: &Value) -> BTreeSet<&'static str> {
    OVERRIDE_KEYS
        .into_iter()
        .filter(|key| raw["review"].get(key).is_some())
        .collect()
}

pub fn resolve_profile(input: ResolveProfileInput<'_>) -> Result<EffectiveProfile, ConfigError> {
    use ProfileSource::*;
    let config = input.config;
    let review = &config["review"];
    let threshold = review["escalate_fan_in"]
        .as_i64()
        .expect("validated fan-in threshold");
    let escalation = review["escalate_on_risk"] == true;
    let size = input.input.map(review_input_size).unwrap_or_default();
    let oversized = size.files as u64 > required_u64(&review["escalate_max_files"])
        || size.diff_lines as u64 > required_u64(&review["escalate_max_diff_lines"]);
    let mut high = 0;
    let mut qualifying = 0;
    let mut has_fan_in = false;
    let mut has_flows = false;
    if let Some(risk) = input.risk {
        for entry in risk
            .entries
            .iter()
            .filter(|entry| entry.priority == RiskPriority::High)
        {
            high += 1;
            let fan_in = entry.fan_in >= 0 && entry.fan_in >= threshold;
            let flows = entry.flows.len() >= 3;
            qualifying += usize::from(fan_in || flows);
            has_fan_in |= fan_in;
            has_flows |= flows;
        }
    }
    let risk_status = input.risk.map(|risk| risk.status);
    let risk_evidence = escalation && risk_status == Some(Status::Ok) && qualifying > 0;
    let risk_eligible = risk_evidence && !oversized;
    let cli = input.cli_profile.filter(|p| !p.is_empty());
    let repo_profile = input.repo.and_then(|repo| repo["profile"].as_str());
    let poll = input.automatic && config["review_profile_explicit"] != true;
    let base = cli.or(repo_profile).unwrap_or_else(|| {
        if poll {
            "quick"
        } else {
            review["profile"].as_str().expect("validated profile")
        }
    });
    let security = if cli.is_some() {
        None
    } else {
        input
            .repo
            .and_then(|repo| repo["security_paths"].as_array())
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find_map(|pattern| {
                let count = matching_security_paths(&[pattern], input.security_files).len();
                (count > 0).then_some((pattern, count))
            })
    };
    let security_oversized = security.is_some() && oversized && base != "deep";
    let security_raise = security_oversized && matches!(base, "quick" | "triage");
    let security_deep = security.is_some() && !oversized && base != "deep";
    let risk_deep = !input.ladder && risk_eligible;
    let risk_standard = input.ladder && risk_eligible && matches!(base, "quick" | "triage");
    let selected = if cli.is_some() {
        base
    } else if security_deep || risk_deep {
        "deep"
    } else if security_raise || risk_standard {
        "standard"
    } else {
        base
    };
    let source = if cli.is_some() {
        Cli
    } else if security_deep {
        Security
    } else if risk_deep || risk_standard {
        Risk
    } else if security_oversized {
        Security
    } else if repo_profile.is_some_and(|v| !v.is_empty()) {
        Repo
    } else if poll {
        Poll
    } else {
        Global
    };
    let profile = if let Some(custom) = config["profiles"].get(selected) {
        serde_json::from_value(custom.clone()).expect("validated custom profile")
    } else {
        built_in(selected)
            .ok_or_else(|| ConfigError::Invalid(format!("unknown profile: {selected}")))?
    };
    let reason = match source {
        Security if security_oversized => format!(
            "security deep skipped: diff too large ({} files / {} lines)",
            size.files, size.diff_lines
        ),
        Security => {
            let (pattern, count) = security.expect("security match");
            let pattern =
                String::from_utf16_lossy(&pattern.encode_utf16().take(120).collect::<Vec<_>>());
            format!("security path: {pattern} ({count} files)")
        }
        Risk => {
            let evidence = match (has_fan_in, has_flows) {
                (true, true) => format!("fan_in >= {threshold} or >= 3 flows"),
                (true, false) => format!("fan_in >= {threshold}"),
                _ => ">= 3 flows".into(),
            };
            let entries = if qualifying == 1 { "entry" } else { "entries" };
            format!("escalated by risk: {qualifying} {entries} with {evidence}")
        }
        _ if !input.ladder && cli.is_none() && oversized && risk_evidence => format!(
            "deep skipped: diff too large ({} files / {} lines)",
            size.files, size.diff_lines
        ),
        _ if cli.is_none()
            && (!input.ladder && base != "deep"
                || input.ladder && matches!(base, "quick" | "triage"))
            && escalation
            && matches!(risk_status, Some(Status::Partial | Status::Unavailable)) =>
        {
            let status = if risk_status == Some(Status::Partial) {
                "partial"
            } else {
                "unavailable"
            };
            format!(
                "escalation: not eligible (risk {status}, provider {})",
                input.provider.unwrap_or("unknown")
            )
        }
        Poll => "automatic default: quick".into(),
        _ => {
            let source = match source {
                Cli => "cli",
                Repo => "repo",
                _ => "global",
            };
            format!("selected by {source}: {selected}; high risk entries: {high}")
        }
    };
    let has = |key: &str| {
        input.explicit_review_overrides.map_or_else(
            || includes(&config["review_explicit_overrides"], key),
            |keys| keys.contains(&key),
        )
    };
    let profile_has = |key: &str| includes(&config["profile_explicit_overrides"][selected], key);
    let reviewers: Vec<Reviewer> = if has("reviewers") && !review["reviewers"].is_null() {
        serde_json::from_value(review["reviewers"].clone()).expect("validated reviewers")
    } else {
        profile.reviewers
    };
    let maintainability = reviewers.contains(&Reviewer::Maintainability);
    let samples = if has("samples") && !review["samples"].is_null() {
        &review["samples"]
    } else {
        &profile.samples
    };
    let review_limit = |key, fallback| {
        if has(key) {
            review[key].as_u64().unwrap_or(fallback)
        } else {
            fallback
        }
    };
    let engine = &config["engine"];
    let task_timeout = |key: &str| {
        review["task_timeout_ms"][key]
            .as_u64()
            .unwrap_or_else(|| required_u64(&engine["task_timeout_ms"]))
    };
    let max_turns = [
        (Reviewer::Correctness, "correctness"),
        (Reviewer::Guidelines, "guidelines"),
        (Reviewer::Security, "security"),
        (Reviewer::Maintainability, "maintainability"),
    ]
    .into_iter()
    .filter(|(reviewer, _)| *reviewer != Reviewer::Maintainability || maintainability)
    .filter_map(|(reviewer, key)| {
        review["max_turns"][key]
            .as_u64()
            .or_else(|| engine["max_turns"].as_u64())
            .map(|turns| (reviewer, turns))
    })
    .collect();
    let sample = |key: &str| {
        samples
            .as_u64()
            .or_else(|| samples[key].as_u64())
            .unwrap_or(1)
    };
    Ok(EffectiveProfile {
        name: selected.into(),
        source,
        reason,
        reviewers,
        samples: ReviewerSamples {
            correctness: sample("correctness"),
            guidelines: sample("guidelines"),
            security: sample("security"),
            maintainability: maintainability.then(|| sample("maintainability")),
        },
        samples_explicit: Some(has("samples") || profile_has("samples")),
        chunk_max_files: review_limit("chunk_max_files", profile.chunk_max_files),
        chunk_max_lines: review_limit("chunk_max_lines", profile.chunk_max_lines),
        max_tool_reads: review_limit("max_tool_reads", profile.max_tool_reads),
        max_tool_reads_explicit: Some(has("max_tool_reads") || profile_has("max_tool_reads")),
        verifier_effort: profile.verifier_effort,
        correctness_model: profile.correctness_model,
        verify: profile.verify,
        max_parallel: required_u64(&review["max_parallel"]),
        review_tests: Some(if selected == "deep" {
            ReviewTestsPolicy::Full
        } else {
            serde_json::from_value(review["review_tests"].clone())
                .expect("validated review tests policy")
        }),
        task_timeout_ms: Some(ReviewerSamples {
            correctness: task_timeout("correctness"),
            guidelines: task_timeout("guidelines"),
            security: task_timeout("security"),
            maintainability: maintainability.then(|| task_timeout("maintainability")),
        }),
        max_turns: Some(max_turns),
    })
}

fn required_u64(value: &Value) -> u64 {
    value.as_u64().expect("validated numeric configuration")
}
fn includes(value: &Value, key: &str) -> bool {
    value
        .as_array()
        .is_some_and(|keys| keys.iter().any(|v| v == key))
}

pub fn review_input_size(input: ReviewScope<'_>) -> ReviewInputSize {
    ReviewInputSize {
        files: input.changed_files.len(),
        diff_lines: input.hunks.iter().map(changed_lines).sum(),
    }
}
fn changed_lines(hunk: &DiffHunk) -> usize {
    hunk.text
        .split('\n')
        .filter(|line| line.starts_with(['+', '-']))
        .count()
}

pub fn exceeds_source_sample_threshold(
    input: ReviewScope<'_>,
    classification: impl Fn(&str) -> bool,
    profile: &EffectiveProfile,
    scoped_paths: Option<&HashSet<String>>,
) -> bool {
    let source: HashSet<_> = input
        .changed_files
        .iter()
        .filter(|file| {
            classification(file) && scoped_paths.is_none_or(|scope| scope.contains(*file))
        })
        .collect();
    source.len() as u64 > profile.chunk_max_files
        || input
            .hunks
            .iter()
            .filter(|hunk| source.contains(&hunk.file))
            .map(changed_lines)
            .sum::<usize>() as u64
            > profile.chunk_max_lines
}

fn safe_security_path(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with(['!', '/', '\\'])
        && !matches!(value.as_bytes(), [c, b':', b'/' | b'\\', ..] if c.is_ascii_alphabetic())
        && !value.split(['/', '\\']).any(|part| part == "..")
}
fn normalize_security_path(value: &str) -> Option<String> {
    let normalized = value.replace('\\', "/");
    let normalized = normalized.strip_prefix("./").unwrap_or(&normalized);
    safe_security_path(normalized).then(|| normalized.to_owned())
}

pub fn matching_security_paths<'a>(
    patterns: &[impl AsRef<str>],
    files: &'a [String],
) -> HashSet<&'a str> {
    let globs: Vec<_> = patterns
        .iter()
        .filter_map(|p| {
            let raw = p.as_ref();
            if !safe_security_path(raw) {
                return None;
            }
            let pattern = normalize_security_path(raw)?;
            let matcher = SecurityGlob::compile(&pattern)?;
            Some((pattern, matcher))
        })
        .collect();
    let mut matched = HashSet::new();
    for file in files {
        if let Some(file_normalized) = normalize_security_path(file)
            && globs.iter().any(|(pattern, glob)| {
                &file_normalized == pattern || glob.is_match(&file_normalized)
            })
        {
            matched.insert(file.as_str());
        }
    }
    matched
}

struct SecurityGlob {
    positive: Regex,
    negative: Vec<Regex>,
}
impl SecurityGlob {
    fn compile(pattern: &str) -> Option<Self> {
        if pattern.len() > 65_536 {
            return None;
        }
        let mut negative = Vec::new();
        let mut re = glob_expression(pattern, &mut negative, 0, false)?;
        if pattern.ends_with(']') || pattern.ends_with('*') && !pattern.ends_with("/**") {
            re.push_str("/?");
        }
        let positive = Regex::new(&format!(r"\A(?:{re})\z")).ok()?;
        Some(Self { positive, negative })
    }
    fn is_match(&self, file: &str) -> bool {
        // Dotfiles are allowed; wildcard traversal does not consume a standalone dot segment.
        if file.split('/').any(|segment| segment == ".") {
            return false;
        }
        let Some(caps) = self.positive.captures(file) else {
            return false;
        };
        self.negative.iter().enumerate().all(|(i, re)| {
            caps.name(&format!("neg{i}"))
                .is_none_or(|m| !re.is_match(&file[m.start()..]))
        })
    }
}

fn glob_expression(
    pattern: &str,
    negative: &mut Vec<Regex>,
    depth: usize,
    alternatives: bool,
) -> Option<String> {
    if depth >= 24 {
        return None;
    }
    let mut re = String::new();
    let mut chars = pattern.char_indices().peekable();
    while let Some((i, ch)) = chars.next() {
        let rest = &pattern[i + ch.len_utf8()..];
        match ch {
            '/' if rest == "**" => {
                re.push_str("(?:/[^\\n\\r]*)?");
                break;
            }
            '*' | '?' | '+' | '@' | '!' if rest.starts_with('(') => {
                let end = group_end(rest, '(', ')')?;
                let body = &rest[1..end];
                if ch == '!' {
                    let expression = glob_expression(body, &mut Vec::new(), depth + 1, true)?;
                    let suffix = &rest[end + 1..];
                    let anchor = if suffix.is_empty() || suffix.starts_with('/') {
                        "(?:/|$)"
                    } else {
                        ""
                    };
                    let exclude = Regex::new(&format!(r"\A(?:{expression}){anchor}")).ok()?;
                    let index = negative.len();
                    negative.push(exclude);
                    re.push_str(&format!("(?P<neg{index}>[^/]*?)"));
                } else {
                    let expression = glob_expression(body, negative, depth + 1, true)?;
                    re.push_str(&format!("(?:{expression})"));
                    if ch != '@' {
                        re.push(ch);
                    }
                }
                while chars.next_if(|(p, _)| *p <= i + 1 + end).is_some() {}
            }
            '*' => {
                let at_segment = i == 0 || pattern[..i].ends_with('/');
                let mut extra = 0;
                while chars.next_if(|(_, c)| *c == '*').is_some() {
                    extra += 1;
                }
                let rest = &pattern[i + 1 + extra..];
                if at_segment && extra == 1 && rest.starts_with('/') {
                    chars.next();
                    re.push_str(r"(?:[^\n\r]*/)?");
                } else if at_segment && extra == 1 && rest.is_empty() {
                    re.push_str(r"[^\n\r]*");
                } else {
                    re.push_str("[^/]*?");
                }
            }
            '?' => re.push_str("[^/]"),
            '[' => {
                let mut posix = false;
                let end = loop {
                    let (p, c) = chars.next()?;
                    if c == ']' {
                        break p;
                    }
                    if c == '[' && pattern[p + 1..].starts_with(':') {
                        // A POSIX token has its own closing bracket inside the class.
                        let name = &pattern[p + 2..];
                        let close = name.find(']')?;
                        let name = name[..close].strip_suffix(':')?;
                        if !name.bytes().all(|b| b.is_ascii_lowercase()) {
                            return None;
                        }
                        let token_end = p + 2 + close;
                        while chars.next_if(|(index, _)| *index <= token_end).is_some() {}
                        posix = true;
                    }
                };
                let body = &pattern[i + 1..end];
                if body.is_empty() {
                    return None;
                }
                let class = &pattern[i..=end];
                if posix {
                    re.push_str(class);
                } else if body.starts_with('^') {
                    re.push_str(&format!("[{body}/]"));
                } else if body.contains('-') {
                    re.push_str(class);
                } else {
                    re.push_str(&format!("(?:{}|{})", regex::escape(class), class));
                }
            }
            '{' => {
                let end = group_end(&pattern[i..], '{', '}')?;
                let body = &pattern[i + 1..i + end];
                if body.contains(',') {
                    re.push_str("(?:");
                    re.push_str(&glob_expression(body, negative, depth + 1, true)?);
                    re.push(')');
                } else if let Some((a, z)) = body.split_once("..")
                    && a.len() == 1
                    && z.len() == 1
                    && a.as_bytes()[0].is_ascii_alphanumeric()
                    && z.as_bytes()[0].is_ascii_alphanumeric()
                {
                    let (start, end) = if a <= z { (a, z) } else { (z, a) };
                    re.push_str(&format!("[{start}-{end}]"));
                } else {
                    re.push_str(&regex::escape(&pattern[i..=i + end]));
                }
                while chars.next_if(|(p, _)| *p <= i + end).is_some() {}
            }
            '(' => {
                let end = group_end(&pattern[i..], '(', ')')?;
                let expression =
                    glob_expression(&pattern[i + 1..i + end], negative, depth + 1, true)?;
                re.push_str(&format!("(?:{expression})"));
                while chars.next_if(|(p, _)| *p <= i + end).is_some() {}
            }
            '|' => re.push('|'),
            ',' if alternatives => re.push('|'),
            ')' | '}' | ']' => return None,
            _ => re.push_str(&regex::escape(&ch.to_string())),
        }
    }
    Some(re)
}
fn group_end(pattern: &str, open: char, close: char) -> Option<usize> {
    let mut depth = 0;
    for (index, ch) in pattern.char_indices() {
        if ch == open {
            depth += 1;
        }
        if ch == close {
            depth -= 1;
            if depth == 0 {
                return Some(index);
            }
        }
    }
    None
}
