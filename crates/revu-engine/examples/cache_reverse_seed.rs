//! Write a completed offline reviewer group for the TypeScript reverse-parity check.

#[allow(dead_code)]
mod cache_support {
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/cache_support/mod.rs"
    ));
}

use std::{collections::BTreeMap, path::PathBuf, time::Duration};

use cache_support::*;
use revu_core::{
    runner::RunUsage,
    types::{Billing, Verdict},
};
use revu_engine::{
    cli::{
        local_cache::{
            PersistLocalCache, build_cache_for_runner, documentation_contributors,
            persist_cache_for_runner, prepare_cache_for_runner,
        },
        local_cache_fresh::BuildFreshCacheGroups,
    },
    output::documentation::{
        DocumentationCandidateKind, DocumentationCandidateRecord, DocumentationContributor,
        documentation_candidate_digest, documentation_receipt_digest, inventory_group_id,
    },
    runner::{
        contracts::{BoxFuture, RunFailure, RunMeta, RunOptions, RunResult, Runner},
        decision::DecisionCancellation,
        routing::RouteError,
    },
    stages::{
        review::{ReviewRouting, ReviewRunOptions, ReviewStageResult, run_configured_reviews},
        verify::{
            VerificationDocumentation, VerifyDisposition, VerifyKind, VerifySource,
            VerifyStageResult, VerifyVerdict, assess_verdict,
        },
    },
    state::StateDb,
};
use tokio_util::sync::CancellationToken;

const REVIEW_RESPONSE: &str = r#"<!-- lenses -->
contracts: checked, none
lifecycle: checked, none
error flow: checked, none
placeholders/drift: checked, none
persistence: checked, none
concurrency/ordering: checked, none
inputs and boundaries: checked, 00000000-0000-4000-8000-000000000001
<!-- /lenses -->
```json
[{
  "id": "00000000-0000-4000-8000-000000000001",
  "file": "src/a.ts", "line": 10, "end_line": 11,
  "source": "correctness", "kind": "bug", "severity": "high",
  "title": "Rust fixture finding", "body": "Rust fixture evidence", "confidence": 1,
  "fingerprint": "ffffffffffffffffffffffffffffffffffffffff", "verdict": "n/a"
}]
```"#;

struct OfflineReviewer(usize);

impl Runner for OfflineReviewer {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
        Ok(())
    }
    fn signature(&self, model: &str, agent: &str) -> Option<String> {
        signature(model, agent).unwrap()
    }
    fn execution_signature(&self, model: &str, agent: &str) -> Option<String> {
        self.signature(model, agent)
    }
    fn billing_for_model(&self, _: &str) -> Option<Billing> {
        None
    }
    fn run<'a>(&'a mut self, _: RunOptions<'a>) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        self.0 += 1;
        Box::pin(async {
            Ok(RunResult {
                text: REVIEW_RESPONSE.into(),
                meta: RunMeta {
                    steps: 1,
                    usage: RunUsage {
                        input: 12,
                        cache_read: 3,
                        cache_write: 2,
                        output: 8,
                        reasoning: 4,
                        turns: 1,
                        first_turn_cache_read: None,
                    },
                    ..RunMeta::default()
                },
            })
        })
    }
}

// Supply settled verifier and inventory evidence without invoking a model. The
// proposal builder still checks it against the production review attribution.
fn verification_fixture(
    review: &ReviewStageResult,
) -> Result<VerifyStageResult, Box<dyn std::error::Error>> {
    let [canonical] = review.findings.as_slice() else {
        return Err("expected one canonical fixture finding".into());
    };
    let rows = documentation_contributors(review);
    let [row] = rows.as_slice() else {
        return Err("expected one fixture contributor".into());
    };
    if row.ineligible || row.canonical_finding.as_ref() != Some(canonical) {
        return Err("invalid fixture contributor".into());
    }
    let raw = row.finding.clone();
    let verdict = VerifyVerdict {
        id: canonical.id.clone(),
        verdict: Verdict::Real,
        reason: "confirmed offline".into(),
        line: canonical.line,
        reason_source: None,
        evidence_claims: None,
        documentation: None,
    };
    let assessed = assess_verdict(canonical, &verdict).ok_or("invalid fixture range")?;
    let record = DocumentationCandidateRecord {
        candidate_id: "rust-fixture-documentation".into(),
        group_id: inventory_group_id(&raw),
        digest: documentation_candidate_digest(&assessed),
        receipt_digest: documentation_receipt_digest(&assessed),
        canonical_finding_id: canonical.id.clone(),
        finding: assessed.clone(),
        occurrences: vec![DocumentationContributor {
            raw_id: row.raw_id.clone(),
            finding: raw,
        }],
        kind: DocumentationCandidateKind::RepositoryOnly,
        claims: vec![],
        complete: true,
        suppression_reason: None,
        suppression_diagnostic_reason: None,
    };
    Ok(VerifyStageResult {
        findings: vec![assessed],
        dispositions: BTreeMap::from([(
            canonical.id.clone(),
            VerifyDisposition {
                source: VerifySource::Runner,
                kind: VerifyKind::Real,
                verdict: Some(verdict.verdict),
                reason: Some(verdict.reason),
                line: Some(verdict.line),
                successful: true,
                cache_eligible: true,
            },
        )]),
        documentation: VerificationDocumentation {
            candidates: vec![record],
            ..VerificationDocumentation::default()
        },
        ..VerifyStageResult::default()
    })
}

#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args_os()
        .nth(1)
        .map(PathBuf::from)
        .ok_or("usage: cache_reverse_seed NEW_DB")?;
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)?;
    let state = StateDb::open(path)?;
    let input = review_input(10);
    let profile = profile();
    let rules = BTreeMap::new();
    let chunks = chunks(&input, &rules);
    let routing = ReviewRouting::default();
    let decision = DecisionCancellation::default();
    let cancel = CancellationToken::new();
    let tasks_for_cache = tasks(&chunks, &profile, &routing, &decision).await;
    let mut runner = OfflineReviewer(0);
    let mut args = args(&input, &rules, &profile, &state, &cancel);
    args.fresh = true;
    let cache = prepare_cache_for_runner(&tasks_for_cache, &args, &runner, |warning| {
        eprintln!("{warning}")
    })?;
    let review_tasks = tasks(&chunks, &profile, &routing, &decision).await;
    let review = run_configured_reviews(
        review_tasks,
        &mut [&mut runner],
        &ReviewRunOptions {
            input: &input,
            rules: &rules,
            profile: &profile,
            pack: args.context,
            run_id: Some("rust-cache-fixture"),
            cancel: &cancel,
            timeout: Duration::from_secs(1),
            max_parallel: Some(1),
            reused: Some(&cache.reused_tasks),
            build_pack: None,
            on_reviewer_output: None,
        },
    )
    .await?;
    if runner.0 != 1 || !review.complete {
        return Err("expected one complete offline reviewer group".into());
    }
    let verify = verification_fixture(&review)?;
    let completion = build_cache_for_runner(
        &cache,
        &BuildFreshCacheGroups {
            repo: &input.repo,
            run_id: "rust-cache-fixture",
            created_at: STAMP,
            review: &review,
            verify: &verify,
            execution_signature: None,
            cancel: &cancel,
        },
        &runner,
    )?;
    if completion.proposals.len() != 1 {
        return Err(format!("no Rust proposal: {:?}", completion.rejections).into());
    }
    let group = &completion.proposals[0].group;
    if group.candidates.len() != 1 || group.documentation.candidates.len() != 1 {
        return Err("expected a ranged finding and its documentation candidate".into());
    }
    let accounting = persist_cache_for_runner(
        &cache,
        &PersistLocalCache {
            repo: &input.repo,
            run_id: "rust-cache-fixture",
            created_at: STAMP,
            completion: &completion,
            state: &state,
            configured_signature: None,
            execution_signature: None,
            cancel: &cancel,
        },
        &runner,
        |warning| eprintln!("{warning}"),
    )?;
    if accounting.cache.written != Some(1) {
        return Err(format!("Rust cache write failed: {:?}", accounting.cache).into());
    }
    state
        .connection()
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
    Ok(())
}
