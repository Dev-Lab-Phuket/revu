use revu_core::{
    config::parse_config,
    cost::{
        AttemptAccounting, CostComponents, CostTotal, ModelPrice, PriceSource, Prices,
        real_spend_cost,
    },
    test_support::TestContext,
    types::UsageGapReason,
};
use revu_engine::{
    runner::{
        anthropic,
        contracts::{Billing, Runner, TurnResponse},
        direct::create_runner,
        http, openai_compatible,
        usage::{TurnAccounting, UsageAccumulator},
    },
    tools::policy::{ToolPolicy, Worktree},
};
use serde_json::{Value, json};

const MODEL: &str = "host/model";

fn decode(
    transport: &str,
    billing: &str,
    response: Value,
) -> Result<TurnResponse, http::TransportError> {
    let ctx = TestContext::new().unwrap();
    let max_tokens = if transport == "anthropic" {
        "max_tokens = 2048"
    } else {
        ""
    };
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "host/model" = "used" }}
[engine.direct.endpoints.used]
transport = "{transport}"
base_url = "http://127.0.0.1:1"
billing = "{billing}"
{max_tokens}
"#
        ),
        Some(&ctx.home),
        &ctx.repo,
    )
    .unwrap();
    let mut runner = create_runner(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::new(&[], None),
        None,
        Box::new(|_| None),
    )
    .unwrap();
    runner.freeze_routes(&[MODEL]).unwrap();
    let route = runner.route(MODEL).unwrap();
    let bytes = response.to_string();
    if transport == "anthropic" {
        anthropic::decode_turn(route, bytes.as_bytes())
    } else {
        openai_compatible::decode_turn(route, bytes.as_bytes())
    }
}

fn measurements(transport: &str, billing: &str, response: Value) -> TurnAccounting {
    let response = decode(transport, billing, response).unwrap();
    assert_eq!(response.text, "usable");
    response.accounting
}

#[test]
fn direct_transports_adapter_openai_validates_the_batch_before_returning_calls() {
    let valid = json!({"id":"good","type":"function","function":{"name":"read_file","arguments":r#"{"path":"visible.txt"}"#}});
    let response = |calls: Vec<Value>| json!({"choices":[{"message":{"tool_calls":calls,"reasoning_content":"private"},"finish_reason":"tool_calls"}]});
    let decoded = decode(
        "openai-compatible",
        "metered",
        response(vec![valid.clone()]),
    )
    .unwrap();
    assert_eq!(decoded.calls.len(), 1);
    assert_eq!(decoded.calls[0].input, json!({"path":"visible.txt"}));
    assert_eq!(
        decoded.assistant_message,
        json!({"role":"assistant","content":"","tool_calls":[valid]})
    );
    for invalid in [
        json!("not an object"),
        json!({"id":"bad"}),
        json!({"function":{"name":"read_file","arguments":"{}"}}),
        json!({"id":"bad","type":"other","function":{"name":"read_file","arguments":"{}"}}),
        json!({"id":"bad","function":{"name":"read_file","arguments":"{"}}),
    ] {
        let error = decode(
            "openai-compatible",
            "metered",
            response(vec![valid.clone(), invalid]),
        )
        .unwrap_err();
        assert!(matches!(
            error,
            http::TransportError::Protocol("malformed chat completion response")
        ));
    }
}

#[test]
fn direct_transports_adapter_anthropic_rejects_partial_text_and_tool_turns() {
    let response = |content, stop| json!({"type":"message","role":"assistant","content":content,"stop_reason":stop});
    for blocks in [
        json!([{"type":"text","text":"partial answer"}]),
        json!([{"type":"tool_use","id":"one","name":"read_file","input":{"path":"visible.txt"}}]),
    ] {
        let error = decode("anthropic", "metered", response(blocks, "max_tokens")).unwrap_err();
        assert!(matches!(
            error,
            http::TransportError::Protocol("incomplete Anthropic message response")
        ));
    }
    let error = decode(
        "anthropic",
        "metered",
        response(
            json!([
                {"type":"tool_use","id":"one","name":"read_file","input":{"path":"visible.txt"}},
                {"type":"tool_use","id":"two","name":"read_file"}
            ]),
            "tool_use",
        ),
    )
    .unwrap_err();
    assert!(matches!(
        error,
        http::TransportError::Protocol("malformed Anthropic message response")
    ));
}

fn openai(usage: Option<Value>, cost: Option<f64>, billing: &str) -> TurnAccounting {
    let mut response = json!({"choices":[{"message":{"content":"usable"}, "finish_reason":"stop"}],"provider":"synthetic"});
    if let Some(usage) = usage {
        response["usage"] = usage;
    }
    if let Some(cost) = cost {
        response["cost_reported"] = json!(cost);
    }
    measurements("openai-compatible", billing, response)
}

fn native(usage: Option<Value>, billing: &str) -> TurnAccounting {
    let mut response = json!({"type":"message","role":"assistant","content":[{"type":"text","text":"usable"}],"stop_reason":"end_turn"});
    if let Some(usage) = usage {
        response["usage"] = usage;
    }
    measurements("anthropic", billing, response)
}

fn flags(turn: &TurnAccounting) -> (bool, Option<bool>, Option<bool>) {
    (
        turn.usage_complete,
        turn.usage_details_complete,
        turn.cache_read_complete,
    )
}

#[test]
fn direct_transports_usage_completeness_and_first_turn_evidence_are_independent() {
    let openai_cases = [
        (None, (false, Some(false), Some(false)), [0, 0, 0, 0], None),
        (
            Some(json!({"prompt_tokens":12,"completion_tokens":6})),
            (true, Some(false), Some(false)),
            [12, 0, 6, 0],
            None,
        ),
        (
            Some(json!({"prompt_tokens":12,"prompt_cache_hit_tokens":4})),
            (false, Some(false), Some(true)),
            [8, 4, 0, 0],
            Some(4),
        ),
        (
            Some(
                json!({"prompt_tokens":12,"completion_tokens":6,"prompt_cache_hit_tokens":2,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":3}}),
            ),
            (true, Some(true), Some(true)),
            [8, 4, 3, 3],
            Some(4),
        ),
        (
            Some(json!({"prompt_tokens":12,"completion_tokens":6,"prompt_cache_hit_tokens":13})),
            (false, Some(false), Some(false)),
            [12, 0, 6, 0],
            None,
        ),
        (
            Some(json!({"prompt_tokens":12,"completion_tokens":6,"prompt_cache_hit_tokens":0})),
            (true, Some(false), Some(true)),
            [12, 0, 6, 0],
            Some(0),
        ),
    ];
    for (usage, expected_flags, tokens, first_cache) in openai_cases {
        let turn = openai(usage, None, "metered");
        assert_eq!(flags(&turn), expected_flags);
        assert_eq!(
            [
                turn.usage.input,
                turn.usage.cache_read,
                turn.usage.output,
                turn.usage.reasoning
            ],
            tokens
        );
        assert_eq!(turn.usage.first_turn_cache_read, first_cache);
        assert_eq!(turn.cost_reported, None);
        assert_eq!(turn.provider.as_deref(), Some("synthetic"));
        assert_eq!(turn.endpoint, "used");
        assert_eq!(turn.billing, Billing::Api);
    }
    let native_cases = [
        (None, (false, Some(false), Some(false)), [0, 0, 0, 0]),
        (
            Some(json!({"input_tokens":8,"output_tokens":3})),
            (false, Some(false), Some(false)),
            [8, 0, 0, 3],
        ),
        (
            Some(json!({"input_tokens":8,"cache_read_input_tokens":4,"output_tokens":3})),
            (false, Some(false), Some(true)),
            [8, 4, 0, 3],
        ),
        (
            Some(
                json!({"input_tokens":8,"cache_read_input_tokens":4,"cache_creation_input_tokens":2,"output_tokens":3}),
            ),
            (true, Some(true), Some(true)),
            [8, 4, 2, 3],
        ),
    ];
    for (usage, expected_flags, tokens) in native_cases {
        let turn = native(usage, "subscription");
        assert_eq!(flags(&turn), expected_flags);
        assert_eq!(
            [
                turn.usage.input,
                turn.usage.cache_read,
                turn.usage.cache_write,
                turn.usage.output
            ],
            tokens
        );
        assert_eq!(turn.usage.first_turn_cache_read, Some(tokens[1]));
        assert_eq!(turn.cost_reported, None);
        assert_eq!(turn.provider.as_deref(), Some("anthropic"));
        assert_eq!(turn.endpoint, "used");
        assert_eq!(turn.billing, Billing::Subscription);
    }
}

#[test]
fn direct_transports_usage_cost_requires_every_contributing_turn() {
    let full = json!({"prompt_tokens":9,"completion_tokens":6,"prompt_cache_hit_tokens":2,"completion_tokens_details":{"reasoning_tokens":1}});
    let first = openai(Some(full.clone()), Some(0.125), "metered");
    let second = openai(Some(full), Some(0.25), "metered");
    let missing = openai(Some(json!({"prompt_tokens":3})), None, "metered");
    let mut total = UsageAccumulator::default();
    assert_eq!(total.cost_reported(), None);
    total.add(&first);
    total.add(&second);
    assert_eq!(total.cost_reported(), Some(0.375));
    assert_eq!(total.usage.first_turn_cache_read, Some(2));
    assert_eq!(total.usage_details_complete, Some(true));
    let mut uncertain = total.clone();
    uncertain.mark_uncertain(UsageGapReason::NetworkError, &json!({}));
    assert_eq!(uncertain.cost_reported(), None);
    assert_eq!(uncertain.usage, total.usage);
    assert_eq!(uncertain.endpoint, total.endpoint);
    total.add(&missing);
    assert_eq!(total.cost_reported(), None);
    assert_eq!(total.usage.turns, 3);
    assert_eq!(total.usage.input, 17);
    assert_eq!(total.usage.first_turn_cache_read, Some(2));
    assert!(!total.usage_complete);
    assert_eq!(total.usage_details_complete, Some(false));
    assert_eq!(total.cache_read_complete, Some(false));
    assert_eq!(total.endpoint.as_deref(), Some("used"));
    assert_eq!(total.billing, Some(Billing::Api));
    assert_eq!(total.provider.as_deref(), Some("synthetic"));

    let mut late_cache = UsageAccumulator::default();
    late_cache.add(&missing);
    late_cache.add(&second);
    assert_eq!(late_cache.usage.cache_read, 2);
    assert_eq!(late_cache.usage.first_turn_cache_read, None);
    assert_eq!(late_cache.cost_reported(), None);

    let mut zero = UsageAccumulator::default();
    zero.add(&openai(None, Some(0.0), "metered"));
    assert_eq!(zero.cost_reported(), Some(0.0));

    let mut uncertain_first = UsageAccumulator::default();
    uncertain_first.mark_uncertain(UsageGapReason::NetworkError, &json!({}));
    uncertain_first.add(&first);
    assert_eq!(uncertain_first.cost_reported(), None);
    assert_eq!(uncertain_first.usage, first.usage);
    assert_eq!(uncertain_first.usage_details_complete, Some(false));
    assert_eq!(uncertain_first.cache_read_complete, Some(false));
}

#[test]
fn direct_transports_usage_native_keeps_known_counts_without_claiming_reported_cost() {
    let first = native(
        Some(json!({
            "input_tokens": 8, "output_tokens": 3,
            "cache_read_input_tokens": 4, "cache_creation_input_tokens": 2,
        })),
        "metered",
    );
    let second = native(
        Some(json!({"input_tokens": 6, "cache_read_input_tokens": 2})),
        "metered",
    );
    let mut total = UsageAccumulator::default();
    total.add(&first);
    total.add(&second);
    assert_eq!(total.usage.turns, 2);
    assert_eq!(total.usage.input, 14);
    assert_eq!(total.usage.cache_read, 6);
    assert_eq!(total.usage.cache_write, 2);
    assert_eq!(total.usage.output, 3);
    assert_eq!(total.usage.first_turn_cache_read, Some(4));
    assert!(!total.usage_complete);
    assert_eq!(total.usage_details_complete, Some(false));
    assert_eq!(total.cache_read_complete, Some(true));
    assert_eq!(total.cost_reported(), None);
    assert_eq!(total.provider.as_deref(), Some("anthropic"));
}

#[test]
fn direct_transports_usage_explicit_reported_cost_precedes_legacy_cost() {
    let mut response = json!({
        "choices": [{"message": {"content": "usable"}, "finish_reason": "stop"}],
        "cost": 0.5,
    });
    assert_eq!(
        measurements("openai-compatible", "metered", response.clone()).cost_reported,
        Some(0.5)
    );
    response["cost_reported"] = json!(0);
    let turn = measurements("openai-compatible", "metered", response);
    assert_eq!(turn.cost_reported, Some(0.0));
    assert!(!turn.usage_complete);
}

#[test]
fn direct_transports_usage_notional_cost_never_enters_actual_spend() {
    let usage = json!({"prompt_tokens":10,"completion_tokens":5});
    let api = openai(Some(usage.clone()), Some(0.5), "metered");
    let subscription = openai(Some(usage), Some(0.5), "subscription");
    let prices = Prices::from([(
        MODEL.to_owned(),
        ModelPrice {
            input: 10_000.0,
            output: 20_000.0,
            cached_input: None,
            cache_write: None,
        },
    )]);
    let price = |turn: &TurnAccounting| {
        AttemptAccounting {
            usage: Some(&turn.usage),
            usage_complete: Some(turn.usage_complete),
            usage_gaps: None,
            billing: Some(turn.billing),
            cost_reported: turn.cost_reported,
        }
        .price(MODEL, &prices)
    };
    let (actual, source) = price(&api);
    assert_eq!(source, PriceSource::ProviderReported);
    assert_eq!(actual.cost_usd, 0.5);
    let (notional, source) = price(&subscription);
    assert_eq!(source, PriceSource::Local);
    assert_eq!(notional.cost_usd, 0.2);
    let components = CostComponents {
        api: Some(actual),
        subscription: Some(notional),
        unknown: None,
    };
    assert_eq!(
        real_spend_cost(
            CostTotal {
                cost_usd: 0.7,
                cost_complete: true,
                cost_estimated_usd: None,
            },
            Some(&components)
        ),
        actual
    );
}
