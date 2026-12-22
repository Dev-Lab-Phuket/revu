use super::ConfigError;
use crate::control::js_whitespace;
use serde_json::{Map, Value, json};
use std::collections::HashSet;

pub const DEFAULT_DECISION_HTTP_URL: &str = "http://127.0.0.1:7791";
pub const MAX_QMD_COLLECTIONS: usize = 8;

pub fn valid_qmd_collection(name: &str) -> bool {
    name.len() <= 64
        && name
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

/// Allow only literal HTTP loopback addresses, not URL-parser aliases or userinfo.
pub fn parse_decision_http_url(value: &str) -> Option<url::Url> {
    let authority = value
        .strip_prefix("http://")?
        .split(['/', '?', '#'])
        .next()?;
    let url = url::Url::parse(value).ok()?;
    match url.host()? {
        url::Host::Ipv4(ip) if ip.is_loopback() => {}
        url::Host::Ipv6(ip) if ip.is_loopback() => {}
        _ => return None,
    }
    let port = authority.strip_prefix(url.host_str()?)?;
    if !port.is_empty()
        && !port
            .strip_prefix(':')
            .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    (url.scheme() == "http" && url.username().is_empty() && url.password().is_none()).then_some(url)
}

pub(super) fn invalid(path: &str, message: &str) -> ConfigError {
    ConfigError::Invalid(format!("{path}: {message}"))
}

type Result<T> = std::result::Result<T, ConfigError>;
#[derive(Clone)]
pub(super) enum Rule {
    Any,
    Bool,
    Text,
    Pattern(&'static str),
    Int(u64, u64),
    Number(f64, f64),
    Choice(&'static str),
    List(Box<Rule>, usize, usize),
    Dict(Box<Rule>, &'static str),
    Object(Vec<Field>, bool),
    Optional(Box<Rule>),
    Default(Box<Rule>, Value),
    Samples,
    Engine,
    Agent,
}
use Rule::*;
#[derive(Clone)]
pub(super) struct Field(pub &'static str, pub Rule);
pub(super) fn o(fields: Vec<Field>) -> Rule {
    Object(fields, false)
}
pub(super) fn s(fields: Vec<Field>) -> Rule {
    Object(fields, true)
}
pub(super) fn d(rule: Rule, value: Value) -> Rule {
    Default(Box::new(rule), value)
}
pub(super) fn opt(rule: Rule) -> Rule {
    Optional(Box::new(rule))
}
pub(super) fn n(max: u64) -> Rule {
    Int(1, max)
}
pub(super) fn list(rule: Rule) -> Rule {
    List(Box::new(rule), 0, usize::MAX)
}
fn array(rule: Rule) -> Rule {
    d(list(rule), json!([]))
}
pub(super) fn object(rule: Rule) -> Rule {
    d(rule, json!({}))
}
pub(super) fn dict(rule: Rule, key: &'static str) -> Rule {
    Dict(Box::new(rule), key)
}
fn profile_name() -> Rule {
    Pattern(r"^[A-Za-z0-9_-]+$")
}
const LOGIN: &str = r"^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$";
const REVIEWERS: &str = "correctness guidelines security maintainability";
const OVERRIDE: &str = "samples chunk_max_files chunk_max_lines max_tool_reads reviewers";

pub(super) fn apply(rule: &Rule, input: Option<&Value>, path: &str) -> Result<Option<Value>> {
    let error = |msg| invalid(path, msg);
    match rule {
        Default(rule, default) => return apply(rule, Some(input.unwrap_or(default)), path),
        Optional(rule) => {
            return if input.is_none() {
                Ok(None)
            } else {
                apply(rule, input, path)
            };
        }
        _ => (),
    }
    let value = input.ok_or_else(|| error("required field"))?;
    let checked = match rule {
        Object(fields, strict) => {
            let map = value.as_object().ok_or_else(|| error("expected object"))?;
            if *strict
                && let Some(key) = map
                    .keys()
                    .find(|key| !fields.iter().any(|Field(name, _)| name == key))
            {
                return Err(invalid(&child(path, key), "unknown key"));
            }
            let mut out = Map::new();
            for Field(key, rule) in fields {
                if let Some(v) = apply(rule, map.get(*key), &child(path, key))? {
                    out.insert((*key).into(), v);
                }
            }
            Value::Object(out)
        }
        List(item, min, max) => {
            let array = value
                .as_array()
                .filter(|v| (*min..=*max).contains(&v.len()))
                .ok_or_else(|| error("invalid array or length"))?;
            Value::Array(
                array
                    .iter()
                    .enumerate()
                    .map(|(i, v)| apply(item, Some(v), &format!("{path}[{i}]")).map(Option::unwrap))
                    .collect::<Result<_>>()?,
            )
        }
        Dict(rule, pattern) => {
            let map = value.as_object().ok_or_else(|| error("expected object"))?;
            let mut out = Map::new();
            for (key, v) in map {
                if !matches_pattern(pattern, key) {
                    return Err(invalid(&child(path, key), "invalid key"));
                }
                out.insert(
                    key.clone(),
                    apply(rule, Some(v), &child(path, key))?.unwrap(),
                );
            }
            Value::Object(out)
        }
        Samples => {
            return apply(
                &if value.is_object() {
                    reviewer_map(n(5))
                } else {
                    n(5)
                },
                Some(value),
                path,
            );
        }
        Engine => return super::routing::parse_engine(value).map(Some),
        Agent => return agent(value, path).map(Some),
        Any => value.clone(),
        Bool if value.is_boolean() => value.clone(),
        Text if value.is_string() => value.clone(),
        Pattern(p) if value.as_str().is_some_and(|s| matches_pattern(p, s)) => value.clone(),
        Choice(v)
            if value
                .as_str()
                .is_some_and(|s| v.split(' ').any(|allowed| s == allowed)) =>
        {
            value.clone()
        }
        Int(min, max) => {
            let value = value
                .as_f64()
                .filter(|n| n.fract() == 0.0 && (*min as f64..=*max as f64).contains(n))
                .ok_or_else(|| error("integer outside allowed bounds"))?;
            json!(value as u64)
        }
        Number(min, max)
            if value
                .as_f64()
                .is_some_and(|v| v.is_finite() && (*min..=*max).contains(&v)) =>
        {
            value.clone()
        }
        _ => return Err(error("invalid type or value")),
    };
    Ok(Some(checked))
}

fn child(path: &str, key: &str) -> String {
    if path.is_empty() {
        key.into()
    } else {
        format!("{path}.{key}")
    }
}

pub(super) fn matches_pattern(pattern: &str, value: &str) -> bool {
    if pattern.is_empty() {
        return true;
    }
    regex::Regex::new(pattern)
        .expect("static pattern")
        .is_match(value)
}

fn reviewer_map(rule: Rule) -> Rule {
    s(REVIEWERS
        .split(' ')
        .map(|key| Field(key, opt(rule.clone())))
        .collect())
}
fn amount() -> Rule {
    Number(0.0, f64::MAX)
}

const DEFAULT_IGNORE: &[&str] = &[
    "**/*.lock",
    "**/bun.lockb",
    "**/package-lock.json",
    "**/yarn.lock",
    "**/pnpm-lock.yaml",
    "**/Gemfile.lock",
    "**/*.min.*",
    "**/*.map",
    "**/__snapshots__/**",
    "**/*.snap",
    "**/*.generated.*",
    "**/generated/**",
    "**/migrations/.snapshot-?*.json",
    "**/*.{png,jpg,jpeg,gif,webp,svg,ico,pdf,woff,woff2}",
];

pub(super) fn host(raw: &Value) -> Result<Value> {
    let decision = |threshold, key| {
        object(s(vec![
            Field("mode", d(Choice("off shadow active"), json!("off"))),
            Field(key, d(Number(0.0, 1.0), json!(threshold))),
        ]))
    };
    let profile = o(vec![
        Field(
            "reviewers",
            d(
                List(Box::new(Choice(REVIEWERS)), 1, usize::MAX),
                json!(["correctness", "guidelines"]),
            ),
        ),
        Field("samples", d(Samples, json!(1))),
        Field("chunk_max_files", d(n(100), json!(12))),
        Field("chunk_max_lines", d(n(20000), json!(800))),
        Field("max_tool_reads", d(Int(0, 500), json!(25))),
        Field("verifier_effort", d(Choice("low medium"), json!("low"))),
        Field(
            "correctness_model",
            d(
                Choice("correctness correctness_tests"),
                json!("correctness"),
            ),
        ),
        Field("verify", d(Bool, json!(true))),
    ]);
    let rule = o(vec![
        Field("engine", object(Engine)),
        Field(
            "retention",
            object(s(vec![
                Field("enabled", d(Bool, json!(true))),
                Field("days", d(n(3650), json!(30))),
            ])),
        ),
        Field(
            "context",
            object(o(vec![
                Field("provider", d(Choice("gitnexus git"), json!("git"))),
                Field("qmd", d(Bool, json!(false))),
                Field(
                    "qmd_collections",
                    opt(dict(List(Box::new(Text), 1, MAX_QMD_COLLECTIONS), "")),
                ),
            ])),
        ),
        Field(
            "memory",
            object(o(vec![Field(
                "provider",
                d(Choice("hindsight file"), json!("file")),
            )])),
        ),
        Field(
            "documentation",
            object(o(vec![
                Field("enabled", d(Bool, json!(false))),
                Field(
                    "packages",
                    d(
                        List(Box::new(Pattern(r"^[a-z0-9][a-z0-9._-]{0,213}$")), 0, 20),
                        json!([]),
                    ),
                ),
            ])),
        ),
        Field(
            "checks",
            object(s(vec![
                Field("secrets", d(Bool, json!(true))),
                Field("config_syntax", d(Bool, json!(true))),
                Field(
                    "osv_packages",
                    d(
                        List(
                            Box::new(Pattern(
                                r"^(?:[a-z0-9][a-z0-9._-]*|@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*)$",
                            )),
                            0,
                            100,
                        ),
                        json!([]),
                    ),
                ),
            ])),
        ),
        Field(
            "webhook",
            object(s(vec![
                Field("listen", d(Pattern(r"(?s)^.+$"), json!("127.0.0.1:8787"))),
                Field(
                    "path",
                    d(Pattern(r"^/[^?#\s]*$"), json!("/github/webhooks")),
                ),
                Field(
                    "secret_file",
                    d(Pattern(r"(?s)^.+$"), json!("~/.config/revu/webhook-secret")),
                ),
                Field("max_body_bytes", d(n(1073741824), json!(1048576))),
                Field("max_queue", d(n(1000000), json!(100))),
                Field("max_queue_per_pr", d(n(1000000), json!(10))),
                Field(
                    "max_command_age_hours",
                    d(Number(f64::from_bits(1), f64::MAX), json!(24)),
                ),
            ])),
        ),
        Field(
            "github",
            object(s(vec![
                Field("auth", d(Choice("gh app"), json!("gh"))),
                Field("app_id", opt(n(9007199254740991))),
                Field("private_key_path", d(Text, json!("~/.config/revu/app.pem"))),
                Field(
                    "installations",
                    object(dict(
                        n(9007199254740991),
                        r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$",
                    )),
                ),
                Field("approve", opt(Choice("shadow live"))),
            ])),
        ),
        Field(
            "output",
            object(o(vec![
                Field("footer", d(Bool, json!(true))),
                Field("footer_url", d(Text, json!(""))),
                Field("footer_label", d(Text, json!(""))),
            ])),
        ),
        Field(
            "tui",
            object(o(vec![
                Field("theme", d(Text, json!("default"))),
                Field("variant", d(Choice("auto dark light"), json!("auto"))),
                Field("syntax_downloads", d(Bool, json!(true))),
            ])),
        ),
        Field(
            "models",
            object(o(vec![
                Field("correctness", d(Text, json!("openai/gpt-5.5"))),
                Field("correctness_tests", d(Text, json!("openai/gpt-5.6-luna"))),
                Field("guidelines", d(Text, json!("openai/gpt-5.4-mini"))),
                Field("security", d(Text, json!("openai/gpt-5.5"))),
                Field("maintainability", opt(Text)),
                Field("verifier", d(Text, json!("openai/gpt-5.5"))),
                Field("classifier", d(Text, json!("openai/gpt-5.4-mini"))),
                Field("gate", opt(Text)),
                Field("ask", opt(Text)),
                Field("fixer", opt(Text)),
            ])),
        ),
        Field(
            "prices",
            object(dict(
                s(vec![
                    Field("input", amount()),
                    Field("cached_input", opt(amount())),
                    Field("output", amount()),
                    Field("cache_write", opt(amount())),
                ]),
                "",
            )),
        ),
        Field("profiles", object(dict(profile, r"^[A-Za-z0-9_-]+$"))),
        Field("review", object(review())),
        Field(
            "decisions",
            object(s(vec![
                Field(
                    "backend",
                    d(Choice("off laya-http laya-onnx"), json!("off")),
                ),
                Field("url", opt(Text)),
                Field("timeout_ms", d(n(120000), json!(1500))),
                Field(
                    "onnx",
                    object(s(vec![
                        Field(
                            "model_dir",
                            d(
                                Pattern(r"(?s)^.+$"),
                                json!("~/.cache/revu/laya-onnx/typed-decisions"),
                            ),
                        ),
                        Field("load_timeout_ms", d(n(120000), json!(60000))),
                        Field("threads", d(n(256), json!(4))),
                        Field("worker", d(Choice("auto off"), json!("auto"))),
                    ])),
                ),
                Field("gate", decision(0.9, "threshold")),
                Field("second_sample", decision(0.3, "threshold")),
                Field("verify_prefilter", decision(0.03, "drop_below")),
                Field("reply", decision(0.9, "threshold")),
            ])),
        ),
        Field(
            "fix",
            object(o(vec![
                Field("max_files", d(n(100), json!(20))),
                Field("max_diff_bytes", d(n(1048576), json!(65536))),
                Field("timeout_ms", d(n(1800000), json!(900000))),
                Field("verify_timeout_ms", d(n(1800000), json!(600000))),
                Field(
                    "max_cost_usd",
                    d(Number(f64::from_bits(1), 1000.0), json!(2)),
                ),
            ])),
        ),
        Field(
            "poll",
            object(o(vec![Field("max_daily_cost_usd", opt(amount()))])),
        ),
        Field(
            "hindsight",
            object(o(vec![
                Field("url", d(Text, json!("http://localhost:8888"))),
                Field("bank_template", d(Text, json!("review::{repo}"))),
                Field("recall_dev_bank", d(Bool, json!(false))),
                // Bad optional bindings disable developer recall, not review.
                Field("dev_bank_bindings", opt(Any)),
                Field("enabled", d(Bool, json!(true))),
                Field("mutation_timeout_ms", d(n(120000), json!(15000))),
            ])),
        ),
        Field("repos", array(repo_rule())),
        Field("review_explicit_overrides", array(Choice(OVERRIDE))),
        Field(
            "profile_explicit_overrides",
            object(dict(list(Choice(OVERRIDE)), r"^[A-Za-z0-9_-]+$")),
        ),
        Field(
            "legacy_review_keys",
            array(Choice("min_severity max_comments")),
        ),
    ]);
    let mut out = apply(&rule, Some(raw), "")?.unwrap();
    transform_host(&mut out)?;
    Ok(out)
}

fn review() -> Rule {
    let severity = Choice("critical high medium low");
    let efforts = s(REVIEWERS
        .split(' ')
        .map(|key| {
            Field(
                key,
                d(
                    Choice("low medium high"),
                    json!(if key == "guidelines" { "low" } else { "medium" }),
                ),
            )
        })
        .collect());
    o(vec![
        Field("min_severity", d(severity.clone(), json!("medium"))),
        Field("max_comments", d(n(100), json!(10))),
        Field("inline_min_severity", d(severity, json!("medium"))),
        Field(
            "security_mode",
            d(Choice("separate lens"), json!("separate")),
        ),
        Field("nitpicks", d(Bool, json!(true))),
        Field("max_inline", d(n(1000), json!(100))),
        Field(
            "reviewers",
            d(
                List(Box::new(Choice(REVIEWERS)), 1, usize::MAX),
                json!(["correctness", "guidelines"]),
            ),
        ),
        Field("max_tool_reads", d(Int(0, 500), json!(25))),
        Field("caller_evidence", d(Bool, json!(false))),
        Field("evidence_read_budget", d(n(500), json!(10))),
        Field("doc_inline_tokens", d(n(200000), json!(4000))),
        Field("agents_md_rules", d(Bool, json!(true))),
        Field("review_tests", d(Choice("full cheap skip"), json!("cheap"))),
        Field("second_sample", d(Choice("all risk"), json!("all"))),
        Field("gate", d(Choice("off shadow on"), json!("off"))),
        Field("delta_classes", d(Bool, json!(false))),
        Field("ignore", d(list(Text), json!(DEFAULT_IGNORE))),
        Field("profile", d(profile_name(), json!("standard"))),
        Field("escalate_on_risk", d(Bool, json!(true))),
        Field("max_parallel", d(n(15), json!(3))),
        Field("escalate_max_files", d(n(10000), json!(20))),
        Field("escalate_fan_in", d(n(10000), json!(5))),
        Field("escalate_max_diff_lines", d(n(200000), json!(1500))),
        Field("max_planned_runs", d(n(10000), json!(40))),
        Field("max_cost_usd", opt(amount())),
        Field("reviewer_effort", object(efforts)),
        Field("walkthrough", d(Bool, json!(false))),
        Field("task_timeout_ms", opt(reviewer_map(n(1800000)))),
        Field("max_turns", opt(reviewer_map(n(500)))),
        Field("samples", opt(Samples)),
        Field("chunk_max_files", opt(n(100))),
        Field("chunk_max_lines", opt(n(20000))),
    ])
}

pub(super) fn repo_rule() -> Rule {
    let tools = o(vec![
        Field("name", Text),
        Field("runner", Choice("ci host mise docker")),
        Field("cmd", opt(Text)),
        Field("image", opt(Text)),
        Field("source", opt(Choice("artifact annotations"))),
        Field("artifact", opt(Text)),
        Field(
            "format",
            opt(Choice("sarif eslint-json rubocop-json biome-json")),
        ),
        Field("check", opt(Text)),
    ]);
    o(vec![
        Field("path", Text),
        Field("linked", array(Pattern(r"(?s)^.+$"))),
        Field("poll", d(Bool, json!(false))),
        Field("scan", d(Bool, json!(false))),
        Field("scan_interval_minutes", d(n(43200), json!(1440))),
        Field("scan_issues", d(Bool, json!(false))),
        Field("scan_fallback_owner", opt(Text)),
        Field("scan_close_resolved", d(Bool, json!(true))),
        Field("post", d(Bool, json!(false))),
        Field("learnings", d(Choice("user repo"), json!("user"))),
        Field("static", array(tools)),
        Field("teachers", array(Pattern(LOGIN))),
        Field("authors", array(Pattern(LOGIN))),
        Field("profile", opt(profile_name())),
        Field("ignore", array(Text)),
        Field("full_hunks", array(Text)),
        Field("security_paths", array(Text)),
        Field("nitpicks", opt(Bool)),
        Field("fix_agent", d(Bool, json!(false))),
        Field("fix_branch_prefix", d(Text, json!("revu/fix"))),
        Field("fix_verify", d(Text, json!(""))),
    ])
}

pub(super) fn runtime_rule() -> Rule {
    o(vec![
        Field("profile", opt(profile_name())),
        Field("nitpicks", opt(Bool)),
        Field("ignore", opt(list(Text))),
        Field("agents", opt(list(Agent))),
        Field("learnings", opt(Choice("user repo"))),
        Field("scan", opt(Bool)),
        Field("scan_interval_minutes", opt(n(43200))),
        Field("scan_issues", opt(Bool)),
        Field("scan_fallback_owner", opt(Text)),
        Field("scan_close_resolved", opt(Bool)),
    ])
}

pub(super) fn transform_repo(repo: &mut Value, path: &str) -> Result<()> {
    login_field(repo, path)?;
    if let Some(linked) = repo["linked"].as_array() {
        let mut seen = HashSet::new();
        for (i, value) in linked.iter().enumerate() {
            if !seen.insert(value.as_str().unwrap()) {
                return Err(invalid(
                    &format!("{path}.linked[{i}]"),
                    "linked repositories must be unique",
                ));
            }
        }
    }
    if let Some(tools) = repo["static"].as_array() {
        for (i, tool) in tools.iter().enumerate() {
            if tool["source"] != "annotations" && tool.get("format").is_none() {
                return Err(invalid(
                    &format!("{path}.static[{i}].format"),
                    "static tool format is required",
                ));
            }
        }
    }
    if let Some(branch) = repo["fix_branch_prefix"].as_str()
        && (branch.len() > 79
            || !matches_pattern(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$", branch)
            || branch.contains("..")
            || branch.contains("//")
            || branch.ends_with('/')
            || branch
                .split('/')
                .any(|p| p.starts_with('.') || p.ends_with('.') || p.ends_with(".lock")))
    {
        return Err(invalid(
            &child(path, "fix_branch_prefix"),
            "invalid fix branch prefix",
        ));
    }
    if repo["fix_verify"]
        .as_str()
        .is_some_and(|s| s.encode_utf16().count() > 10000)
    {
        return Err(invalid(&child(path, "fix_verify"), "too long"));
    }
    if let Some(paths) = repo["security_paths"].as_array() {
        for (i, p) in paths.iter().enumerate() {
            let p = p.as_str().unwrap();
            if p.encode_utf16().count() > 200 || !crate::profile::safe_security_path(p) {
                return Err(invalid(
                    &format!("{path}.security_paths[{i}]"),
                    "unsafe security path",
                ));
            }
        }
    }
    if let Some(authors) = repo.get_mut("authors").and_then(Value::as_array_mut) {
        for author in authors {
            *author = json!(author.as_str().unwrap().to_lowercase());
        }
    }
    Ok(())
}

pub(super) fn login_field(obj: &mut Value, path: &str) -> Result<()> {
    if let Some(v) = obj["scan_fallback_owner"].as_str() {
        let v = v.trim_matches(js_whitespace);
        if !matches_pattern(LOGIN, v) {
            return Err(invalid(
                &child(path, "scan_fallback_owner"),
                "invalid GitHub login",
            ));
        }
        obj["scan_fallback_owner"] = json!(v);
    }
    Ok(())
}

fn agent(value: &Value, path: &str) -> Result<Value> {
    let mut v = apply(
        &s(vec![
            Field("name", Text),
            Field("instructions", opt(Pattern(r"(?s)^.+$"))),
            Field("file", opt(Text)),
            Field("include", opt(list(Text))),
            Field("exclude", opt(list(Text))),
        ]),
        Some(value),
        path,
    )?
    .unwrap();
    let name = v["name"].as_str().unwrap().trim_matches(js_whitespace);
    if name.len() > 64 || !matches_pattern(r"^[A-Za-z0-9][A-Za-z0-9 _.-]*$", name) {
        return Err(invalid(&child(path, "name"), "invalid agent name"));
    }
    v["name"] = json!(name);
    if v.get("instructions").is_some() == v.get("file").is_some() {
        return Err(invalid(
            path,
            "agent requires exactly one of instructions or file",
        ));
    }
    if v["file"]
        .as_str()
        .is_some_and(|s| !crate::path::is_repo_relative_path(s))
    {
        return Err(invalid(&child(path, "file"), "unsafe agent file"));
    }
    for key in ["include", "exclude"] {
        if let Some(globs) = v[key].as_array() {
            for glob in globs {
                if !balanced_glob(glob.as_str().unwrap()) {
                    return Err(invalid(&child(path, key), "invalid agent glob"));
                }
            }
        }
    }
    Ok(v)
}

fn balanced_glob(value: &str) -> bool {
    if value.is_empty() {
        return false;
    }
    let mut brackets = Vec::new();
    let mut escaped = false;
    for ch in value.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        match ch {
            '[' | '(' | '{' => brackets.push(ch),
            ']' | ')' | '}'
                if brackets.pop()
                    != Some(match ch {
                        ']' => '[',
                        ')' => '(',
                        _ => '{',
                    }) =>
            {
                return false;
            }
            _ => (),
        }
    }
    brackets.is_empty()
}

fn transform_host(out: &mut Value) -> Result<()> {
    for (repo, collections) in out["context"]["qmd_collections"]
        .as_object()
        .into_iter()
        .flatten()
    {
        let path = format!("context.qmd_collections.{repo}");
        if !crate::path::parse_github_origin(&format!("https://github.com/{repo}"))
            .is_ok_and(|canonical| canonical == *repo)
        {
            return Err(invalid(&path, "expected canonical GitHub owner/repo"));
        }
        let mut seen = HashSet::new();
        if !collections.as_array().unwrap().iter().all(|value| {
            let name = value.as_str().unwrap();
            valid_qmd_collection(name) && seen.insert(name)
        }) {
            return Err(invalid(
                &path,
                "expected distinct safe QMD collection names",
            ));
        }
    }
    for (group, key, max) in [
        ("documentation", "packages", 214),
        ("checks", "osv_packages", 214),
    ] {
        let values = out[group][key].as_array_mut().unwrap();
        if values.iter().any(|v| v.as_str().unwrap().len() > max) {
            return Err(invalid(
                &format!("{group}.{key}"),
                "invalid npm package name",
            ));
        }
        let mut seen = HashSet::new();
        values.retain(|v| seen.insert(v.as_str().unwrap().to_owned()));
    }
    let hook = out["webhook"]["path"].as_str().unwrap();
    let canonical = url::Url::parse("http://localhost")
        .unwrap()
        .join(hook)
        .map_err(|_| invalid("webhook.path", "must be a valid URL path"))?;
    if canonical.path() != hook {
        return Err(invalid(
            "webhook.path",
            &format!("must be canonical (did you mean {}?)", canonical.path()),
        ));
    }
    if out["github"]["auth"] == "app" && out["github"].get("app_id").is_none() {
        return Err(invalid("github.app_id", "required when github.auth is app"));
    }
    let prices = out["prices"].as_object_mut().unwrap();
    for (key, price) in prices.iter() {
        if price["cached_input"]
            .as_f64()
            .is_some_and(|v| v > price["input"].as_f64().unwrap())
        {
            return Err(invalid(
                &format!("prices.{key}.cached_input"),
                "must not exceed input",
            ));
        }
    }
    prices
        .entry("deepseek/deepseek-flash")
        .or_insert(json!({"input":0.3,"cached_input":0.006,"output":1.2,"cache_write":0}));
    let decisions = &mut out["decisions"];
    if decisions["backend"] == "laya-http" {
        let v = decisions["url"]
            .as_str()
            .unwrap_or(DEFAULT_DECISION_HTTP_URL);
        if parse_decision_http_url(v).is_none() {
            return Err(invalid(
                "decisions.url",
                "url must be literal HTTP loopback",
            ));
        }
        decisions["url"] = json!(v);
    } else {
        decisions["url"] = json!(DEFAULT_DECISION_HTTP_URL);
    }
    for (i, repo) in out["repos"].as_array_mut().unwrap().iter_mut().enumerate() {
        transform_repo(repo, &format!("repos[{i}]"))?;
    }
    Ok(())
}
