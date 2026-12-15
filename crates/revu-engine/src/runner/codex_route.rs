//! Host-local Codex store and subscription coordinator selection.

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use revu_core::config::Config;
use tokio_util::sync::CancellationToken;

use super::{
    codex_admission::{AdmissionError, SubscriptionCoordinator},
    codex_credentials::{CodexCredentialStore, CodexExecutionContext, CredentialError},
    routing::{Route, RouteError},
};

pub struct CodexHost {
    home: PathBuf,
    repositories: Vec<PathBuf>,
    context: CodexExecutionContext,
}

impl CodexHost {
    pub fn new(
        config: &Config,
        home: PathBuf,
        repository: Option<&Path>,
        context: CodexExecutionContext,
    ) -> Self {
        let mut repositories: Vec<_> = config["repos"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|repo| repo["path"].as_str().map(PathBuf::from))
            .collect();
        repositories.extend(repository.map(Path::to_path_buf));
        Self {
            home,
            repositories,
            context,
        }
    }

    pub fn store(
        &self,
        endpoint: &serde_json::Value,
    ) -> Result<CodexCredentialStore, CredentialError> {
        CodexCredentialStore::new(
            Path::new(endpoint["auth_file"].as_str().unwrap_or_default()),
            &self.home,
            &self.repositories,
            self.context,
        )
    }

    pub fn coordinator(
        &self,
        endpoint: &serde_json::Value,
        store: &CodexCredentialStore,
    ) -> Result<SubscriptionCoordinator, AdmissionError> {
        let capacity = endpoint["max_concurrency"]
            .as_u64()
            .unwrap_or(2)
            .try_into()
            .map_err(|_| AdmissionError::Capacity)?;
        SubscriptionCoordinator::new(store.path(), capacity)
    }

    pub(crate) fn freeze(
        &self,
        trusted: &super::routing::TrustedRoutes,
        models: &[&str],
    ) -> Result<std::collections::BTreeMap<String, Route>, RouteError> {
        trusted.freeze_with_cooldown(models, |route| {
            let store = self
                .store(route.endpoint())
                .map_err(|_| RouteError::CodexAdmission)?;
            if !store
                .prepare(false)
                .map_err(|_| RouteError::CodexAdmission)?
            {
                return Ok(None);
            }
            let coordinator = self
                .coordinator(route.endpoint(), &store)
                .map_err(|_| RouteError::CodexAdmission)?;
            // The runner freeze contract is synchronous. A zero-wait probe refuses
            // contention rather than blocking the caller or guessing a fallback.
            coordinator
                .probe_cooldown(crate::state::subscription::unix_ms())
                .map_err(|error| match error {
                    AdmissionError::Deferred(limit) => RouteError::Deferred(limit),
                    _ => RouteError::CodexAdmission,
                })
        })
    }
}

pub async fn visible_cooldown(
    coordinator: &SubscriptionCoordinator,
    cancel: &CancellationToken,
) -> Result<Option<super::codex_admission::Cooldown>, AdmissionError> {
    coordinator
        .cooldown(
            crate::state::subscription::unix_ms(),
            Duration::from_millis(500),
            cancel,
        )
        .await
}
