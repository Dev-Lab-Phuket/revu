//! Shared review stage dispatch. Adapters supply mode-specific I/O and event sinks.

use std::{
    collections::{HashMap, HashSet},
    time::Duration,
};

use revu_core::types::ReviewInput;
use tokio_util::sync::CancellationToken;

use crate::{
    cli::local_cache::{LocalCachePlan, MergedFindings, merge_findings},
    runner::contracts::{RunFailure, Runner},
    stages::{
        equivalence::EquivalenceRunOptions,
        filter::FilterInput,
        finding_equivalence::{
            DuplicateCheck, DuplicateCheckError, EquivalenceEligibility, EquivalenceExecution,
            coordinate_finding_equivalence,
        },
        review::ReviewStageResult,
        verify::VerifyStageResult,
        walkthrough::{WalkthroughResult, run_comparison_walkthrough},
    },
    tools::policy::ToolPolicy,
};

pub(crate) struct ReviewPipeline<'a> {
    pub input: &'a ReviewInput,
    pub model: &'a str,
    pub timeout: Duration,
    pub cancel: &'a CancellationToken,
}

impl ReviewPipeline<'_> {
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
        verified: &VerifyStageResult,
        fresh: Option<crate::output::documentation::DocumentationInventoryResult>,
        require_fresh: bool,
    ) -> (MergedFindings, super::documentation::QualifiedDocumentation) {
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
