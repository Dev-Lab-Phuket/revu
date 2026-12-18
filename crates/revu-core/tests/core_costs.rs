use revu_core::{
    cost::*,
    runner::RunUsage,
    types::{Billing, ModelStats, ReviewerInstanceStats},
};
use serde_json::{Value, json};

fn usage(input: u64) -> RunUsage {
    RunUsage {
        input,
        cache_read: 20_000,
        cache_write: 30_000,
        output: 40_000,
        reasoning: 50_000,
        turns: 1,
        first_turn_cache_read: None,
    }
}
fn prices() -> Prices {
    [
        (
            "route/model".into(),
            ModelPrice {
                input: 2.0,
                cached_input: None,
                output: 4.0,
                cache_write: None,
            },
        ),
        (
            "route/custom".into(),
            ModelPrice {
                input: 2.0,
                cached_input: Some(0.0),
                output: 4.0,
                cache_write: Some(3.0),
            },
        ),
    ]
    .into()
}
fn close(actual: f64, expected: f64) {
    assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
}

#[test]
fn core_cost_pricing_and_incomplete_usage() {
    let prices = prices();
    let usage = usage(100_000);
    for (model, expected) in [("route/model", 0.624), ("route/custom", 0.65)] {
        let cost = calculate_cost(Some(model), &usage, &prices);
        assert!(cost.priced);
        close(cost.cost_usd, expected);
    }
    for model in [None, Some(""), Some("route/unknown")] {
        assert_eq!(
            calculate_cost(model, &usage, &prices),
            CalculatedCost {
                cost_usd: 0.0,
                priced: false
            }
        );
    }
    let mut base = AttemptAccounting {
        usage: Some(&usage),
        usage_complete: Some(false),
        billing: None,
        cost_reported: Some(2.0),
    };
    let (cost, source) = base.price("route/model", &prices);
    assert_eq!(source, PriceSource::Local);
    assert!(!cost.cost_complete);
    close(cost.cost_usd, 0.624);
    base.usage_complete = None;
    let (cost, source) = base.price("route/unpriced", &prices);
    assert_eq!(
        (cost, source),
        (
            CostTotal {
                cost_usd: 2.0,
                cost_complete: true
            },
            PriceSource::ProviderReported
        )
    );
    base.usage = None;
    let (cost, source) = base.price("route/model", &prices);
    assert_eq!(
        (cost, source),
        (
            CostTotal {
                cost_usd: 2.0,
                cost_complete: false
            },
            PriceSource::ProviderReported
        )
    );
    base.cost_reported = Some(f64::NAN);
    assert_eq!(
        base.price("route/model", &prices).0,
        CostTotal {
            cost_usd: 0.0,
            cost_complete: false
        }
    );
    let partial = stage_attempt_cost_from_wire(
        Some(
            &json!({"input": 100_000.0, "cache_read": -1, "cache_write": 1.3, "output": 10_000, "reasoning": "4", "turns": 9007199254740992_u64}),
        ),
        StageAttemptCost::default(),
        false,
    );
    assert_eq!(
        partial.usage,
        RunUsage {
            input: 100_000,
            output: 10_000,
            ..RunUsage::default()
        }
    );
    assert_eq!(partial.usage_complete, Some(false));
    let (cost, source) = AttemptAccounting::from(&partial).price("route/model", &prices);
    close(cost.cost_usd, 0.24);
    assert_eq!(source, PriceSource::Local);
    assert!(!cost.cost_complete);
}

#[derive(Debug, PartialEq, Eq)]
struct RunnerError;
struct FakeRunner {
    capture: StageCostCapture,
}
impl FakeRunner {
    fn new() -> Self {
        Self {
            capture: StageCostCapture::default(),
        }
    }
    fn run(
        &mut self,
        slot: AttemptSlot,
        result: Result<StageAttemptCost, (RunnerError, Option<StageAttemptCost>)>,
    ) -> Result<(), RunnerError> {
        match result {
            Ok(output) => {
                self.capture.record(slot, Some(output), false);
                Ok(())
            }
            Err((error, partial)) => {
                self.capture.record(slot, partial, true);
                Err(error)
            }
        }
    }
}

#[test]
fn core_cost_fake_runner_tracks_order_billing_and_partial_fallback() {
    let mut fake = FakeRunner::new();
    let first = fake.capture.dispatch();
    let second = fake.capture.dispatch();
    let api = StageAttemptCost {
        usage: usage(200_000),
        usage_detail_complete: Some(false),
        billing: Some(Billing::Api),
        backend: Some("openai-compatible".into()),
        endpoint: Some("paid".into()),
        provider: Some("api-provider".into()),
        fallback_from: Some("codex".into()),
        cost_reported: Some(0.2),
        ..StageAttemptCost::default()
    };
    let subscription = StageAttemptCost {
        usage: usage(100_000),
        billing: Some(Billing::Subscription),
        backend: Some("openai-codex".into()),
        endpoint: Some("codex".into()),
        cost_reported: Some(999.0),
        ..StageAttemptCost::default()
    };
    fake.run(second, Ok(api.clone())).unwrap();
    fake.run(first, Ok(subscription.clone())).unwrap();
    let attempts = fake.capture.finish();
    assert_eq!(
        attempts,
        [
            StageAttemptCost {
                usage_complete: Some(true),
                ..subscription.clone()
            },
            StageAttemptCost {
                usage_complete: Some(true),
                ..api.clone()
            }
        ]
    );
    let combined = RunUsage {
        input: 300_000,
        cache_read: 40_000,
        cache_write: 60_000,
        output: 80_000,
        reasoning: 100_000,
        turns: 2,
        first_turn_cache_read: None,
    };
    let evaluate = |attempts: &[StageAttemptCost], complete| {
        aggregate_run_costs(
            &[],
            &ModelStats::new(),
            &prices(),
            &[StageCostInput {
                name: "verify",
                model: "route/model",
                usage: &combined,
                attempts: attempts.len(),
                usage_complete: Some(complete),
                cost_reported: Some(1000.0),
                attempt_costs: Some(attempts),
            }],
        )
    };
    let success = evaluate(&attempts, true);
    close(success.totals.cost.cost_usd, 0.824);
    assert!(success.totals.cost.cost_complete);
    assert_eq!(success.totals.measured_cache_input, Some(100_000));
    assert_eq!(success.totals.measured_cache_read, Some(20_000));
    assert_eq!(success.totals.cache_detail_complete, Some(false));
    assert_eq!(success.totals.tokens_input, 300_000);
    let parts = success.totals.cost_components.as_ref().unwrap();
    close(parts.subscription.unwrap().cost_usd, 0.624);
    close(parts.api.unwrap().cost_usd, 0.2);
    assert_eq!(
        real_spend_cost(success.totals.cost, Some(parts)),
        parts.api.unwrap()
    );
    let records = json!(success.stage_attempts.unwrap());
    validate_stage_costs(Some(&records)).unwrap();
    assert_eq!(records[0]["endpoint"], "codex");
    assert_eq!(records[1]["fallback_from"], "codex");
    assert_eq!(records[1]["endpoint"], "paid");
    assert_eq!(records[1]["model"], "route/model");
    let mut fake = FakeRunner::new();
    let first = fake.capture.dispatch();
    let second = fake.capture.dispatch();
    assert_eq!(
        fake.run(second, Err((RunnerError, Some(api)))),
        Err(RunnerError)
    );
    fake.run(first, Ok(subscription)).unwrap();
    let attempts = fake.capture.finish();
    assert_eq!(attempts[1].usage_complete, Some(false));
    assert_eq!(attempts[1].cost_reported, Some(0.2));
    assert_eq!(attempts[1].fallback_from.as_deref(), Some("codex"));
    let failed = evaluate(&attempts, false);
    close(failed.totals.cost.cost_usd, 1.448);
    assert!(!failed.totals.cost.cost_complete);
    let parts = failed.totals.cost_components.as_ref().unwrap();
    close(
        real_spend_cost(failed.totals.cost, Some(parts)).cost_usd,
        0.824,
    );
    assert!(!parts.subscription.unwrap().cost_complete);
    assert!(!parts.api.unwrap().cost_complete);
}

#[test]
fn core_cost_reviewer_provenance_and_historical_accounting() {
    let base = json!({"reviewer":"correctness","chunk":0,"sample":0,"tokens_est":999,"usage":usage(300_000),"billing":"api","cost_reported":7,
        "provenance":{"attempts":[{"ordinal":1,"purpose":"initial","outcome":"invalid_response","billing":"subscription","usage":usage(100_000)},
            {"ordinal":2,"purpose":"format_repair","outcome":"success","billing":"api","usage":usage(200_000),"cost_reported":0.5}]}});
    let row: ReviewerInstanceStats = serde_json::from_value(base.clone()).unwrap();
    let models = [(
        revu_core::types::ModelStage::Correctness,
        "route/model".to_string(),
    )]
    .into();
    let total = aggregate_instance_costs(&[row], &models, &prices());
    close(total.totals.cost.cost_usd, 1.124);
    assert_eq!(total.reviewer("correctness").unwrap().runs, 1);
    let mut historical = base;
    for attempt in historical["provenance"]["attempts"].as_array_mut().unwrap() {
        attempt.as_object_mut().unwrap().remove("billing");
    }
    let row = serde_json::from_value(historical).unwrap();
    let total = aggregate_instance_costs(&[row], &models, &prices());
    close(total.totals.cost.cost_usd, 7.0);
    assert_eq!(total.totals.cost_components.unwrap().subscription, None);
}

#[test]
fn core_cost_wire_and_validation() {
    let fixture: Value =
        serde_json::from_str(include_str!("fixtures/core_behavior/cost_wire.json")).unwrap();
    for key in ["components", "stage_attempts"] {
        let validator = if key == "components" {
            validate_cost_components
        } else {
            validate_stage_costs
        };
        validator(None).unwrap();
        validator(Some(&fixture[key]["valid"])).unwrap();
        for invalid in fixture[key]["invalid"].as_array().unwrap() {
            assert!(validator(Some(invalid)).is_err(), "accepted {invalid}");
        }
    }
    let parts: CostComponents =
        serde_json::from_value(fixture["components"]["valid"].clone()).unwrap();
    assert_eq!(json!(parts), fixture["components"]["valid"]);
    let records: Vec<StageCostRecord> =
        serde_json::from_value(fixture["stage_attempts"]["valid"].clone()).unwrap();
    assert_eq!(json!(records), fixture["stage_attempts"]["valid"]);
    let mut optional_cache = fixture["stage_attempts"]["valid"].clone();
    optional_cache[0]["usage"]["first_turn_cache_read"] = json!("unchecked-by-reference");
    validate_stage_costs(Some(&optional_cache)).unwrap();
}
