//! Production Direct sessions shared by review stages. Command orchestration lives above this layer.

use revu_core::config::Config;

use crate::{
    runner::{
        admission::{AdmissionGuards, AdmittedRunner, OnceAdmission},
        codex_route::CodexHost,
        contracts::Runner,
        direct::{DirectRunner, create_runner},
        http::TransportError,
        routing::RouteError,
    },
    tools::policy::{ToolPolicy, Worktree},
};

#[derive(Debug, thiserror::Error)]
pub enum StageSessionsError {
    #[error(transparent)]
    Transport(#[from] TransportError),
    #[error(transparent)]
    Route(#[from] RouteError),
}

pub struct StageSessions<'a> {
    runner: DirectRunner,
    models: Vec<String>,
    guards: AdmissionGuards<'a>,
    once: OnceAdmission,
}

impl<'a> StageSessions<'a> {
    /// Freeze the host-chosen model roster once, before using signatures for
    /// memo or cache lookup. Parallel sessions cannot reselect a fallback or
    /// bypass the worktree's tool policy or the run's admission checks.
    pub fn new(
        config: &Config,
        worktree: Worktree,
        policy: ToolPolicy,
        environment: impl Fn(&str) -> Option<String> + Send + Sync + 'static,
        codex: Option<CodexHost>,
        guards: AdmissionGuards<'a>,
        models: &[&str],
    ) -> Result<Self, StageSessionsError> {
        let mut runner = create_runner(config, worktree, policy, None, Box::new(environment))?;
        if let Some(host) = codex {
            runner = runner.with_codex_host(host)?;
        }
        runner.freeze_routes(models)?;
        Ok(Self {
            runner,
            models: models.iter().map(|model| (*model).to_owned()).collect(),
            guards,
            once: OnceAdmission::new(),
        })
    }

    /// One exclusively held session per in-flight task. All share run admission.
    pub fn session(&self) -> Result<AdmittedRunner<'_, DirectRunner>, RouteError> {
        let mut session =
            AdmittedRunner::with_shared_once(self.runner.fork_frozen()?, &self.guards, &self.once);
        let models: Vec<_> = self.models.iter().map(String::as_str).collect();
        session.freeze_routes(&models)?;
        Ok(session)
    }
}
