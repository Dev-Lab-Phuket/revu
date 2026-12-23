use std::{collections::VecDeque, sync::Mutex};

use serde_json::{Value, json};
use tokio::sync::Notify;

use super::*;
use crate::{
    hosted::{
        contracts::{PrIdentity, SourceScope},
        result,
    },
    runner::{
        contracts::{BoxFuture as TurnFuture, RunUsage, ToolCall, TurnRequest, TurnResponse},
        http::TransportError,
        usage::TurnAccounting,
    },
};

const ENDPOINT: &str = "https://metered.example/v1/chat/completions";
const MODEL: &str = "metered-model";
const KEY: &str = "fixture-api-key";
const DIFF: &str = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-old\n+new\n";
const FINDING: &str = r#"```json
[{"kind":"bug","severity":"high","file":"src/lib.rs","line":1,"title":"Wrong result","body":"The result changes unexpectedly.","confidence":0.9}]
```"#;
const VERIFIED: &str = r#"```json
[{"id":"hosted-1","line":1,"verdict":"real","reason":"The diff confirms the changed result."}]
```"#;
const EMPTY: &str = "```json\n[]\n```";

enum Reply {
    Wire(Value),
    Raw(String),
    Fault(TransportError),
    ToolCall,
    Pending,
}

struct Fixed {
    checked: transport::MeteredChat,
    replies: Mutex<VecDeque<Reply>>,
    requests: Mutex<Vec<Value>>,
    entered: Notify,
}

impl Fixed {
    fn new(replies: impl IntoIterator<Item = Reply>) -> Arc<Self> {
        Arc::new(Self {
            checked: transport::MeteredChat::new(
                ENDPOINT.parse().unwrap(),
                MODEL.into(),
                KEY.into(),
            )
            .unwrap(),
            replies: Mutex::new(replies.into_iter().collect()),
            requests: Mutex::new(Vec::new()),
            entered: Notify::new(),
        })
    }
}

impl Transport for Fixed {
    fn complete<'a>(
        &'a self,
        request: TurnRequest<'a>,
    ) -> TurnFuture<'a, Result<TurnResponse, TransportError>> {
        Box::pin(async move {
            self.checked.validate(&request)?;
            self.requests.lock().unwrap().push(request.body.clone());
            let reply = self
                .replies
                .lock()
                .unwrap()
                .pop_front()
                .expect("unexpected inference dispatch");
            self.entered.notify_one();
            match reply {
                Reply::Fault(error) => Err(error),
                Reply::Wire(response) => transport::decode(
                    request.route,
                    &serde_json::to_vec(&response).unwrap(),
                    KEY,
                    20_000,
                ),
                Reply::Raw(response) => {
                    transport::decode(request.route, response.as_bytes(), KEY, 20_000)
                }
                Reply::Pending => std::future::pending().await,
                Reply::ToolCall => Ok(TurnResponse::new(
                    EMPTY.into(),
                    vec![ToolCall {
                        id: "forged".into(),
                        name: "read_file".into(),
                        input: json!({"path":"not-opened"}),
                    }],
                    json!({}),
                    TurnAccounting::new(
                        request.route,
                        RunUsage {
                            input: 10,
                            output: 4,
                            turns: 1,
                            ..RunUsage::default()
                        },
                        true,
                    ),
                )),
            }
        })
    }
}

fn response(text: &str) -> Value {
    json!({"model": MODEL, "choices": [{"index":0,"finish_reason":"stop","message":{"role":"assistant","content":text}}],
        "usage": {"prompt_tokens":10,"completion_tokens":4,"total_tokens":14,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":1}}})
}

fn inference(transport: Arc<dyn Transport>) -> DirectHostedInference {
    DirectHostedInference {
        endpoint: ENDPOINT.parse().unwrap(),
        model: MODEL.into(),
        rates: Rates {
            input: 1_000_000,
            output: 2_000_000,
        },
        per_run: 1_000_000,
        transport,
    }
}

fn scope() -> SourceScope {
    SourceScope {
        run: evidence().run,
        expected_diff: DIFF.into(),
        head_lines: [("src/lib.rs".into(), [1].into())].into(),
    }
}

fn evidence() -> WorkerEvidence {
    WorkerEvidence {
        run: PrIdentity {
            installation_id: 1,
            repository_id: 2,
            pr: 3,
            base: "a".repeat(40),
            head: "b".repeat(40),
            changed_files: 1,
        }
        .new_run(),
        diff: DIFF.into(),
    }
}

#[test]
fn constructor_rejects_directly_deserialized_zero_output_rate() {
    let (_dir, _, settings) = super::super::admission::tests::config_fixture();
    let (_, inference) = settings.split_once("[inference]\n").unwrap();
    let (inference, _) = inference.split_once("[[repositories]]").unwrap();
    let config: InferenceConfig = toml::from_str(&inference.replace(
        "output_microusd_per_million_tokens = 40",
        "output_microusd_per_million_tokens = 0",
    ))
    .unwrap();
    assert_eq!(config.output_microusd_per_million_tokens(), 0);
    assert_eq!(
        DirectHostedInference::new(&config).err().unwrap().0,
        "invalid hosted metered inference configuration"
    );
}

#[tokio::test]
async fn tool_free_bundled_review_and_verification_charge_all_measured_buckets() {
    let mut review = response(FINDING);
    review["choices"][0]["message"]["tool_calls"] = Value::Null;
    let fake = Fixed::new([Reply::Wire(review), Reply::Wire(response(VERIFIED))]);
    let profile = inference(fake.clone());
    let reserved = profile.reserve_microusd(DIFF).unwrap();
    let result = profile.review(&evidence(), CancellationToken::new()).await;
    assert_eq!(result.actual_microusd, Some(36));
    assert!(reserved > result.actual_microusd.unwrap());
    let findings = result.result.unwrap();
    assert_eq!(findings.len(), 1);
    assert_eq!(findings[0].verdict, revu_core::types::Verdict::Real);
    let requests = fake.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    assert!(
        requests[0]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("senior engineer")
    );
    assert!(
        requests[1]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("adversarial verifier")
    );
    for request in requests.iter() {
        assert!(request.get("tools").is_none());
        assert!(request.get("tool_choice").is_none());
        let prompt: Value =
            serde_json::from_str(request["messages"][1]["content"].as_str().unwrap()).unwrap();
        assert_eq!(prompt["diff"], DIFF);
        assert!(!request.to_string().contains(KEY));
    }
}

#[tokio::test]
async fn forged_and_incomplete_answers_never_continue() {
    let mut truncated = response(EMPTY);
    truncated["choices"][0]["finish_reason"] = json!("length");
    let mut legacy_call = response(EMPTY);
    legacy_call["choices"][0]["message"]["function_call"] = json!({"name":"read_file"});
    let mut tool_call = response(EMPTY);
    tool_call["choices"][0]["message"]["tool_calls"] = json!([{
        "id": "call", "type": "function", "function": {"name": "read_file", "arguments": "{}"}
    }]);
    let mut mismatched_mode = response(EMPTY);
    mismatched_mode["model"] = json!("other-model");
    let mut usage_missing = response(EMPTY);
    usage_missing.as_object_mut().unwrap().remove("usage");
    let mut usage_bad = response(EMPTY);
    usage_bad["usage"]["total_tokens"] = json!(0);
    let mut output_over_cap = response(EMPTY);
    output_over_cap["usage"]["completion_tokens"] = json!(HOSTED_COMPLETION_TOKENS + 1);
    output_over_cap["usage"]["total_tokens"] = json!(HOSTED_COMPLETION_TOKENS + 11);
    let mut fractional = response(EMPTY);
    fractional["usage"]["prompt_tokens"] = json!(10.5);
    for (reply, amount) in [
        (Reply::ToolCall, Some(18)),
        (Reply::Wire(truncated), Some(18)),
        (Reply::Wire(legacy_call), Some(18)),
        (Reply::Wire(tool_call), Some(18)),
        (Reply::Wire(mismatched_mode), None),
        (Reply::Wire(usage_missing), None),
        (Reply::Wire(usage_bad), None),
        (Reply::Wire(output_over_cap), None),
        (Reply::Wire(fractional), None),
        (Reply::Fault(TransportError::Redirect), None),
        (Reply::Fault(TransportError::Network), None),
        (
            Reply::Fault(TransportError::Http {
                status: 429,
                retry_after: None,
            }),
            None,
        ),
        (
            Reply::Wire(response(&FINDING.replace(
                "The result changes unexpectedly.",
                &format!("The result contains {KEY}."),
            ))),
            Some(18),
        ),
    ] {
        let fake = Fixed::new([reply, Reply::Wire(response(VERIFIED))]);
        let result = inference(fake.clone())
            .review(&evidence(), CancellationToken::new())
            .await;
        assert!(result.result.is_err());
        assert_eq!(result.actual_microusd, amount);
        assert_eq!(fake.requests.lock().unwrap().len(), 1);
    }
}

#[tokio::test]
async fn refused_reviewer_connection_fails_with_known_zero_spend() {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint: url::Url = format!(
        "https://{}/v1/chat/completions",
        listener.local_addr().unwrap()
    )
    .parse()
    .unwrap();
    let mut profile = inference(Arc::new(
        transport::MeteredChat::new(endpoint.clone(), MODEL.into(), KEY.into()).unwrap(),
    ));
    profile.endpoint = endpoint;
    drop(listener);

    let result = profile.review(&evidence(), CancellationToken::new()).await;
    assert_eq!(result.result.unwrap_err().0, FAILED.0);
    assert_eq!(result.actual_microusd, Some(0));
}

#[tokio::test]
async fn refused_verifier_connection_preserves_the_reviewer_charge() {
    assert!(!TransportError::NotConnected.retryable());
    let fake = Fixed::new([
        Reply::Wire(response(FINDING)),
        Reply::Fault(TransportError::NotConnected),
    ]);
    let result = inference(fake.clone())
        .review(&evidence(), CancellationToken::new())
        .await;
    assert_eq!(result.result.unwrap_err().0, FAILED.0);
    assert_eq!(result.actual_microusd, Some(18));
    assert_eq!(fake.requests.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn optional_usage_details_never_make_a_measured_charge_unknown() {
    for (field, count, total) in [
        ("prompt_tokens_details", "cached_tokens", 10),
        ("completion_tokens_details", "reasoning_tokens", 4),
    ] {
        for details in [
            None,
            Some(Value::Null),
            Some(json!({})),
            Some(json!({count: null})),
            Some(json!({count: total})),
        ] {
            let mut reply = response(EMPTY);
            let usage = reply["usage"].as_object_mut().unwrap();
            if let Some(details) = details {
                usage.insert(field.into(), details);
            } else {
                usage.remove(field);
            }
            reply["provider"] = Value::Null;
            let result = inference(Fixed::new([Reply::Wire(reply)]))
                .review(&evidence(), CancellationToken::new())
                .await;
            assert!(result.result.unwrap().is_empty(), "{field}");
            assert_eq!(result.actual_microusd, Some(18), "{field}");
        }
    }
}

#[tokio::test]
async fn invalid_usage_details_make_spend_unknown() {
    for (field, count, overrun) in [
        ("prompt_tokens_details", "cached_tokens", 99),
        ("completion_tokens_details", "reasoning_tokens", 5),
    ] {
        for value in [json!(-1), json!(1.5), json!("1"), json!(overrun)] {
            let mut reply = response(EMPTY);
            reply["usage"][field][count] = value.clone();
            let result = inference(Fixed::new([Reply::Wire(reply)]))
                .review(&evidence(), CancellationToken::new())
                .await;
            assert!(result.result.is_err(), "{count}: {value}");
            assert_eq!(result.actual_microusd, None, "{count}: {value}");
        }
    }
}

#[tokio::test]
async fn malformed_choices_fail_the_review_with_known_spend() {
    let choice = response(EMPTY)["choices"][0].clone();
    for choices in [
        Value::Null,
        json!([]),
        json!("text"),
        json!([choice, choice]),
        json!([{"index": 0, "finish_reason": "stop"}]),
        json!([{"index": 0, "finish_reason": "stop",
            "message": {"role": "assistant", "content": [{"type": "text", "text": EMPTY}]}}]),
    ] {
        let mut reply = response(EMPTY);
        reply["choices"] = choices.clone();
        let result = inference(Fixed::new([Reply::Wire(reply)]))
            .review(&evidence(), CancellationToken::new())
            .await;
        assert!(result.result.is_err(), "{choices}");
        assert_eq!(result.actual_microusd, Some(18), "{choices}");
    }
    let mut reply = response(EMPTY);
    reply.as_object_mut().unwrap().remove("choices");
    let result = inference(Fixed::new([Reply::Wire(reply)]))
        .review(&evidence(), CancellationToken::new())
        .await;
    assert!(result.result.is_err());
    assert_eq!(result.actual_microusd, Some(18));
}

#[tokio::test]
async fn duplicate_finish_reason_fails_the_review_with_known_spend() {
    let raw = response(EMPTY).to_string().replace(
        r#""finish_reason":"stop""#,
        r#""finish_reason":"length","finish_reason":"stop""#,
    );
    let result = inference(Fixed::new([Reply::Raw(raw)]))
        .review(&evidence(), CancellationToken::new())
        .await;
    assert!(result.result.is_err());
    assert_eq!(result.actual_microusd, Some(18));
}

#[tokio::test]
async fn rejected_candidate_locations_and_text_do_not_discard_confirmed_findings() {
    for (file, line, title, body) in [
        (
            "./src/lib.rs",
            1,
            "Other finding",
            "The other result changes.",
        ),
        (
            "src/lib.rs",
            0,
            "Other finding",
            "The other result changes.",
        ),
        ("src/lib.rs", 1, "", "The other result changes."),
        ("src/lib.rs", 1, "Other finding", ""),
    ] {
        let candidate = json!({"kind":"bug", "severity":"high", "file":file, "line":line,
            "title":title, "body":body, "confidence":0.9});
        let decision = json!({"id":"hosted-2", "line":line, "verdict":"false", "reason":"Does not confirm the finding."});
        let review = FINDING.replace("]\n", &format!(",{candidate}]\n"));
        let verifier = VERIFIED.replace("]\n", &format!(",{decision}]\n"));
        let scope = scope();
        let evidence = WorkerEvidence {
            run: scope.run.clone(),
            diff: DIFF.into(),
        };
        let metered = inference(Fixed::new([
            Reply::Wire(response(&review)),
            Reply::Wire(response(&verifier)),
        ]))
        .review(&evidence, CancellationToken::new())
        .await;
        assert_eq!(metered.actual_microusd, Some(36));
        let findings = metered.result.unwrap();
        let preview = result::validate(&scope, findings).unwrap();
        assert_eq!(preview.findings.len(), 1);
        assert_eq!(preview.findings[0].id, "hosted-1");
    }
}

#[test]
fn verifier_bound_covers_maximally_escaped_candidate_fields() {
    let mut candidate = json!({"kind":"test-gap", "severity":"critical", "file":"\0".repeat(512),
        "line":u32::MAX, "title":"\0".repeat(160), "body":"\0".repeat(800), "confidence":0.9});
    let review = format!("```json\n{}\n```", json!(vec![candidate.clone(); 12]));
    let findings = output::candidates(&review).unwrap();
    let empty =
        hosted_request_token_bound(MODEL, VERIFIER, &output::verifier_prompt(DIFF, &[])).unwrap();
    let full =
        hosted_request_token_bound(MODEL, VERIFIER, &output::verifier_prompt(DIFF, &findings))
            .unwrap();
    assert!(full - empty <= VERIFIER_CANDIDATE_TOKENS);

    candidate["file"] = json!("é".repeat(256) + "x");
    assert!(output::candidates(&format!("```json\n[{candidate}]\n```")).is_err());
}

#[test]
fn reviewer_prompt_offers_exactly_the_punctuation_the_validator_accepts() {
    let prompt = include_str!("../../runner/direct/hosted-review.md");
    let offered = format!("`{}`", result::TEXT_PUNCTUATION);
    assert!(prompt.contains(&offered));

    let mut findings = output::candidates(FINDING).unwrap();
    output::verify(VERIFIED, &mut findings).unwrap();
    findings[0].body = format!(
        "The parser accepts these marks: {} in input.",
        result::TEXT_PUNCTUATION
    );
    let preview = result::validate(&scope(), findings).unwrap();
    assert_eq!(preview.findings.len(), 1);
    assert!(preview.body.contains(result::TEXT_PUNCTUATION));
}

#[tokio::test]
async fn unpublished_verifier_wording_does_not_discard_the_review() {
    let reason = format!("`a` != `b` {}", "x".repeat(400));
    let with_reason = VERIFIED.replace("The diff confirms the changed result.", &reason);
    let without_reason =
        VERIFIED.replace(r#","reason":"The diff confirms the changed result.""#, "");
    for answer in [with_reason, without_reason] {
        let result = inference(Fixed::new([
            Reply::Wire(response(FINDING)),
            Reply::Wire(response(&answer)),
        ]))
        .review(&evidence(), CancellationToken::new())
        .await;
        let findings = result.result.unwrap();
        assert_eq!(findings[0].verdict, revu_core::types::Verdict::Real);
        assert_eq!(findings[0].verifier_reason, None);
    }
}

#[tokio::test]
async fn verification_requires_exact_ids_and_lines() {
    let wrong_id = VERIFIED.replace("hosted-1", "hosted-2");
    let wrong_line = VERIFIED.replace("\"line\":1", "\"line\":2");
    let unknown_field = VERIFIED.replace("}]", ",\"extra\":true}]");
    for answer in [EMPTY, &wrong_id, &wrong_line, &unknown_field] {
        let fake = Fixed::new([
            Reply::Wire(response(FINDING)),
            Reply::Wire(response(answer)),
        ]);
        let result = inference(fake.clone())
            .review(&evidence(), CancellationToken::new())
            .await;
        assert!(result.result.is_err());
        assert_eq!(result.actual_microusd, Some(36));
        assert_eq!(fake.requests.lock().unwrap().len(), 2);
    }
}

#[tokio::test]
async fn invalid_reservation_or_early_cancel_never_dispatches() {
    let fake = Fixed::new([]);
    let mut profile = inference(fake.clone());
    let mut worker = evidence();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let result = profile.review(&worker, cancel).await;
    assert!(result.result.is_err());
    assert_eq!(result.actual_microusd, Some(0));
    worker.run.head = "not-a-commit".into();
    assert!(
        profile
            .review(&worker, CancellationToken::new())
            .await
            .result
            .is_err()
    );
    profile.per_run = 1;
    assert!(profile.reserve_microusd(DIFF).is_err());
    let result = profile.review(&evidence(), CancellationToken::new()).await;
    assert!(result.result.is_err());
    assert_eq!(result.actual_microusd, Some(0));
    assert!(
        profile
            .reserve_microusd(&"a".repeat(MAX_DIFF_BYTES + 1))
            .is_err()
    );
    assert!(profile.reserve_microusd("").is_err());
    assert!(fake.requests.lock().unwrap().is_empty());
}

#[tokio::test]
async fn cancel_during_dispatch_has_unknown_spend() {
    let fake = Fixed::new([Reply::Pending]);
    let profile = inference(fake.clone());
    let cancel = CancellationToken::new();
    let worker = evidence();
    let (result, ()) = tokio::join!(profile.review(&worker, cancel.clone()), async {
        // Without a bound, a review that never dispatches would hang the test.
        tokio::time::timeout(Duration::from_secs(10), fake.entered.notified())
            .await
            .expect("review must dispatch before it is cancelled");
        cancel.cancel();
    });
    assert!(result.result.is_err());
    assert_eq!(result.actual_microusd, None);
    assert_eq!(fake.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn runner_refuses_unbundled_role_and_transport_refuses_route_mismatch() {
    let fake = Fixed::new([]);
    let profile = inference(fake.clone());
    let mut runner = DirectRunner::hosted_chat(ENDPOINT.parse().unwrap(), MODEL, fake.clone());
    let mut actual = Some(0);
    let cancel = CancellationToken::new();
    assert!(
        profile
            .turn(&mut runner, "fixer", DIFF, &cancel, &mut actual)
            .await
            .is_err()
    );
    assert_eq!(actual, Some(0));
    assert!(runner.freeze_routes(&["other-model"]).is_err());
    for (url, model) in [
        (ENDPOINT, "other-model"),
        ("https://other.example/v1/chat/completions", MODEL),
    ] {
        let mut runner = DirectRunner::hosted_chat(url.parse().unwrap(), model, fake.clone());
        let run = runner
            .run(RunOptions {
                model,
                agent: REVIEWER,
                prompt: DIFF,
                max_turns: None,
                tool_budget: None,
                timeout: REQUEST_TIMEOUT,
                finalize_on_limit: false,
                transport_retries: false,
                telemetry: None,
                write_scope: None,
                cache_key: None,
                variant: None,
                cancel: &cancel,
            })
            .await
            .unwrap_err();
        assert!(matches!(
            run.kind,
            crate::runner::contracts::RunError::Transport(TransportError::Endpoint)
        ));
        assert_eq!(profile.rates.charge(&run.meta), None);
    }
    assert!(fake.requests.lock().unwrap().is_empty());
    for url in [
        "http://metered.example/v1/chat/completions",
        "https://u@metered.example/v1/chat/completions",
        "https://metered.example/v1/chat/completions?query=1",
    ] {
        assert!(
            transport::MeteredChat::new(url.parse().unwrap(), MODEL.into(), KEY.into()).is_err()
        );
    }
}
