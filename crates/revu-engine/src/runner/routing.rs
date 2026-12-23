//! Resolve only host-trusted endpoint mappings; configuration order is significant.

use std::collections::BTreeMap;

use globset::GlobBuilder;
use revu_core::{
    config::{Config, DIRECT_MIGRATION, direct_url},
    types::Billing,
};
use serde_json::Value;
use url::Url;

use super::{
    codex_capabilities::{CodexModel, InvalidCodexModel, resolve_model},
    http::{ApiTransport, CODEX_RESPONSES_URL},
};

#[derive(Clone, Debug)]
pub struct Route {
    alias: String,
    model: String,
    endpoint: Value,
    url: Url,
    transport: Option<ApiTransport>,
    codex: Option<CodexModel>,
    provider_pin: Option<Vec<String>>,
    fallback_from: Option<String>,
}

impl Route {
    #[cfg(unix)]
    pub(super) fn hosted_chat(url: Url, model: &str) -> Self {
        Self {
            alias: "hosted-metered".into(),
            model: model.into(),
            endpoint: serde_json::json!({"transport": "openai-compatible", "billing": "api"}),
            url,
            transport: Some(ApiTransport::OpenAiCompatible),
            codex: None,
            provider_pin: None,
            fallback_from: None,
        }
    }

    pub fn alias(&self) -> &str {
        &self.alias
    }
    pub fn model(&self) -> &str {
        &self.model
    }
    pub fn endpoint(&self) -> &Value {
        &self.endpoint
    }
    pub fn url(&self) -> &Url {
        &self.url
    }
    pub fn transport(&self) -> Option<ApiTransport> {
        self.transport
    }
    pub fn codex(&self) -> Option<&CodexModel> {
        self.codex.as_ref()
    }
    pub fn fallback_from(&self) -> Option<&str> {
        self.fallback_from.as_deref()
    }
    pub fn provider_pin(&self) -> Option<&[String]> {
        self.provider_pin.as_deref()
    }
    pub fn billing(&self) -> Billing {
        if self.codex.is_some() || self.endpoint["billing"] == "subscription" {
            Billing::Subscription
        } else {
            Billing::Api
        }
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum RouteError {
    #[error("no direct models configured; {DIRECT_MIGRATION}")]
    NoModels,
    #[error("configured model has no direct endpoint mapping; {DIRECT_MIGRATION}")]
    Unmatched,
    #[error("direct model endpoint mappings are invalid")]
    InvalidMappings,
    #[error("endpoint API key is required")]
    MissingDesignation,
    #[error("missing direct API key environment variables: {0}")]
    MissingCredentials(String),
    #[error("review route not frozen")]
    NotFrozen,
    #[error("direct endpoint transport is not available")]
    UnsupportedTransport,
    #[error(transparent)]
    InvalidCodexModel(#[from] InvalidCodexModel),
    #[error("Codex subscription admission deferred: {0}")]
    Deferred(super::codex_admission::Cooldown),
    #[error("Codex subscription admission unavailable")]
    CodexAdmission,
}

pub struct TrustedRoutes {
    direct: Value,
    required: Vec<String>,
}

impl TrustedRoutes {
    #[cfg(unix)]
    pub(super) fn empty() -> Self {
        Self {
            direct: Value::Null,
            required: Vec::new(),
        }
    }

    pub fn from_config(config: &Config) -> Self {
        let mut required = config["models"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(role, _)| *role != "fixer")
            .filter_map(|(_, model)| model.as_str().map(str::to_owned))
            .collect::<Vec<_>>();
        if config["repos"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|repo| repo["fix_agent"] == true)
            && let Some(model) = config["models"]["fixer"]
                .as_str()
                .or_else(|| config["models"]["correctness"].as_str())
        {
            required.push(model.to_owned());
        }
        Self {
            direct: config["engine"]["direct"].clone(),
            required,
        }
    }

    fn models(&self) -> impl Iterator<Item = (&str, &str)> {
        self.direct["models"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(pattern, alias)| Some((pattern.as_str(), alias.as_str()?)))
    }

    pub fn targets_codex(&self, model: &str) -> bool {
        self.models()
            .find(|(pattern, _)| matches(pattern, model))
            .is_some_and(|(_, alias)| {
                self.direct["endpoints"][alias]["transport"] == "openai-codex"
            })
    }

    fn resolve(&self, model: &str) -> Result<Route, RouteError> {
        if model.is_empty() {
            return Err(RouteError::Unmatched);
        }
        let (_, alias) = self
            .models()
            .find(|(pattern, _)| matches(pattern, model))
            .ok_or(RouteError::Unmatched)?;
        self.resolve_at(model, alias)
    }

    pub fn explicit_codex(&self, model: &str, alias: &str) -> Result<Route, RouteError> {
        let route = self.resolve_at(model, alias)?;
        if route.codex().is_none() {
            return Err(RouteError::UnsupportedTransport);
        }
        Ok(route)
    }

    fn resolve_at(&self, model: &str, alias: &str) -> Result<Route, RouteError> {
        let endpoint = self.direct["endpoints"]
            .get(alias)
            .ok_or(RouteError::InvalidMappings)?;
        let transport = match endpoint["transport"].as_str() {
            Some("openai-compatible") => Some(ApiTransport::OpenAiCompatible),
            Some("anthropic") => Some(ApiTransport::Anthropic),
            Some("openai-codex") => None,
            _ => return Err(RouteError::UnsupportedTransport),
        };
        let codex = transport
            .is_none()
            .then(|| resolve_model(endpoint, model))
            .transpose()?;
        let base_url = if codex.is_some() {
            CODEX_RESPONSES_URL
        } else {
            endpoint["base_url"]
                .as_str()
                .ok_or(RouteError::InvalidMappings)?
        };
        let url = direct_url(base_url).ok_or(RouteError::InvalidMappings)?;
        let provider_pin = (transport == Some(ApiTransport::OpenAiCompatible))
            .then(|| {
                endpoint["provider_pin"]
                    .as_object()?
                    .iter()
                    .find(|(pattern, _)| matches(pattern, model))?
                    .1
                    .as_array()?
                    .iter()
                    .map(|pin| pin.as_str().map(str::to_owned))
                    .collect::<Option<Vec<_>>>()
            })
            .flatten();
        let default = if transport == Some(ApiTransport::Anthropic) {
            model.split_once('/').map_or(model, |(_, id)| id)
        } else {
            model
        };
        let upstream = codex
            .as_ref()
            .map(CodexModel::id)
            .unwrap_or_else(|| endpoint["model_map"][model].as_str().unwrap_or(default));
        Ok(Route {
            alias: alias.to_owned(),
            model: upstream.to_owned(),
            endpoint: endpoint.clone(),
            url,
            transport,
            codex,
            provider_pin,
            fallback_from: None,
        })
    }

    pub fn check(&self, env: &dyn Fn(&str) -> Option<String>) -> Result<(), RouteError> {
        if self.models().next().is_none() {
            return Err(RouteError::NoModels);
        }
        if self
            .models()
            .any(|(_, alias)| self.direct["endpoints"].get(alias).is_none())
        {
            return Err(RouteError::InvalidMappings);
        }
        for model in &self.required {
            self.resolve(model)?;
        }
        let mut missing = Vec::new();
        for endpoint in self.direct["endpoints"]
            .as_object()
            .into_iter()
            .flat_map(|endpoints| endpoints.values())
        {
            if endpoint["transport"] == "openai-codex" {
                continue;
            }
            let url = direct_url(endpoint["base_url"].as_str().unwrap_or_default())
                .ok_or(RouteError::InvalidMappings)?;
            if url.scheme() != "https" {
                continue;
            }
            let name = endpoint["api_key_env"]
                .as_str()
                .filter(|name| !name.is_empty())
                .ok_or(RouteError::MissingDesignation)?;
            if env(name).is_none_or(|key| key.is_empty()) && !missing.contains(&name) {
                missing.push(name);
            }
        }
        if missing.is_empty() {
            Ok(())
        } else {
            Err(RouteError::MissingCredentials(missing.join(", ")))
        }
    }

    /// Resolve all routes against persisted admission state before exposing any target.
    pub fn freeze_with_cooldown(
        &self,
        models: &[&str],
        mut cooldown: impl FnMut(&Route) -> Result<Option<super::codex_admission::Cooldown>, RouteError>,
    ) -> Result<BTreeMap<String, Route>, RouteError> {
        let mut frozen = self.freeze(models)?;
        let mut cached = BTreeMap::new();
        let mut probe = |route: &Route| {
            if let Some(limit) = cached.get(route.alias()) {
                return Ok(*limit);
            }
            let limit = cooldown(route)?;
            cached.insert(route.alias().to_owned(), limit);
            Ok::<_, RouteError>(limit)
        };
        for (model, route) in &mut frozen {
            if route.codex().is_none() {
                continue;
            }
            let Some(limit) = probe(route)? else {
                continue;
            };
            let source = route.alias();
            let fallback = &self.direct["fallback"];
            let target = fallback[source].as_str();
            if limit.classification != super::codex_admission::Classification::Known
                || target.is_none()
            {
                return Err(RouteError::Deferred(limit));
            }
            let target = target.ok_or(RouteError::InvalidMappings)?;
            if source == target || fallback.get(target).is_some() {
                return Err(RouteError::InvalidMappings);
            }
            let mut selected = self.resolve_at(model, target)?;
            if selected.codex().is_some()
                && let Some(limit) = probe(&selected)?
            {
                return Err(RouteError::Deferred(limit));
            }
            selected.fallback_from = Some(source.to_owned());
            *route = selected;
        }
        Ok(frozen)
    }

    pub(super) fn freeze(&self, models: &[&str]) -> Result<BTreeMap<String, Route>, RouteError> {
        models
            .iter()
            .map(|model| Ok(((*model).to_owned(), self.resolve(model)?)))
            .collect()
    }
}

fn matches(pattern: &str, value: &str) -> bool {
    let positive = pattern.trim_start_matches('!');
    let negate = (pattern.len() - positive.len()) % 2 == 1;
    GlobBuilder::new(positive)
        .literal_separator(true)
        .build()
        .is_ok_and(|glob| {
            let dot = value.split('/').any(|part| part.starts_with('.'))
                && !positive.split('/').any(|part| part.starts_with('.'));
            (!dot && glob.compile_matcher().is_match(value)) != negate
        })
}
