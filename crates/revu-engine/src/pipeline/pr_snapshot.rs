//! Prepare graph context without granting reviewer tool capabilities.

use std::{collections::BTreeMap, io, path::Path, sync::Arc, time::Duration};

use serde_json::Value;

use revu_core::{child_env::ChildEnv, config::Config, types::ReviewInput};
use tokio_util::sync::CancellationToken;

use crate::{
    context::{
        GitContextProvider,
        gitnexus::{GitNexusContextProvider, diagnostics::GraphMeasurements, dispatch_reviewer},
        snapshot::{
            SnapshotOptions, SnapshotPreparation, prepare_local_snapshot, prepare_snapshot,
            resolve_local_snapshot_analyzer, resolve_snapshot_analyzer,
        },
    },
    input::{git::local::LocalComparison, selection::FileClassification},
    runner::contracts::BoxFuture,
    stages::risk::{RiskStageResult, run_risk_stage_cancelled},
    tools::{
        dispatch::SandboxTools,
        gitnexus::GitNexusProvider,
        policy::{GitNexusBinding, ToolHandler},
        process::{ProcessError, SystemProcess},
    },
};

use super::cancellation::{check, context_worker};

#[derive(Clone, Copy)]
pub struct PrSnapshotOptions<'a> {
    pub config: &'a Config,
    pub env: &'a ChildEnv,
    pub tmp: &'a Path,
    pub cancel: &'a CancellationToken,
    pub trivial: bool,
    pub force: bool,
    pub admission_refused: bool,
}

pub(crate) async fn prepare(
    input: &ReviewInput,
    options: &PrSnapshotOptions<'_>,
) -> io::Result<Option<SnapshotPreparation>> {
    prepare_for(input, SnapshotSource::Pr, options).await
}

pub(crate) async fn prepare_local(
    input: &ReviewInput,
    comparison: Option<LocalComparison>,
    options: &PrSnapshotOptions<'_>,
) -> io::Result<Option<SnapshotPreparation>> {
    let source = comparison.map_or(SnapshotSource::LocalUnavailable, |comparison| {
        SnapshotSource::Local(Box::new(comparison))
    });
    prepare_for(input, source, options).await
}

/// Drop before the prepared checkout. Even a detached cancelled tool worker
/// must settle its session before the checkout can be removed.
pub(crate) struct SnapshotCleanup<'a>(pub Option<&'a SnapshotPreparation>, pub &'a dyn Fn(&str));

impl Drop for SnapshotCleanup<'_> {
    fn drop(&mut self) {
        if let Some(SnapshotPreparation::Ready(binding)) = self.0
            && binding.dispose().is_err()
        {
            (self.1)("Warning: GitNexus snapshot cleanup incomplete.");
        }
    }
}

enum SnapshotSource {
    Pr,
    Local(Box<LocalComparison>),
    LocalUnavailable,
}

async fn prepare_for(
    input: &ReviewInput,
    source: SnapshotSource,
    options: &PrSnapshotOptions<'_>,
) -> io::Result<Option<SnapshotPreparation>> {
    check(options.cancel)?;
    if options.config["context"]["provider"] != "gitnexus" {
        return Ok(None);
    }
    if options.admission_refused || input.hunks.is_empty() || (options.trivial && !options.force) {
        let reason = if input.hunks.is_empty() || (options.trivial && !options.force) {
            "empty or trivial scope"
        } else {
            "graph-independent admission refusal"
        };
        return Ok(Some(SnapshotPreparation::NotApplicable(reason)));
    }
    if input
        .changed_files
        .iter()
        .all(|file| crate::context::snapshot::outside_graph(file))
    {
        return Ok(Some(SnapshotPreparation::NotApplicable(
            "no graph-applicable files",
        )));
    }
    let local = match source {
        SnapshotSource::LocalUnavailable => {
            return Ok(Some(SnapshotPreparation::Unavailable(
                "local comparison unavailable",
            )));
        }
        SnapshotSource::Local(comparison) => Some(comparison),
        SnapshotSource::Pr => None,
    };
    let input = input.clone();
    let env = options.env.clone();
    let tmp = options.tmp.to_owned();
    context_worker(options.cancel, move |token| {
        let cancelled = || token.is_cancelled();
        let analyzer = match &local {
            Some(comparison) => resolve_local_snapshot_analyzer(comparison, &env),
            None => resolve_snapshot_analyzer(&input, &env),
        };
        let analyzer = match analyzer {
            Ok(analyzer) => analyzer,
            Err(reason) => return Ok(Some(SnapshotPreparation::Unavailable(reason))),
        };
        let options = SnapshotOptions {
            analyzer: &analyzer,
            host_env: &env,
            tmp: &tmp,
            cancelled: Some(&cancelled),
        };
        match &local {
            Some(comparison) => prepare_local_snapshot(comparison, options),
            None => prepare_snapshot(&input, options),
        }
        .map(Some)
    })
    .await
}

// Only an independently authorized host binding enables a dispatch handler.
// The handler never invokes the live launcher; SandboxTools still enforces the
// agent allowlist, input schema, path policy and the host binding recheck.
pub(crate) fn reviewer_tools(
    input: &ReviewInput,
    snapshot: &SnapshotPreparation,
    host: &GitNexusBinding,
) -> Option<Box<dyn ToolHandler>> {
    measured_reviewer_tools(input, snapshot, host, Arc::default())
}

/// Bind cache reuse to graph provenance and authorization, not to a temp path.
pub(crate) async fn cache_identity(
    input: &ReviewInput,
    snapshot: Option<&SnapshotPreparation>,
    host: Option<&GitNexusBinding>,
    cancel: &CancellationToken,
    measurements: &GraphMeasurements,
) -> io::Result<Option<String>> {
    check(cancel)?;
    if !host.is_none_or(GitNexusBinding::cache_authorized) {
        return Ok(None);
    }
    let availability = match snapshot {
        Some(SnapshotPreparation::Ready(binding)) => {
            let owned = Arc::clone(binding);
            let identity = context_worker(cancel, move |token| {
                Ok(owned.cache_identity_cancelled(Some(&|| token.is_cancelled())))
            })
            .await;
            measurements.check_binding(binding);
            let Some(identity) = identity? else {
                return Ok(None);
            };
            format!("ready:{identity}")
        }
        Some(SnapshotPreparation::Unavailable(_)) => "unavailable".into(),
        Some(SnapshotPreparation::NotApplicable(_)) => "not-applicable".into(),
        None => return Ok(None),
    };
    Ok(host.is_none_or(GitNexusBinding::cache_authorized).then(|| {
        format!(
            "gitnexus:{availability}:{}:{}:tools={}",
            input.base_sha,
            input.head_sha,
            host.is_some()
        )
    }))
}

pub(crate) fn measured_reviewer_tools(
    input: &ReviewInput,
    snapshot: &SnapshotPreparation,
    host: &GitNexusBinding,
    measurements: Arc<GraphMeasurements>,
) -> Option<Box<dyn ToolHandler>> {
    let SnapshotPreparation::Ready(binding) = snapshot else {
        return None;
    };
    if !binding.matches(input) || host.repository() != binding.identity().source_repo {
        return None;
    }
    measurements.tools_available();
    Some(Box::new(SandboxTools::new(
        Box::new(SystemProcess),
        Box::new(PinnedTools {
            binding: Arc::clone(binding),
            measurements,
        }),
    )))
}

struct PinnedTools {
    binding: Arc<crate::context::snapshot::SnapshotBinding>,
    measurements: Arc<GraphMeasurements>,
}

impl GitNexusProvider for PinnedTools {
    fn call<'a>(
        &'a self,
        host: &'a GitNexusBinding,
        method: &'a str,
        arguments: Value,
        cancel: &'a CancellationToken,
        timeout: Duration,
    ) -> BoxFuture<'a, Result<Value, ProcessError>> {
        Box::pin(async move {
            if host.repository() != self.binding.identity().source_repo || !self.binding.is_usable()
            {
                return Err(ProcessError::Io);
            }
            let binding = Arc::clone(&self.binding);
            let measurements = Arc::clone(&self.measurements);
            let method = method.to_owned();
            context_worker(cancel, move |token| {
                dispatch_reviewer(&binding, &method, arguments, timeout, token, &measurements)
                    .map_err(|_| io::Error::other("pinned reviewer graph unavailable"))
            })
            .await
            .map_err(|error| {
                if error.kind() == io::ErrorKind::Interrupted {
                    ProcessError::Aborted
                } else {
                    ProcessError::Io
                }
            })
        })
    }
}

pub(crate) async fn risk(
    git: &crate::input::git::Git,
    input: &ReviewInput,
    classifications: &BTreeMap<String, FileClassification>,
    snapshot: Option<&SnapshotPreparation>,
    options: &PrSnapshotOptions<'_>,
) -> io::Result<Option<RiskStageResult>> {
    check(options.cancel)?;
    if options.trivial || options.admission_refused || input.changed_files.is_empty() {
        return Ok(None);
    }
    let input = input.clone();
    let classifications = classifications.clone();
    let local = GitContextProvider::new(options.env).with_git(git);
    let fan_in = options.config["review"]["escalate_fan_in"]
        .as_i64()
        .unwrap_or(5);
    let graph = (options.config["context"]["provider"] == "gitnexus").then(|| match snapshot {
        Some(SnapshotPreparation::Ready(binding)) => (Some(Arc::clone(binding)), None),
        Some(
            SnapshotPreparation::NotApplicable(reason) | SnapshotPreparation::Unavailable(reason),
        ) => (None, Some(*reason)),
        None => (None, Some("snapshot preparation unavailable")),
    });
    context_worker(options.cancel, move |token| {
        let result = if let Some((binding, unavailable)) = graph {
            let provider =
                GitNexusContextProvider::new(local, binding, unavailable, fan_in, Arc::default())
                    .with_cancellation(token.clone());
            run_risk_stage_cancelled(
                &input,
                &provider,
                Some(&classifications),
                Some(&|| token.is_cancelled()),
            )
        } else {
            run_risk_stage_cancelled(
                &input,
                &local,
                Some(&classifications),
                Some(&|| token.is_cancelled()),
            )
        };
        Ok(Some(result))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::types::ReviewMode;
    use std::fs;

    #[tokio::test]
    async fn gitnexus_cache_identity_bypasses_revoked_grant() {
        let repo = tempfile::tempdir().unwrap();
        let launcher = repo.path().join(".gitnexus/run.cjs");
        fs::create_dir(launcher.parent().unwrap()).unwrap();
        fs::write(&launcher, "").unwrap();
        let host = GitNexusBinding::from_trusted_repo(repo.path()).unwrap();
        let input = ReviewInput {
            repo: "test/repo".into(),
            cwd: String::new(),
            mode: ReviewMode::Staged,
            pr: None,
            base_sha: "base".into(),
            head_sha: "head".into(),
            hunks: Vec::new(),
            changed_files: Vec::new(),
            author_instructions: None,
            source_snapshot: None,
        };
        // Cache authorization is independent of graph provenance. A fixed
        // availability discriminator isolates the host-binding check here.
        let snapshot = SnapshotPreparation::NotApplicable("test");
        let cancel = CancellationToken::new();
        let measurements = GraphMeasurements::default();
        assert_eq!(
            cache_identity(&input, Some(&snapshot), Some(&host), &cancel, &measurements)
                .await
                .unwrap()
                .as_deref(),
            Some("gitnexus:not-applicable:base:head:tools=true")
        );
        fs::remove_file(launcher).unwrap();
        assert!(
            cache_identity(&input, Some(&snapshot), Some(&host), &cancel, &measurements)
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(
            cache_identity(&input, Some(&snapshot), None, &cancel, &measurements)
                .await
                .unwrap()
                .as_deref(),
            Some("gitnexus:not-applicable:base:head:tools=false")
        );
    }
}
