//! Optional decision resources for one selected comparison.

use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::Arc,
};

use revu_core::types::Reviewer;
use serde_json::Value;

use crate::{
    runner::{
        decision::{DecisionClient, DecisionWarning, HTTP_IN_FLIGHT_LIMIT},
        decision_factory::DecisionClients,
        decision_types::DecisionQuestionId,
    },
    stages::{
        decision_coordinator::{DecisionCoordinator, DecisionRecorder, EffectiveMode},
        decision_state::{DecisionCalibration, read_decision_calibration},
        review::{
            PlannedReviewTask, PlannedReviews, ReviewPlanInput, ReviewSamplePlan, plan_review_tasks,
        },
    },
};

type RoutedSamples<'a> = BTreeMap<usize, (ReviewSamplePlan, Vec<PlannedReviewTask<'a>>)>;

/// Route only correctness groups with cache misses. The normal planner remains
/// the source of task identities, routing and skip rules, including lens mode.
pub(crate) async fn route_second_samples<'a>(
    input: &ReviewPlanInput<'a>,
    baseline: &PlannedReviews<'a>,
    reused: &BTreeSet<String>,
    fits_run_cap: impl Fn(usize) -> bool,
) -> RoutedSamples<'a> {
    let Some(decision) = input.decisions.filter(|d| {
        input.profile.name == "standard"
            && input.profile.samples_explicit != Some(true)
            && d.effective_mode(DecisionQuestionId::SecondSample) != EffectiveMode::Off
    }) else {
        return BTreeMap::new();
    };
    let fresh = baseline
        .tasks
        .iter()
        .filter(|task| task.skip_reason.is_none() && !reused.contains(&task.task_id));
    // An active route can remove sample two. The remaining fresh work is
    // unavoidable; a shadow route cannot remove any work.
    let shadow = decision.config["second_sample"]["mode"] == "shadow";
    let mandatory = fresh
        .clone()
        .filter(|task| {
            shadow || task.config.reviewer != Reviewer::Correctness || task.sample_index == 0
        })
        .count();
    if !fits_run_cap(mandatory) {
        return BTreeMap::new();
    }
    let candidates = fresh
        .filter(|task| task.config.reviewer == Reviewer::Correctness)
        .map(|task| task.chunk_index)
        .collect::<BTreeSet<_>>();
    let mut candidates = candidates.into_iter();
    // Keep this pipeline bound in sync with the HTTP client admission limit.
    const _: () = assert!(HTTP_IN_FLIGHT_LIMIT == 4);
    let route = |index: Option<usize>| async move {
        let index = index?;
        let mut plan = plan_review_tasks(&ReviewPlanInput {
            chunks: &input.chunks[index..=index],
            decisions: Some(decision),
            docs_contract: None,
            custom_agents: &[],
            ..*input
        })
        .await;
        let sample = plan.sample_plans.remove(&0)?;
        plan.tasks
            .retain(|task| task.config.reviewer == Reviewer::Correctness);
        for task in &mut plan.tasks {
            task.chunk_index = index;
        }
        Some((index, (sample, plan.tasks)))
    };
    let mut routed = BTreeMap::new();
    while let Some(first) = candidates.next() {
        let (a, b, c, d) = tokio::join!(
            route(Some(first)),
            route(candidates.next()),
            route(candidates.next()),
            route(candidates.next())
        );
        routed.extend([a, b, c, d].into_iter().flatten());
    }
    routed
}

pub(crate) async fn route_admitted_samples<'a>(
    input: &ReviewPlanInput<'a>,
    baseline: &PlannedReviews<'a>,
    reused: &BTreeSet<String>,
    cancel: &tokio_util::sync::CancellationToken,
    plan: super::planned_cost::ReviewPlan<'_>,
    limits: revu_core::cost_guard::CostGuardInput,
) -> std::io::Result<RoutedSamples<'a>> {
    tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            input.cancellation.cancel();
            Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "review cancelled"))
        },
        routed = route_second_samples(input, baseline, reused, |fresh| {
            super::planned_cost::ReviewPlan { fresh, ..plan }.guard(limits).is_none()
        }) => Ok(routed),
    }
}

pub(crate) fn apply_second_samples<'a>(
    plan: &mut PlannedReviews<'a>,
    mut routed: RoutedSamples<'a>,
) {
    if routed.is_empty() {
        return;
    }
    let mut tasks = Vec::with_capacity(plan.tasks.len());
    let replaced: BTreeSet<_> = routed.keys().copied().collect();
    for task in std::mem::take(&mut plan.tasks) {
        if task.config.reviewer == Reviewer::Correctness {
            if let Some((sample, replacement)) = routed.remove(&task.chunk_index) {
                plan.sample_plans.insert(task.chunk_index, sample);
                tasks.extend(replacement);
                continue;
            }
            if replaced.contains(&task.chunk_index) {
                continue;
            }
        }
        tasks.push(task);
    }
    for (index, task) in tasks.iter_mut().enumerate() {
        task.task_index = index;
    }
    plan.tasks = tasks;
}

pub(crate) struct Decisions<'a> {
    config: &'a Value,
    client: Arc<dyn DecisionClient>,
    calibration: Vec<DecisionCalibration>,
    warn: DecisionWarning,
    _clients: DecisionClients,
}

impl<'a> Decisions<'a> {
    pub(crate) fn verify_prefilter<'b>(
        decision: Option<&'b DecisionCoordinator<'b>>,
    ) -> Option<&'b DecisionCoordinator<'b>> {
        decision
            .filter(|d| d.effective_mode(DecisionQuestionId::VerifyPrefilter) != EffectiveMode::Off)
    }

    pub(crate) fn new(
        config: &'a Value,
        home: Option<&Path>,
        config_home: &Path,
        cwd: &Path,
        warn: DecisionWarning,
    ) -> Option<Self> {
        if !["gate", "second_sample", "verify_prefilter"]
            .iter()
            .any(|stage| matches!(config[*stage]["mode"].as_str(), Some("shadow" | "active")))
        {
            return None;
        }
        let clients = DecisionClients::default();
        let client = clients.create(config, home, cwd, warn.clone())?;
        Some(Self {
            config,
            client,
            calibration: read_decision_calibration(config_home),
            warn,
            _clients: clients,
        })
    }

    pub(crate) fn coordinator<'b>(
        &'b self,
        recorder: Option<&'b dyn DecisionRecorder>,
        repo: &'b str,
        run_id: &'b str,
    ) -> DecisionCoordinator<'b> {
        DecisionCoordinator {
            config: self.config,
            client: Some(&*self.client),
            calibration: &self.calibration,
            recorder,
            repo,
            run_id: Some(run_id),
            warn: &self.warn,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};

    use revu_core::{
        profile::{ResolveProfileInput, resolve_profile},
        types::{DiffHunk, ReviewInput, ReviewMode, ReviewTestsPolicy},
    };
    use serde_json::{Map, json};
    use tokio::sync::Barrier;

    use crate::{
        input::chunk::{ChunkLimits, ChunkOptions, chunk_review_input},
        runner::{
            decision::{DecisionCancellation, DecisionFuture, DecisionResult},
            decision_types::DecisionAnswer,
            laya_protocol::DecisionQuestions,
        },
        stages::review::{ReviewConfig, ReviewRouting},
    };

    use super::*;

    struct Sidecar {
        requests: AtomicUsize,
        batch: Barrier,
    }

    impl DecisionClient for Sidecar {
        fn model(&self) -> &str {
            "offline"
        }

        fn decide<'a>(
            &'a self,
            _: &'a Map<String, Value>,
            _: &'a DecisionQuestions,
            _: &'a DecisionCancellation,
        ) -> DecisionFuture<'a> {
            Box::pin(async move {
                self.requests.fetch_add(1, Ordering::Relaxed);
                self.batch.wait().await;
                Some(DecisionResult {
                    answers: [(
                        "second_sample".into(),
                        DecisionAnswer::Noul { p_true: 0.01 },
                    )]
                    .into(),
                    latency_ms: 0.0,
                    model: None,
                    input_tokens: None,
                    truncated: None,
                })
            })
        }
    }

    #[tokio::test]
    async fn pipeline_second_sample_routes_only_admitted_cache_misses_four_at_a_time() {
        let input = ReviewInput {
            repo: "fixture/repo".into(),
            cwd: "/fixture".into(),
            mode: ReviewMode::Pr,
            pr: Some(7),
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
            changed_files: (0..6).map(|i| format!("file{i}.ts")).collect(),
            hunks: (0..6)
                .map(|i| DiffHunk {
                    file: format!("file{i}.ts"),
                    text: format!("@@ -1 +1 @@\n-export const val = 0;\n+export const val = {i};"),
                    new_start: 1,
                    new_lines: 1,
                    added_lines: vec![1],
                })
                .collect(),
            author_instructions: None,
            source_snapshot: None,
        };
        let chunks = chunk_review_input(
            &input,
            &BTreeMap::new(),
            ChunkLimits {
                max_files: 1,
                max_diff_lines: 100,
            },
            ChunkOptions::default(),
        );
        assert_eq!(chunks.len(), 6);
        let config = revu_core::config::parse_config("", None, Path::new("/fixture")).unwrap();
        let profile = resolve_profile(ResolveProfileInput {
            cli_profile: Some("standard"),
            ..ResolveProfileInput::new(&config)
        })
        .unwrap();
        let reviewers = [ReviewConfig {
            reviewer: Reviewer::Correctness,
            model: "offline",
            effort: None,
            required: true,
            timeout: None,
            max_turns: None,
        }];
        let sidecar = Sidecar {
            requests: AtomicUsize::new(0),
            batch: Barrier::new(HTTP_IN_FLIGHT_LIMIT),
        };
        let coordinator = DecisionCoordinator {
            config: &json!({"backend":"laya-http","second_sample":{"mode":"shadow"}}),
            client: Some(&sidecar),
            calibration: &[],
            recorder: None,
            repo: &input.repo,
            run_id: None,
            warn: &(Arc::new(|_: &str| {}) as DecisionWarning),
        };
        assert!(Decisions::verify_prefilter(Some(&coordinator)).is_none());
        let options = ReviewPlanInput {
            chunks: &chunks,
            reviewers: &reviewers,
            profile: &profile,
            routing: &ReviewRouting::default(),
            review_tests: ReviewTestsPolicy::Cheap,
            correctness_tests_model: "offline",
            security_lens: false,
            learnings: &[],
            documentation: None,
            docs_contract: None,
            custom_agents: &[],
            custom_reviewer: None,
            decisions: Some(&coordinator),
            cancellation: &DecisionCancellation::default(),
        };
        let mut baseline = plan_review_tasks(&ReviewPlanInput {
            decisions: None,
            ..options
        })
        .await;
        assert_eq!(baseline.tasks.len(), 12);
        let reused = baseline
            .tasks
            .iter()
            .filter(|task| task.chunk_index < 2)
            .map(|task| task.task_id.clone())
            .collect();
        let rejected = route_second_samples(&options, &baseline, &reused, |fresh| fresh < 8).await;
        assert!(rejected.is_empty());
        assert_eq!(sidecar.requests.load(Ordering::Relaxed), 0);
        let routed = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            route_second_samples(&options, &baseline, &reused, |fresh| fresh == 8),
        )
        .await
        .expect("four sidecar requests must overlap");
        assert_eq!(routed.keys().copied().collect::<Vec<_>>(), [2, 3, 4, 5]);
        assert_eq!(sidecar.requests.load(Ordering::Relaxed), 4);
        let task_ids: Vec<_> = baseline
            .tasks
            .iter()
            .map(|task| task.task_id.clone())
            .collect();
        apply_second_samples(&mut baseline, routed);
        assert_eq!(
            baseline
                .tasks
                .into_iter()
                .map(|task| task.task_id)
                .collect::<Vec<_>>(),
            task_ids
        );
    }
}
