//! Optional review context selected by the validated host and repository configuration.
use std::{collections::BTreeMap, ffi::OsStr, io, path::Path};

use revu_core::{
    child_env::ChildEnv,
    types::{ReviewInput, Status},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::{
    context::{
        ContextProvider,
        qmd::{QMD_TIMEOUT, QmdEvidence, QmdOptions, qmd_evidence},
    },
    input::{
        chunk::{CallerStatus, ReviewChunk},
        git::{
            Git, GitError, GitOptions,
            callers::{EvidenceRequest, enrich_caller_context},
            local::PreparedInput,
        },
        pack::PackCallerEvidence,
    },
    rules::custom_agents::{CustomAgent, ResolvedCustomAgents, resolve_custom_agents},
};

pub(crate) async fn qmd(
    enabled: bool,
    input: &ReviewInput,
    env: &ChildEnv,
    cancel: &CancellationToken,
    warn: &dyn Fn(&str),
) -> io::Result<Option<QmdEvidence>> {
    if !enabled {
        return Ok(None);
    }
    let input = input.clone();
    let env = env.clone();
    let (evidence, diagnostics) = super::cancellation::context_worker(cancel, move |token| {
        let mut diagnostics = Vec::new();
        let evidence = qmd_evidence(
            &input,
            QmdOptions {
                executable: OsStr::new("qmd"),
                env: &env,
                timeout: QMD_TIMEOUT,
                cancelled: Some(&|| token.is_cancelled()),
            },
            |message| diagnostics.push(message.to_owned()),
        )?;
        Ok((evidence, diagnostics))
    })
    .await?;
    for message in diagnostics {
        warn(&message);
    }
    Ok(evidence)
}

pub(crate) fn callers(
    git: &Git,
    prepared: &PreparedInput,
    chunks: &mut [ReviewChunk],
    provider: Option<&dyn ContextProvider>,
    cancel: &CancellationToken,
) -> Result<BTreeMap<String, PackCallerEvidence>, GitError> {
    let lookup = |request: EvidenceRequest<'_>| {
        provider
            .expect("enabled provider")
            .caller_evidence(request)
            .map_err(|_| io::Error::other("caller evidence unavailable").into())
    };
    let evidence = enrich_caller_context(
        git,
        prepared,
        chunks,
        GitOptions {
            cancelled: Some(&|| cancel.is_cancelled()),
            ..Default::default()
        },
        provider.map(|_| &lookup as &crate::input::git::callers::CallerLookup<'_>),
    )?;
    Ok(chunks
        .iter()
        .zip(evidence)
        .filter_map(|(chunk, evidence)| {
            let evidence = evidence?;
            Some((
                chunk.chunk.wire.id.clone(),
                PackCallerEvidence {
                    status: match evidence.status {
                        CallerStatus::Ok => Status::Ok,
                        CallerStatus::Partial => Status::Partial,
                        CallerStatus::Unavailable => Status::Unavailable,
                    },
                    symbols: evidence.symbols,
                },
            ))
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
        warn(&format!(
            "Custom agent {} skipped: {}",
            diagnostic.name, diagnostic.message
        ));
    }
    Ok(resolved)
}
