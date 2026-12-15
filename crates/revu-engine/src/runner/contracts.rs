//! Adapter and caller interfaces for the sole Direct execution loop.

use std::{future::Future, pin::Pin, time::Duration};

use revu_core::runner::RunInputDigest;
pub use revu_core::{runner::RunUsage, types::Billing};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    admission::AdmissionError,
    http::TransportError,
    routing::{Route, RouteError},
    telemetry::RunTelemetry,
    usage::TurnAccounting,
};
use crate::tools::{evidence::EvidenceRecorder, policy::WriteScope};

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub struct RunOptions<'a> {
    pub model: &'a str,
    pub agent: &'a str,
    pub prompt: &'a str,
    pub max_turns: Option<usize>,
    pub tool_budget: Option<usize>,
    pub timeout: Duration,
    pub finalize_on_limit: bool,
    pub transport_retries: bool,
    pub telemetry: Option<&'a RunTelemetry<'a>>,
    pub write_scope: Option<&'a WriteScope>,
    pub cache_key: Option<&'a str>,
    pub variant: Option<&'a str>,
    pub cancel: &'a CancellationToken,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RunLimit {
    Cap,
    Timeout,
}

#[derive(Debug)]
pub struct RunMeta {
    pub steps: usize,
    pub usage: RunUsage,
    pub usage_complete: bool,
    pub usage_details_complete: Option<bool>,
    pub cache_read_complete: Option<bool>,
    pub endpoint: Option<String>,
    pub fallback_from: Option<String>,
    pub billing: Option<Billing>,
    pub provider: Option<String>,
    pub cost_reported: Option<f64>,
    pub application_prompt: Option<RunInputDigest>,
    pub first_step_usage: Option<RunUsage>,
    pub evidence: EvidenceRecorder,
    pub limit: Option<RunLimit>,
    pub finalizer_timed_out: bool,
}

impl Default for RunMeta {
    fn default() -> Self {
        Self {
            steps: 0,
            usage: RunUsage::default(),
            usage_complete: true,
            usage_details_complete: None,
            cache_read_complete: None,
            endpoint: None,
            fallback_from: None,
            billing: None,
            provider: None,
            cost_reported: None,
            application_prompt: None,
            first_step_usage: None,
            evidence: EvidenceRecorder::default(),
            limit: None,
            finalizer_timed_out: false,
        }
    }
}

#[derive(Debug)]
pub struct RunResult {
    pub text: String,
    pub meta: RunMeta,
}

#[derive(Debug, thiserror::Error)]
#[error("{kind}")]
pub struct RunFailure {
    pub kind: RunError,
    pub meta: Box<RunMeta>,
}

#[derive(Debug, thiserror::Error)]
pub enum RunError {
    #[error(
        "direct runner requires a configured agent/model and valid write authority; {}",
        revu_core::config::DIRECT_MIGRATION
    )]
    Authority,
    #[error(transparent)]
    Policy(#[from] AdmissionError),
    #[error("aborted")]
    Aborted,
    #[error("direct runner limit: {0:?}")]
    Limit(RunLimit),
    #[error("direct finalizer produced no assistant text")]
    EmptyFinalizer,
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error(transparent)]
    SubscriptionAdmission(#[from] super::codex_admission::AdmissionError),
}

pub trait Runner {
    fn freeze_routes(&mut self, models: &[&str]) -> Result<(), RouteError>;
    fn signature(&self, model: &str, agent: &str) -> Option<String>;
    fn execution_signature(&self, model: &str, agent: &str) -> Option<String>;
    fn billing_for_model(&self, model: &str) -> Option<Billing>;
    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>>;
}

pub struct TurnRequest<'a> {
    pub route: &'a Route,
    pub body: &'a Value,
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
}

#[derive(Debug)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

pub struct TurnResponse {
    pub text: String,
    pub calls: Vec<ToolCall>,
    pub assistant_message: Value,
    pub accounting: TurnAccounting,
    // Never copied to RunMeta or handed to tool handlers.
    pub(super) credential: Option<String>,
}

impl TurnResponse {
    pub fn new(
        text: String,
        calls: Vec<ToolCall>,
        assistant_message: Value,
        accounting: TurnAccounting,
    ) -> Self {
        Self {
            text,
            calls,
            assistant_message,
            accounting,
            credential: None,
        }
    }
}

impl std::fmt::Debug for TurnResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnResponse")
            .field("call_count", &self.calls.len())
            .field("accounting", &self.accounting)
            .finish_non_exhaustive()
    }
}

pub trait Transport: Send + Sync {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>>;
}
