//! Shared output format and persisted-event envelope types.

use crate::runner::RunUsage;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OutputFormat {
    Text,
    Json,
    StreamJson,
}

/// Sequence assigned to a validated event when it is appended to a run.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct StoredOutputEvent<E> {
    pub sequence: u64,
    pub event: E,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AskCitation {
    pub path: String,
    pub line: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub end_line: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AskStatus {
    Completed,
    Refused,
    Aborted,
    Failed,
}

/// Standalone Ask result shared by machine output and question rendering.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AskResult {
    pub status: AskStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pr: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,
    pub answer: String,
    pub citations: Vec<AskCitation>,
    pub dropped_citations: u64,
    pub uncited: bool,
    pub answer_truncated: bool,
    pub limitations: Vec<String>,
    pub usage: RunUsage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_detail_complete: Option<bool>,
    pub cost_usd: f64,
    pub cost_complete: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub exit_code: u16,
}
