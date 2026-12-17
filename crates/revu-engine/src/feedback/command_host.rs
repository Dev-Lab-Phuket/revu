//! Shared preflight for poll and webhook command hosts. Intake and
//! acknowledgement do not call this boundary.

use std::path::Path;

use crate::{
    ask::service::AskOptions,
    cli::pr::{PrOptions, PrOutput, run_pr_guarded},
    fix::{
        agent::DirectFixRunner,
        command::{FixMode, handle_fix_comment, render_fix_result},
        publish::PublicationHost,
        run::{FixCommandInput, FixSettings, FixStatus},
    },
    input::git::{Git, local::PrepareContext},
    runner::admission::{AdmissionError, AdmissionGuards, DailyBudget},
    state::{StateDb, db::service::TerminalCommandStatus},
    tools::{policy::ToolPolicy, process::SystemProcess},
    vcs::{Gh, PrRef, ProviderError, PullRequest},
};
use revu_core::{
    child_env::ChildEnv,
    config::Config,
    cost::CostTotal,
    output::wire::OutputFormat,
    types::{Billing, ModelStats},
};
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use super::{
    ask_command::execute_question,
    command_executor::{AdmittedCommand, command_intent},
    commands::ParsedCommand,
    finding::FeedbackState,
    review_commands::{ReviewExecution, ReviewIntent, execute_review_command},
    trust::{CommandActor, PermissionInput, authorize_command},
};

type Dispatch<'a> = &'a (dyn Fn(Option<&str>) -> bool + Sync);
type Spend<'a> = &'a (dyn Fn(Option<&str>) -> Result<CostTotal, AdmissionError> + Sync);

/// Live command ownership and the first durable effect, shared by both lanes.
#[derive(Clone, Copy, Default)]
pub struct CommandGuards<'a> {
    pub ownership: Option<&'a (dyn Fn() -> bool + Sync)>,
    pub dispatch: Option<Dispatch<'a>>,
    /// Automatic attempts are recorded for model execution, not model-free publication.
    pub runner_only_dispatch: bool,
    pub dispatched: Option<&'a (dyn Fn() -> bool + Sync)>,
    pub spend: Option<Spend<'a>>,
    pub daily_limit: Option<f64>,
}

impl CommandGuards<'_> {
    pub fn check(self) -> Result<(), AdmissionError> {
        if self.ownership.is_none_or(|owns| owns()) {
            Ok(())
        } else {
            Err(AdmissionError::Ownership)
        }
    }

    pub fn is_dispatched(self) -> bool {
        self.dispatched.is_some_and(|dispatched| dispatched())
    }

    pub fn begin(self, head: Option<&str>) -> Result<(), AdmissionError> {
        self.check()?;
        if self.dispatch.is_none_or(|dispatch| dispatch(head)) {
            Ok(())
        } else {
            Err(AdmissionError::Once)
        }
    }

    pub fn budget<'a>(
        self,
        read: &'a (dyn Fn() -> Result<CostTotal, AdmissionError> + Sync),
    ) -> Option<DailyBudget<'a>> {
        self.daily_limit.map(|limit| DailyBudget { read, limit })
    }

    pub fn begin_publication(self, head: &str, run_id: &str) -> Result<(), AdmissionError> {
        if !self.is_dispatched() {
            self.enforce(Some(run_id), revu_core::types::Billing::Api)?;
        }
        if self.runner_only_dispatch {
            self.check()
        } else {
            self.begin(Some(head))
        }
    }

    pub fn enforce(
        self,
        exclude: Option<&str>,
        billing: revu_core::types::Billing,
    ) -> Result<(), AdmissionError> {
        if let (Some(limit), Some(spend)) = (self.daily_limit, self.spend) {
            crate::runner::admission::admit_daily_budget(spend(exclude)?, limit, billing)?;
        }
        Ok(())
    }
}

pub fn runner_guards<'a>(
    ownership: &'a (dyn Fn() -> Result<(), AdmissionError> + Sync),
    once: &'a (dyn Fn() -> Result<(), AdmissionError> + Sync),
    budget: Option<DailyBudget<'a>>,
) -> AdmissionGuards<'a> {
    AdmissionGuards {
        ownership: Some(ownership),
        once: Some(once),
        budget,
        on_dispatch: None,
    }
}

#[derive(Debug, Eq, PartialEq)]
pub enum Admission<'a> {
    Untrusted,
    Lost,
    Refused(&'static str),
    Ready(AdmittedCommand<'a>),
}

/// A preliminary guard only. Callers must perform durable dispatch and repeat
/// ownership and applicable admission at each external write boundary.
pub async fn preflight<'a>(
    parsed: &ParsedCommand<'a>,
    input: PermissionInput<'_>,
    actor: CommandActor<'_>,
    owns: impl Fn() -> bool,
    budget_open: impl FnOnce() -> bool,
    fixer_enabled: bool,
) -> Admission<'a> {
    if parsed.command != actor.command || !authorize_command(input, actor).await {
        return Admission::Untrusted;
    }
    if !owns() {
        return Admission::Lost;
    }
    let spends = parsed.command.competes_for_review()
        || parsed.command == super::commands::RevuCommand::Question
        || (parsed.command == super::commands::RevuCommand::Fix && fixer_enabled);
    let admitted = !spends || budget_open();
    if !owns() {
        return Admission::Lost;
    }
    match command_intent(parsed, admitted, fixer_enabled) {
        Ok(intent) => Admission::Ready(intent),
        Err(reason) => Admission::Refused(reason),
    }
}

pub struct CommandHost<'a> {
    pub config: &'a Config,
    pub repo: &'a Value,
    pub checkout: &'a Path,
    pub state_path: &'a Path,
    pub tmp: &'a Path,
    pub home: Option<&'a Path>,
    pub env: &'a ChildEnv,
    pub overrides: &'a ModelStats,
    pub provider: &'a Gh,
    pub cancel: &'a CancellationToken,
}

pub struct CommandResult {
    pub status: TerminalCommandStatus,
    pub reply: String,
    pub run_id: Option<String>,
    pub posted: bool,
    pub review_ran: bool,
    pub awaiting_fix_recovery: bool,
}

impl CommandResult {
    pub fn text(status: TerminalCommandStatus, reply: impl Into<String>) -> Self {
        Self {
            status,
            reply: reply.into(),
            run_id: None,
            posted: false,
            review_ran: false,
            awaiting_fix_recovery: false,
        }
    }
}

pub struct AutomatedFix<'a> {
    pub publication: &'a dyn PublicationHost,
    pub owns_write: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    pub created_at: &'a str,
    pub pending: &'a dyn Fn() -> bool,
    pub record_cost: &'a dyn Fn(f64),
}

impl CommandHost<'_> {
    pub async fn review(
        &self,
        reference: &PrRef,
        intent: ReviewIntent,
        guards: CommandGuards<'_>,
    ) -> Result<PrOutput, ProviderError> {
        let post = self.repo["post"] == true;
        run_pr_guarded(
            PrOptions {
                config: self.config,
                root: self.checkout,
                state_path: self.state_path,
                tmp: self.tmp,
                number: reference.number,
                profile: (!intent.profile.is_empty()).then_some(intent.profile),
                prompt: None,
                overrides: self.overrides,
                format: OutputFormat::Json,
                dry_run: !post,
                post,
                full: intent.full,
                fresh: false,
                no_cache: false,
                force: false,
                quiet: true,
                fix_prompt: false,
                debug_artifacts: false,
                cancel: self.cancel,
                abort_reason: None,
            },
            std::io::sink(),
            Some(intent),
            guards,
        )
        .await
        .map_err(|error| error.to_string().into())
    }

    pub async fn execute(
        &self,
        admitted: Admission<'_>,
        pr: &PullRequest,
        comment_id: &str,
        guards: CommandGuards<'_>,
        set_ignored: impl FnOnce(bool) -> Result<bool, ProviderError>,
        automated_fix: Option<AutomatedFix<'_>>,
    ) -> Result<Option<CommandResult>, ProviderError> {
        use TerminalCommandStatus::{Completed, Failed, Refused};
        if self.cancel.is_cancelled() || guards.check().is_err() {
            return Ok(None);
        }
        let intent = match admitted {
            Admission::Ready(intent) => intent,
            Admission::Refused(reason) => return Ok(Some(CommandResult::text(Refused, reason))),
            _ => return Ok(None),
        };
        let reference = PrRef {
            repo: pr.info.repo.clone(),
            number: pr.info.number,
        };
        match intent {
            AdmittedCommand::Question(question) => Ok(execute_question(
                self.provider,
                &reference,
                AskOptions {
                    number: reference.number,
                    question,
                    config: self.config,
                    model_overrides: self.overrides,
                    cwd: self.checkout,
                    home: self.home,
                    tmp: self.tmp,
                    env: self.env,
                    cancel: self.cancel,
                    diagnostic: &|_| {},
                },
                guards,
            )
            .await
            .map(|result| CommandResult {
                run_id: result.run_id,
                ..CommandResult::text(
                    match result.status {
                        "completed" => Completed,
                        "refused" => Refused,
                        _ => Failed,
                    },
                    result.reply,
                )
            })),
            AdmittedCommand::Fix => {
                self.fix(pr, &reference, comment_id, guards, automated_fix)
                    .await
            }
            intent => Ok(execute_review_command(
                intent,
                || guards.check().is_ok(),
                |ignored| {
                    if ignored && guards.begin(None).is_err() {
                        return Ok(false);
                    }
                    set_ignored(ignored)
                },
                async |intent| {
                    Ok::<_, ProviderError>(match self.review(&reference, intent, guards).await {
                        Ok(output) => review_execution(&output),
                        Err(_) => ReviewExecution::Failed,
                    })
                },
            )
            .await?
            .map(|result| CommandResult {
                run_id: result.run_id,
                posted: result.posted,
                review_ran: result.review_ran,
                ..CommandResult::text(result.status, result.reply)
            })),
        }
    }

    async fn fix(
        &self,
        pr: &PullRequest,
        reference: &PrRef,
        comment_id: &str,
        guards: CommandGuards<'_>,
        automated: Option<AutomatedFix<'_>>,
    ) -> Result<Option<CommandResult>, ProviderError> {
        let threads = self.provider.list_threads(reference).await?;
        if threads.status != "ok" {
            return Err("review threads unavailable".into());
        }
        if guards.check().is_err() {
            return Ok(None);
        }
        let findings = StateDb::open(self.state_path)?
            .list_open_findings(&reference.repo, i64::try_from(reference.number)?)?
            .into_iter()
            .map(FeedbackState::try_from)
            .collect::<Result<Vec<_>, _>>()?;
        let settings = FixSettings::from_host(self.config, self.repo);
        let ownership = || guards.check();
        let begin = || guards.begin(Some(&pr.info.head_sha));
        let spend = || guards.spend.ok_or(AdmissionError::Budget)?(None);
        let budget = |billing: Option<Billing>| {
            guards
                .enforce(None, billing.unwrap_or(Billing::Api))
                .is_ok()
        };
        let runner = DirectFixRunner {
            config: self.config,
            repository: self.checkout,
            model: settings.model,
            guards: runner_guards(&ownership, &begin, guards.budget(&spend)),
        };
        let git = Git::new(self.env);
        let mode = automated.as_ref().map_or(FixMode::PromptOnly, |auto| {
            FixMode::Automated(Box::new(FixCommandInput {
                context: PrepareContext {
                    git: &git,
                    tmp: self.tmp,
                    options: Default::default(),
                    diagnostic: &|_| {},
                },
                repo_path: self.checkout,
                snapshot: pr,
                findings: &[],
                comment_id,
                created_at: auto.created_at,
                settings: &settings,
                runner: &runner,
                tool_policy: ToolPolicy::from_config(self.config),
                live_budget_open: &budget,
                process: &SystemProcess,
                vcs: self.provider,
                publication: auto.publication,
                owns_write: auto.owns_write.clone(),
                cancel: self.cancel,
            }))
        });
        let result = handle_fix_comment(&pr.info, comment_id, &findings, &threads.threads, mode)
            .await?
            .result;
        if let Some(auto) = automated.as_ref()
            && let Some(cost) = result.cost_usd
        {
            (auto.record_cost)(if result.billing == Some(Billing::Subscription) {
                0.0
            } else {
                cost
            });
        }
        if guards.check().is_err() {
            return Ok(None);
        }
        if result.status == FixStatus::Completed
            && !guards.is_dispatched()
            && guards.begin(None).is_err()
        {
            return Ok(None);
        }
        let status = match result.status {
            FixStatus::Completed => TerminalCommandStatus::Completed,
            FixStatus::Refused => TerminalCommandStatus::Refused,
            FixStatus::Failed => TerminalCommandStatus::Failed,
        };
        Ok(Some(CommandResult {
            awaiting_fix_recovery: result.status != FixStatus::Completed
                && automated.is_some_and(|auto| (auto.pending)()),
            ..CommandResult::text(status, render_fix_result(&result))
        }))
    }
}

pub fn review_execution(output: &PrOutput) -> ReviewExecution {
    let Ok(data) = serde_json::from_str::<Value>(&output.stdout) else {
        return ReviewExecution::Failed;
    };
    match output.code {
        0 => ReviewExecution::Completed {
            posted: output.posted,
            run_id: Some(output.run_id.clone()),
        },
        2 if data["stats"]["refusal"].is_object() => ReviewExecution::Refused,
        _ => ReviewExecution::Failed,
    }
}
