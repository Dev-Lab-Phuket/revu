use revu_core::{
    cost_guard::*,
    plan_guard::*,
    types::{Billing, Finding},
};
use serde_json::json;

#[test]
fn core_cost_guard_thresholds_and_precedence() {
    let at = CostGuardInput {
        planned: 10,
        max_planned_runs: 10,
        estimated_cost: Some(2.0),
        measured_cost: Some(2.0),
        max_cost: Some(2.0),
        ..CostGuardInput::default()
    };
    assert_eq!(select_cost_guard(at), None);
    assert_eq!(
        select_cost_guard(CostGuardInput {
            estimated_cost: None,
            measured_cost: None,
            ..at
        }),
        None
    );
    let over = CostGuardInput { planned: 11, ..at };
    let size = select_cost_guard(over).unwrap();
    assert_eq!(size.reason, CostGuardReason::Size);
    assert_eq!(
        size.text,
        "Refusing 11 planned review runs (max 10). Re-run with --force to continue."
    );
    for (estimated, measured) in [
        (Some(2.125), None),
        (None, Some(2.125)),
        (Some(1.0), Some(2.125)),
    ] {
        let input = CostGuardInput {
            estimated_cost: estimated,
            measured_cost: measured,
            ..over
        };
        let cost = select_cost_guard(input).unwrap();
        assert_eq!(cost.reason, CostGuardReason::Cost);
        assert_eq!(
            cost.text,
            "Refusing estimated cost $2.13 (max $2.00). Re-run with --force to continue."
        );
        assert_eq!(
            select_cost_guard(CostGuardInput {
                force: true,
                ..input
            }),
            None
        );
    }
    for force in [true, false] {
        let incomplete = CostGuardInput {
            force,
            measured_cost_complete: Some(false),
            ..over
        };
        let refusal = select_cost_guard(incomplete).unwrap();
        assert_eq!(refusal.reason, CostGuardReason::Cost);
        assert_eq!(refusal.accounting_incomplete, Some(true));
        assert_eq!(
            refusal.text,
            "Refusing further work: observed cost accounting is incomplete, so the $2.00 limit cannot be established."
        );
        assert_eq!(
            select_cost_guard(CostGuardInput {
                max_cost: None,
                planned: 10,
                ..incomplete
            }),
            None
        );
    }
}

#[test]
fn core_cost_guard_filters_only_subscriptions_for_dollar_planning() {
    let routes = [Some(Billing::Subscription), Some(Billing::Api), None];
    assert_eq!(
        estimated_metered_review_cost(
            &routes,
            |r| *r,
            |r| {
                assert_eq!(r, [&Some(Billing::Api), &None]);
                Some(1.0)
            }
        ),
        Some(1.0)
    );
    assert_eq!(
        estimated_metered_review_cost(
            &routes[..1],
            |r| *r,
            |_| panic!("notional costs cannot be estimated for dollar guards")
        ),
        Some(0.0)
    );
    assert_eq!(
        estimated_metered_review_cost(&routes, |r| *r, |_| None),
        None
    );
}

fn finding(i: usize) -> Finding {
    serde_json::from_value(json!({"id":format!("f{i}"),"source":"correctness","kind":"bug","severity":"high","file":"src/a.ts","line":1,"title":format!("finding {i}"),"body":"body","confidence":1,"verdict":"real"})).unwrap()
}

#[test]
fn core_plan_guard_post_review_counts_and_batch_edges() {
    let findings: Vec<_> = (0..7).map(finding).collect();
    let contributors: Vec<_> = findings
        .iter()
        .map(|finding| DocumentationContributor {
            task_id: "task",
            raw_id: Some(&finding.id),
            canonical_finding_id: None,
            finding,
            canonical_finding: None,
            ineligible: false,
        })
        .collect();
    for (post, total, input) in [
        (
            0,
            2,
            PostReviewPlan {
                verify: true,
                ..PostReviewPlan::default()
            },
        ),
        (
            5,
            7,
            PostReviewPlan {
                verify: true,
                findings: 1_000,
                contributors: Some(&contributors),
                walkthrough: true,
                equivalence_requests: 6,
                ..PostReviewPlan::default()
            },
        ),
        (
            1,
            6,
            PostReviewPlan {
                fresh_review_runs: 3,
                findings: 1_000,
                contributors: Some(&contributors),
                walkthrough: true,
                equivalence_requests: 6,
                ..PostReviewPlan::default()
            },
        ),
        (
            2,
            7,
            PostReviewPlan {
                verify: true,
                fresh_review_runs: 3,
                findings: 99,
                ..PostReviewPlan::default()
            },
        ),
        (
            0,
            5,
            PostReviewPlan {
                verify: true,
                fresh_review_runs: 3,
                findings: 0,
                contributors: Some(&[]),
                ..PostReviewPlan::default()
            },
        ),
        (
            2,
            7,
            PostReviewPlan {
                verify: true,
                fresh_review_runs: 3,
                findings: 5,
                contributors: Some(&contributors[..5]),
                ..PostReviewPlan::default()
            },
        ),
        (
            4,
            9,
            PostReviewPlan {
                verify: true,
                fresh_review_runs: 3,
                findings: 6,
                contributors: Some(&contributors[..6]),
                ..PostReviewPlan::default()
            },
        ),
        (
            7,
            12,
            PostReviewPlan {
                verify: true,
                fresh_review_runs: 3,
                findings: 10,
                contributors: Some(&contributors),
                walkthrough: true,
                equivalence_requests: 2,
            },
        ),
    ] {
        assert_eq!(post_review_run_count(input), post, "{input:?}");
        assert_eq!(planned_run_count(2, input), total, "{input:?}");
    }
    for (verify, required, maximum, expected) in [
        (false, 0, 20, 0),
        (true, 20, 20, 0),
        (true, 21, 20, 0),
        (true, 19, 20, 1),
        (true, 16, 20, 4),
        (true, 0, 20, 4),
    ] {
        assert_eq!(
            optional_equivalence_reservation(verify, required, maximum),
            expected
        );
    }
    let mut mixed = contributors[..5].to_vec();
    // Multiple eligible raw observations of the same candidate count once; an ambiguous or
    // missing observation makes the whole group non-runnable.
    mixed.push(contributors[0]);
    mixed.push(DocumentationContributor {
        canonical_finding_id: Some("other"),
        ..contributors[0]
    });
    mixed.push(DocumentationContributor {
        raw_id: None,
        ..contributors[5]
    });
    mixed.push(contributors[6]);
    assert_eq!(documentation_inventory_task_count(&mixed), 1);
}
