//! Offline parity tests for pull request commands.

mod ask;
mod fixcheck;
mod pr;

#[test]
fn pr_review_invalid_number() {
    super::golden_harness::run_pull_case("pr_review_invalid_number").unwrap();
}

#[test]
fn ask_offline_empty_question() {
    super::golden_harness::run_pull_case("ask_offline_empty_question").unwrap();
}
