//! Resolve only host-trusted endpoint mappings; configuration order is significant.

use std::collections::BTreeMap;

use globset::GlobBuilder;
use revu_core::{
    config::{Config, DIRECT_MIGRATION},
    types::Billing,
};
use serde_json::Value;
use url::Url;

use super::http::{ApiTransport, endpoint_url};

#[derive(Clone, Debug)]
pub struct Route {
    alias: String,
    model: String,
    endpoint: Value,
    url: Url,
    base_url: String,
    transport: ApiTransport,
    provider_pin: Option<Vec<String>>,
}

impl Route {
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
    pub fn base_url(&self) -> &str {
        &self.base_url
    }
    pub fn transport(&self) -> ApiTransport {
        self.transport
    }
    pub fn provider_pin(&self) -> Option<&[String]> {
        self.provider_pin.as_deref()
    }
    pub fn billing(&self) -> Billing {
        if self.endpoint["billing"] == "subscription" {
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
}

pub struct TrustedRoutes {
    direct: Value,
    required: Vec<String>,
}

impl TrustedRoutes {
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

    fn resolve(&self, model: &str) -> Result<Route, RouteError> {
        if model.is_empty() {
            return Err(RouteError::Unmatched);
        }
        let (_, alias) = self
            .models()
            .find(|(pattern, _)| matches(pattern, model))
            .ok_or(RouteError::Unmatched)?;
        let endpoint = self.direct["endpoints"]
            .get(alias)
            .ok_or(RouteError::InvalidMappings)?;
        // Admission seam: native subscription routes must be admitted here before
        // returning a dispatchable route. This milestone does not admit them.
        let transport = match endpoint["transport"].as_str() {
            Some("openai-compatible") => ApiTransport::OpenAiCompatible,
            Some("anthropic") => ApiTransport::Anthropic,
            _ => return Err(RouteError::UnsupportedTransport),
        };
        let base_url = endpoint["base_url"]
            .as_str()
            .ok_or(RouteError::InvalidMappings)?;
        let url = endpoint_url(base_url).map_err(|_| RouteError::InvalidMappings)?;
        let provider_pin = (transport == ApiTransport::OpenAiCompatible)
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
        let default = if transport == ApiTransport::Anthropic {
            model.split_once('/').map_or(model, |(_, id)| id)
        } else {
            model
        };
        let upstream = endpoint["model_map"][model].as_str().unwrap_or(default);
        Ok(Route {
            alias: alias.to_owned(),
            model: upstream.to_owned(),
            endpoint: endpoint.clone(),
            url,
            base_url: base_url.to_owned(),
            transport,
            provider_pin,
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
            let url = endpoint_url(endpoint["base_url"].as_str().unwrap_or_default())
                .map_err(|_| RouteError::InvalidMappings)?;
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
