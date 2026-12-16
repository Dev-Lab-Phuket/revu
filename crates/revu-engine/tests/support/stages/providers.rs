use std::path::Path;

use revu_core::types::{ReviewInput, RiskReport};
use revu_engine::{
    context::provider::{Availability, ContextProvider},
    input::{
        git::{
            Git, GitOptions,
            callers::{CallerEvidence, EvidenceRequest},
        },
        pr_provider::{PrInfo, PrRef, ProviderError, VcsProvider},
    },
};

pub struct FakeContext {
    pub risk: RiskReport,
}

impl ContextProvider for FakeContext {
    fn name(&self) -> &'static str {
        "fixture"
    }
    fn tool_hints(&self) -> &'static str {
        "fixture hints"
    }
    fn risk_report(&self, _: &ReviewInput) -> Result<RiskReport, ProviderError> {
        Ok(self.risk.clone())
    }
    fn caller_evidence(&self, _: EvidenceRequest<'_>) -> Result<CallerEvidence, ProviderError> {
        Err("fixture has no caller evidence".into())
    }
    fn excerpt(&self, _: &Path, _: &str, _: u64, _: u64) -> Result<String, ProviderError> {
        Err("fixture has no source excerpt".into())
    }
    fn check(&self, _: &Path) -> Availability {
        Availability {
            ok: true,
            detail: "fixture",
        }
    }
}

pub struct FakePrProvider(pub PrInfo);

impl VcsProvider for FakePrProvider {
    fn pr_info(&self, reference: &PrRef) -> Result<PrInfo, ProviderError> {
        if reference.repo == self.0.repo && reference.number == self.0.number {
            Ok(self.0.clone())
        } else {
            Err("unexpected fixture PR".into())
        }
    }

    fn checkout_worktree(
        &self,
        _: &PrInfo,
        _: &Path,
        _: &Path,
        _: &Git,
        _: GitOptions<'_>,
    ) -> Result<(), ProviderError> {
        Err("fixture does not materialize PR checkouts".into())
    }
}
