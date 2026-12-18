//! Prepare graph context without granting reviewer tool capabilities.

use std::{collections::BTreeMap, io, path::Path, sync::Arc, time::Duration};

use serde_json::Value;

use revu_core::{child_env::ChildEnv, config::Config, types::ReviewInput};
use tokio_util::sync::CancellationToken;

use crate::{
    context::{
        GitContextProvider,
        gitnexus::GitNexusContextProvider,
        snapshot::{
            SnapshotOptions, SnapshotPreparation, prepare_snapshot, resolve_snapshot_analyzer,
        },
    },
    input::selection::FileClassification,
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
    check(options.cancel)?;
    if options.config["context"]["provider"] != "gitnexus" {
        return Ok(None);
    }
    if options.admission_refused || input.hunks.is_empty() || (options.trivial && !options.force) {
        let reason = if options.admission_refused {
            "graph-independent admission refusal"
        } else {
            "empty or trivial scope"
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
    let input = input.clone();
    let env = options.env.clone();
    let tmp = options.tmp.to_owned();
    context_worker(options.cancel, move |token| {
        let cancelled = || token.is_cancelled();
        let analyzer = match resolve_snapshot_analyzer(&input, &env) {
            Ok(analyzer) => analyzer,
            Err(reason) => return Ok(Some(SnapshotPreparation::Unavailable(reason))),
        };
        prepare_snapshot(
            &input,
            SnapshotOptions {
                analyzer: &analyzer,
                host_env: &env,
                tmp: &tmp,
                cancelled: Some(&cancelled),
            },
        )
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
    let SnapshotPreparation::Ready(binding) = snapshot else {
        return None;
    };
    if !binding.matches(input) || host.repository() != binding.identity().source_repo {
        return None;
    }
    Some(Box::new(SandboxTools::new(
        Box::new(SystemProcess),
        Box::new(PinnedTools(Arc::clone(binding))),
    )))
}

struct PinnedTools(Arc<crate::context::snapshot::SnapshotBinding>);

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
            if host.repository() != self.0.identity().source_repo {
                return Err(ProcessError::Io);
            }
            let binding = Arc::clone(&self.0);
            let method = method.to_owned();
            context_worker(cancel, move |token| {
                binding
                    .call_reviewer(&method, arguments, timeout, &|| token.is_cancelled())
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
    let local = GitContextProvider::new(options.env);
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
