use super::ConfigError;
use super::schema::{Field, Rule::*, apply, d, dict, invalid, matches_pattern, n, object, opt, s};
use serde_json::{Map, Value, json};
use url::Url;

pub const DIRECT_MIGRATION: &str = "OpenCode runner configuration is no longer supported. Remove engine.runner, engine.config_dir, and engine.mcp; use Direct only and configure engine.direct.endpoints plus engine.direct.models (see config.example.toml).";
const ALIAS: &str = r"^[a-z0-9][a-z0-9_-]{0,254}$";
const TEXT: &str = r"(?s)^.+$";
const TIMEOUT: u64 = 1_800_000;

pub(super) fn check_engine_migration(engine: &Value) -> Result<(), ConfigError> {
    if ["runner", "config_dir", "mcp"]
        .iter()
        .any(|k| engine.get(k).is_some())
        || engine.get("default_backend").is_some_and(|v| v != "direct")
        || engine["routes"]
            .as_object()
            .is_some_and(|r| r.values().any(|v| v != "direct"))
    {
        return Err(ConfigError::Invalid(DIRECT_MIGRATION.into()));
    }
    Ok(())
}

pub(super) fn parse_engine(raw: &Value) -> Result<Value, ConfigError> {
    apply(
        &s(vec![
            Field("default_backend", d(Choice("direct"), json!("direct"))),
            Field("routes", object(dict(Choice("direct"), TEXT))),
            Field("task_timeout_ms", d(n(TIMEOUT), json!(300000))),
            Field("max_turns", opt(n(500))),
            Field(
                "direct",
                opt(s(vec![
                    Field("endpoints", object(dict(Any, ALIAS))),
                    Field("models", object(dict(Pattern(ALIAS), TEXT))),
                    Field("fallback", object(dict(Pattern(ALIAS), ALIAS))),
                ])),
            ),
        ]),
        Some(raw),
        "engine",
    )
    .map(Option::unwrap)
}

pub(super) fn validate(engine: &mut Value) -> Result<(), ConfigError> {
    let Some(direct) = engine.get_mut("direct") else {
        return Ok(());
    };
    let mut endpoints = Map::new();
    for (name, raw) in direct["endpoints"].as_object().unwrap() {
        endpoints.insert(
            name.clone(),
            endpoint(raw, &format!("engine.direct.endpoints.{name}"))?,
        );
    }
    for (model, target) in direct["models"].as_object().unwrap() {
        let target = target.as_str().unwrap();
        if !endpoints.contains_key(target) {
            return Err(invalid(
                &format!("engine.direct.models.{model}"),
                &format!("direct model {model} references unknown endpoint {target}"),
            ));
        }
    }
    for (source, target) in direct["fallback"].as_object().unwrap() {
        let target = target.as_str().unwrap();
        if source == target
            || endpoints
                .get(source)
                .is_none_or(|e| e["transport"] != "openai-codex")
            || !endpoints.contains_key(target)
            || direct["fallback"].get(target).is_some()
        {
            return Err(invalid(
                &format!("engine.direct.fallback.{source}"),
                "fallback must reference existing endpoints from openai-codex, with no self-reference, cycles or chains",
            ));
        }
    }
    direct["endpoints"] = Value::Object(endpoints);
    Ok(())
}

fn endpoint(raw: &Value, path: &str) -> Result<Value, ConfigError> {
    let transport = raw["transport"].as_str().unwrap_or("");
    let mut fields = vec![
        Field("transport", Text),
        Field("model_map", opt(dict(Pattern(TEXT), TEXT))),
    ];
    if transport == "openai-codex" {
        fields.extend([
            Field(
                "auth_file",
                d(
                    Pattern(TEXT),
                    json!("~/.config/revu/auth/openai-codex.json"),
                ),
            ),
            Field("max_concurrency", d(n(32), json!(2))),
            Field("request_timeout_ms", d(n(TIMEOUT), json!(300000))),
            Field("reasoning_effort", d(Bool, json!(false))),
        ]);
        return apply(&s(fields), Some(raw), path).map(Option::unwrap);
    }
    fields.extend([
        Field(
            "billing",
            d(Choice("metered subscription"), json!("metered")),
        ),
        Field("base_url", Text),
        Field("api_key_env", opt(Pattern(r"^[A-Z_][A-Z0-9_]*$"))),
        Field("request_timeout_ms", d(n(TIMEOUT), json!(120000))),
    ]);
    match transport {
        "openai-compatible" => fields.extend([
            Field(
                "provider_pin",
                opt(dict(List(Box::new(Pattern(TEXT)), 1, usize::MAX), TEXT)),
            ),
            Field("prompt_cache_key", d(Bool, json!(false))),
            Field("reasoning_effort", d(Bool, json!(false))),
            Field("provider_routing", d(Bool, json!(false))),
        ]),
        "anthropic" => fields.extend([
            Field("max_tokens", n(32000)),
            Field("thinking", d(Bool, json!(false))),
            Field(
                "thinking_budgets",
                object(s([("low", 1024), ("medium", 4096), ("high", 16384)]
                    .into_iter()
                    .map(|(key, budget)| Field(key, d(Int(1024, 32000), json!(budget))))
                    .collect())),
            ),
        ]),
        _ => {
            return Err(invalid(
                &format!("{path}.transport"),
                "invalid direct transport",
            ));
        }
    }
    let result = apply(&s(fields), Some(raw), path)?.unwrap();
    let base = result["base_url"].as_str().unwrap();
    let url = direct_url(base).ok_or_else(|| {
        invalid(
            &format!("{path}.base_url"),
            "direct base_url must be HTTPS or loopback HTTP without userinfo, query, or fragment",
        )
    })?;
    if url.scheme() == "https" && result.get("api_key_env").is_none() {
        return Err(invalid(
            &format!("{path}.api_key_env"),
            "api_key_env is required for HTTPS direct endpoints",
        ));
    }
    if result["thinking"] == true
        && result["thinking_budgets"]
            .as_object()
            .unwrap()
            .values()
            .any(|n| n.as_u64() >= result["max_tokens"].as_u64())
    {
        return Err(invalid(
            &format!("{path}.thinking_budgets"),
            "thinking budgets must be less than max_tokens when thinking is enabled",
        ));
    }
    Ok(result)
}

/// Validate the same endpoint URL at config load and at dispatch.
pub fn direct_url(base: &str) -> Option<Url> {
    let url = Url::parse(base).ok()?;
    let (_, tail) = base.split_once("://")?;
    let authority = tail.split('/').next()?;
    if authority.is_empty()
        || authority.contains('@')
        || !url.username().is_empty()
        || url.password().is_some()
        || base.contains(['?', '#', '\\'])
        || base
            .chars()
            .any(|c| crate::control::js_whitespace(c) || c.is_ascii_control())
    {
        return None;
    }
    if url.scheme() == "https" {
        return Some(url);
    }
    let host = url.host_str()?;
    let authority = base.strip_prefix("http://")?.split('/').next()?;
    let remaining = authority.strip_prefix(host)?;
    if !remaining.is_empty() && !matches_pattern(r"^:[0-9]+$", remaining) {
        return None;
    }
    if host == "localhost"
        || host == "[::1]"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
    {
        Some(url)
    } else {
        None
    }
}
