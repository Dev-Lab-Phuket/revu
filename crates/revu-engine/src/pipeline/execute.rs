//! Shared review stage dispatch. Adapters supply mode-specific I/O and event sinks.

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    path::Path,
    time::Duration,
};

use revu_core::types::{CacheAccounting, Learning, ReviewInput};
use tokio_util::sync::CancellationToken;

use crate::{
    cli::{
        local_cache::{
            CacheCancelled, CachedReviewError, LocalCachePlan, MergedFindings, PersistLocalCache,
            build_cache_for_runner, documentation_contributors, merge_findings,
            persist_cache_for_runner, verify_cached_reviews,
        },
        local_cache_fresh::BuildFreshCacheGroups,
    },
    runner::{
        admission::AdmittedRunner,
        contracts::{RunFailure, Runner},
        direct::DirectRunner,
        routing::RouteError,
    },
    stages::{
        decision_coordinator::DecisionCoordinator,
        documentation::{
            InventoryBatchFailure, InventoryContributor, InventoryFailure, InventoryRun,
            documentation_inventory_task_count,
        },
        equivalence::EquivalenceRunOptions,
        filter::FilterInput,
        finding_equivalence::{
            DuplicateCheck, DuplicateCheckError, EquivalenceEligibility, EquivalenceExecution,
            coordinate_finding_equivalence,
        },
        review::ReviewStageResult,
        verify::{VerifyMemo, VerifyMemoContext, VerifyOptions, VerifyStageResult},
        walkthrough::{WalkthroughResult, run_comparison_walkthrough},
    },
    state::db::chunk_cache::CacheState,
    tools::policy::ToolPolicy,
};

use super::{contracts::Decisions, documentation, planned_cost::ReviewPlan};

/// Build cache writes from qualified findings, then persist using the same
/// observed execution signatures. Each adapter decides when writeback is safe.
pub(crate) fn write_review_cache(
    cache: &LocalCachePlan<'_, '_>,
    args: &BuildFreshCacheGroups<'_>,
    state: &dyn CacheState,
    runner: &dyn Runner,
    warn: &dyn Fn(&str),
) -> Result<CacheAccounting, CacheCancelled> {
    let completion = build_cache_for_runner(cache, args, runner)?;
    persist_cache_for_runner(
        cache,
        &PersistLocalCache {
            repo: args.repo,
            run_id: args.run_id,
            created_at: args.created_at,
            completion: &completion,
            state,
            configured_signature: None,
            execution_signature: None,
            cancel: args.cancel,
        },
        runner,
        warn,
    )
}

/// Reserve the post-review lanes from actual fresh review output. Adapters can
/// refuse the reservation or stop after inventory before dispatching verification.
pub(crate) struct ReviewFollowups {
    pub plan: ReviewPlan,
    contributors: Vec<InventoryContributor>,
}

impl ReviewFollowups {
    pub(crate) fn new(mut plan: ReviewPlan, review: &ReviewStageResult, scan: bool) -> Self {
        let contributors = if !scan && plan.verify && plan.fresh > 0 {
            documentation_contributors(review)
        } else {
            Vec::new()
        };
        plan.findings = review.findings.len();
        plan.inventory_runs = Some(documentation_inventory_task_count(&contributors));
        Self { plan, contributors }
    }

    pub(crate) fn requires_fresh_docs(&self) -> bool {
        !self.contributors.is_empty()
    }

    pub(crate) async fn inventory(
        &self,
        pipeline: &ReviewPipeline<'_>,
        runner: &AdmittedRunner<'_, DirectRunner>,
        settings: &documentation::Settings,
        root: &Path,
    ) -> Result<Option<InventoryAttempt>, RouteError> {
        if self.plan.inventory_runs == Some(0) {
            return Ok(None);
        }
        let (result, failures) = documentation::inventory(
            &mut runner.fork()?,
            &settings.inventory_options(&self.contributors, root, pipeline, "documentation"),
        )
        .await;
        Ok(Some(InventoryAttempt { result, failures }))
    }
}

pub(crate) struct InventoryAttempt {
    pub result: Result<InventoryRun, InventoryFailure>,
    pub failures: Vec<Option<InventoryBatchFailure>>,
}

impl InventoryAttempt {
    pub(crate) fn measured(&self) -> &InventoryRun {
        match &self.result {
            Ok(run) => run,
            Err(error) => &error.partial,
        }
    }
}

pub(crate) struct VerifyEvidence<'a> {
    pub learnings: &'a [Learning],
    pub tool_hints: &'a str,
    pub inventory: Option<&'a InventoryRun>,
    pub memo: Option<(&'a dyn VerifyMemo, &'a str)>,
    pub decision: Option<&'a DecisionCoordinator<'a>>,
    pub open_posted_fingerprints: Option<&'a BTreeSet<String>>,
}

pub(crate) struct ReviewPipeline<'a> {
    pub input: &'a ReviewInput,
    pub model: &'a str,
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
}

impl ReviewPipeline<'_> {
    pub(crate) async fn verify(
        &self,
        review: &ReviewStageResult,
        enabled: bool,
        runner: &AdmittedRunner<'_, DirectRunner>,
        evidence: VerifyEvidence<'_>,
    ) -> Result<VerifyStageResult, CachedReviewError> {
        let signature = runner.signature(self.model, "verifier");
        verify_cached_reviews(
            self.input,
            review,
            runner,
            &VerifyOptions {
                model: self.model,
                enabled,
                timeout: self.timeout,
                max_parallel: None,
                cancel: self.cancel,
                learnings: evidence.learnings,
                tool_hints: Some(evidence.tool_hints),
                documentation: evidence.inventory.map(|run| &run.inventory),
                memo: evidence
                    .memo
                    .zip(signature.as_deref())
                    .map(|((store, repo), model)| VerifyMemoContext { store, repo, model }),
                decision: Decisions::verify_prefilter(evidence.decision),
                open_posted_fingerprints: evidence.open_posted_fingerprints,
            },
        )
        .await
    }

    pub(crate) fn retain_verified_findings(verified: &mut VerifyStageResult) -> usize {
        let failed: HashSet<_> = verified
            .failures
            .iter()
            .flat_map(|failure| &failure.ids)
            .collect();
        verified
            .findings
            .retain(|finding| !failed.contains(&finding.id));
        verified.findings.len()
    }

    pub(crate) fn qualify(
        cache: &LocalCachePlan<'_, '_>,
        review: &ReviewStageResult,
        verified: &mut VerifyStageResult,
        inventory: Option<crate::output::documentation::DocumentationInventoryResult>,
        require_fresh: bool,
    ) -> (MergedFindings, super::documentation::QualifiedDocumentation) {
        let fresh =
            inventory.map(|inventory| documentation::verified_inventory(inventory, verified));
        let mut merged = merge_findings(
            cache,
            review,
            verified,
            super::equivalence::eligibility(review, verified),
        );
        let qualified = super::documentation::QualifiedDocumentation::new(
            fresh,
            std::mem::take(&mut merged.documentation),
            require_fresh,
            &mut merged.findings,
        );
        (merged, qualified)
    }

    pub(crate) async fn filter(
        &self,
        input: FilterInput<'_>,
        verify: bool,
        eligibility: &HashMap<String, EquivalenceEligibility>,
        policy: &ToolPolicy,
        runner: &mut dyn Runner,
        execution: &mut EquivalenceExecution<'_>,
    ) -> Result<DuplicateCheck, DuplicateCheckError> {
        coordinate_finding_equivalence(
            input,
            verify,
            eligibility,
            policy,
            runner,
            &EquivalenceRunOptions {
                model: self.model,
                timeout: self.timeout,
                variant: None,
                telemetry: None,
                cancel: self.cancel,
            },
            execution,
        )
        .await
    }

    pub(crate) async fn walkthrough(
        &self,
        runner: &mut dyn Runner,
    ) -> Result<WalkthroughResult, RunFailure> {
        run_comparison_walkthrough(self.input, runner, self.model, self.timeout, self.cancel).await
    }
}
