use std::{env, time::Duration};

use clap::ArgMatches;
use revu_engine::{
    input::git::{
        GitOptions,
        local::{PrepareContext, prepare_branch_input},
    },
    memory::learning_conflicts::{
        ConflictClassifier, Conflicts, assess_learning_conflicts, effective_rules,
    },
    runner::{contracts::Runner, direct::create_runner, routing::TrustedRoutes},
    tools::policy::{ToolPolicy, Worktree},
};
use tokio_util::sync::CancellationToken;

use super::{LocalContext, Outcome, flag, json_output};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let report = match LocalContext::resolve(args, flag(args, "scan"), false) {
        Ok(context) => assess(&context).unwrap_or_else(Conflicts::unknown),
        Err(error) => Conflicts::unknown(error),
    };
    json_output(serde_json::to_value(report).expect("conflict report is serializable"))
}

fn assess(context: &LocalContext) -> Result<Conflicts, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let store = &context.learning.store;
    let root = &context.learning.promotion_root;
    let routes = TrustedRoutes::from_config(&context.config);
    let model = context.config["models"]["classifier"]
        .as_str()
        .filter(|model| {
            !routes.targets_codex(model)
                && routes.freeze_with_cooldown(&[model], |_| Ok(None)).is_ok()
        });
    if let Some(model) = model {
        let total = store
            .load()
            .learnings
            .iter()
            .filter(|row| row.scope == revu_core::types::LearningScope::Repo)
            .count();
        if !(1..=20).contains(&total) {
            return Ok(runtime.block_on(assess_learning_conflicts(
                store,
                Ok((Vec::new(), false)),
                None,
            )));
        }
        let rules = effective_rules(&context.git, root);
        if matches!(&rules, Ok((rules, false)) if !rules.is_empty() && rules.len() <= 20) {
            let prepared = prepare_branch_input(
                PrepareContext {
                    git: &context.git,
                    tmp: &env::temp_dir(),
                    options: GitOptions {
                        timeout: Some(Duration::from_secs(10)),
                        stdout_limit: Some(8 * 1024 * 1024),
                        ..GitOptions::default()
                    },
                    diagnostic: &|_| {},
                },
                root,
                None,
            )
            .map_err(|error| error.to_string())?;
            let result = (|| {
                let worktree = Worktree::bind(prepared.cwd()).map_err(|error| error.to_string())?;
                let mut runner = create_runner(
                    &context.config,
                    worktree,
                    ToolPolicy::from_config(&context.config),
                    None,
                    Box::new(|key| env::var(key).ok()),
                )
                .map_err(|error| error.to_string())?;
                runner
                    .freeze_routes(&[model])
                    .map_err(|error| error.to_string())?;
                Ok(runtime.block_on(assess_learning_conflicts(
                    store,
                    rules,
                    Some(ConflictClassifier {
                        runner: &mut runner,
                        model,
                        changed_files: &prepared.input.changed_files,
                        timeout: Duration::from_secs(30),
                        cancel: &CancellationToken::new(),
                    }),
                )))
            })();
            let cleanup = prepared.cleanup(&context.git);
            if cleanup.is_err() && result.is_ok() {
                return Err("failed to clean conflict assessment checkout".into());
            }
            return result;
        }
        return Ok(revu_engine::memory::learning_conflicts::unclassified(
            store, rules,
        ));
    }
    Ok(runtime.block_on(assess_learning_conflicts(
        store,
        Ok((Vec::new(), false)),
        None,
    )))
}
