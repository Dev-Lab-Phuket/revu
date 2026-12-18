//! Shared plan-cap presentation for review commands.

use crate::input::{
    chunk::ReviewChunk,
    pack::{InputPackContext, effective_tool_read_budget},
};
use revu_core::types::{EffectiveProfile, FindingSource, ReviewInput, Reviewer};
use std::collections::BTreeMap;

pub fn plan_cap_text(
    input: &ReviewInput,
    chunks: &[ReviewChunk],
    profile: &EffectiveProfile,
    classifications: &BTreeMap<String, String>,
) -> String {
    let mut cap = None;
    for &reviewer in &profile.reviewers {
        let source = match reviewer {
            Reviewer::Correctness => FindingSource::Correctness,
            Reviewer::Guidelines => FindingSource::Guidelines,
            Reviewer::Security => FindingSource::Security,
            Reviewer::Maintainability => FindingSource::Maintainability,
        };
        let timeout = profile
            .task_timeout_ms
            .as_ref()
            .and_then(|samples| match reviewer {
                Reviewer::Correctness => Some(samples.correctness),
                Reviewer::Guidelines => Some(samples.guidelines),
                Reviewer::Security => Some(samples.security),
                Reviewer::Maintainability => samples.maintainability,
            })
            .unwrap_or(300_000);
        for chunk in chunks {
            let context = InputPackContext {
                chunk: Some(chunk),
                reviewer: Some(source),
                classifications: Some(classifications),
                ..InputPackContext::default()
            };
            let turns = profile
                .max_turns
                .as_ref()
                .and_then(|turns| turns.get(&reviewer))
                .copied()
                .unwrap_or_else(|| {
                    effective_tool_read_budget(input, &context, Some(profile)) as u64 + 5
                });
            let this = (turns, timeout);
            if cap.is_some_and(|prior| prior != this) {
                return "cap: varies".into();
            }
            cap = Some(this);
        }
    }
    cap.map_or_else(
        || "cap: varies".into(),
        |(turns, timeout)| format!("cap: {turns} turns / {} s", timeout as f64 / 1000.0),
    )
}
