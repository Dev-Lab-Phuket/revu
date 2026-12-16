use std::{
    env, fs, io,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
    time::{Duration, Instant},
};

use revu_core::{
    config::Config,
    cost::{Prices, calculate_cost},
    model_overrides::validate_model_route,
    profile::{ResolveProfileInput, resolve_profile},
    types::{DiffHunk, FindingSource, ReviewInput, ReviewMode, Reviewer},
};
use revu_engine::{
    input::pack::{InputPackContext, assemble_input_pack},
    runner::{
        contracts::{RunError, RunLimit, RunMeta, RunOptions, Runner},
        direct::create_runner,
        routing::TrustedRoutes,
    },
    stages::{prompts, review::parse_findings},
    tools::{
        dispatch::SandboxTools,
        policy::{ToolPolicy, Worktree},
    },
};
use tokio_util::sync::CancellationToken;

use super::CheckOutput;

const REFUSAL: &str = "Subscription probe requires --deep, explicit --endpoint and REVU_LIVE_OPENAI_CODEX=1 outside CI; not dispatched";

pub(super) fn run(output: &mut CheckOutput, config: &Config, model: &str) {
    if TrustedRoutes::from_config(config).targets_codex(model) {
        // An ordinary probe never attaches a Codex host or admits fallback routes.
        output.check("fail", "model-probe", REFUSAL);
        return;
    }
    if let Err(error) = validate_model_route(model) {
        output.check("fail", "model-probe", format_args!("failed: {error}"));
        return;
    }
    let Ok(profile) = resolve_profile(ResolveProfileInput::new(config)) else {
        output.check("fail", "model-probe", "failed: invalid review profile");
        return;
    };
    let cap = profile
        .max_turns
        .as_ref()
        .and_then(|caps| caps.get(&Reviewer::Correctness))
        .copied()
        .unwrap_or(45) as usize;
    let Ok(fixture) = Fixture::create_in(&env::temp_dir()) else {
        output.check(
            "fail",
            "model-probe",
            "failed: cannot create isolated fixture",
        );
        return;
    };
    let Ok(worktree) = Worktree::bind(&fixture.0) else {
        output.check(
            "fail",
            "model-probe",
            "failed: cannot bind isolated fixture",
        );
        return;
    };
    let Ok(input) = fixture.input() else {
        output.check(
            "fail",
            "model-probe",
            "failed: cannot write isolated fixture",
        );
        return;
    };
    let Ok(mut runner) = create_runner(
        config,
        worktree,
        ToolPolicy::from_config(config),
        Some(Box::new(SandboxTools::default())),
        Box::new(|name| env::var(name).ok()),
    ) else {
        output.check("fail", "model-probe", "failed: Direct runner unavailable");
        return;
    };
    let prices: Prices = serde_json::from_value(config["prices"].clone()).unwrap_or_default();
    if let Ok(runtime) = super::runtime() {
        runtime.block_on(execute(output, &mut runner, &input, model, cap, &prices));
    } else {
        output.check("fail", "model-probe", "failed: Direct runtime unavailable");
    }
}

async fn execute(
    output: &mut CheckOutput,
    runner: &mut dyn Runner,
    input: &ReviewInput,
    model: &str,
    cap: usize,
    prices: &Prices,
) {
    if let Err(error) = runner.freeze_routes(&[model]) {
        output.check("fail", "model-probe", format_args!("failed: {error}"));
        return;
    }
    let pack = assemble_input_pack(
        input,
        &Default::default(),
        &InputPackContext {
            reviewer: Some(FindingSource::Correctness),
            tool_read_budget: Some(cap.saturating_sub(5)),
            ..InputPackContext::default()
        },
    );
    let prompt = format!(
        "{pack}\n\n## Role instructions: correctness\n{}",
        prompts::CORRECTNESS.trim()
    );
    let started = Instant::now();
    let result = runner
        .run(RunOptions {
            model,
            agent: "reviewer",
            prompt: &prompt,
            max_turns: Some(cap),
            tool_budget: None,
            timeout: Duration::from_secs(100),
            finalize_on_limit: true,
            transport_retries: false,
            telemetry: None,
            write_scope: None,
            cache_key: None,
            variant: None,
            cancel: &CancellationToken::new(),
        })
        .await;
    match result {
        Ok(result) => {
            match parse_findings(&result.text, FindingSource::Correctness, false, false) {
                Ok(findings) => {
                    let cost = calculate_cost(Some(model), &result.meta.usage, prices);
                    let cost = if cost.priced {
                        format!("${:.8}", cost.cost_usd)
                    } else {
                        "unknown".into()
                    };
                    output.check("pass", "model-probe", format_args!("model={model}; cap={cap} turns / 100 s; wall={:.3}s; {}; cost={cost}; parsed_array=yes; findings={}", started.elapsed().as_secs_f64(), usage(&result.meta, true, false), findings.len()));
                }
                Err(_) => output.check("fail", "model-probe", "failed: invalid reviewer response"),
            }
        }
        Err(error) => {
            let timeout = matches!(
                error.kind,
                RunError::Limit(RunLimit::Timeout)
                    | RunError::Transport(revu_engine::runner::http::TransportError::Timeout)
            );
            let detail = if timeout {
                "direct runner limit: Timeout"
            } else {
                "Direct runner execution failed"
            };
            output.check(
                "fail",
                "model-probe",
                format_args!("failed: {detail}; {}", usage(&error.meta, false, timeout)),
            );
        }
    }
}

fn usage(meta: &RunMeta, finalized: bool, timeout: bool) -> String {
    let usage = &meta.usage;
    let cache_known = meta.cache_read_complete.or(meta.usage_details_complete) != Some(false);
    let token = |value: u64| {
        if cache_known {
            value.to_string()
        } else {
            "unavailable".into()
        }
    };
    let cache_read = token(usage.cache_read);
    let cache_write = token(usage.cache_write);
    let tokens = if meta.usage_details_complete == Some(false) {
        format!(
            "prompt:{},completion:{},cache_read:{cache_read},cache_write:{cache_write},reasoning:unavailable,turns:{}; configured-price cost conservative, not an exact invoice",
            usage.input.saturating_add(usage.cache_read),
            usage.output.saturating_add(usage.reasoning),
            usage.turns
        )
    } else {
        format!(
            "input:{},cache_read:{cache_read},cache_write:{cache_write},output:{},reasoning:{},turns:{}",
            usage.input, usage.output, usage.reasoning, usage.turns
        )
    };
    format!(
        "tokens={tokens}; timed_out={}; finalized_after_cap={}",
        timeout || meta.limit == Some(RunLimit::Timeout) || meta.finalizer_timed_out,
        finalized && meta.limit.is_some()
    )
}

struct Fixture(PathBuf);

impl Fixture {
    fn create_in(base: &std::path::Path) -> io::Result<Self> {
        use std::os::unix::fs::DirBuilderExt;
        static SEQUENCE: AtomicU64 = AtomicU64::new(0);
        let clock = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let path = base.join(format!(
            "revu-model-probe-{}-{clock}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        Ok(Self(path))
    }

    fn input(&self) -> io::Result<ReviewInput> {
        let mut files = Vec::new();
        let mut hunks = Vec::new();
        for name in ["alpha", "beta", "gamma"] {
            let file = format!("{name}.ts");
            let line = format!("export const {name} = 1;");
            fs::write(self.0.join(&file), format!("{line}\n"))?;
            files.push(file.clone());
            hunks.push(DiffHunk {
                file,
                text: format!("@@ -0,0 +1 @@\n+{line}"),
                new_start: 1,
                new_lines: 1,
                added_lines: vec![1],
            });
        }
        Ok(ReviewInput {
            repo: "revu/doctor-probe".into(),
            cwd: self.0.to_string_lossy().into_owned(),
            mode: ReviewMode::Branch,
            pr: None,
            base_sha: "0000000".into(),
            head_sha: "0000001".into(),
            hunks,
            changed_files: files,
            author_instructions: None,
            source_snapshot: None,
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[cfg(test)]
mod tests {
    use revu_engine::runner::contracts::{BoxFuture, RunFailure, RunResult};

    use super::*;

    struct Fake {
        calls: usize,
        mode: &'static str,
    }

    impl Runner for Fake {
        fn freeze_routes(
            &mut self,
            models: &[&str],
        ) -> Result<(), revu_engine::runner::routing::RouteError> {
            assert_eq!(models, ["test/model"]);
            Ok(())
        }
        fn signature(&self, _model: &str, _agent: &str) -> Option<String> {
            None
        }
        fn execution_signature(&self, _model: &str, _agent: &str) -> Option<String> {
            None
        }
        fn billing_for_model(&self, _model: &str) -> Option<revu_core::types::Billing> {
            None
        }

        fn run<'a>(
            &'a mut self,
            options: RunOptions<'a>,
        ) -> BoxFuture<'a, Result<RunResult, RunFailure>> {
            self.calls += 1;
            assert_eq!(options.agent, "reviewer");
            assert_eq!(options.model, "test/model");
            assert_eq!(options.max_turns, Some(45));
            assert_eq!(options.timeout, Duration::from_secs(100));
            assert!(options.finalize_on_limit);
            assert!(options.write_scope.is_none());
            assert!(options.prompt.contains("## Role instructions: correctness"));
            for file in ["alpha.ts", "beta.ts", "gamma.ts"] {
                assert!(options.prompt.contains(file));
            }
            let mode = self.mode;
            Box::pin(async move {
                let mut meta = RunMeta {
                    usage_details_complete: Some(false),
                    cache_read_complete: Some(false),
                    limit: Some(RunLimit::Timeout),
                    ..RunMeta::default()
                };
                meta.usage.input = 7;
                meta.usage.output = 3;
                meta.usage.turns = 1;
                match mode {
                    "valid" => Ok(RunResult {
                        text: "```json\n[]\n```".into(),
                        meta,
                    }),
                    "invalid" => Ok(RunResult {
                        text: "Bearer sentinel".into(),
                        meta,
                    }),
                    _ => Err(RunFailure {
                        kind: RunError::Limit(RunLimit::Timeout),
                        meta: Box::new(meta),
                    }),
                }
            })
        }
    }

    #[test]
    fn admin_state_model_probe_uses_one_real_pack_and_reports_finalized_and_partial_usage() {
        let runtime = super::super::runtime().unwrap();
        let sandbox = revu_core::test_support::TestContext::new().unwrap();
        let fixture = Fixture::create_in(sandbox.root()).unwrap();
        let path = fixture.0.clone();
        let input = fixture.input().unwrap();
        for (mode, code) in [("valid", 0), ("invalid", 1), ("timeout", 1)] {
            let mut runner = Fake { calls: 0, mode };
            let mut checks = CheckOutput::default();
            runtime.block_on(execute(
                &mut checks,
                &mut runner,
                &input,
                "test/model",
                45,
                &Prices::new(),
            ));
            assert_eq!(runner.calls, 1);
            assert_eq!(checks.outcome.code, code);
            assert!(!checks.outcome.stdout.contains("sentinel"));
            assert!(!checks.outcome.stdout.contains("accounting"));
            if mode != "invalid" {
                assert!(
                    checks
                        .outcome
                        .stdout
                        .contains("tokens=prompt:7,completion:3,cache_read:unavailable")
                );
                assert!(checks.outcome.stdout.contains(&format!(
                    "timed_out=true; finalized_after_cap={}",
                    code == 0
                )));
            }
        }
        drop(fixture);
        assert!(!path.exists());
    }
}
