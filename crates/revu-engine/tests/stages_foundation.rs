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
        // The parity tree captures the old policy; pin the approved addition separately.
        let legacy;
        let contents = if name == "verify-batch" {
            assert_eq!(
                revu_core::digest::lower_hex(&Sha256::digest(contents)),
                "1a7c74e44f019ae1e78b1c7543d223d6601c5692ff136f2396e0178e4c3d133a"
            );
            legacy = contents.replace("When a finding depends on library, language or platform behaviour, test that premise against what you can read locally, including repository usage, pinned versions, vendored or installed source, types and tests. Answer \"unsure\" if the premise is doubtful and \"false\" if it is contradicted, but do not answer \"unsure\" just because documentation is unavailable.\n\n", "");
            legacy.as_str()
        } else if let Some((_, current)) = [
            (
                "correctness",
                "0f387fd8cef0bc3ea7689e5de73a2f21e798c897f887ff866b2517dc3e8e7d16",
            ),
            (
                "maintainability",
                "a958ec379ee2238ed486c65a7650bf5b9a72cb31292af4da37c2968398523273",
            ),
            (
                "verify-equivalence",
                "adf955775dbc7209bfe62fe903cdc1612fd804886489a73d5e5108bdb7750b5b",
            ),
        ]
        .into_iter()
        .find(|(changed, _)| *changed == name)
        {
            assert_eq!(
                revu_core::digest::lower_hex(&Sha256::digest(contents)),
                current,
                "{name}"
            );
            continue;
        } else {
            contents
        };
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
