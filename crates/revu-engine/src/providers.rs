//! Provider construction from host-trusted configuration and injected runtime inputs.

use crate::{
    context::{
        ContextProvider, GitContextProvider,
        gitnexus::{GitNexusContextProvider, SnapshotToolBridge, diagnostics::GraphMeasurements},
        snapshot::SnapshotPreparation,
    },
    github_app::AppAuth,
    memory::{
        MemoryProvider, RecallHit,
        file::FileMemory,
        hindsight::{
            HindsightClient, HindsightError, HindsightOptions, HindsightStatus, RecallResult,
            render_review_bank,
        },
        hindsight_enabled,
        provider::HindsightMemory,
    },
    state::{
        db::{StateDb, providers::TuiProjection},
        memory_diagnostics::RecallCounts,
    },
    vcs::{Gh, GhError},
};
use revu_core::{
    child_env::{ChildEnv, without_model_credentials},
    config::Config,
};
use std::{
    ffi::OsString,
    sync::{Arc, Mutex, atomic::AtomicBool},
    time::Duration,
};

/// Ordinary and App-backed GitHub routes share the checkout adapter.
/// App key paths are already resolved by the trusted host config, not by a checkout.
pub fn build_github_vcs_provider(
    config: &Config,
    bin: impl Into<OsString>,
    env: &ChildEnv,
    default_repo: Option<&str>,
    state: Option<Arc<Mutex<StateDb>>>,
) -> Result<Gh, GhError> {
    let gh = Gh::new(bin, &without_model_credentials(env, config));
    if config["github"]["auth"] != "app" {
        return Ok(gh);
    }
    let auth = AppAuth::from_config(config, state)?;
    gh.app(Arc::new(auth), default_repo)
}

pub struct ContextProviders {
    pub context: Box<dyn ContextProvider>,
    /// The runner can use this read-only bridge under its existing dispatch policy.
    pub gitnexus_tools: Option<SnapshotToolBridge>,
}

/// Share one checkout-bound snapshot and cancellation signal between the context
/// adapter and the runner bridge. Provider selection does not authorize tools.
pub fn build_context_provider(
    config: &Config,
    env: &ChildEnv,
    snapshot: Option<SnapshotPreparation>,
    cancelled: Arc<AtomicBool>,
    gitnexus_tools_enabled: bool,
    provider: Option<Box<dyn ContextProvider>>,
) -> ContextProviders {
    if let Some(context) = provider {
        return ContextProviders {
            context,
            gitnexus_tools: None,
        };
    }
    compose_context_provider(
        config,
        env,
        snapshot.as_ref(),
        cancelled,
        gitnexus_tools_enabled,
        None,
    )
}

pub(crate) fn review_context_provider(
    config: &Config,
    env: &ChildEnv,
    snapshot: Option<&SnapshotPreparation>,
    measurements: Arc<GraphMeasurements>,
) -> Arc<dyn ContextProvider> {
    compose_context_provider(
        config,
        env,
        snapshot,
        Arc::default(),
        false,
        Some(measurements),
    )
    .context
    .into()
}

fn compose_context_provider(
    config: &Config,
    env: &ChildEnv,
    snapshot: Option<&SnapshotPreparation>,
    cancelled: Arc<AtomicBool>,
    gitnexus_tools_enabled: bool,
    measurements: Option<Arc<GraphMeasurements>>,
) -> ContextProviders {
    let local = GitContextProvider::new(env);
    if config["context"]["provider"] != "gitnexus" {
        return ContextProviders {
            context: Box::new(local),
            gitnexus_tools: None,
        };
    }
    let (binding, unavailable) = match snapshot {
        Some(SnapshotPreparation::Ready(binding)) => (Some(Arc::clone(binding)), None),
        Some(
            SnapshotPreparation::Unavailable(reason) | SnapshotPreparation::NotApplicable(reason),
        ) => (None, Some(*reason)),
        None => (None, None),
    };
    let context = GitNexusContextProvider::new(
        local,
        binding,
        unavailable,
        config["review"]["escalate_fan_in"].as_i64().unwrap_or(5),
        cancelled,
    );
    let context = if let Some(measurements) = measurements {
        context.with_measurements(measurements)
    } else {
        context
    };
    let gitnexus_tools = gitnexus_tools_enabled.then(|| context.bridge());
    ContextProviders {
        context: Box::new(context),
        gitnexus_tools,
    }
}

/// Use the resolved local learning store on both routes. Only a Hindsight
/// construction failure falls back to file; a runtime outage stays visible.
pub fn build_memory_provider(
    config: &Config,
    local: FileMemory,
    repo: &str,
    bearer_token: Option<&str>,
    mut warn: impl FnMut(&str),
) -> Box<dyn MemoryProvider> {
    if hindsight_enabled(config) {
        match hindsight_client(config, repo, bearer_token) {
            Ok(client) => return Box::new(HindsightMemory::new(local, client)),
            // A constructor error can contain credentials or sensitive URLs.
            Err(_) => warn("memory fallback to file: Hindsight initialization failed"),
        }
    }
    Box::new(local)
}

pub(crate) async fn recall_review(
    config: &Config,
    state: Option<&StateDb>,
    repo: &str,
    queries: &[String],
    bearer_token: Option<&str>,
    counts: &mut RecallCounts,
) -> Option<RecallResult> {
    if !hindsight_enabled(config) {
        return None;
    }
    match hindsight_client(config, repo, bearer_token) {
        Ok(client) => Some(
            crate::memory::provider::recall_hindsight_observed(
                &client, state, repo, queries, 5, counts,
            )
            .await,
        ),
        Err(_) => Some(RecallResult {
            status: HindsightStatus::Unavailable,
            hits: vec![],
            notes: vec!["memory unavailable: Hindsight initialization failed".into()],
        }),
    }
}

/// Verified-outcome writer factory from host configuration.
/// Delivery must separately establish eligibility, deduplication and deadline.
pub fn review_retention_client(
    config: &Config,
    repo: &str,
    bearer_token: Option<&str>,
) -> Option<HindsightClient> {
    if !hindsight_enabled(config) {
        return None;
    }
    hindsight_client(config, repo, bearer_token).ok()
}

fn hindsight_client(
    config: &Config,
    repo: &str,
    token: Option<&str>,
) -> Result<HindsightClient, HindsightError> {
    let section = &config["hindsight"];
    let bank = render_review_bank(
        section["bank_template"]
            .as_str()
            .unwrap_or("review::{repo}"),
        repo,
    )?;
    let mut options = HindsightOptions::new(
        section["url"].as_str().unwrap_or("http://localhost:8888"),
        &bank,
    );
    if let Some(ms) = section["mutation_timeout_ms"].as_u64() {
        options.mutation_timeout = Duration::from_millis(ms);
    }
    options.bearer_token = token;
    HindsightClient::new(options)
}

/// Keep review hits; use SQLite as the authority for TUI projections.
pub fn build_tui_hit_filter(
    state: Option<&StateDb>,
) -> impl Fn(&str, Vec<RecallHit>) -> Vec<RecallHit> {
    move |repo, hits| {
        hits.into_iter()
            .filter(|hit| {
                !hit.tags.iter().any(|tag| tag == "source:tui")
                    || state.is_some_and(|state| current_tui_hit(state, repo, hit))
            })
            .collect()
    }
}

fn current_tui_hit(state: &StateDb, repo: &str, hit: &RecallHit) -> bool {
    use revu_core::{control::js_whitespace, types::Outcome};

    let tag = |prefix: &str| {
        let mut values = hit.tags.iter().filter_map(|tag| tag.strip_prefix(prefix));
        let value = values.next()?;
        (!value.is_empty() && values.next().is_none()).then_some(value)
    };
    let (Some("apply"), Some("2"), Some(action_id), Some(run_id), Some(target_fingerprint)) = (
        tag("phase:"),
        tag("retention:"),
        tag("action:"),
        tag("run:"),
        tag("target:"),
    ) else {
        return false;
    };
    let outcome = match tag("outcome:") {
        Some("accepted") => Outcome::Accepted,
        Some("rejected") => Outcome::Rejected,
        Some("question") => Outcome::Question,
        _ => return false,
    };
    state
        .has_current_tui_projection(TuiProjection {
            repo: repo.trim_matches(js_whitespace),
            action_id,
            run_id,
            target_fingerprint,
            outcome,
        })
        .unwrap_or(false)
}
