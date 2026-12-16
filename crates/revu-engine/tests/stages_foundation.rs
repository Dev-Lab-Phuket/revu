mod support {
    pub mod stages;
}

use revu_core::types::{StaticCheckStat, StaticResult};
use revu_engine::{runner::registry::framed_digest, stages::prompts};
use sha2::{Digest, Sha256};
use support::stages::foundation_fixture;

#[test]
fn stages_pack_review_reference_prompts_and_pack_bytes() {
    let fixture = foundation_fixture();
    let assets = [
        ("correctness", prompts::CORRECTNESS),
        ("docs-contract", prompts::DOCS_CONTRACT),
        ("documentation-inventory", prompts::DOCUMENTATION_INVENTORY),
        (
            "documentation-inventory-retry",
            prompts::DOCUMENTATION_INVENTORY_RETRY,
        ),
        ("finding-schema", prompts::FINDING_SCHEMA),
        ("gate", prompts::GATE),
        ("guidelines", prompts::GUIDELINES),
        ("input-pack", prompts::INPUT_PACK),
        ("maintainability", prompts::MAINTAINABILITY),
        ("producer-consumer", prompts::PRODUCER_CONSUMER),
        ("review-repair", prompts::REVIEW_REPAIR),
        ("security", prompts::SECURITY),
        ("security-lens", prompts::SECURITY_LENS),
        ("verify-batch", prompts::VERIFY_BATCH),
        ("verify-equivalence", prompts::VERIFY_EQUIVALENCE),
        ("verify-retry", prompts::VERIFY_RETRY),
        ("walkthrough", prompts::WALKTHROUGH),
    ];
    for (name, contents) in assets {
        assert_eq!(
            format!("{:x}", Sha256::digest(contents)),
            fixture["prompts"][name],
            "{name}"
        );
    }
    assert_eq!(
        framed_digest(
            "prompt",
            [
                "input-pack",
                prompts::INPUT_PACK,
                prompts::FINDING_SCHEMA,
                prompts::PRODUCER_CONSUMER,
                "renderer-v2"
            ]
            .map(str::as_bytes)
        ),
        fixture["pack"]["promptDigest"]
    );
    let pack = fixture["pack"]["text"].as_str().unwrap();
    assert!(pack.starts_with(fixture["pack"]["prefix"].as_str().unwrap()));
    assert_eq!(
        framed_digest("prompt", [pack.as_bytes()]),
        fixture["pack"]["textDigest"]
    );
}

#[test]
fn stages_gate_verify_reference_gate_prompt_hash_uses_raw_bytes() {
    let fixture = foundation_fixture();
    let signature = fixture["gate"]["signature"].as_str().unwrap();
    let hash = Sha256::new()
        .chain_update(prompts::GATE)
        .chain_update([0])
        .chain_update(signature)
        .finalize();
    assert_eq!(format!("{hash:x}"), fixture["gate"]["promptHash"]);
}

#[test]
fn stages_static_reference_evidence_and_projection_wire_shapes() {
    let fixture = foundation_fixture();
    let results: Vec<StaticResult> =
        serde_json::from_value(fixture["static"]["results"].clone()).unwrap();
    let projection: Vec<StaticCheckStat> =
        serde_json::from_value(fixture["static"]["projection"].clone()).unwrap();
    assert_eq!(
        serde_json::to_value(results).unwrap(),
        fixture["static"]["results"]
    );
    assert_eq!(
        serde_json::to_value(projection).unwrap(),
        fixture["static"]["projection"]
    );
}

#[tokio::test]
async fn stages_documentation_equivalence_offline_runner_replays_reference_walkthrough_response() {
    use revu_engine::runner::contracts::{RunOptions, Runner};
    use std::time::Duration;
    use support::stages::FakeRunner;
    use tokio_util::sync::CancellationToken;

    let fixture = foundation_fixture();
    let text = fixture["walkthrough"]["text"].as_str().unwrap();
    let mut runner = FakeRunner::new([FakeRunner::text(text)]);
    let result = runner
        .run(RunOptions {
            model: "fixture/model",
            agent: "reviewer",
            prompt: prompts::WALKTHROUGH,
            max_turns: Some(1),
            tool_budget: Some(0),
            timeout: Duration::from_secs(1),
            finalize_on_limit: false,
            transport_retries: false,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
            cancel: &CancellationToken::new(),
        })
        .await
        .unwrap();
    assert_eq!(runner.calls.len(), 1);
    assert_eq!(runner.calls[0].prompt, prompts::WALKTHROUGH);
    assert_eq!(result.text, text);
    runner.assert_consumed();
}
