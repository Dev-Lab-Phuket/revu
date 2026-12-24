//! Optional review context selected by the validated host and repository configuration.
use std::{collections::BTreeMap, ffi::OsStr, io, path::Path, sync::Arc};

use revu_core::{
    child_env::ChildEnv,
    types::{QmdStatus, ReviewInput, RiskReport},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::{
    context::{
        ContextProvider,
        qmd::{QMD_TIMEOUT, QmdOptions, QmdRetrieval, QmdScope, qmd_retrieve},
    },
    input::{
        chunk::ReviewChunk,
        git::{
            Git, GitError, GitOptions,
            callers::{EvidenceRequest, enrich_caller_context_for_input},
            local::PreparedInput,
        },
        pack::PackCallerEvidence,
    },
    rules::custom_agents::{
        CustomAgent, CustomAgentDiagnosticCode, ResolvedCustomAgents, resolve_custom_agents,
    },
};

pub(crate) async fn qmd(
    host_context: &Value,
    origin: (&Git, &Path, &str),
    input: &ReviewInput,
    env: &ChildEnv,
    cancel: &CancellationToken,
) -> io::Result<QmdRetrieval> {
    let input = input.clone();
    let env = env.clone();
    let host_context = host_context.clone();
    let (git, root, repo) = (origin.0.clone(), origin.1.to_owned(), origin.2.to_owned());
    let result = super::cancellation::context_worker(cancel, move |token| {
        let cancelled = || token.is_cancelled();
        let scope = match QmdScope::resolve(
            &host_context,
            &git,
            &root,
            Some(&repo),
            GitOptions {
                cancelled: Some(&cancelled),
                timeout: Some(QMD_TIMEOUT),
                ..Default::default()
            },
            &env,
        ) {
            Ok(scope) => scope,
            Err(error) => return Ok(qmd_without_evidence(error.status)),
        };
        qmd_retrieve(
            &input,
            QmdOptions {
                scope: &scope,
                executable: OsStr::new("qmd"),
                env: &env,
                timeout: QMD_TIMEOUT,
                cancelled: Some(&|| token.is_cancelled()),
            },
        )
    })
    .await;
    match result {
        Err(error) if !cancel.is_cancelled() && error.kind() != io::ErrorKind::Interrupted => {
            Ok(qmd_without_evidence(QmdStatus::Unavailable))
        }
        other => other,
    }
}

fn qmd_without_evidence(status: QmdStatus) -> QmdRetrieval {
    let mut retrieval = QmdRetrieval::default();
    retrieval.report.status = status;
    retrieval
}

pub(crate) async fn risk(
    input: &ReviewInput,
    provider: &Arc<dyn ContextProvider>,
    classifications: &BTreeMap<String, crate::input::selection::FileClassification>,
    cancel: &CancellationToken,
) -> io::Result<crate::stages::risk::RiskStageResult> {
    let input = input.clone();
    let provider = provider.clone();
    let classifications = classifications.clone();
    super::cancellation::context_worker(cancel, move |token| {
        Ok(crate::stages::risk::run_risk_stage_cancelled(
            &input,
            &*provider,
            Some(&classifications),
            Some(&|| token.is_cancelled()),
        ))
    })
    .await
}

pub(crate) async fn callers(
    git: &Git,
    prepared: &PreparedInput,
    input: &ReviewInput,
    chunks: &mut [ReviewChunk],
    provider: Option<&Arc<dyn ContextProvider>>,
    risk_report: Option<&RiskReport>,
    cancel: &CancellationToken,
) -> Result<BTreeMap<String, PackCallerEvidence>, GitError> {
    let git = if prepared.git().is_pull_request() {
        prepared.git().clone()
    } else {
        git.clone()
    };
    let input = input.clone();
    let reviewed_tree = prepared.reviewed_tree.clone();
    let provider = provider.cloned();
    let risk_report = risk_report.cloned();
    let mut collected = chunks.to_vec();
    let (collected, evidence) = super::cancellation::context_worker(cancel, move |token| {
        let lookup = |request: EvidenceRequest<'_>| {
            provider
                .as_ref()
                .expect("enabled provider")
                .caller_evidence(EvidenceRequest {
                    risk_report: risk_report.as_ref(),
                    ..request
                })
                .map_err(|_| {
                    if token.is_cancelled() {
                        GitError::Cancelled
                    } else {
                        io::Error::other("caller evidence unavailable").into()
                    }
                })
        };
        let evidence = enrich_caller_context_for_input(
            &git,
            &input,
            &reviewed_tree,
            &mut collected,
            GitOptions {
                cancelled: Some(&|| token.is_cancelled()),
                ..Default::default()
            },
            provider
                .as_ref()
                .map(|_| &lookup as &crate::input::git::callers::CallerLookup<'_>),
        )
        .map_err(io::Error::other)?;
        Ok((collected, evidence))
    })
    .await
    .map_err(|error| {
        if cancel.is_cancelled() {
            GitError::Cancelled
        } else {
            error.into()
        }
    })?;
    for (chunk, collected) in chunks.iter_mut().zip(collected) {
        *chunk = collected;
    }
    Ok(chunks
        .iter()
        .zip(evidence)
        .filter_map(|(chunk, evidence)| {
            let evidence = evidence?;
            Some((chunk.chunk.wire.id.clone(), evidence.into_pack()))
        })
        .collect())
}

pub(crate) fn custom_agents(
    repo: &Value,
    reviewed_root: &Path,
    warn: &dyn Fn(&str),
) -> io::Result<ResolvedCustomAgents> {
    let Some(agents) = repo.get("agents") else {
        return Ok(ResolvedCustomAgents::default());
    };
    let agents: Vec<CustomAgent> = serde_json::from_value(agents.clone())?;
    let resolved = resolve_custom_agents(&agents, reviewed_root)?;
    for diagnostic in &resolved.diagnostics {
        let action = if diagnostic.code == CustomAgentDiagnosticCode::InstructionsTruncated {
            "limited"
        } else {
            "skipped"
        };
        warn(&format!(
            "Custom agent {} {action}: {}",
            diagnostic.name, diagnostic.message
        ));
    }
    Ok(resolved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::RefCell;

    #[test]
    fn custom_agent_diagnostics_distinguish_truncation_and_omission() {
        let root = tempfile::tempdir().unwrap();
        let warnings = RefCell::new(Vec::new());
        let resolved = custom_agents(
            &json!({"agents": [
                {"name": "Large", "instructions": "é".repeat(10_001)},
                {"name": "Missing", "file": "missing.md"}
            ]}),
            root.path(),
            &|msg| warnings.borrow_mut().push(msg.to_owned()),
        )
        .unwrap();
        assert_eq!(resolved.agents.len(), 1);
        assert_eq!(resolved.agents[0].name, "Large");
        assert_eq!(resolved.agents[0].instructions.chars().count(), 10_000);
        assert!(crate::rules::custom_agents::matches_custom_agent(
            &resolved.agents[0],
            &["api.ts".into()]
        ));
        let warnings = warnings.into_inner();
        assert_eq!(warnings.len(), 2);
        assert!(
            warnings[0].contains("Large")
                && warnings[0].contains("truncated")
                && !warnings[0].contains("skipped")
        );
        assert!(warnings[1].contains("Missing skipped") && warnings[1].contains("missing"));
    }
}
