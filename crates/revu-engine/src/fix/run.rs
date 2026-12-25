use std::{path::Path, time::Duration};

use revu_core::{
    config::Config,
    cost::{Prices, calculate_cost},
    output::js_number::MAX_SAFE_INTEGER,
    types::{Billing, Finding},
};
use tokio_util::sync::CancellationToken;

use crate::{
    input::{
        git::local::{PrepareContext, PrepareError},
        pr::{PrRequest, with_pinned_pr},
    },
    output::fix_prompt::FixPromptInput,
    runner::contracts::{RunLimit, RunMeta, RunUsage},
    tools::policy::{ToolPolicy, Worktree},
    vcs::{PrRef, PullRequest, VcsProvider},
};

use super::{
    agent::{BindFixRunner, FixTools, compose_fix_prompt, run_fixer, valid_fixer_input},
    diff::{FixDiff, FixFile, inspect_fix_diff, prepare_write_scope},
    identity::{DEFAULT_BRANCH_PREFIX, fix_branch_name, fix_commit_message},
    plan::{FixPlan, Limits, build_fix_plan},
    publish::{Publication, PublicationError, PublicationHost, PublishInput, publish_prepared_fix},
    verify::{FixVerifyResult, SandboxRunner, VerifyStatus, run_fix_verify},
};

#[derive(Debug)]
pub struct FixSettings<'a> {
    pub branch_prefix: &'a str,
    pub verify_command: &'a str,
    pub verify_image: &'a str,
    pub limits: Limits,
    pub timeout: Duration,
    pub verify_timeout: Duration,
    pub model: &'a str,
    pub prices: Prices,
    pub max_cost_usd: f64,
}

impl<'a> FixSettings<'a> {
    /// `repo` is selected by the host from its parsed TOML, not a checkout file.
    pub fn from_host(config: &'a Config, repo: &'a serde_json::Value) -> Self {
        let fix = &config["fix"];
        let models = &config["models"];
        Self {
            branch_prefix: repo["fix_branch_prefix"]
                .as_str()
                .unwrap_or(DEFAULT_BRANCH_PREFIX),
            verify_command: repo["fix_verify"].as_str().unwrap_or_default(),
            verify_image: repo["fix_verify_image"].as_str().unwrap_or_default(),
            limits: Limits {
                max_files: fix["max_files"].as_u64().unwrap_or(20) as usize,
                max_diff_bytes: fix["max_diff_bytes"].as_u64().unwrap_or(65_536) as usize,
            },
            timeout: Duration::from_millis(fix["timeout_ms"].as_u64().unwrap_or(900_000)),
            verify_timeout: Duration::from_millis(
                fix["verify_timeout_ms"].as_u64().unwrap_or(600_000),
            ),
            model: models["fixer"]
                .as_str()
                .or_else(|| models["correctness"].as_str())
                .unwrap_or_default(),
            prices: serde_json::from_value(config["prices"].clone()).unwrap_or_default(),
            max_cost_usd: fix["max_cost_usd"].as_f64().unwrap_or(2.0),
        }
    }
    fn valid(&self) -> bool {
        let timeout =
            |value: Duration| !value.is_zero() && value.as_millis() <= u128::from(MAX_SAFE_INTEGER);
        self.limits.valid()
            && timeout(self.timeout)
            && timeout(self.verify_timeout)
            && self.max_cost_usd.is_finite()
            && self.max_cost_usd > 0.0
    }
}

pub struct FixCommandInput<'a> {
    pub context: PrepareContext<'a>,
    pub repo_path: &'a Path,
    pub snapshot: &'a PullRequest,
    pub comment_id: &'a str,
    pub created_at: &'a str,
    pub settings: &'a FixSettings<'a>,
    pub bind_runner: &'a BindFixRunner<'a>,
    pub tool_policy: ToolPolicy,
    /// Read live admission for the frozen route immediately before dispatch.
    pub live_budget_open: &'a dyn Fn(Option<Billing>) -> bool,
    pub sandbox: &'a dyn SandboxRunner,
    pub vcs: &'a dyn VcsProvider,
    pub publication: &'a dyn PublicationHost,
    pub owns_write: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    pub cancel: &'a CancellationToken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FixStatus {
    Completed,
    Refused,
    Failed,
}

#[derive(Debug)]
pub struct FixRunMetadata {
    pub steps: usize,
    pub timed_out: bool,
    pub usage_complete: bool,
}

#[derive(Debug)]
pub struct FixCommandResult {
    pub status: FixStatus,
    pub reply: String,
    pub usage: Option<RunUsage>,
    pub cost_usd: Option<f64>,
    pub cost_complete: bool,
    pub billing: Option<Billing>,
    pub run: Option<FixRunMetadata>,
    pub verification: Option<FixVerifyResult>,
    pub files: Option<Vec<FixFile>>,
    pub diff_bytes: Option<usize>,
    pub reason: Option<&'static str>,
    pub publication: Option<Publication>,
}

impl FixCommandResult {
    pub(crate) fn new(status: FixStatus, reply: &str) -> Self {
        Self {
            status,
            reply: reply.into(),
            usage: None,
            cost_usd: None,
            cost_complete: false,
            billing: None,
            run: None,
            verification: None,
            files: None,
            diff_bytes: None,
            reason: None,
            publication: None,
        }
    }
    fn outcome(mut self, status: FixStatus, reply: &str) -> Self {
        self.status = status;
        self.reply = reply.into();
        self
    }
    fn metadata(&mut self, settings: &FixSettings<'_>, meta: RunMeta) {
        let cost = calculate_cost(Some(settings.model), &meta.usage, &settings.prices);
        self.cost_usd = (cost.priced && cost.cost_usd.is_finite()).then_some(cost.cost_usd);
        self.cost_complete = cost.priced && cost.cost_usd.is_finite() && meta.usage_complete;
        self.billing = meta.billing;
        self.usage = Some(meta.usage);
        self.run = Some(FixRunMetadata {
            steps: meta.steps,
            timed_out: meta.limit == Some(RunLimit::Timeout),
            usage_complete: meta.usage_complete,
        });
    }
    fn diff(mut self, diff: FixDiff) -> Self {
        self.files = Some(diff.files);
        self.diff_bytes = Some(diff.diff_bytes);
        self
    }
}

pub async fn run_fix_command(
    mut input: FixCommandInput<'_>,
    findings: &[Finding],
) -> FixCommandResult {
    use FixStatus::Refused;
    if let Some(result) = super::command::verification_refusal(
        &input.snapshot.info,
        findings,
        input.settings.verify_command,
        input.settings.verify_image,
    ) {
        return result;
    }
    let snapshot = input.snapshot;
    let info = &snapshot.info;
    let invalid = || FixCommandResult::new(Refused, "invalid timeout, limit, or plan");
    let Ok(plan) = build_fix_plan(&FixPromptInput {
        repo: &info.repo,
        base: &info.base_sha,
        head: &info.head_sha,
        findings,
        outcomes: None,
    }) else {
        return invalid();
    };
    if snapshot.head_repo.is_none() {
        return FixCommandResult::new(Refused, "publication evidence unavailable");
    }
    if snapshot.head_repo.as_deref() != Some(info.repo.as_str())
        || snapshot.is_cross_repository != Some(false)
    {
        return FixCommandResult::new(Refused, "fork PRs are not eligible for publication");
    }
    if !input.settings.valid() {
        return invalid();
    }
    let Ok(branch) = fix_branch_name(
        input.settings.branch_prefix,
        info.number,
        &info.head_sha,
        input.comment_id,
    ) else {
        return invalid();
    };
    let Ok(message) = fix_commit_message(info.number, plan.targets.len()) else {
        return invalid();
    };
    let reference = PrRef {
        repo: info.repo.clone(),
        number: info.number,
    };
    let cancelled = || input.cancel.is_cancelled();
    let mut context = input.context;
    context.options.cancelled = Some(&cancelled);
    let Ok((target_base, checkout)) = with_pinned_pr(
        context,
        input.repo_path,
        PrRequest::Ref(&reference),
        input.vcs,
        None,
        |_, _, fresh, _, _, head| {
            if fresh.number == info.number && head.eq_ignore_ascii_case(&info.head_sha) {
                Ok(fresh.base_sha)
            } else {
                Err(PrepareError::Message("preparation failed".into()))
            }
        },
    ) else {
        return FixCommandResult::new(Refused, "preparation failed");
    };

    let git = checkout.git().clone();
    let policy = std::mem::replace(&mut input.tool_policy, ToolPolicy::new(&[], None));
    let mut checkout = OwnedCheckout {
        checkout: Some(checkout),
        git: &git,
    };
    let mut result = execute(
        &input,
        plan,
        policy,
        checkout.worktree(),
        &target_base,
        &branch,
        &message,
    )
    .await;
    if checkout.cleanup().is_err() {
        if result.status == FixStatus::Completed {
            result.status = FixStatus::Failed;
        }
        result.reply.push_str("; cleanup failed");
    }
    result
}

struct OwnedCheckout<'a> {
    checkout: Option<crate::input::worktree::Worktree>,
    git: &'a crate::input::git::Git,
}

impl OwnedCheckout<'_> {
    fn worktree(&self) -> &crate::input::worktree::Worktree {
        self.checkout.as_ref().expect("checkout still owned")
    }

    fn cleanup(&mut self) -> Result<(), crate::input::worktree::WorktreeError> {
        self.checkout
            .take()
            .map_or(Ok(()), |checkout| checkout.cleanup(self.git))
    }
}

impl Drop for OwnedCheckout<'_> {
    fn drop(&mut self) {
        // Preserve an active unwind or dropped caller future rather than masking it.
        let _ = self.cleanup();
    }
}

async fn execute(
    input: &FixCommandInput<'_>,
    plan: FixPlan,
    policy: ToolPolicy,
    checkout: &crate::input::worktree::Worktree,
    target_base: &str,
    branch: &str,
    message: &str,
) -> FixCommandResult {
    use FixStatus::{Completed, Failed};
    let cwd = checkout.cwd();
    let git = checkout.git();
    let mut result = FixCommandResult::new(Failed, "fixer execution failed");
    let prompt = compose_fix_prompt(&plan);
    if !valid_fixer_input(cwd, &prompt, input.settings.timeout)
        || input.cancel.is_cancelled()
        || !input.publication.owns()
    {
        return result;
    }
    let Ok(worktree) = Worktree::bind_pr(cwd, git, &input.snapshot.info.head_sha, target_base)
    else {
        return result;
    };
    let Ok(scope) = prepare_write_scope(git, &worktree, &plan, &policy) else {
        return result;
    };
    let Ok(tools) = FixTools::new(
        plan.clone(),
        worktree.root(),
        input.cancel.clone(),
        input.owns_write.clone(),
    ) else {
        return result;
    };
    let Ok(mut runner) = (input.bind_runner)(worktree, policy, Box::new(tools)) else {
        return result;
    };
    if runner.freeze_routes(&[input.settings.model]).is_err() {
        return result;
    }
    if !(input.live_budget_open)(runner.billing_for_model(input.settings.model)) {
        return FixCommandResult::new(FixStatus::Refused, "Review budget is unavailable.");
    }
    if !input.publication.owns() || input.cancel.is_cancelled() {
        return result;
    }
    let outcome = run_fixer(
        runner.as_mut(),
        &prompt,
        input.settings.model,
        input.settings.timeout,
        &scope,
        input.cancel,
    )
    .await;
    drop(runner);
    let meta = match outcome {
        Ok(run) => run.meta,
        Err(error) => {
            result.metadata(input.settings, *error.meta);
            return result;
        }
    };
    let limited = meta.limit.is_some();
    result.metadata(input.settings, meta);
    if result.billing != Some(Billing::Subscription)
        && result.cost_complete
        && result
            .cost_usd
            .is_some_and(|cost| cost > input.settings.max_cost_usd)
    {
        return result.outcome(Failed, "cost limit exceeded");
    }
    if limited || input.cancel.is_cancelled() || !input.publication.owns() {
        return result;
    }

    let inspect = || {
        inspect_fix_diff(
            git,
            cwd,
            &input.snapshot.info.head_sha,
            &plan,
            input.settings.limits,
        )
    };
    let first = match inspect() {
        Ok(diff) => diff,
        Err(_) => {
            result.files = Some(Vec::new());
            result.diff_bytes = Some(0);
            return result.outcome(Failed, "diff inspection failed");
        }
    };
    if first.files.is_empty() {
        return result
            .diff(first)
            .outcome(Completed, "no compliant changes produced");
    }
    result.verification = Some(
        run_fix_verify(
            input.sandbox,
            input.settings.verify_command,
            input.settings.verify_image,
            cwd,
            input.settings.verify_timeout,
            input.cancel,
        )
        .await,
    );
    if input.cancel.is_cancelled() || !input.publication.owns() {
        return result.diff(first).outcome(Failed, "verification aborted");
    }
    match result.verification.as_ref() {
        Some(value) if value.status == VerifyStatus::Passed => {}
        Some(value)
            if value.status == VerifyStatus::Skipped
                && !super::verify::verification_requested(input.settings.verify_command) => {}
        Some(value) if value.status == VerifyStatus::Timeout => {
            return result.diff(first).outcome(Failed, "verification timed out");
        }
        value => {
            let reply = value.and_then(|value| value.reason.as_deref()).map_or_else(
                || "verification failed".to_owned(),
                |reason| format!("verification failed: {reason}"),
            );
            return result.diff(first).outcome(Failed, &reply);
        }
    }
    let final_diff = match inspect() {
        Ok(diff) => diff,
        Err(reason) => {
            result.reason = Some(reason);
            result.files = Some(Vec::new());
            result.diff_bytes = Some(0);
            return result.outcome(Failed, "diff inspection failed");
        }
    };
    if final_diff.files.is_empty() {
        return result
            .diff(final_diff)
            .outcome(Completed, "no compliant changes produced");
    }

    let published = publish_prepared_fix(
        input.publication,
        PublishInput {
            snapshot: input.snapshot,
            branch,
            message,
            created_at: input.created_at,
            diff: &final_diff,
            limits: input.settings.limits,
            cancel: input.cancel,
        },
    )
    .await;
    let result = result.diff(final_diff);
    match published {
        Ok(publication) => FixCommandResult {
            publication: Some(publication),
            ..result.outcome(Completed, "fix published")
        },
        Err(PublicationError::Aborted) => result.outcome(Failed, "publication aborted"),
        Err(_) => result.outcome(Failed, "publication failed"),
    }
}
