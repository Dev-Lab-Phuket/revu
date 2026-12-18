//! Compile-time bundled agent assets and their stable digest.

use serde::Deserialize;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum AgentName {
    Reviewer,
    Verifier,
    Gate,
    FixVerifier,
    Fixer,
    Classifier,
    Ask,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentOutput {
    Findings,
    Verdicts,
    Gate,
    Fix,
    Text,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AgentDefinition {
    pub name: AgentName,
    pub tools: Vec<String>,
    pub git_allow: Vec<String>,
    pub writes: bool,
    pub output: AgentOutput,
    pub finalizer: String,
}

#[derive(Clone)]
pub struct Agent {
    pub definition: AgentDefinition,
    pub prompt: &'static str,
    pub raw_prompt: &'static str,
    pub raw_definition: &'static str,
}

pub struct Registry(Vec<(&'static str, Agent)>);

macro_rules! assets {
    ($($name:literal),+) => {
        [$(($name,
            include_str!(concat!("../../../../agents/", $name, "/prompt.md")),
            include_str!(concat!("../../../../agents/", $name, "/agent.json")))),+]
    };
}

impl Registry {
    pub fn bundled() -> Self {
        Self::parse(assets!(
            "reviewer",
            "verifier",
            "gate",
            "fix-verifier",
            "fixer",
            "classifier",
            "ask"
        ))
        .expect("compiled agent definitions are valid")
    }

    // Only the bundled constructor is exposed in production.
    fn parse(
        assets: impl IntoIterator<Item = (&'static str, &'static str, &'static str)>,
    ) -> Result<Self, serde_json::Error> {
        assets
            .into_iter()
            .map(|(name, raw_prompt, raw_definition)| {
                Ok((
                    name,
                    Agent {
                        definition: parse_definition(raw_definition)?,
                        prompt: strip_frontmatter(raw_prompt),
                        raw_prompt,
                        raw_definition,
                    },
                ))
            })
            .collect::<Result<_, _>>()
            .map(Self)
    }

    pub fn get(&self, name: &str) -> Option<&Agent> {
        self.iter()
            .find_map(|(key, value)| (key == name).then_some(value))
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'static str, &Agent)> {
        self.0.iter().map(|(name, agent)| (*name, agent))
    }

    pub fn digest(&self, agent: Option<AgentName>) -> String {
        framed_digest(
            "agent-registry",
            self.iter()
                .filter(|(name, _)| *name != "ask" || agent == Some(AgentName::Ask))
                .flat_map(|(_, asset)| {
                    [asset.raw_prompt.as_bytes(), asset.raw_definition.as_bytes()]
                }),
        )
    }
}

pub fn parse_definition(raw: &str) -> Result<AgentDefinition, serde_json::Error> {
    // JSON.parse uses the last value for duplicate keys before Zod validation.
    serde_json::from_value(serde_json::from_str(raw)?)
}

pub fn strip_frontmatter(prompt: &str) -> &str {
    let Some(front) = prompt
        .strip_prefix("---\r\n")
        .or_else(|| prompt.strip_prefix("---\n"))
    else {
        return prompt;
    };
    let Some((_, rest)) = front.split_once("\n---") else {
        return prompt;
    };
    let rest = rest.strip_prefix('\r').unwrap_or(rest);
    rest.strip_prefix('\n').unwrap_or(rest)
}

/// Hash ordered byte components using the shared Revu v2 framing.
pub fn framed_digest<'a>(domain: &'a str, bytes: impl IntoIterator<Item = &'a [u8]>) -> String {
    let mut hash = Sha256::new();
    hash.update(b"revu-digest-v2");
    for component in std::iter::once(domain.as_bytes()).chain(bytes) {
        hash.update((component.len() as u64).to_be_bytes());
        hash.update(component);
    }
    revu_core::digest::lower_hex(&hash.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn direct_identity_ask_asset_isolation() {
        let registry = Registry::bundled();
        let changed = Registry::parse(registry.iter().map(|(name, agent)| {
            (
                name,
                if name == "ask" {
                    "changed Ask prompt"
                } else {
                    agent.raw_prompt
                },
                agent.raw_definition,
            )
        }))
        .unwrap();
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../../parity/direct/identity.json")).unwrap();
        assert_eq!(changed.digest(Some(AgentName::Ask)), fixture["changedAsk"]);
        assert_eq!(registry.digest(None), changed.digest(None));
        assert_ne!(
            registry.digest(Some(AgentName::Ask)),
            changed.digest(Some(AgentName::Ask))
        );
    }
}
