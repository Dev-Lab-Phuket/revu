//! Parse model stage overrides and resolve model fallbacks without touching routing.
use crate::config::Config;
use crate::control::{has_ascii_control, js_whitespace};
use crate::types::{CorrectnessModel, ModelStage, ModelStats};
use thiserror::Error;

const MAX_MODEL_LENGTH: usize = 120;

#[derive(Clone, Debug, PartialEq, Eq, Error)]
pub enum ModelOverrideError {
    #[error("invalid model override: {0}")]
    Syntax(String),
    #[error("unknown model stage: {0}")]
    UnknownStage(String),
    #[error("duplicate model stage: {0}")]
    DuplicateStage(String),
    #[error("invalid model: {0}")]
    Route(String),
}

pub fn validate_model_route(model: &str) -> Result<(), ModelOverrideError> {
    if model.encode_utf16().count() > MAX_MODEL_LENGTH
        || has_ascii_control(model)
        || !model.contains('/')
        || model
            .split('/')
            .any(|part| part.is_empty() || part.starts_with('-'))
    {
        return Err(ModelOverrideError::Route(model.into()));
    }
    Ok(())
}

pub fn validate_model_overrides(overrides: &ModelStats) -> Result<(), ModelOverrideError> {
    if overrides.contains_key(&ModelStage::Fixer) {
        return Err(ModelOverrideError::UnknownStage("fixer".into()));
    }
    overrides
        .values()
        .try_for_each(|model| validate_model_route(model))
}

pub fn parse_model_overrides(value: &str) -> Result<ModelStats, ModelOverrideError> {
    let mut out = ModelStats::new();
    for raw in value.split(',') {
        let item = raw.trim_matches(js_whitespace);
        if item.is_empty() {
            continue;
        }
        let (stage, model) = item
            .split_once('=')
            .filter(|(s, _)| !s.is_empty())
            .ok_or_else(|| ModelOverrideError::Syntax(item.into()))?;
        let stage = stage.trim_matches(js_whitespace);
        // The reference checks for duplicates on an ordinary JavaScript object first.
        if matches!(
            stage,
            "__proto__"
                | "constructor"
                | "__defineGetter__"
                | "__defineSetter__"
                | "hasOwnProperty"
                | "__lookupGetter__"
                | "__lookupSetter__"
                | "isPrototypeOf"
                | "propertyIsEnumerable"
                | "toString"
                | "valueOf"
                | "toLocaleString"
        ) {
            return Err(ModelOverrideError::DuplicateStage(stage.into()));
        }
        let key = parse_stage(stage)?;
        if out.contains_key(&key) {
            return Err(ModelOverrideError::DuplicateStage(stage.into()));
        }
        let model = model.trim_matches(js_whitespace);
        validate_model_route(model)?;
        out.insert(key, model.into());
    }
    Ok(out)
}

fn parse_stage(name: &str) -> Result<ModelStage, ModelOverrideError> {
    if name == "fixer" {
        return Err(ModelOverrideError::UnknownStage(name.into()));
    }
    serde_json::from_value(serde_json::Value::String(name.into()))
        .map_err(|_| ModelOverrideError::UnknownStage(name.into()))
}

pub fn resolve_effective_models(
    config: &Config,
    overrides: &ModelStats,
) -> Result<ModelStats, ModelOverrideError> {
    let configured =
        serde_json::from_value(config["models"].clone()).expect("validated model configuration");
    resolve_models(&configured, overrides)
}

pub fn resolve_models(
    configured: &ModelStats,
    overrides: &ModelStats,
) -> Result<ModelStats, ModelOverrideError> {
    validate_model_overrides(overrides)?;
    let mut models = configured.clone();
    models.extend(
        overrides
            .iter()
            .map(|(stage, model)| (*stage, model.clone())),
    );
    if let Some(ask) = overrides
        .get(&ModelStage::Ask)
        .or_else(|| configured.get(&ModelStage::Ask))
        .or_else(|| configured.get(&ModelStage::Verifier))
    {
        models.insert(ModelStage::Ask, ask.clone());
    }
    Ok(models)
}

pub fn model_for_reviewer<'a>(
    reviewer: ModelStage,
    models: &'a ModelStats,
    correctness_model: Option<CorrectnessModel>,
    overrides: &'a ModelStats,
) -> Option<&'a str> {
    let model = match reviewer {
        ModelStage::Correctness
            if correctness_model == Some(CorrectnessModel::CorrectnessTests) =>
        {
            overrides
                .get(&ModelStage::Correctness)
                .or_else(|| models.get(&ModelStage::CorrectnessTests))
        }
        ModelStage::Maintainability => models
            .get(&reviewer)
            .or_else(|| models.get(&ModelStage::Guidelines)),
        _ => models.get(&reviewer),
    };
    model.map(String::as_str)
}
