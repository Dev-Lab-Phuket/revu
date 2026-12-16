use std::collections::{BTreeMap, BTreeSet};

use revu_core::types::{CacheAccounting, CacheFailure, CacheFailurePhase, CacheStatus};
use tokio_util::sync::CancellationToken;

use super::{
    CacheCancelled, LocalCacheGroup, LocalCachePlan, SignatureFor, bind_hit, cache_signature,
    check_cancel, count,
};
use crate::cli::local_cache_fresh::FreshCacheGroups;
use crate::state::db::chunk_cache::{CacheState, ChunkResult};

pub struct PersistLocalCache<'a> {
    pub repo: &'a str,
    pub run_id: &'a str,
    pub created_at: &'a str,
    pub completion: &'a FreshCacheGroups,
    pub state: &'a dyn CacheState,
    pub configured_signature: Option<&'a SignatureFor<'a>>,
    pub execution_signature: Option<&'a SignatureFor<'a>>,
    pub cancel: &'a CancellationToken,
}

pub fn persist_local_cache(
    plan: &LocalCachePlan<'_, '_>,
    args: &PersistLocalCache<'_>,
    warn: impl FnOnce(&str),
) -> Result<CacheAccounting, CacheCancelled> {
    let mut accounting = plan.accounting.clone();
    if !plan.active {
        return Ok(accounting);
    }
    check_cancel(args.cancel)?;
    let hits: BTreeSet<_> = plan.hits.iter().map(|hit| hit.key.as_str()).collect();
    let groups: Vec<_> = plan
        .groups
        .iter()
        .filter(|g| !hits.contains(g.key.as_str()))
        .collect();
    if groups.is_empty() {
        return Ok(accounting);
    }
    let mut keys = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    for group in &groups {
        if !keys.insert(group.key.as_str()) {
            duplicates.insert(group.key.as_str());
        }
    }
    let mut proposals = BTreeMap::new();
    let mut unknown = 0;
    for proposal in &args.completion.proposals {
        if !keys.contains(proposal.chunk_key.as_str()) {
            unknown += 1;
        } else if proposals
            .insert(proposal.chunk_key.as_str(), proposal)
            .is_some()
        {
            duplicates.insert(proposal.chunk_key.as_str());
        }
    }
    if unknown != 0 {
        warn(&format!(
            "local cache: rejected {unknown} unplanned proposal{}",
            if unknown == 1 { "" } else { "s" }
        ));
    }
    let mut rejected = Vec::new();
    let mut written = 0;
    let mut failure = None;
    for group in groups {
        check_cancel(args.cancel)?;
        let proposal = proposals.get(group.key.as_str()).copied();
        let mismatch = args
            .completion
            .rejections
            .get(&group.group_id)
            .map(String::as_str)
            .or_else(|| {
                duplicates
                    .contains(group.key.as_str())
                    .then_some("proposal mismatch: duplicate chunk_key")
            })
            .or_else(|| proposal_mismatch(group, proposal, args));
        if let Some(reason) = mismatch {
            rejected.push(reason.to_owned());
            continue;
        }
        let (Some(configured), Some(execution)) =
            (args.configured_signature, args.execution_signature)
        else {
            rejected.push(
                if args.configured_signature.is_none() {
                    "direct signature unavailable"
                } else {
                    "backend signature invalid"
                }
                .into(),
            );
            continue;
        };
        let mut phase = CacheFailurePhase::Signature;
        let result = (|| {
            let model = group.task.config.model;
            let configured = cache_signature(configured, model, &group.verifier_model)?;
            let actual = cache_signature(execution, model, &group.verifier_model)?;
            if args.cancel.is_cancelled() {
                return Ok(None);
            }
            if configured.is_none() {
                return Ok(Some("backend signature unavailable"));
            }
            if configured.as_deref() != Some(&group.engine_digest)
                || actual.as_deref() != Some(&group.engine_digest)
            {
                return Ok(Some("backend signature invalid"));
            }
            phase = CacheFailurePhase::Write;
            args.state
                .put_verified_chunk_result(proposal.expect("bindings validated"))?;
            Ok::<_, crate::state::db::chunk_cache::ChunkCacheError>(None)
        })();
        check_cancel(args.cancel)?;
        match result {
            Ok(Some(reason)) => rejected.push(reason.into()),
            Ok(None) => written += 1,
            Err(error) => {
                failure.get_or_insert(CacheFailure {
                    phase,
                    cause: error.cause(),
                });
                rejected.push("backend failure".into());
            }
        }
    }
    accounting.cache.status = match (written, rejected.is_empty()) {
        (0, _) => CacheStatus::Skipped,
        (_, true) => CacheStatus::Written,
        (_, false) => CacheStatus::Partial,
    };
    accounting.cache.reason = (written == 0 && rejected.len() == 1).then(|| rejected[0].clone());
    accounting.cache.written = Some(written);
    accounting.cache.rejected = Some(rejected.len() as u64);
    accounting.cache.rejections = Some(count(rejected));
    accounting.cache.failure = failure;
    Ok(accounting)
}

fn proposal_mismatch(
    group: &LocalCacheGroup<'_, '_>,
    proposal: Option<&ChunkResult>,
    args: &PersistLocalCache<'_>,
) -> Option<&'static str> {
    let Some(proposal) = proposal else {
        return Some("proposal mismatch: missing");
    };
    if proposal.repo != args.repo {
        Some("proposal mismatch: repository")
    } else if proposal.run_id != args.run_id {
        Some("proposal mismatch: run_id")
    } else if proposal.created_at != args.created_at {
        Some("proposal mismatch: created_at")
    } else if proposal.group.sample_count != 1 {
        Some("proposal mismatch: sample_count")
    } else if proposal.group.documentation_binding != group.documentation_binding {
        Some("proposal mismatch: documentation")
    } else if proposal.key_components.as_ref() != Some(&group.key_components)
        || bind_hit(proposal, group, args.repo).is_none()
    {
        Some("rebase")
    } else {
        None
    }
}
