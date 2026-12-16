use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum DecisionQuestionId {
    Gate,
    SecondSample,
    VerifyPrefilter,
    Reply,
}

impl DecisionQuestionId {
    pub const ALL: [Self; 4] = [
        Self::Gate,
        Self::SecondSample,
        Self::VerifyPrefilter,
        Self::Reply,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Gate => "gate",
            Self::SecondSample => "second_sample",
            Self::VerifyPrefilter => "verify_prefilter",
            Self::Reply => "reply",
        }
    }
}

impl std::str::FromStr for DecisionQuestionId {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|id| id.as_str() == value)
            .ok_or("--question must be one of: gate, second_sample, verify_prefilter, reply")
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DecisionMode {
    Shadow,
    Active,
}

impl DecisionMode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Shadow => "shadow",
            Self::Active => "active",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(untagged)]
pub enum DecisionAnswer {
    Noul { p_true: f64 },
    Choice { probs: BTreeMap<String, f64> },
}
