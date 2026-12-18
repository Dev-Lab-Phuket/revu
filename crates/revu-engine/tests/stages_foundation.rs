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
            revu_core::digest::lower_hex(&Sha256::digest(contents)),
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
