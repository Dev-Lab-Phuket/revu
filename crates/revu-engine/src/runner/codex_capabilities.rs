//! Exact offline model projection. Catalog membership does not establish entitlement.

use serde_json::{Value, json};

pub const CODEX_COMPATIBILITY_REVISION: &str = "revu-codex-responses:1";

const CATALOG: &[&str] = &[
    "gpt-5.1",
    "gpt-5.1-codex-max",
    "gpt-5.1-codex-mini",
    "gpt-5.2",
    "gpt-5.2-codex",
    "gpt-5.3-codex",
    "gpt-5.3-codex-spark",
    "gpt-5.4",
    "gpt-5.4-mini",
    "gpt-5.5",
];
const OVERLAY: &[&str] = &[
    "gpt-6.1-sol",
    "gpt-6-astra",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodexModel {
    id: String,
    overlay: bool,
}

impl CodexModel {
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The boolean records whether a requested variant was ignored.
    pub fn effort(&self, enabled: bool, variant: Option<&str>) -> (Option<&'static str>, bool) {
        let effort = match (enabled, variant) {
            (true, Some("low")) if self.id == "gpt-5.1-codex-mini" => Some("medium"),
            (true, Some("low")) => Some("low"),
            (true, Some("medium")) => Some("medium"),
            (true, Some("high")) => Some("high"),
            _ => None,
        };
        (effort, effort.is_none() && variant.is_some())
    }

    pub fn signature_capabilities(&self, reasoning_enabled: bool) -> Value {
        let mut value = json!({});
        if self.overlay {
            value["model_policy"] = json!({
                "version":1, "provenance":"authenticated-catalog-http200-compatibility-v1",
                "input":"text-only", "limits":"unknown-inert-sdk-zero-sentinels-full-stream-only"
            });
        }
        // Keep the reference field and insertion order: replace only its implementation revision.
        value["sdk"] = json!(CODEX_COMPATIBILITY_REVISION);
        value["policy"] = json!({
            "instructions":{"version":1,"source":"registry-exact","backendAcceptance":"unverified"},
            "schemas":{"version":1,"adaptation":"unchanged-json-schema"},
            "reasoning":{"version":1,"variants":["low","medium","high"]},
            "tools":{"version":1,"functions":"offered-only","finalizer":"stable-tools-execution-disabled"},
            "cache":{"version":1,"affinity":"sessionId"},
            "usage":{"version":2,"inputPartition":"native-disjoint-cache-read-write",
                "cacheWriteSource":"input_tokens_details.cache_write_tokens",
                "incompleteInput":"unallocated-residual-zero-lower-bound","outputIncludesReasoning":true}
        });
        value["reasoning_effort"] = json!(reasoning_enabled);
        value["supported_efforts"] = json!(["low", "medium", "high"]);
        value["effort_map"] =
            json!({"low":self.effort(true, Some("low")).0,"medium":"medium","high":"high"});
        value
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error(
    "Codex model is not in the pinned catalog or explicitly mapped evidence overlay; configure an own exact model_map backend ID (catalog membership does not establish entitlement)"
)]
pub struct InvalidCodexModel;

pub fn resolve_model(endpoint: &Value, model: &str) -> Result<CodexModel, InvalidCodexModel> {
    let mapped = endpoint["model_map"].get(model);
    let id = match mapped {
        Some(id) => id.as_str().ok_or(InvalidCodexModel)?,
        None => model.split_once('/').map_or(model, |(_, id)| id),
    };
    let overlay = OVERLAY.contains(&id);
    let concrete = model.split_once('/').is_some_and(|(prefix, suffix)| {
        !prefix.is_empty() && !suffix.is_empty() && !suffix.contains('/')
    }) && !model
        .chars()
        .any(|c| c.is_whitespace() || "*?{}[]\\".contains(c));
    if !(CATALOG.contains(&id) || overlay && mapped.is_some() && concrete) {
        return Err(InvalidCodexModel);
    }
    Ok(CodexModel {
        id: id.into(),
        overlay,
    })
}
