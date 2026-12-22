use std::collections::BTreeMap;

use revu_core::types::{Finding, FindingKind, FindingSource, Severity, Verdict};
use serde::Deserialize;
use serde_json::json;

use crate::{
    hosted::contracts::{HostedError, HostedResult, valid_source_path},
    runner::json_fence::extract_fenced_json,
};

const INVALID: HostedError = HostedError("invalid hosted model output");
const MAX_FINDINGS: usize = 12;
const MAX_TITLE: usize = 160;
const MAX_BODY: usize = 800;
const MAX_REASON: usize = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Candidate {
    kind: FindingKind,
    severity: Severity,
    file: String,
    line: u32,
    title: String,
    body: String,
    confidence: f64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    id: String,
    line: u32,
    verdict: Verdict,
    reason: String,
}

pub(super) fn review_prompt(diff: &str) -> String {
    json!({"diff": diff}).to_string()
}

pub(super) fn verifier_prompt(diff: &str, candidates: &[Finding]) -> String {
    let candidates: Vec<_> = candidates
        .iter()
        .map(|f| {
            json!({
                "id": f.id, "kind": f.kind, "severity": f.severity, "file": f.file,
                "line": f.line, "title": f.title, "body": f.body,
            })
        })
        .collect();
    json!({"diff": diff, "candidates": candidates}).to_string()
}

fn parse<T: for<'de> Deserialize<'de>>(text: &str) -> HostedResult<Vec<T>> {
    let json = extract_fenced_json(text, true, false).ok_or(INVALID)?;
    serde_json::from_str(json).map_err(|_| INVALID)
}

pub(super) fn candidates(text: &str) -> HostedResult<Vec<Finding>> {
    let candidates = parse::<Candidate>(text)?;
    if candidates.len() > MAX_FINDINGS {
        return Err(INVALID);
    }
    candidates
        .into_iter()
        .enumerate()
        .map(|(index, candidate)| {
            if !valid_source_path(&candidate.file)
                || candidate.line == 0
                || candidate.title.is_empty()
                || candidate.title.len() > MAX_TITLE
                || candidate.body.is_empty()
                || candidate.body.len() > MAX_BODY
                || !(0.0..=1.0).contains(&candidate.confidence)
                || !matches!(
                    candidate.kind,
                    FindingKind::Bug | FindingKind::Security | FindingKind::TestGap
                )
            {
                return Err(INVALID);
            }
            Ok(Finding {
                id: format!("hosted-{}", index + 1),
                source: FindingSource::Correctness,
                kind: candidate.kind,
                severity: candidate.severity,
                file: candidate.file,
                line: u64::from(candidate.line),
                end_line: None,
                rule_id: None,
                title: candidate.title,
                body: candidate.body,
                suggestion: None,
                suggestion_base: None,
                confidence: candidate.confidence,
                verdict: Verdict::Unsure,
                fingerprint: None,
                custom_agent_name: None,
                seen_in: None,
                verifier_reason: None,
            })
        })
        .collect()
}

pub(super) fn verify(text: &str, findings: &mut [Finding]) -> HostedResult<()> {
    let decisions = parse::<Decision>(text)?;
    if decisions.len() != findings.len() {
        return Err(INVALID);
    }
    let mut by_id = BTreeMap::new();
    for decision in decisions {
        if decision.verdict == Verdict::NA
            || decision.reason.is_empty()
            || decision.reason.len() > MAX_REASON
            || by_id
                .insert(
                    decision.id,
                    (decision.line, decision.verdict, decision.reason),
                )
                .is_some()
        {
            return Err(INVALID);
        }
    }
    for finding in findings {
        let (line, verdict, reason) = by_id.remove(&finding.id).ok_or(INVALID)?;
        if u64::from(line) != finding.line {
            return Err(INVALID);
        }
        finding.verdict = verdict;
        finding.verifier_reason = Some(reason);
    }
    Ok(())
}
