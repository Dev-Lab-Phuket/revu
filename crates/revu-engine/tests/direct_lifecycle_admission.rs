use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};

use chrono::{DateTime, Utc};
use revu_core::test_support::TestContext;
use revu_engine::{
    runner::{
        admission::{AdmissionError, AdmissionGuards, AdmittedRunner, DailyBudget, daily_spend},
        contracts::{
            Billing, BoxFuture, RunError, RunFailure, RunMeta, RunOptions, RunResult, Runner,
        },
        routing::RouteError,
    },
    state::db::StateDb,
};
use tokio_util::sync::CancellationToken;

const REPO: &str = "owner/project";
const DAY: &str = "2026-01-02T01:00:00.000Z";
const A: &str = "api";
const S: &str = "subscription";

#[derive(Default)]
struct Base {
    calls: usize,
    differing_signature: bool,
    fail: bool,
}

impl Runner for Base {
    fn freeze_routes(&mut self, _: &[&str]) -> Result<(), RouteError> {
        Ok(())
    }
    fn signature(&self, _: &str, _: &str) -> Option<String> {
        Some("planned".into())
    }
    fn execution_signature(&self, _: &str, _: &str) -> Option<String> {
        Some(
            if self.differing_signature {
                "other"
            } else {
                "planned"
            }
            .into(),
        )
    }
    fn billing_for_model(&self, model: &str) -> Option<Billing> {
        match model {
            A => Some(Billing::Api),
            S => Some(Billing::Subscription),
            _ => None,
        }
    }
    fn run<'a>(&'a mut self, _: RunOptions<'a>) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
        Box::pin(async move {
            self.calls += 1;
            if self.fail {
                return Err(RunFailure {
                    kind: RunError::Aborted,
                    meta: Box::default(),
                });
            }
            Ok(RunResult {
                text: "ok".into(),
                meta: RunMeta::default(),
            })
        })
    }
}

fn options<'a>(model: &'a str, cancel: &'a CancellationToken) -> RunOptions<'a> {
    RunOptions {
        model,
        cancel,
        agent: "reviewer",
        prompt: "synthetic",
        max_turns: None,
        tool_budget: None,
        transport_retries: true,
        telemetry: None,
        timeout: Duration::from_secs(1),
        finalize_on_limit: false,
        write_scope: None,
        cache_key: None,
        variant: None,
    }
}

fn assert_policy(failure: RunFailure, expected: AdmissionError) {
    assert!(matches!(failure.kind, RunError::Policy(actual) if actual == expected));
    assert_eq!(failure.meta.steps, 0);
    assert_eq!(failure.meta.usage, Default::default());
    assert!(failure.meta.usage_complete);
}

#[tokio::test]
async fn direct_lifecycle_admission_reads_live_isolated_ledger_and_effective_billing() {
    let context = TestContext::new().unwrap();
    let state = Mutex::new(StateDb::open(context.repo.join("state.db")).unwrap());
    let now = DAY.parse::<DateTime<Utc>>().unwrap();
    let dispatches = AtomicUsize::new(0);
    let read = || daily_spend(&state.lock().unwrap(), REPO, now, None);
    let dispatch = || {
        dispatches.fetch_add(1, Ordering::Relaxed);
    };
    let mut runner = AdmittedRunner::new(
        Base::default(),
        AdmissionGuards {
            budget: Some(DailyBudget {
                read: &read,
                limit: 1.0,
            }),
            on_dispatch: Some(&dispatch),
            ..AdmissionGuards::default()
        },
    );
    assert_eq!(read().unwrap(), (0.0, true));
    assert_eq!(runner.signature(A, "reviewer"), None);
    assert_eq!(runner.billing_for_model(A), None);
    runner.freeze_routes(&[A, S]).unwrap();
    assert!(runner.freeze_routes(&["out-of-set"]).is_err());
    assert_eq!(runner.execution_signature("out-of-set", "reviewer"), None);
    assert_eq!(runner.billing_for_model(S), Some(Billing::Subscription));
    assert_eq!(runner.signature(A, "reviewer").as_deref(), Some("planned"));
    assert_eq!(dispatches.load(Ordering::Relaxed), 0);
    let cancel = CancellationToken::new();
    assert_eq!(runner.run(options(A, &cancel)).await.unwrap().text, "ok");
    assert_eq!(
        runner.execution_signature(A, "reviewer").as_deref(),
        Some("planned")
    );
    let components = r#"{
        "api": {"cost_usd": 0.40, "cost_complete": true},
        "subscription": {"cost_usd": 0.80, "cost_complete": true}
    }"#;
    state.lock().unwrap().connection().execute(
        "INSERT INTO runs (id, repo, mode, status, started_at, cost_usd, cost_complete, cost_components_json)
         VALUES ('prior', ?1, 'local', 'completed', ?2, 1.20, 1, ?3)",
        rusqlite::params![REPO, DAY, components],
    ).unwrap();
    assert_eq!(read().unwrap(), (0.40, true));
    assert_eq!(runner.run(options(A, &cancel)).await.unwrap().text, "ok");

    // A legacy row with only a scalar cost still counts toward the limit.
    state
        .lock()
        .unwrap()
        .connection()
        .execute(
            "UPDATE runs SET cost_usd=1.0, cost_components_json=NULL WHERE id='prior'",
            [],
        )
        .unwrap();
    assert_policy(
        runner.run(options(A, &cancel)).await.unwrap_err(),
        AdmissionError::Budget,
    );
    assert_eq!(runner.execution_signature(A, "reviewer"), None);
    assert_eq!(runner.run(options(S, &cancel)).await.unwrap().text, "ok");
    state
        .lock()
        .unwrap()
        .connection()
        .execute("UPDATE runs SET cost_complete=0", [])
        .unwrap();
    for model in [A, S] {
        assert_policy(
            runner.run(options(model, &cancel)).await.unwrap_err(),
            AdmissionError::Budget,
        );
    }
    assert!(matches!(
        runner
            .run(options("out-of-set", &cancel))
            .await
            .unwrap_err()
            .kind,
        RunError::Authority
    ));
    assert_eq!(runner.execution_signature(S, "reviewer"), None);
    assert_eq!(dispatches.load(Ordering::Relaxed), 3);
    assert_eq!(runner.base().calls, 3);
}

#[test]
fn direct_lifecycle_admission_prices_stored_gaps_without_charging_subscription() {
    use revu_engine::runner::admission::admit_daily_budget;
    let context = TestContext::new().unwrap();
    let state = StateDb::open(&context.state).unwrap();
    let now = DAY.parse::<DateTime<Utc>>().unwrap();
    state.connection().execute(
        "INSERT INTO runs (id, repo, mode, status, started_at, cost_usd, cost_complete, cost_components_json)
         VALUES ('prior', ?1, 'local', 'completed', ?2, 10.5, 0, ?3)",
        rusqlite::params![REPO, DAY, r#"{
            "api": {"cost_usd": 0.5, "cost_complete": false, "cost_estimated_usd": 0.25},
            "subscription": {"cost_usd": 10, "cost_complete": false, "cost_estimated_usd": 3}
        }"#],
    ).unwrap();
    let spend = daily_spend(&state, REPO, now, None).unwrap();
    assert_eq!(spend, (0.75, true));
    state
        .connection()
        .execute(
            "UPDATE runs SET cost_components_json=?1 WHERE id='prior'",
            [
                r#"{"api":{"cost_usd":0.5,"cost_complete":false,"cost_estimated_usd":0.25},
             "subscription":{"cost_usd":10,"cost_complete":true}}"#,
            ],
        )
        .unwrap();
    let spend = daily_spend(&state, REPO, now, None).unwrap();
    assert_eq!(spend, (0.75, true));
    assert_eq!(admit_daily_budget(spend, 1.0, Billing::Api), Ok(()));
    assert_eq!(
        admit_daily_budget(spend, 0.75, Billing::Api),
        Err(AdmissionError::Budget)
    );
    assert_eq!(
        admit_daily_budget(spend, 0.75, Billing::Subscription),
        Ok(())
    );

    // Historical partial rows without an estimate still close the guard, even
    // when their metered component is complete and only the parent flags a gap.
    for complete in [true, false] {
        let parts = serde_json::json!({"api":{"cost_usd":0.5,"cost_complete":complete}});
        state
            .connection()
            .execute(
                "UPDATE runs SET cost_components_json=?1 WHERE id='prior'",
                [parts.to_string()],
            )
            .unwrap();
        let spend = daily_spend(&state, REPO, now, None).unwrap();
        assert_eq!(
            admit_daily_budget(spend, 1.0, Billing::Api),
            Err(AdmissionError::Budget)
        );
    }
}

#[tokio::test]
async fn direct_lifecycle_admission_memoizes_failed_once_guard_for_overlapping_callers() {
    let admissions = AtomicUsize::new(0);
    let admit = || {
        admissions.fetch_add(1, Ordering::Relaxed);
        Err(AdmissionError::Once)
    };
    let mut runner = AdmittedRunner::new(
        Base::default(),
        AdmissionGuards {
            once: Some(&admit),
            ..AdmissionGuards::default()
        },
    );
    runner.freeze_routes(&[A]).unwrap();
    // The mutable Runner contract serializes entry even when two callers are pending.
    let runner = tokio::sync::Mutex::new(runner);
    let cancel = CancellationToken::new();
    let call = || async { runner.lock().await.run(options(A, &cancel)).await };
    let (one, two) = tokio::join!(call(), call());
    for result in [one, two] {
        assert_policy(result.unwrap_err(), AdmissionError::Once);
    }
    assert_eq!(admissions.load(Ordering::Relaxed), 1);
    assert_eq!(runner.lock().await.base().calls, 0);
}

#[tokio::test]
async fn direct_lifecycle_admission_fences_ownership_and_invalidates_execution_identity() {
    let owned = AtomicBool::new(true);
    let ownership = || {
        owned
            .load(Ordering::Relaxed)
            .then_some(())
            .ok_or(AdmissionError::Ownership)
    };
    let mut runner = AdmittedRunner::new(
        Base::default(),
        AdmissionGuards {
            ownership: Some(&ownership),
            ..AdmissionGuards::default()
        },
    );
    runner.freeze_routes(&[A]).unwrap();
    let cancel = CancellationToken::new();
    assert!(runner.run(options(A, &cancel)).await.is_ok());
    assert_eq!(
        runner.execution_signature(A, "reviewer").as_deref(),
        Some("planned")
    );
    owned.store(false, Ordering::Relaxed);
    assert_policy(
        runner.run(options(A, &cancel)).await.unwrap_err(),
        AdmissionError::Ownership,
    );
    assert_eq!(runner.execution_signature(A, "reviewer"), None);
    assert_eq!(runner.base().calls, 1);
    for base in [
        Base {
            fail: true,
            ..Base::default()
        },
        Base {
            differing_signature: true,
            ..Base::default()
        },
    ] {
        let failed = base.fail;
        let mut runner = AdmittedRunner::new(base, AdmissionGuards::default());
        runner.freeze_routes(&[A]).unwrap();
        assert_eq!(runner.run(options(A, &cancel)).await.is_err(), failed);
        assert_eq!(runner.execution_signature(A, "reviewer"), None);
    }
}

#[allow(dead_code)]
#[path = "support/direct_http.rs"]
mod direct_http;

#[tokio::test]
async fn direct_lifecycle_admission_guards_the_real_runner_before_api_dispatch() {
    use revu_core::config::parse_config;
    use revu_engine::{
        runner::direct::create_runner,
        tools::policy::{ToolPolicy, Worktree},
    };
    let ctx = TestContext::new().unwrap();
    let server = direct_http::Fixture::bind().await;
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "provider/model" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{}/v1"
"#,
            server.url()
        ),
        Some(&ctx.home),
        &ctx.repo,
    )
    .unwrap();
    let open = AtomicBool::new(false);
    let dispatches = AtomicUsize::new(0);
    let ledger = || {
        Ok((
            if open.load(Ordering::Relaxed) {
                0.0
            } else {
                1.0
            },
            true,
        ))
    };
    let dispatch = || {
        dispatches.fetch_add(1, Ordering::Relaxed);
    };
    let mut runner = create_runner(
        &config,
        Worktree::bind(&ctx.repo).unwrap(),
        ToolPolicy::from_config(&config),
        None,
        Box::new(|_| None),
    )
    .unwrap()
    .with_admission(AdmissionGuards {
        budget: Some(DailyBudget {
            read: &ledger,
            limit: 1.0,
        }),
        on_dispatch: Some(&dispatch),
        ..AdmissionGuards::default()
    });
    let model = "provider/model";
    runner.freeze_routes(&[model]).unwrap();
    let cancel = CancellationToken::new();
    assert_policy(
        runner.run(options(model, &cancel)).await.unwrap_err(),
        AdmissionError::Budget,
    );
    assert_eq!(dispatches.load(Ordering::Relaxed), 0);
    assert!(
        tokio::time::timeout(Duration::from_millis(25), server.accept())
            .await
            .is_err()
    );
    open.store(true, Ordering::Relaxed);
    let serve = async {
        let (mut socket, _) = server.accept().await;
        direct_http::reply(
            &mut socket,
            "200 OK",
            "",
            br#"{"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}],"cost":0.25}"#,
        )
        .await
        .unwrap();
    };
    let (result, ()) = tokio::time::timeout(Duration::from_secs(2), async {
        tokio::join!(runner.run(options(model, &cancel)), serve)
    })
    .await
    .unwrap();
    let run = result.unwrap();
    assert_eq!(run.text, "answer");
    assert_eq!(run.meta.cost_reported, Some(0.25));
    assert_eq!(run.meta.billing, Some(Billing::Api));
    assert_eq!(dispatches.load(Ordering::Relaxed), 1);
}
