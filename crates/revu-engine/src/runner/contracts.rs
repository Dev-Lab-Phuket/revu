//! Adapter and caller interfaces for the sole Direct execution loop.

use std::{future::Future, pin::Pin, time::Duration};

pub use revu_core::{runner::RunUsage, types::Billing};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    http::TransportError,
    routing::{Route, RouteError},
};
use crate::tools::policy::WriteScope;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub struct RunOptions<'a> {
    pub model: &'a str,
    pub agent: &'a str,
    pub prompt: &'a str,
    pub max_turns: Option<usize>,
    pub timeout: Duration,
    pub finalize_on_limit: bool,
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
    pub limit: Option<RunLimit>,
}

impl Default for RunMeta {
    fn default() -> Self {
        Self {
            steps: 0,
            usage: RunUsage::default(),
            usage_complete: true,
            limit: None,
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
    #[error("aborted")]
    Aborted,
    #[error("direct runner limit: {0:?}")]
    Limit(RunLimit),
    #[error("direct finalizer produced no assistant text")]
    EmptyFinalizer,
    #[error(transparent)]
    Transport(#[from] TransportError),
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

#[derive(Debug)]
pub struct TurnResponse {
    pub text: String,
    pub calls: Vec<ToolCall>,
    pub assistant_message: Value,
    pub usage: RunUsage,
    pub usage_complete: bool,
}

pub trait Transport: Send + Sync {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> BoxFuture<'a, Result<TurnResponse, TransportError>>;
}
