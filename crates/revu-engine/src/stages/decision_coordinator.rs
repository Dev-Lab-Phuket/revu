//! Decision evidence is optional; only calibrated active observations can steer a workflow.

use std::{path::Path, sync::Arc, time::SystemTime};

use chrono::{DateTime, SecondsFormat, Utc};
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::runner::decision::{
    DecisionCancellation, DecisionClient, DecisionQuestion, DecisionWarning,
};
use crate::runner::decision_factory::DecisionClients;
use crate::runner::decision_types::{DecisionAnswer, DecisionMode, DecisionQuestionId};
use crate::runner::laya_protocol::valid_answer;
use crate::state::db::{
    StateDb,
    decisions::{DecisionError, DecisionInput},
};

use super::decision_state::{
    DecisionCalibration, build_decision_state, calibrate_answer, calibration_for,
    read_decision_calibration,
};

pub const INSTRUCTIONS_VERSION: &str = "2";

pub fn decision_question(id: DecisionQuestionId) -> DecisionQuestion {
    use DecisionQuestionId::*;
    let (instructions, choices): (&str, &[(&str, &str)]) = match id {
        Gate => (
            "Choose full unless the change is clearly safe for light or skip.",
            &[
                ("full", "Review all changes."),
                ("light", "Review reduced scope."),
                ("skip", "Skip review."),
            ],
        ),
        SecondSample => (
            "Will a second review sample find a distinct real issue?",
            &[],
        ),
        VerifyPrefilter => ("Is this review finding real?", &[]),
        Reply => (
            "Classify this review-thread reply by outcome.",
            &[
                ("accepted", "The author accepts the finding."),
                ("fixed", "The finding was fixed."),
                ("instruction", "The reply gives future guidance."),
                ("open", "No outcome is stated."),
                ("question", "The reply asks for clarification."),
                ("rejected", "The author rejects the finding."),
            ],
        ),
    };
    if choices.is_empty() {
        DecisionQuestion::Noul {
            instructions: instructions.into(),
        }
    } else {
        DecisionQuestion::Choice {
            instructions: instructions.into(),
            criteria: choices
                .iter()
                .map(|(key, value)| ((*key).into(), (*value).into()))
                .collect(),
        }
    }
}

pub trait DecisionRecorder {
    fn insert_decision(&self, input: &DecisionInput) -> Result<String, DecisionError>;
    fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError>;
    fn label_decision(&self, id: &str, label: &str, source: &str) -> Result<bool, DecisionError>;
}

impl DecisionRecorder for StateDb {
    fn insert_decision(&self, input: &DecisionInput) -> Result<String, DecisionError> {
        StateDb::insert_decision(self, input)
    }

    fn mark_decision_used(&self, id: &str) -> Result<bool, DecisionError> {
        StateDb::mark_decision_used(self, id)
    }

    fn label_decision(&self, id: &str, label: &str, source: &str) -> Result<bool, DecisionError> {
        StateDb::label_decision(self, id, Some(label), Some(source))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveMode {
    Off,
    Shadow,
    Active,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CoordinatedDecision {
    pub answer: Option<DecisionAnswer>,
    pub mode: EffectiveMode,
    pub row_id: Option<String>,
}

impl Default for CoordinatedDecision {
    fn default() -> Self {
        Self {
            answer: None,
            mode: EffectiveMode::Off,
            row_id: None,
        }
    }
}

/// Backend and calibration shared by the decision branches of one workflow.
pub struct WorkflowDecisions {
    client: Option<Arc<dyn DecisionClient>>,
    calibration: Vec<DecisionCalibration>,
    warn: DecisionWarning,
}

impl WorkflowDecisions {
    pub fn new(
        clients: &DecisionClients,
        config: &Value,
        config_dir: &Path,
        home: Option<&Path>,
        cwd: &Path,
        warn: DecisionWarning,
    ) -> Self {
        let client = clients.create(config, home, cwd, warn.clone());
        let calibration = if client.is_some() {
            read_decision_calibration(config_dir)
        } else {
            Vec::new()
        };
        Self {
            client,
            calibration,
            warn,
        }
    }

    pub fn coordinator<'a>(
        &'a self,
        config: &'a Value,
        recorder: Option<&'a dyn DecisionRecorder>,
        repo: &'a str,
        run_id: Option<&'a str>,
    ) -> DecisionCoordinator<'a> {
        DecisionCoordinator {
            config,
            client: self.client.as_deref(),
            calibration: &self.calibration,
            recorder,
            repo,
            run_id,
            warn: &self.warn,
        }
    }
}

pub struct DecisionCoordinator<'a> {
    /// Resolved `config["decisions"]`, not the repository config.
    pub config: &'a Value,
    pub client: Option<&'a dyn DecisionClient>,
    pub calibration: &'a [DecisionCalibration],
    pub recorder: Option<&'a dyn DecisionRecorder>,
    pub repo: &'a str,
    pub run_id: Option<&'a str>,
    pub warn: &'a DecisionWarning,
}

impl DecisionCoordinator<'_> {
    pub fn model(&self) -> &str {
        self.client.map_or("unavailable", DecisionClient::model)
    }

    fn configured_mode(&self, question: DecisionQuestionId) -> EffectiveMode {
        if !matches!(
            self.config["backend"].as_str(),
            Some("laya-http" | "laya-onnx")
        ) || self.client.is_none()
        {
            return EffectiveMode::Off;
        }
        match self.config[question.as_str()]["mode"].as_str() {
            Some("active") => EffectiveMode::Active,
            Some("shadow") => EffectiveMode::Shadow,
            _ => EffectiveMode::Off,
        }
    }

    pub fn effective_mode(&self, question: DecisionQuestionId) -> EffectiveMode {
        match self.configured_mode(question) {
            EffectiveMode::Active
                if self
                    .calibration_for(question, self.model(), &decision_question(question))
                    .is_none() =>
            {
                EffectiveMode::Shadow
            }
            mode => mode,
        }
    }

    pub fn threshold(&self, question: DecisionQuestionId) -> f64 {
        let (key, fallback) = match question {
            DecisionQuestionId::Gate | DecisionQuestionId::Reply => ("threshold", 0.9),
            DecisionQuestionId::SecondSample => ("threshold", 0.3),
            DecisionQuestionId::VerifyPrefilter => ("drop_below", 0.03),
        };
        self.config[question.as_str()][key]
            .as_f64()
            .unwrap_or(fallback)
    }

    pub async fn ask(
        &self,
        question: DecisionQuestionId,
        subject_key: &str,
        source: &Map<String, Value>,
        cancellation: &DecisionCancellation,
    ) -> CoordinatedDecision {
        let configured_mode = self.configured_mode(question);
        let Some(client) = self
            .client
            .filter(|_| configured_mode != EffectiveMode::Off)
        else {
            return CoordinatedDecision::default();
        };
        let definition = decision_question(question);
        let criteria: Map<String, Value> = definition
            .criteria()
            .into_iter()
            .flatten()
            .map(|(key, value)| (key.clone(), Value::String(value.clone())))
            .collect();
        let Some(state) = build_decision_state(
            source,
            definition.instructions(),
            INSTRUCTIONS_VERSION,
            &criteria,
        ) else {
            return CoordinatedDecision::default();
        };
        let id = question.as_str();
        let initial_model = client.model().to_owned();
        let questions = [(id.to_owned(), definition.clone())].into();
        let result = client.decide(&state.state, &questions, cancellation).await;
        let model = result
            .as_ref()
            .and_then(|r| r.model.as_deref())
            .unwrap_or(&initial_model);
        let calibration = self.calibration_for(question, model, &definition);
        let active = configured_mode == EffectiveMode::Active && calibration.is_some();
        let raw = result
            .as_ref()
            .filter(|r| r.answers.len() == 1)
            .and_then(|r| r.answers.get(id))
            .filter(|answer| valid_answer(&definition, answer));
        let calibrated = raw.and_then(|answer| calibrate_answer(answer, calibration));
        let truncated = result.as_ref().and_then(|r| r.truncated);
        let row_id = self.recorder.and_then(|recorder| {
            let input = DecisionInput {
                run_id: self.run_id.map(str::to_owned),
                repo: self.repo.into(),
                question,
                subject_key: subject_key.into(),
                state_digest: state.digest,
                state_json: Value::Object(state.state).to_string(),
                probs_json: raw
                    .map(|raw| json!({"raw": raw, "calibrated": calibrated}).to_string()),
                model: model.into(),
                mode: if active {
                    DecisionMode::Active
                } else {
                    DecisionMode::Shadow
                },
                used: false,
                truncated,
                latency_ms: result.as_ref().map(|r| r.latency_ms),
                input_tokens: result.as_ref().and_then(|r| r.input_tokens),
                created_at: DateTime::<Utc>::from(SystemTime::now())
                    .to_rfc3339_opts(SecondsFormat::Millis, true),
            };
            match recorder.insert_decision(&input) {
                Ok(id) => Some(id),
                Err(_) => {
                    (self.warn)("decision record failed");
                    None
                }
            }
        });
        CoordinatedDecision {
            answer: if active && truncated != Some(true) && !cancellation.is_cancelled() {
                calibrated
            } else {
                None
            },
            mode: if active {
                EffectiveMode::Active
            } else {
                EffectiveMode::Shadow
            },
            row_id,
        }
    }

    pub fn mark_used(&self, row_id: Option<&str>) {
        if let (Some(id), Some(recorder)) = (row_id, self.recorder)
            && recorder.mark_decision_used(id).is_err()
        {
            (self.warn)("decision record update failed");
        }
    }

    pub fn label(&self, row_id: Option<&str>, label: &str, source: &str) {
        if let (Some(id), Some(recorder)) = (row_id, self.recorder)
            && recorder.label_decision(id, label, source).is_err()
        {
            (self.warn)("decision record update failed");
        }
    }

    fn calibration_for(
        &self,
        question: DecisionQuestionId,
        model: &str,
        definition: &DecisionQuestion,
    ) -> Option<&DecisionCalibration> {
        question_calibration(self.calibration, model, question, definition)
    }
}

fn question_calibration<'a>(
    rows: &'a [DecisionCalibration],
    model: &str,
    question: DecisionQuestionId,
    definition: &DecisionQuestion,
) -> Option<&'a DecisionCalibration> {
    let options: Vec<_> = definition
        .criteria()
        .into_iter()
        .flat_map(|c| c.keys().cloned())
        .collect();
    calibration_for(
        rows,
        model,
        question.as_str(),
        &options,
        INSTRUCTIONS_VERSION,
    )
    .filter(|row| row.temperature.is_finite() && row.temperature > 0.0)
}

pub fn current_calibration(rows: &[DecisionCalibration]) -> (usize, String) {
    let mut counts = std::collections::HashMap::new();
    let mut models = Vec::new();
    let mut current = 0;
    for row in rows {
        let Ok(question) = row.question.parse::<DecisionQuestionId>() else {
            continue;
        };
        if question_calibration(
            std::slice::from_ref(row),
            &row.model,
            question,
            &decision_question(question),
        )
        .is_some()
        {
            let count = counts.entry(row.model.as_str()).or_insert(0);
            if *count == 0 {
                models.push(row.model.as_str());
            }
            *count += 1;
            current += 1;
        }
    }
    if models.is_empty() {
        return (0, "none".into());
    }
    let collator = icu_collator::Collator::try_new(Default::default(), Default::default())
        .expect("compiled root collation");
    models.sort_by(|left, right| collator.compare(left, right));
    let mut groups = models
        .iter()
        .take(8)
        .map(|model| format!("{model}:{}", counts[model]))
        .collect::<Vec<_>>()
        .join(",");
    if models.len() > 8 {
        groups.push_str(",…");
    }
    (current, groups)
}

pub(crate) fn confident_choice(answer: &DecisionAnswer, threshold: f64) -> Option<(&str, f64)> {
    let DecisionAnswer::Choice { probs } = answer else {
        return None;
    };
    let (winner, confidence) = probs.iter().max_by(|a, b| a.1.total_cmp(b.1))?;
    (*confidence >= threshold && probs.values().filter(|p| *p == confidence).count() == 1)
        .then_some((winner.as_str(), *confidence))
}
