//! Provider construction from host-trusted configuration and injected runtime inputs.

use crate::{
    context::{
        ContextProvider, GitContextProvider,
        gitnexus::{GitNexusContextProvider, SnapshotToolBridge, diagnostics::GraphMeasurements},
        snapshot::SnapshotPreparation,
    },
    github_app::AppAuth,
    input::git::{Git, GitOptions},
    memory::{
        MemoryProvider, RecallHit,
        file::FileMemory,
        hindsight::{
            HindsightClient, HindsightError, HindsightOptions, HindsightStatus, RecallResult,
            render_review_bank,
        },
        provider::HindsightMemory,
    },
    state::{
        db::{StateDb, providers::TuiProjection},
        memory_diagnostics::RecallCounts,
    },
    vcs::{Gh, GhError},
};
use revu_core::{child_env::ChildEnv, config::Config};
use std::{
    ffi::OsString,
    path::Path,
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
    let gh = Gh::new(bin, env);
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
    authoritative_dev_bank: Option<&str>,
    bearer_token: Option<&str>,
    mut warn: impl FnMut(&str),
) -> Box<dyn MemoryProvider> {
    if config["memory"]["provider"] == "hindsight" {
        let enabled = config["hindsight"]["enabled"].as_bool().unwrap_or(false);
        match hindsight_client(config, repo, authoritative_dev_bank, bearer_token) {
            // Only `recall_review` resolves a developer binding, so it reports
            // whether that bank is available.
            Ok((client, _)) => return Box::new(HindsightMemory::new(local, client, enabled)),
            // A constructor error can contain credentials or sensitive URLs.
            Err(_) => warn("memory fallback to file: Hindsight initialization failed"),
        }
    }
    Box::new(local)
}

/// Resolve only from host `hindsight.dev_bank_bindings = [{path, repo, bank}]`.
/// `original_checkout` must be the canonical root, never the review worktree.
/// `repo` is the review target; `origin_repo` is independently observed in the
/// original checkout. Service callers must also pass their admitted repo.
pub fn resolve_developer_bank<'a>(
    config: &'a Config,
    identity: RecallIdentity<'_>,
) -> Option<&'a str> {
    resolve_developer_bank_section(&config["hindsight"], identity)
}

fn resolve_developer_bank_section<'a>(
    hindsight: &'a serde_json::Value,
    identity: RecallIdentity<'_>,
) -> Option<&'a str> {
    if hindsight["enabled"] != true || hindsight["recall_dev_bank"] != true {
        return None;
    }
    let checkout = identity.original_checkout;
    if !checkout.is_absolute()
        || !checkout.is_dir()
        || checkout.canonicalize().ok()?.as_os_str() != checkout.as_os_str()
    {
        return None;
    }
    let repo = normalized_github_repo(identity.repo)?;
    if normalized_github_repo(identity.origin_repo?)? != repo
        || (identity.require_admitted && identity.admitted_repo.is_none())
        || identity
            .admitted_repo
            .is_some_and(|admitted| normalized_github_repo(admitted).as_ref() != Some(&repo))
    {
        return None;
    }
    // A second binding for this root is a conflict, even if it repeats the same bank.
    let mut matching = hindsight["dev_bank_bindings"]
        .as_array()?
        .iter()
        .filter(|entry| {
            entry["path"].as_str().is_some_and(|path| {
                let path = Path::new(path);
                path.is_absolute()
                    && path
                        .canonicalize()
                        .is_ok_and(|canonical| canonical == checkout)
            })
        });
    let entry = matching.next()?;
    if matching.next().is_some()
        || Path::new(entry["path"].as_str()?).as_os_str() != checkout.as_os_str()
        || normalized_github_repo(entry["repo"].as_str()?)? != repo
    {
        return None;
    }
    let bank = entry["bank"].as_str()?;
    let tail = bank.strip_prefix("opencode::")?;
    (bank.len() <= 512
        && !tail.is_empty()
        && tail.split('/').all(|part| !matches!(part, "" | "." | ".."))
        && tail
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._:/-".contains(&b)))
    .then_some(bank)
}

/// Read exactly one local origin value; included/global Git settings and
/// duplicate origins are not developer-recall evidence.
pub(crate) fn recall_origin_repo(
    git: &Git,
    root: &Path,
    options: GitOptions<'_>,
) -> Option<String> {
    let output = git
        .text(
            root,
            &[
                "config",
                "--local",
                "--no-includes",
                "--get-all",
                "remote.origin.url",
            ],
            GitOptions {
                stdout_limit: Some(4096),
                ..options
            },
        )
        .ok()??;
    let origin = output.strip_suffix('\n')?;
    if origin.contains(['\n', '\r', '\0']) {
        return None;
    }
    revu_core::path::parse_github_origin(origin).ok()
}

fn normalized_github_repo(repo: &str) -> Option<String> {
    let (owner, name) = repo.split_once('/')?;
    let valid = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    if !valid(owner) || !valid(name) {
        return None;
    }
    revu_core::state::normalize_repo(repo).ok()
}

/// Separate the original checkout and its origin from service admission.
#[derive(Clone, Copy)]
pub struct RecallIdentity<'a> {
    pub original_checkout: &'a Path,
    pub repo: &'a str,
    pub origin_repo: Option<&'a str>,
    pub admitted_repo: Option<&'a str>,
    pub require_admitted: bool,
}

pub(crate) const DEV_RECALL_UNAVAILABLE: &str = "dev recall unavailable: no authoritative bank id";

/// CLI recall is independently enabled from the learning/retention provider.
pub(crate) async fn recall_review(
    config: &Config,
    state: Option<&StateDb>,
    identity: RecallIdentity<'_>,
    queries: &[String],
    bearer_token: Option<&str>,
    counts: &mut RecallCounts,
) -> Option<RecallResult> {
    if config["hindsight"]["enabled"] != true {
        return None;
    }
    let repo = identity.repo;
    let bank = resolve_developer_bank(config, identity);
    match hindsight_client(config, repo, bank, bearer_token) {
        Ok((client, dev_unavailable)) => {
            let mut result = crate::memory::provider::recall_hindsight_observed(
                &client, state, repo, queries, 5, counts,
            )
            .await;
            if dev_unavailable {
                result.notes.push(DEV_RECALL_UNAVAILABLE.into());
                if result.status == HindsightStatus::Ok {
                    result.status = if result.hits.is_empty() {
                        HindsightStatus::Unavailable
                    } else {
                        HindsightStatus::Partial
                    };
                }
            }
            Some(result)
        }
        Err(_) => Some(RecallResult {
            status: HindsightStatus::Unavailable,
            hits: vec![],
            notes: vec!["memory unavailable: Hindsight initialization failed".into()],
        }),
    }
}

/// Verified-outcome writer factory: host config only, no developer bank.
/// Delivery must separately establish eligibility, deduplication and deadline.
pub fn review_retention_client(
    config: &Config,
    repo: &str,
    bearer_token: Option<&str>,
) -> Option<HindsightClient> {
    if config["hindsight"]["enabled"] != true || config["memory"]["provider"] != "hindsight" {
        return None;
    }
    hindsight_client(config, repo, None, bearer_token)
        .ok()
        .map(|(client, _)| client)
}

fn hindsight_client(
    config: &Config,
    repo: &str,
    dev: Option<&str>,
    token: Option<&str>,
) -> Result<(HindsightClient, bool), HindsightError> {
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
    let recall_dev = section["enabled"] == true && section["recall_dev_bank"] == true;
    if recall_dev {
        options.dev_bank_id = dev.filter(|id| !id.is_empty() && *id != bank);
    }
    let dev_unavailable = recall_dev && options.dev_bank_id.is_none();
    if let Some(ms) = section["mutation_timeout_ms"].as_u64() {
        options.mutation_timeout = Duration::from_millis(ms);
    }
    options.bearer_token = token;
    Ok((HindsightClient::new(options)?, dev_unavailable))
}

/// Keep review/dev hits; use SQLite as the authority for TUI projections.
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn developer_recall_requires_exact_host_path_and_independent_identity() {
        let dir = tempfile::tempdir().unwrap();
        let checkout = dir.path().join("checkout");
        let copied = dir.path().join("copied");
        std::fs::create_dir(&checkout).unwrap();
        std::fs::create_dir(&copied).unwrap();
        let checkout = checkout.canonicalize().unwrap();
        let copied = copied.canonicalize().unwrap();
        let alias = checkout.join(".");
        let identity = RecallIdentity {
            original_checkout: &checkout,
            repo: "Owner/Repo",
            origin_repo: Some("owner/repo"),
            admitted_repo: Some("OWNER/REPO"),
            require_admitted: true,
        };
        let bank = "opencode::private/synthetic";
        let mut host = json!({"enabled":true,"recall_dev_bank":true,"dev_bank_bindings":[
            {"path":checkout,"repo":"owner/repo","bank":bank}
        ]});
        assert_eq!(resolve_developer_bank_section(&host, identity), Some(bank));
        for invalid in [
            RecallIdentity {
                original_checkout: &copied,
                ..identity
            },
            RecallIdentity {
                original_checkout: &alias,
                ..identity
            },
            RecallIdentity {
                origin_repo: Some("other/repo"),
                ..identity
            },
            RecallIdentity {
                admitted_repo: Some("other/repo"),
                ..identity
            },
            RecallIdentity {
                admitted_repo: None,
                ..identity
            },
        ] {
            assert_eq!(resolve_developer_bank_section(&host, invalid), None);
        }
        host["recall_dev_bank"] = json!(false);
        assert_eq!(resolve_developer_bank_section(&host, identity), None);
        host["recall_dev_bank"] = json!(true);
        host["dev_bank_bindings"][0]["bank"] = json!("opencode::../invalid");
        assert_eq!(resolve_developer_bank_section(&host, identity), None);
        host["dev_bank_bindings"][0]["bank"] = json!(bank);
        let duplicate = host["dev_bank_bindings"][0].clone();
        host["dev_bank_bindings"]
            .as_array_mut()
            .unwrap()
            .push(duplicate);
        assert_eq!(resolve_developer_bank_section(&host, identity), None);
    }
}
