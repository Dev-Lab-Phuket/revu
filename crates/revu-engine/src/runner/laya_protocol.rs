//! Wire questions and whole-response validation shared by the Laya transports.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::decision_types::DecisionAnswer;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DecisionQuestion {
    Noul {
        instructions: String,
    },
    Choice {
        instructions: String,
        #[serde(default)]
        criteria: BTreeMap<String, String>,
    },
    Score {
        instructions: String,
    },
}

impl DecisionQuestion {
    pub fn instructions(&self) -> &str {
        match self {
            Self::Noul { instructions }
            | Self::Choice { instructions, .. }
            | Self::Score { instructions } => instructions,
        }
    }

    pub fn criteria(&self) -> Option<&BTreeMap<String, String>> {
        match self {
            Self::Choice { criteria, .. } => Some(criteria),
            _ => None,
        }
    }
}

pub type DecisionQuestions = BTreeMap<String, DecisionQuestion>;
pub type DecisionAnswers = BTreeMap<String, DecisionAnswer>;

pub fn from_laya_answer(question: &DecisionQuestion, raw: &Value) -> Option<DecisionAnswer> {
    let raw = raw.as_object()?;
    let kind = raw.get("type");
    let answer = match question {
        DecisionQuestion::Noul { .. } if kind.is_none_or(|v| v == "noul") => DecisionAnswer::Noul {
            p_true: raw.get("noul")?.as_f64()?,
        },
        DecisionQuestion::Choice { .. } if kind.is_none_or(|v| v == "choice") => {
            let probs: BTreeMap<String, f64> = raw
                .get("probabilities")?
                .as_object()?
                .iter()
                .map(|(key, value)| Some((key.clone(), value.as_f64()?)))
                .collect::<Option<_>>()?;
            if let Some(selected) = raw.get("choice") {
                let selected = probs.get(selected.as_str()?)?;
                if probs.values().any(|p| p > selected) {
                    return None;
                }
            }
            DecisionAnswer::Choice { probs }
        }
        _ => return None,
    };
    valid_answer(question, &answer).then_some(answer)
}

pub fn valid_answer(question: &DecisionQuestion, answer: &DecisionAnswer) -> bool {
    let probability = |p: &f64| (0.0..=1.0).contains(p);
    match (question, answer) {
        (DecisionQuestion::Noul { .. }, DecisionAnswer::Noul { p_true }) => probability(p_true),
        (DecisionQuestion::Choice { criteria, .. }, DecisionAnswer::Choice { probs }) => {
            probs.keys().eq(criteria.keys())
                && probs.values().all(|p| p.is_finite() && *p >= 0.0)
                && (probs.values().sum::<f64>() - 1.0).abs() <= 1e-3
        }
        _ => false,
    }
}

pub fn normalize_laya_answers(
    body: &Value,
    questions: &DecisionQuestions,
) -> Option<DecisionAnswers> {
    let answers = body.get("answers")?.as_object()?;
    if answers.len() != questions.len() {
        return None;
    }
    decode_requested_answers(answers, questions)
}

/// The local SDK only checks the requested answers, unlike the exact-key HTTP envelope.
pub(super) fn normalize_native_answers(
    body: &Value,
    questions: &DecisionQuestions,
) -> Option<DecisionAnswers> {
    decode_requested_answers(body.get("answers")?.as_object()?, questions)
}

fn decode_requested_answers(
    answers: &serde_json::Map<String, Value>,
    questions: &DecisionQuestions,
) -> Option<DecisionAnswers> {
    questions
        .iter()
        .map(|(id, question)| Some((id.clone(), from_laya_answer(question, answers.get(id)?)?)))
        .collect()
}
