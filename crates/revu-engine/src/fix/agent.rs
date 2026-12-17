use std::{path::Path, time::Duration};

use revu_core::{
    config::Config,
    control::{has_control, has_unsafe_text_control, js_whitespace},
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use crate::{
    runner::{
        contracts::{BoxFuture, RunFailure, RunOptions, Runner},
        direct::create_runner,
    },
    tools::{
        dispatch::SandboxTools,
        policy::{ToolContext, ToolHandler, ToolPolicy, Worktree, WriteScope},
    },
};

use super::{
    diff::{allows_lines, file_text},
    plan::FixPlan,
};

pub const FIXER_MAX_TURNS: usize = 40;
const FIX_PROMPT: &str = include_str!("../../../../prompts/fix.md");

pub fn compose_fix_prompt(plan: &FixPlan) -> String {
    let paths = plan
        .allowlist
        .iter()
        .map(|path| format!("- {path}"))
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "{FIX_PROMPT}\n\n{}\n\n## Host allowlist\n{paths}",
        plan.prompt
    )
}

pub trait FixRunnerFactory {
    fn bind(
        &self,
        worktree: Worktree,
        policy: ToolPolicy,
        tools: Box<dyn ToolHandler>,
    ) -> Result<Box<dyn Runner + '_>, &'static str>;
}

impl<F> FixRunnerFactory for F
where
    F: Fn(Worktree, ToolPolicy, Box<dyn ToolHandler>) -> Result<Box<dyn Runner>, &'static str>,
{
    fn bind(
        &self,
        worktree: Worktree,
        policy: ToolPolicy,
        tools: Box<dyn ToolHandler>,
    ) -> Result<Box<dyn Runner + '_>, &'static str> {
        self(worktree, policy, tools)
    }
}

pub struct DirectFixRunner<'a> {
    pub config: &'a Config,
    pub repository: &'a Path,
    pub model: &'a str,
    pub guards: crate::runner::admission::AdmissionGuards<'a>,
}

impl FixRunnerFactory for DirectFixRunner<'_> {
    fn bind(
        &self,
        worktree: Worktree,
        policy: ToolPolicy,
        tools: Box<dyn ToolHandler>,
    ) -> Result<Box<dyn Runner + '_>, &'static str> {
        use crate::runner::{
            codex_credentials::CodexExecutionContext, codex_route::CodexHost, http::HttpClient,
            routing::TrustedRoutes,
        };
        let failed = "fixer execution failed";
        let mut runner = create_runner(
            self.config,
            worktree,
            policy,
            Some(tools),
            Box::new(|var| std::env::var(var).ok()),
        )
        .map_err(|_| failed)?;
        if TrustedRoutes::from_config(self.config).targets_codex(self.model) {
            let home = std::env::var_os("HOME")
                .map(std::path::PathBuf::from)
                .filter(|path| path.is_absolute())
                .ok_or(failed)?
                .canonicalize()
                .map_err(|_| failed)?;
            runner = runner.with_codex(
                CodexHost::new(
                    self.config,
                    home,
                    Some(self.repository),
                    CodexExecutionContext::OwnerLocal,
                ),
                std::sync::Arc::new(HttpClient::new().map_err(|_| failed)?),
            );
        }
        Ok(Box::new(runner.with_admission(self.guards)))
    }
}

pub(crate) fn valid_fixer_input(cwd: &Path, prompt: &str, timeout: Duration) -> bool {
    cwd.is_absolute()
        && cwd
            .to_str()
            .is_some_and(|cwd| cwd == cwd.trim_matches(js_whitespace) && !has_control(cwd))
        && !prompt.trim_matches(js_whitespace).is_empty()
        && !has_unsafe_text_control(prompt)
        && !timeout.is_zero()
}

pub async fn run_fixer(
    runner: &mut dyn Runner,
    prompt: &str,
    model: &str,
    timeout: Duration,
    write_scope: &WriteScope,
    cancel: &CancellationToken,
) -> Result<crate::runner::contracts::RunResult, RunFailure> {
    runner
        .run(RunOptions {
            model,
            agent: "fixer",
            prompt,
            max_turns: Some(FIXER_MAX_TURNS),
            timeout,
            write_scope: Some(write_scope),
            cancel,
            tool_budget: None,
            finalize_on_limit: false,
            transport_retries: false,
            telemetry: None,
            cache_key: None,
            variant: None,
        })
        .await
}

/// Adds the host's line policy before delegating to the existing sandbox. The
/// sandbox still owns argument validation, path authority and atomic writes.
pub(crate) struct FixTools {
    plan: FixPlan,
    original: std::collections::BTreeMap<String, String>,
    inner: SandboxTools,
    cancel: CancellationToken,
    owns: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
}

impl FixTools {
    pub(crate) fn new(
        plan: FixPlan,
        root: &Path,
        cancel: CancellationToken,
        owns: std::sync::Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> Result<Self, &'static str> {
        let original = plan
            .allowlist
            .iter()
            .map(|path| file_text(root, path).map(|(_, text)| (path.clone(), text)))
            .collect::<Result<_, _>>()?;
        Ok(Self {
            plan,
            original,
            inner: SandboxTools::default(),
            cancel,
            owns,
        })
    }

    fn permitted_edit(&self, input: &Value, context: &ToolContext<'_>) -> bool {
        let Some(path) = input["path"].as_str() else {
            return false;
        };
        let Some(base) = self.original.get(path) else {
            return false;
        };
        if context.resolve_edit(path).is_err() {
            return false;
        }
        let Ok((_, text)) = file_text(context.worktree().root(), path) else {
            return false;
        };
        let Some(old) = input["old_text"].as_str().filter(|value| !value.is_empty()) else {
            return false;
        };
        let Some(offset) = text.find(old) else {
            return false;
        };
        let count = |text: &str| text.bytes().filter(|&b| b == b'\n').count() as u64;
        let start = count(&text[..offset]) + 1;
        let Some(new) = input["new_text"].as_str() else {
            return false;
        };
        let merges_next_line = old.ends_with('\n')
            && !new.ends_with('\n')
            && offset + old.len() < text.len()
            && !(new.is_empty() && (offset == 0 || text.as_bytes()[offset - 1] == b'\n'));
        let end =
            start + count(old.strip_suffix('\n').unwrap_or(old)) + u64::from(merges_next_line);

        // Compare an unchanged prefix/suffix against the original lines. The
        // changed middle may be edited again only if all covered original lines
        // were in scope. The final Git diff independently enforces this policy.
        let current: Vec<_> = text.split_inclusive('\n').collect();
        let original: Vec<_> = base.split_inclusive('\n').collect();
        let prefix = current
            .iter()
            .zip(&original)
            .take_while(|(a, b)| a == b)
            .count();
        let suffix = current[prefix..]
            .iter()
            .rev()
            .zip(original[prefix..].iter().rev())
            .take_while(|(a, b)| a == b)
            .count();
        let current_end = (current.len() - suffix) as u64;
        let original_end = (original.len() - suffix) as u64;
        let prefix = prefix as u64;
        let project = |line: u64, start: bool| {
            if line <= prefix {
                line
            } else if line > current_end {
                original_end + line - current_end
            } else if start {
                (prefix + 1).min(original_end)
            } else {
                original_end
            }
        };
        allows_lines(&self.plan, path, project(start, true), project(end, false))
    }
}

impl ToolHandler for FixTools {
    fn call<'a>(
        &'a self,
        name: &'a str,
        input: &'a Value,
        context: &'a ToolContext<'a>,
    ) -> BoxFuture<'a, Value> {
        if name == "edit_file" {
            return Box::pin(async move {
                if self.cancel.is_cancelled()
                    || context.cancellation().is_cancelled()
                    || !(self.owns)()
                {
                    return json!({"ok": false, "error": "ABORTED"});
                }
                if !self.permitted_edit(input, context) {
                    return json!({"ok": false, "error": "PATH_DENIED"});
                }
                // Recheck at the actual rename, not only when the model turn starts.
                crate::tools::edit::edit(
                    input,
                    context,
                    context.cancellation(),
                    std::io::Write::write_all,
                    |from, to| {
                        if self.cancel.is_cancelled() || !(self.owns)() {
                            Err(std::io::Error::other("fix ownership lost"))
                        } else {
                            std::fs::rename(from, to)
                        }
                    },
                )
            });
        }
        self.inner.call(name, input, context)
    }
}
