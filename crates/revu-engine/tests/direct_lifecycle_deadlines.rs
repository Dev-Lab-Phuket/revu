use std::{cell::Cell, future::pending, time::Duration};

use revu_engine::runner::{
    contracts::RunLimit,
    deadline::{RequestDeadline, finalizer_deadline, retry_wait},
    http::TransportError,
};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

#[test]
fn direct_lifecycle_deadline_distinguishes_request_and_overall_budget() {
    let now = Instant::now();
    let overall = now + Duration::from_secs(3);
    let request = RequestDeadline::new(now, overall, Duration::from_secs(2));
    let request_end = now + Duration::from_secs(2);
    assert_eq!(request.remaining(request_end), Duration::ZERO);
    assert_eq!(
        request.overall_remaining(request_end),
        Duration::from_secs(1)
    );
    let last = RequestDeadline::new(request_end, overall, Duration::from_secs(2));
    assert_eq!(last.remaining(overall), Duration::ZERO);
    assert_eq!(last.overall_remaining(overall), Duration::ZERO);
    let grace = Duration::from_secs(60);
    let later_overall = overall + grace * 2;
    assert_eq!(
        finalizer_deadline(later_overall, now, RunLimit::Cap),
        later_overall
    );
    assert_eq!(
        finalizer_deadline(overall, request_end, RunLimit::Cap),
        request_end + grace
    );
    assert_eq!(
        finalizer_deadline(later_overall, now, RunLimit::Timeout),
        now + grace
    );
}

#[tokio::test]
async fn direct_lifecycle_cancellation_wins_and_prevents_dispatch() {
    let cancel = CancellationToken::new();
    cancel.cancel();
    let now = Instant::now();
    let deadline = RequestDeadline::new(now, now, Duration::from_secs(1));
    let dispatched = Cell::new(0);
    let result = deadline
        .run(&cancel, async {
            dispatched.set(1);
            Ok(())
        })
        .await;
    assert_eq!(result, Err(TransportError::Aborted));
    assert_eq!(dispatched.get(), 0);
    let cancel = CancellationToken::new();
    let deadline = RequestDeadline::new(now, now + Duration::from_secs(5), Duration::from_secs(2));
    let result = deadline
        .run(&cancel, async {
            dispatched.set(1);
            cancel.cancel();
            pending::<Result<(), TransportError>>().await
        })
        .await;
    assert_eq!(result, Err(TransportError::Aborted));
    assert_eq!(dispatched.get(), 1);
    let cancel = CancellationToken::new();
    let (waited, ()) = tokio::join!(retry_wait(Duration::from_secs(5), &cancel), async {
        tokio::task::yield_now().await;
        cancel.cancel();
    });
    assert_eq!(waited, Err(TransportError::Aborted));
}

#[tokio::test(start_paused = true)]
async fn direct_lifecycle_deadline_classifies_stalled_requests_and_stops_at_the_overall_fence() {
    use revu_engine::runner::{
        http::ApiTransport,
        retry::{RetryDecision, RetryPolicy, RetryReason},
    };
    let now = Instant::now();
    let overall = now + Duration::from_secs(5);
    let cancel = CancellationToken::new();
    let dispatches = Cell::new(0);
    let request = || async {
        dispatches.set(dispatches.get() + 1);
        pending::<Result<(), TransportError>>().await
    };
    let policy = RetryPolicy {
        enabled: true,
        transport: ApiTransport::OpenAiCompatible,
    };
    let first = RequestDeadline::new(now, overall, Duration::from_secs(2));
    let first_error = first.run(&cancel, request()).await.unwrap_err();
    let decision = policy.decide(
        &first_error,
        0,
        first.overall_remaining(Instant::now()),
        0,
        true,
        || 0.5,
    );
    assert_eq!(decision.reason, Some(RetryReason::RequestTimeout));
    assert_eq!(
        decision.decision,
        RetryDecision::Wait(Duration::from_millis(500))
    );
    assert!(decision.usage_incomplete && decision.cache_incomplete);
    retry_wait(Duration::from_millis(500), &cancel)
        .await
        .unwrap();
    let last = RequestDeadline::new(Instant::now(), overall, Duration::from_secs(3));
    let last_error = last.run(&cancel, request()).await.unwrap_err();
    let decision = policy.decide(
        &last_error,
        1,
        last.overall_remaining(Instant::now()),
        0,
        true,
        || panic!("expired run"),
    );
    assert_eq!(decision.decision, RetryDecision::Deadline);
    assert_eq!(decision.reason, None);
    assert_eq!(dispatches.get(), 2);
    assert_eq!(
        last.run(&cancel, request()).await,
        Err(TransportError::Timeout)
    );
    assert_eq!(dispatches.get(), 2);
}

mod reviewer {
    use super::*;
    use revu_core::{config::parse_config, test_support::TestContext, types::UsageGapReason};
    use revu_engine::{
        runner::{contracts::*, direct::DirectRunner, usage::TurnAccounting},
        tools::policy::{ToolContext, ToolHandler, ToolPolicy, Worktree},
    };
    use serde_json::{Value, json};
    use std::sync::{Arc, Mutex};
    use tokio::time::sleep;

    const ANSWER: &str = "```json\n[]\n```";
    fn secs(seconds: u64) -> Duration {
        Duration::from_secs(seconds)
    }

    #[derive(Default)]
    struct Trace {
        requests: Mutex<Vec<(Duration, Duration, Value)>>,
        dropped: Mutex<Vec<(&'static str, Duration)>>,
    }

    struct InFlight<'a>(&'a Trace, &'static str, Instant);
    impl Drop for InFlight<'_> {
        fn drop(&mut self) {
            self.0
                .dropped
                .lock()
                .unwrap()
                .push((self.1, self.2.elapsed()));
        }
    }

    enum Exploration {
        Stall,
        NetworkError,
        Answer(Value),
        Calls(usize),
        CallsThenMalformed(usize, bool),
        Rejected {
            at: Duration,
            status: u16,
            retry_after: Option<u64>,
        },
    }

    fn retry_after(seconds: u64) -> Exploration {
        Exploration::Rejected {
            at: secs(770),
            status: 429,
            retry_after: Some(seconds),
        }
    }

    struct Script {
        trace: Arc<Trace>,
        start: Instant,
        exploration: Exploration,
        final_delay: Duration,
        final_text: &'static str,
    }

    impl Transport for Script {
        fn complete<'a>(
            &'a self,
            request: TurnRequest<'a>,
        ) -> BoxFuture<'a, Result<TurnResponse, TransportError>> {
            Box::pin(async move {
                let number = {
                    let mut requests = self.trace.requests.lock().unwrap();
                    requests.push((self.start.elapsed(), request.timeout, request.body.clone()));
                    requests.len()
                };
                let number = if matches!(self.exploration, Exploration::CallsThenMalformed(_, true))
                {
                    if number == 1 {
                        return Err(TransportError::Http {
                            status: 503,
                            retry_after: Some("0.001".into()),
                        });
                    }
                    number - 1
                } else {
                    number
                };
                let mut calls = Vec::new();
                let text = if number == 1 {
                    let _guard = InFlight(&self.trace, "exploration", self.start);
                    match self.exploration {
                        Exploration::Stall => pending().await,
                        Exploration::NetworkError => return Err(TransportError::Network),
                        Exploration::Answer(ref value) => {
                            use revu_engine::runner::{
                                anthropic, http::ApiTransport, openai_compatible,
                            };
                            let bytes = value.to_string();
                            return if request.route.transport() == Some(ApiTransport::Anthropic) {
                                anthropic::decode_turn(request.route, bytes.as_bytes())
                            } else {
                                openai_compatible::decode_turn(request.route, bytes.as_bytes())
                            };
                        }
                        Exploration::Calls(count) | Exploration::CallsThenMalformed(count, _) => {
                            calls.extend((0..count).map(|id| ToolCall {
                                id: id.to_string(),
                                name: "list".into(),
                                input: json!({}),
                            }));
                            ""
                        }
                        Exploration::Rejected {
                            at,
                            status,
                            retry_after,
                        } => {
                            sleep(at).await;
                            if retry_after.is_none() {
                                fastrand::seed(7);
                            }
                            return Err(TransportError::Http {
                                status,
                                retry_after: retry_after.map(|seconds| seconds.to_string()),
                            });
                        }
                    }
                } else {
                    assert_eq!(number, 2, "only one follow-up request");
                    if matches!(self.exploration, Exploration::CallsThenMalformed(..)) {
                        return Err(TransportError::Protocol("malformed mock response"));
                    }
                    let _guard = InFlight(&self.trace, "finalizer", self.start);
                    if !self.final_delay.is_zero() {
                        sleep(self.final_delay).await;
                    }
                    self.final_text
                };
                let tool_calls: Vec<_> = calls.iter().map(|call| json!({
                    "id":call.id, "type":"function", "function":{"name":call.name,"arguments":"{}"}
                })).collect();
                let assistant = json!({"role":"assistant","content":text,"tool_calls":tool_calls});
                Ok(TurnResponse::new(
                    text.into(),
                    calls,
                    assistant,
                    TurnAccounting::new(
                        request.route,
                        RunUsage {
                            turns: 1,
                            input: 5,
                            ..RunUsage::default()
                        },
                        true,
                    ),
                ))
            })
        }
    }

    struct Tool(Arc<Trace>, Instant, bool);
    impl ToolHandler for Tool {
        fn call<'a>(
            &'a self,
            name: &'a str,
            _: &'a Value,
            _: &'a ToolContext<'_>,
        ) -> BoxFuture<'a, Value> {
            Box::pin(async move {
                assert_eq!(name, "list");
                let _guard = InFlight(&self.0, "tool", self.1);
                if self.2 {
                    pending().await
                } else {
                    json!({"ok":true})
                }
            })
        }
    }

    #[derive(Default)]
    struct Controls<'a> {
        stall_tool: bool,
        anthropic: bool,
        request_timeout: Option<u64>,
        cancel: Option<&'a CancellationToken>,
    }

    async fn run(
        agent: &str,
        budget: u64,
        exploration: Exploration,
        final_delay: u64,
        final_text: &'static str,
        caps: (usize, Option<usize>),
        controls: Controls<'_>,
    ) -> (Result<RunResult, RunFailure>, Arc<Trace>) {
        let root = TestContext::new().unwrap();
        let (transport, extra) = if controls.anthropic {
            ("anthropic", "max_tokens = 1000")
        } else {
            ("openai-compatible", "")
        };
        let config = parse_config(
            &format!(
                r#"
[engine.direct]
models = {{ "provider/model" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "{transport}"
base_url = "http://127.0.0.1:1/v1"
request_timeout_ms = {}
{extra}
"#,
                controls.request_timeout.unwrap_or(900_000),
            ),
            Some(&root.home),
            &root.repo,
        )
        .unwrap();
        let trace = Arc::new(Trace::default());
        let start = Instant::now();
        let mut runner = DirectRunner::with_transport(
            &config,
            Worktree::bind(&root.repo).unwrap(),
            ToolPolicy::new(&[], None),
            Some(Box::new(Tool(trace.clone(), start, controls.stall_tool))),
            Box::new(Script {
                trace: trace.clone(),
                start,
                exploration,
                final_delay: secs(final_delay),
                final_text,
            }),
        );
        runner.freeze_routes(&["provider/model"]).unwrap();
        let cancel = CancellationToken::new();
        let result = runner
            .run(RunOptions {
                model: "provider/model",
                agent,
                prompt: "synthetic review",
                max_turns: Some(caps.0),
                tool_budget: caps.1,
                transport_retries: true,
                telemetry: None,
                timeout: secs(budget),
                finalize_on_limit: true,
                write_scope: None,
                cache_key: Some("synthetic-cache"),
                variant: None,
                cancel: controls.cancel.unwrap_or(&cancel),
            })
            .await;
        (result, trace)
    }

    fn assert_requests(trace: &Trace, starts: [u64; 2], bounds: [u64; 2]) {
        let requests = trace.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        for (i, (start, bound, _)) in requests.iter().enumerate() {
            assert_eq!(*start, secs(starts[i]));
            assert_eq!(*bound, secs(bounds[i]));
        }
        let normal = &requests[0].2;
        let finalizer = &requests[1].2;
        assert!(
            normal["tools"]
                .as_array()
                .is_some_and(|tools| !tools.is_empty())
        );
        assert_eq!(normal["tools"], finalizer["tools"]);
        let disabled = if finalizer["tool_choice"].is_object() {
            json!({"type":"none"})
        } else {
            json!("none")
        };
        assert_ne!(normal["tool_choice"], disabled);
        assert_eq!(finalizer["tool_choice"], disabled);
    }

    #[tokio::test(start_paused = true)]
    async fn accepts_a_final_answer_84_seconds_after_the_exploration_cutoff() {
        let (result, trace) = run(
            "reviewer",
            900,
            Exploration::Stall,
            84,
            ANSWER,
            (5, None),
            Controls::default(),
        )
        .await;
        let result = result.unwrap();
        assert_eq!(result.text, ANSWER);
        assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
        assert!(!result.meta.finalizer_timed_out);
        assert_eq!(result.meta.steps, 1);
        assert_eq!(result.meta.usage.turns, 1);
        assert_eq!(result.meta.usage.input, 5);
        assert!(!result.meta.usage_complete);
        assert_requests(&trace, [0, 780], [780, 120]);
        assert_eq!(
            *trace.dropped.lock().unwrap(),
            [("exploration", secs(780)), ("finalizer", secs(864))]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn rejects_a_final_answer_at_the_original_deadline_without_retrying() {
        let (result, trace) = run(
            "reviewer",
            900,
            Exploration::Stall,
            120,
            ANSWER,
            (5, None),
            Controls::default(),
        )
        .await;
        let failure = result.unwrap_err();
        assert!(matches!(failure.kind, RunError::Limit(RunLimit::Timeout)));
        assert_eq!(failure.meta.limit, Some(RunLimit::Timeout));
        assert!(failure.meta.finalizer_timed_out);
        assert_eq!(failure.meta.steps, 0);
        let gaps = failure.meta.usage_gaps.unwrap();
        assert_eq!(gaps.reasons, [(UsageGapReason::TaskDeadline, 2)].into());
        assert_eq!(gaps.estimated_output_tokens, 4096);
        assert_eq!(
            gaps.estimated_input_tokens,
            trace
                .requests
                .lock()
                .unwrap()
                .iter()
                .map(|(_, _, body)| (body.to_string().len() as u64).div_ceil(3))
                .sum::<u64>(),
        );
        assert_requests(&trace, [0, 780], [780, 120]);
        assert_eq!(
            *trace.dropped.lock().unwrap(),
            [("exploration", secs(780)), ("finalizer", secs(900))]
        );
    }

    #[tokio::test(start_paused = true)]
    async fn drops_a_running_tool_and_finalizes_with_results_for_every_call() {
        let (result, trace) = run(
            "reviewer",
            900,
            Exploration::Calls(2),
            0,
            ANSWER,
            (5, Some(2)),
            Controls {
                stall_tool: true,
                ..Controls::default()
            },
        )
        .await;
        let result = result.unwrap();
        assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
        assert_eq!(result.meta.steps, 2);
        assert_requests(&trace, [0, 780], [780, 120]);
        assert_eq!(
            *trace.dropped.lock().unwrap(),
            [
                ("exploration", secs(0)),
                ("tool", secs(780)),
                ("finalizer", secs(780))
            ]
        );
        let requests = trace.requests.lock().unwrap();
        let history = requests[1].2["messages"].as_array().unwrap();
        let results: Vec<_> = history
            .iter()
            .filter(|item| item["role"] == "tool")
            .collect();
        assert_eq!(results.len(), 2);
        for (index, result) in results.iter().enumerate() {
            assert_eq!(result["tool_call_id"], index.to_string());
            let content: Value = serde_json::from_str(result["content"].as_str().unwrap()).unwrap();
            assert_eq!(content["error"], "tool deadline exceeded");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn retry_after_delays_finalization_without_extending_the_deadline() {
        for anthropic in [false, true] {
            let (result, trace) = run(
                "reviewer",
                900,
                retry_after(20),
                111,
                ANSWER,
                (5, None),
                Controls {
                    anthropic,
                    ..Controls::default()
                },
            )
            .await;
            let failure = result.unwrap_err();
            assert!(matches!(failure.kind, RunError::Limit(RunLimit::Timeout)));
            assert_eq!(failure.meta.limit, Some(RunLimit::Timeout));
            assert!(failure.meta.finalizer_timed_out);
            assert_requests(&trace, [0, 790], [780, 110]);
            assert_eq!(
                *trace.dropped.lock().unwrap(),
                [("exploration", secs(770)), ("finalizer", secs(900))]
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn anthropic_handoff_marks_only_server_error_usage_incomplete() {
        for (status, usage_complete) in [(504, false), (429, true)] {
            let (result, trace) = run(
                "reviewer",
                900,
                Exploration::Rejected {
                    at: secs(770),
                    status,
                    retry_after: Some(20),
                },
                0,
                ANSWER,
                (5, None),
                Controls {
                    anthropic: true,
                    ..Controls::default()
                },
            )
            .await;
            let result = result.unwrap();
            assert_eq!(result.text, ANSWER);
            assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
            assert_eq!(result.meta.usage.input, 5);
            assert_eq!(result.meta.usage_complete, usage_complete, "HTTP {status}");
            if usage_complete {
                assert!(result.meta.usage_gaps.is_none());
            } else {
                let gaps = result.meta.usage_gaps.unwrap();
                assert_eq!(gaps.reasons, [(UsageGapReason::Http5xx, 1)].into());
                assert_eq!(gaps.estimated_output_tokens, 1000);
            }
            assert_requests(&trace, [0, 790], [780, 110]);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn retry_after_at_or_after_original_deadline_preserves_provider_error() {
        for (agent, seconds) in [("reviewer", 130), ("reviewer", 131), ("verifier", 130)] {
            let start = Instant::now();
            let (result, trace) = run(
                agent,
                900,
                retry_after(seconds),
                0,
                ANSWER,
                (5, None),
                Controls::default(),
            )
            .await;
            let failure = result.unwrap_err();
            assert!(
                matches!(failure.kind, RunError::Transport(TransportError::Http {
                status: 429, retry_after: Some(value),
            }) if value == seconds.to_string())
            );
            assert_eq!(failure.meta.limit, None);
            assert_eq!(start.elapsed(), secs(770));
            assert_eq!(trace.requests.lock().unwrap().len(), 1);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_during_retry_after_wait_prevents_finalization() {
        let cancel = CancellationToken::new();
        let start = Instant::now();
        let ((result, trace), ()) = tokio::join!(
            run(
                "reviewer",
                900,
                retry_after(20),
                10,
                ANSWER,
                (5, None),
                Controls {
                    cancel: Some(&cancel),
                    ..Controls::default()
                }
            ),
            async {
                sleep(secs(775)).await;
                cancel.cancel();
            },
        );
        let failure = result.unwrap_err();
        assert!(failure.kind.is_aborted());
        assert!(failure.meta.usage_gaps.is_none());
        assert_eq!(start.elapsed(), secs(775));
        assert_eq!(trace.requests.lock().unwrap().len(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn cancelling_during_server_error_retry_keeps_only_the_http_gap() {
        // The retry at 778s fits before the 780s exploration deadline; cancel at 775s.
        let cancel = CancellationToken::new();
        let ((result, trace), ()) = tokio::join!(
            run(
                "reviewer",
                900,
                Exploration::Rejected {
                    at: secs(770),
                    status: 503,
                    retry_after: Some(8),
                },
                0,
                ANSWER,
                (5, None),
                Controls {
                    cancel: Some(&cancel),
                    ..Controls::default()
                },
            ),
            async {
                sleep(secs(775)).await;
                cancel.cancel();
            },
        );
        let failure = result.unwrap_err();
        assert!(failure.kind.is_aborted());
        assert!(!failure.meta.usage_complete);
        assert_eq!(trace.requests.lock().unwrap().len(), 1);
        let gaps = failure.meta.usage_gaps.unwrap();
        assert_eq!(gaps.reasons, [(UsageGapReason::Http5xx, 1)].into());
        assert_eq!(gaps.estimated_output_tokens, 2048);
    }

    #[tokio::test(start_paused = true)]
    async fn direct_usage_gaps_request_timeout_network_and_in_flight_cancellation() {
        use UsageGapReason::*;
        for (exploration, reason) in [
            (Exploration::Stall, RequestTimeout),
            (Exploration::NetworkError, NetworkError),
        ] {
            let (result, trace) = run(
                "verifier",
                10,
                exploration,
                0,
                ANSWER,
                (5, None),
                Controls {
                    request_timeout: Some(1000),
                    ..Controls::default()
                },
            )
            .await;
            let gaps = result.unwrap().meta.usage_gaps.unwrap();
            assert_eq!(gaps.reasons, [(reason, 1)].into());
            let requests = trace.requests.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert_eq!(requests[0].2, requests[1].2);
        }
        let cancel = CancellationToken::new();
        let ((result, trace), ()) = tokio::join!(
            run(
                "verifier",
                10,
                Exploration::Stall,
                0,
                ANSWER,
                (5, None),
                Controls {
                    cancel: Some(&cancel),
                    ..Controls::default()
                }
            ),
            async {
                sleep(secs(1)).await;
                cancel.cancel();
            },
        );
        let failure = result.unwrap_err();
        assert!(failure.kind.is_aborted());
        assert_eq!(trace.requests.lock().unwrap().len(), 1);
        assert_eq!(
            failure.meta.usage_gaps.unwrap().reasons,
            [(Cancelled, 1)].into()
        );
    }

    #[tokio::test(start_paused = true)]
    async fn direct_usage_gaps_cover_later_malformed_responses_only_after_a_gap() {
        for prior_gap in [false, true] {
            let (result, trace) = run(
                "reviewer",
                10,
                Exploration::CallsThenMalformed(1, prior_gap),
                0,
                ANSWER,
                (5, None),
                Controls::default(),
            )
            .await;
            let failure = result.unwrap_err();
            assert!(matches!(
                failure.kind,
                RunError::Transport(TransportError::Protocol(_))
            ));
            assert_eq!(failure.meta.steps, 1);
            assert_eq!(failure.meta.usage.input, 5);
            assert_eq!(failure.meta.usage_complete, !prior_gap);
            assert_eq!(failure.meta.usage_details_complete, Some(false));
            assert_eq!(failure.meta.cache_read_complete, Some(false));
            let requests = trace.requests.lock().unwrap();
            assert_eq!(requests.len(), if prior_gap { 3 } else { 2 });
            if prior_gap {
                let gaps = failure.meta.usage_gaps.unwrap();
                assert_eq!(
                    gaps.reasons,
                    [
                        (UsageGapReason::Http5xx, 1),
                        (UsageGapReason::MissingUsage, 1)
                    ]
                    .into()
                );
                let estimate =
                    |index: usize| (requests[index].2.to_string().len() as u64).div_ceil(3);
                assert_eq!(
                    gaps.estimated_input_tokens,
                    estimate(0) + estimate(2).max(5)
                );
                assert_eq!(gaps.estimated_output_tokens, 2 * 2048);
            } else {
                assert!(failure.meta.usage_gaps.is_none());
            }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn direct_usage_gaps_missing_and_impossible_counts_preserve_measurements() {
        use UsageGapReason::*;
        for (anthropic, response, reason, measured) in [
            (
                false,
                json!({"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}]}),
                MissingUsage,
                0,
            ),
            (
                false,
                json!({"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":2,"prompt_cache_hit_tokens":8}}),
                InvalidUsage,
                7,
            ),
            (
                true,
                json!({"type":"message","role":"assistant","content":[{"type":"text","text":"answer"}],"stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":-1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}),
                InvalidUsage,
                7,
            ),
        ] {
            let (result, trace) = run(
                "verifier",
                10,
                Exploration::Answer(response),
                0,
                ANSWER,
                (5, None),
                Controls {
                    anthropic,
                    ..Controls::default()
                },
            )
            .await;
            let meta = result.unwrap().meta;
            assert_eq!(meta.usage.input, measured);
            assert!(!meta.usage_complete);
            let gaps = meta.usage_gaps.unwrap();
            assert_eq!(gaps.reasons, [(reason, 1)].into());
            let requests = trace.requests.lock().unwrap();
            assert_eq!(requests.len(), 1);
            assert_eq!(
                gaps.estimated_input_tokens,
                (requests[0].2.to_string().len() as u64).div_ceil(3)
            );
            assert_eq!(
                gaps.estimated_output_tokens,
                if anthropic { 1000 } else { 2048 }
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn computed_backoff_that_exceeds_exploration_budget_still_finalizes_immediately() {
        let at = Duration::from_millis(779_999);
        let (result, trace) = run(
            "reviewer",
            900,
            Exploration::Rejected {
                at,
                status: 429,
                retry_after: None,
            },
            0,
            ANSWER,
            (5, None),
            Controls::default(),
        )
        .await;
        let result = result.unwrap();
        assert_eq!(result.text, ANSWER);
        assert_eq!(result.meta.limit, Some(RunLimit::Timeout));
        let requests = trace.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[1].0, at);
        assert_eq!(requests[1].2["tool_choice"], "none");
    }

    #[tokio::test(start_paused = true)]
    async fn verifier_retries_with_tools_when_retry_after_fits_its_budget() {
        let (result, trace) = run(
            "verifier",
            900,
            retry_after(20),
            0,
            ANSWER,
            (5, None),
            Controls::default(),
        )
        .await;
        let result = result.unwrap();
        assert_eq!(result.text, ANSWER);
        assert_eq!(result.meta.limit, None);
        let requests = trace.requests.lock().unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[1].0, secs(790));
        assert_eq!(requests[1].2, requests[0].2);
    }

    #[tokio::test(start_paused = true)]
    async fn early_turn_and_tool_caps_still_finalize_immediately() {
        for caps in [(1, None), (5, Some(1))] {
            let (result, trace) = run(
                "reviewer",
                900,
                Exploration::Calls(1),
                1,
                ANSWER,
                caps,
                Controls::default(),
            )
            .await;
            let result = result.unwrap();
            assert_eq!(result.text, ANSWER);
            assert_eq!(result.meta.limit, Some(RunLimit::Cap));
            assert_eq!(result.meta.steps, 2);
            assert_requests(&trace, [0, 0], [780, 900]);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn short_reviewer_budget_reserves_one_fifth_but_verifier_still_gets_grace() {
        let (result, trace) = run(
            "reviewer",
            30,
            Exploration::Stall,
            5,
            ANSWER,
            (5, None),
            Controls::default(),
        )
        .await;
        assert_eq!(result.unwrap().text, ANSWER);
        assert_requests(&trace, [0, 24], [24, 6]);
        let (result, trace) = run(
            "verifier",
            30,
            Exploration::Stall,
            59,
            "answer",
            (5, None),
            Controls::default(),
        )
        .await;
        assert_eq!(result.unwrap().text, "answer");
        assert_requests(&trace, [0, 30], [30, 60]);
    }

    #[tokio::test(start_paused = true)]
    async fn empty_reviewer_final_answer_is_still_a_failure() {
        let (result, trace) = run(
            "reviewer",
            30,
            Exploration::Stall,
            1,
            "",
            (5, None),
            Controls::default(),
        )
        .await;
        let failure = result.unwrap_err();
        assert!(matches!(failure.kind, RunError::EmptyFinalizer));
        assert_eq!(failure.meta.steps, 1);
        assert_eq!(failure.meta.limit, Some(RunLimit::Timeout));
        assert_requests(&trace, [0, 24], [24, 6]);
    }
}
