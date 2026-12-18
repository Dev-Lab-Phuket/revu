//! Bounded context evidence. Checkout ownership stays with input preparation.

use crate::input::{
    git::callers::{CallerEvidence, EvidenceRequest},
    pr_provider::ProviderError,
};
use revu_core::types::{ReviewInput, RiskReport, Status};
use std::path::Path;

pub const PROVIDER_READ_CAP_BYTES: usize = 1024 * 1024;
pub const LEAN_CTX_HINTS: &str = "GitNexus provider hints: cheapest first: lean-ctx signatures, lines:N-M, and search each cost 1 weighted read unit; full-file reads cost 3. Use GitNexus impact/routes/tool maps/shape checks only for reviewed diff questions and keep MCP calls read-only and bounded.";

pub trait ContextProvider: Send + Sync {
    fn name(&self) -> &'static str;
    fn tool_hints(&self) -> &'static str;
    fn risk_report(&self, input: &ReviewInput) -> Result<RiskReport, ProviderError>;
    fn risk_report_cancelled(
        &self,
        input: &ReviewInput,
        cancelled: Option<&dyn Fn() -> bool>,
    ) -> Result<RiskReport, ProviderError> {
        super::process::check(cancelled)?;
        let report = self.risk_report(input)?;
        super::process::check(cancelled)?;
        Ok(report)
    }
    fn caller_evidence(
        &self,
        request: EvidenceRequest<'_>,
    ) -> Result<CallerEvidence, ProviderError>;
    fn excerpt(
        &self,
        cwd: &Path,
        file: &str,
        line: u64,
        radius: u64,
    ) -> Result<String, ProviderError>;
    fn check(&self, cwd: &Path) -> Availability;
}

#[derive(Debug, PartialEq, Eq)]
pub struct Availability {
    pub ok: bool,
    pub detail: &'static str,
}

pub(crate) fn unavailable(summary: &str, note: impl Into<String>) -> RiskReport {
    RiskReport {
        entries: Vec::new(),
        summary: summary.into(),
        status: Status::Unavailable,
        notes: Some(vec![note.into()]),
    }
}

pub fn bound_provider_text(mut value: String, max: usize) -> String {
    if value.len() <= max {
        return value;
    }
    let note = format!("\n[truncated: provider output exceeded {max} bytes]");
    if note.len() >= max {
        return note[..max].into();
    }
    let end = value.floor_char_boundary(max - note.len());
    value.truncate(end);
    value.push_str(&note);
    value
}
