//! Shared offline stage fixtures. Import from integration tests with `mod support { pub mod stages; }`.
#![allow(dead_code)]

pub mod providers;

use std::collections::VecDeque;

use revu_engine::runner::{
    contracts::{Billing, BoxFuture, RunFailure, RunMeta, RunOptions, RunResult, Runner},
    routing::RouteError,
};
use serde_json::Value;

pub fn foundation_fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../../parity/stages/support/foundation.json"
    ))
    .unwrap()
}

#[derive(Debug)]
pub struct Call {
    pub agent: String,
    pub model: String,
    pub prompt: String,
    pub cache_key: Option<String>,
    pub variant: Option<String>,
    pub cancelled: bool,
}

#[derive(Default)]
pub struct FakeRunner {
    pub calls: Vec<Call>,
    pub frozen_models: Vec<String>,
    replies: VecDeque<Result<RunResult, RunFailure>>,
}

impl FakeRunner {
    pub fn new(replies: impl IntoIterator<Item = Result<RunResult, RunFailure>>) -> Self {
        Self {
            replies: replies.into_iter().collect(),
            ..Self::default()
        }
    }

    pub fn text(text: impl Into<String>) -> Result<RunResult, RunFailure> {
        Ok(RunResult {
            text: text.into(),
            meta: RunMeta::default(),
        })
    }

    pub fn assert_consumed(&self) {
        assert!(
            self.replies.is_empty(),
            "unused runner replies: {}",
            self.replies.len()
        );
    }
}

impl Runner for FakeRunner {
    fn freeze_routes(&mut self, models: &[&str]) -> Result<(), RouteError> {
        self.frozen_models
            .extend(models.iter().map(|model| (*model).into()));
        Ok(())
    }

    fn signature(&self, model: &str, agent: &str) -> Option<String> {
        Some(format!("fixture-signature:{model}:{agent}"))
    }

    fn execution_signature(&self, model: &str, agent: &str) -> Option<String> {
        self.signature(model, agent)
    }

    fn billing_for_model(&self, _model: &str) -> Option<Billing> {
        Some(Billing::Api)
    }

    fn run<'a>(
        &'a mut self,
        options: RunOptions<'a>,
    ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        Box::pin(async move {
            self.calls.push(Call {
                agent: options.agent.into(),
                model: options.model.into(),
                prompt: options.prompt.into(),
                cache_key: options.cache_key.map(Into::into),
                variant: options.variant.map(Into::into),
                cancelled: options.cancel.is_cancelled(),
            });
            self.replies
                .pop_front()
                .expect("unexpected offline runner call")
        })
    }
}
