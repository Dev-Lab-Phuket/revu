use revu_core::types::{CacheFailureCause, CacheFailurePhase, ReviewTestsPolicy, Reviewer};

use super::{LocalCacheGroup, PreparationFailure, PrepareLocalCache};
use crate::input::{
    chunk::Treatment,
    chunk_cache::{ChunkCacheKeyComponents, ChunkCacheKeyInput, documentation_cache_binding},
    pack::{input_pack_cache_parts, prompt_digest},
};
use crate::stages::{
    documentation::documentation_policy_digest,
    prompts,
    review::{PlannedReviewTask, effort_name, review_pack_context, review_prompt_digest},
    verify::verifier_prompt_digest,
};

const REPRESENTATION: &str = "ordinary-representation-v1";
const RESTRICTED_EVIDENCE: &str = "pr-restricted-private-evidence-v1";

fn cache_policy_digest<'a>(parts: impl IntoIterator<Item = &'a str>, restricted: bool) -> String {
    prompt_digest(
        parts
            .into_iter()
            .chain(restricted.then_some(RESTRICTED_EVIDENCE)),
    )
}

pub(super) fn planned_group<'p, 'a>(
    task: &'p PlannedReviewTask<'a>,
    args: &PrepareLocalCache<'_>,
    engine: String,
    restricted_evidence: bool,
) -> Result<LocalCacheGroup<'p, 'a>, PreparationFailure> {
    let chunk = &task.chunk;
    let reviewer = reviewer_name(task.config.reviewer);
    let variant = effort_name(task.config.effort);
    let docs = task
        .documentation
        .filter(|_| task.custom_agent.is_none())
        .map(|d| &d.projection);
    let ids = vec![task.task_id.clone()];
    let binding = documentation_cache_binding(docs, &ids, reviewer);
    let (context, budget) = review_pack_context(task, args.input, args.profile, args.context);
    let parts = input_pack_cache_parts(args.input, args.rules, &context);
    let review_prompt = review_prompt_digest();
    let verifier_prompt = verifier_prompt_digest();
    let doc_policy = documentation_policy_digest();
    let budget = budget.to_string();
    let roster = serde_json::to_string(
        &args
            .reviewers
            .iter()
            .map(|config| {
                let samples = &args.profile.samples;
                let n = match config.reviewer {
                    Reviewer::Correctness => Some(samples.correctness),
                    Reviewer::Guidelines => Some(samples.guidelines),
                    Reviewer::Security => Some(samples.security),
                    Reviewer::Maintainability => samples.maintainability,
                };
                (
                    reviewer_name(config.reviewer),
                    config.model,
                    effort_name(config.effort),
                    config.required,
                    n,
                )
            })
            .collect::<Vec<_>>(),
    )
    .expect("review roster serializes");
    let classification = chunk.chunk.classification;
    let review_tests = match args
        .profile
        .review_tests
        .unwrap_or(ReviewTestsPolicy::Cheap)
    {
        ReviewTestsPolicy::Cheap => "cheap",
        ReviewTestsPolicy::Full => "full",
        ReviewTestsPolicy::Skip => "skip",
    };
    let gate = match chunk.chunk.gate_treatment {
        Some(Treatment::Full) => "full",
        Some(Treatment::Light) => "light",
        Some(Treatment::Skip) => "skip",
        None => "none",
    };
    let security = task
        .security_lens
        .then(|| prompt_digest(["revu-security-lens-v1", prompts::SECURITY_LENS]));
    let maintainability = (task.config.reviewer == Reviewer::Maintainability)
        .then(|| prompt_digest(["revu-maintainability-v1", prompts::MAINTAINABILITY]));
    let verifier_effort = args.verifier_effort.unwrap_or_default();
    let rules = prompt_digest([parts.rules.as_str()]);
    let learnings = prompt_digest([parts.learnings.as_str()]);
    let agents = prompt_digest([parts.agents.as_str()]);
    let policy = cache_policy_digest(
        [
            parts.policy.as_str(),
            &review_prompt,
            &verifier_prompt,
            &engine,
            args.verifier_model,
            verifier_effort,
            &roster,
            classification,
            review_tests,
            REPRESENTATION,
            &doc_policy,
            gate,
            &budget,
        ]
        .into_iter()
        .chain(security.as_deref())
        .chain(maintainability.as_deref())
        .chain(args.graph_context_identity),
        restricted_evidence,
    );
    let custom_identity = task.custom_agent.map(|a| a.identity.as_str());
    let custom_agents_hash = task.custom_agent.map(|a| a.custom_agents_hash.as_str());
    let mut extras: std::collections::BTreeMap<_, _> = [
        ("review_prompt", review_prompt.as_str()),
        ("verifier_prompt", verifier_prompt.as_str()),
        ("engine", engine.as_str()),
        ("verifier_model", args.verifier_model),
        ("verifier_effort", verifier_effort),
        ("roster", &roster),
        ("classification", classification),
        ("review_tests", review_tests),
        ("representation", REPRESENTATION),
        ("documentation_policy", &doc_policy),
        ("gate_treatment", gate),
        ("tool_budget", &budget),
        ("security_lens", security.as_deref().unwrap_or_default()),
        (
            "documentation_binding",
            binding.as_ref().map_or("", |b| &b.digest),
        ),
    ]
    .into_iter()
    .chain(
        maintainability
            .as_deref()
            .map(|v| ("maintainability_prompt", v)),
    )
    .chain(args.graph_context_identity.map(|v| ("graph_context", v)))
    .map(|(k, v)| (k.to_owned(), prompt_digest([v])))
    .collect();
    if restricted_evidence {
        extras.insert(
            "private_evidence".into(),
            prompt_digest([RESTRICTED_EVIDENCE]),
        );
    }
    extras.insert(
        "custom_agent".into(),
        prompt_digest([
            custom_identity.unwrap_or_default(),
            custom_agents_hash.unwrap_or_default(),
        ]),
    );
    let input = ChunkCacheKeyInput {
        repo: args.repo,
        profile: &args.profile.name,
        reviewer,
        model: task.config.model,
        variant,
        rules_hash: &rules,
        learnings_hash: &learnings,
        agents_hash: &agents,
        policy_hash: &policy,
        custom_agent_identity: custom_identity,
        custom_agents_hash,
        task_kind: Some("ordinary"),
        chunk_semantic_id: Some(chunk.work.semantic_id()),
        representation_policy: Some(REPRESENTATION),
        sample_count: 1,
        task_ids: Some(ids),
        hunks: chunk.input.hunks.clone(),
        files: Some(chunk.chunk.wire.files.clone()),
        documentation_binding: binding.clone(),
        policy_extras: extras,
    };
    let invalid_key =
        || PreparationFailure::backend(CacheFailurePhase::Key, CacheFailureCause::Unknown);
    let key = input.key().ok_or_else(invalid_key)?;
    let key_components = input
        .components(
            parts
                .policy_parts
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect(),
        )
        .ok_or_else(invalid_key)?;
    Ok(LocalCacheGroup {
        key,
        task,
        engine_digest: engine,
        verifier_model: args.verifier_model.into(),
        key_components,
        documentation_binding: binding,
    })
}

pub(super) fn component_changes(
    before: &ChunkCacheKeyComponents,
    now: &ChunkCacheKeyComponents,
) -> Vec<String> {
    let mut changes = Vec::new();
    macro_rules! compare { ($($field:ident),+ $(,)?) => { $(if before.$field != now.$field { changes.push(stringify!($field).into()); })+ }; }
    compare!(
        rules_hash,
        learnings_hash,
        agents_hash,
        task_kind,
        chunk_semantic_id,
        representation_policy,
        sample_count,
        task_ids,
        hunk_hashes
    );
    for (name, old, new) in [
        ("policy_parts", &before.policy_parts, &now.policy_parts),
        ("policy_extras", &before.policy_extras, &now.policy_extras),
    ] {
        changes.extend(
            new.iter()
                .filter(|(key, value)| old.get(*key) != Some(*value))
                .map(|(key, _)| format!("{name}.{key}")),
        );
    }
    if changes.is_empty() {
        changes.push("unexplained".into());
    }
    changes
}

pub(super) fn reviewer_name(reviewer: Reviewer) -> &'static str {
    match reviewer {
        Reviewer::Correctness => "correctness",
        Reviewer::Guidelines => "guidelines",
        Reviewer::Security => "security",
        Reviewer::Maintainability => "maintainability",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restricted_cache_policy_is_distinct_and_unrestricted_policy_is_unchanged() {
        let parts = ["policy", "reviewer", "verifier", "graph"];
        let legacy = prompt_digest(parts);
        assert_eq!(cache_policy_digest(parts, false), legacy);
        assert_ne!(cache_policy_digest(parts, true), legacy);
        assert_eq!(
            cache_policy_digest(parts, true),
            prompt_digest(parts.into_iter().chain([RESTRICTED_EVIDENCE]))
        );
        let key = |policy_hash: &str| {
            ChunkCacheKeyInput {
                repo: "owner/repo",
                profile: "quick",
                reviewer: "correctness",
                model: "fixture/model",
                variant: None,
                rules_hash: "rules",
                learnings_hash: "learnings",
                agents_hash: "agents",
                policy_hash,
                custom_agent_identity: None,
                custom_agents_hash: None,
                task_kind: Some("ordinary"),
                chunk_semantic_id: Some("fixture"),
                representation_policy: Some(REPRESENTATION),
                sample_count: 1,
                task_ids: None,
                hunks: vec![revu_core::types::DiffHunk {
                    file: "src/main.rs".into(),
                    text: "@@ -1 +1 @@\n-old\n+new".into(),
                    new_start: 1,
                    new_lines: 1,
                    added_lines: vec![1],
                }],
                files: None,
                documentation_binding: None,
                policy_extras: Default::default(),
            }
            .key()
            .expect("valid cache key")
        };
        let preview = key(&legacy);
        assert_eq!(key(&cache_policy_digest(parts, false)), preview);
        assert_ne!(key(&cache_policy_digest(parts, true)), preview);
    }
}
