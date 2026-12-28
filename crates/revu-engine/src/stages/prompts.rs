//! Stage prompt assets, embedded without any runtime transformation.

macro_rules! prompts {
    ($($name:ident => $file:literal),+ $(,)?) => {
        $(pub const $name: &str = include_str!(concat!("../../../../prompts/", $file, ".md"));)+
    };
}

prompts! {
    CORRECTNESS => "correctness",
    DOCS_CONTRACT => "docs-contract",
    DOCUMENTATION_INVENTORY => "documentation-inventory",
    DOCUMENTATION_INVENTORY_RETRY => "documentation-inventory-retry",
    FINDING_SCHEMA => "finding-schema",
    GATE => "gate",
    GUIDELINES => "guidelines",
    INPUT_PACK => "input-pack",
    MAINTAINABILITY => "maintainability",
    PRODUCER_CONSUMER => "producer-consumer",
    REVIEW_REPAIR => "review-repair",
    SECURITY => "security",
    SECURITY_LENS => "security-lens",
    VERIFY_BATCH => "verify-batch",
    VERIFY_EQUIVALENCE => "verify-equivalence",
    VERIFY_EQUIVALENCE_RELATED => "verify-equivalence-related",
    VERIFY_RETRY => "verify-retry",
    WALKTHROUGH => "walkthrough",
}
