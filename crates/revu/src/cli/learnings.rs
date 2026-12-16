//! Local learning management and operator-confirmed feedback commands.

mod conflicts;

use std::{
    env,
    ffi::OsString,
    io::{self, Write},
    path::{Path, PathBuf},
};

use clap::ArgMatches;
use revu_core::{
    config::{Config, load_config},
    types::{Learning, LearningOrigin, LearningScope},
};
use revu_engine::{
    input::git::Git,
    memory::{
        learning_context::{LearningContext, LearningContextOptions, resolve_learning_context},
        learning_promotion::preview_learning_promotion,
        learnings::{LearningEdit, LearningStore, learning_record_hash},
    },
    state::state_path,
};
use serde_json::Value;

use super::{Outcome, flag, presentation::json_error, value};

pub(super) struct LocalContext {
    pub(super) learning: LearningContext,
    config: Config,
    home: Option<PathBuf>,
    git: Git,
}

impl LocalContext {
    pub(super) fn resolve(
        args: &ArgMatches,
        scan: bool,
        git_root_patterns: bool,
    ) -> Result<Self, String> {
        let cwd = env::current_dir().map_err(message)?;
        let home = env::var_os("HOME").map(PathBuf::from);
        let xdg = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
        let explicit = args
            .try_get_one::<OsString>("config")
            .ok()
            .flatten()
            .map(Path::new);
        let expanded =
            explicit.and_then(|path| Some(home.as_ref()?.join(path.strip_prefix("~").ok()?)));
        let config = load_config(
            expanded.as_deref().or(explicit),
            home.as_deref(),
            xdg.as_deref(),
            &cwd,
        )
        .map_err(message)?;
        let config_home =
            xdg.unwrap_or_else(|| home.as_deref().unwrap_or(Path::new(".")).join(".config"));
        let git = Git::default();
        let learning = resolve_learning_context(
            &config,
            &git,
            LearningContextOptions {
                cwd: value(args, "repo").map_or(cwd.as_path(), Path::new),
                config_home: &config_home,
                repo_key: None,
                canonical: !scan,
                git_root_patterns,
            },
        )
        .map_err(message)?;
        Ok(Self {
            learning,
            config,
            home,
            git,
        })
    }

    pub(super) fn state_path(&self) -> Result<PathBuf, String> {
        state_path(
            self.home.as_deref().unwrap_or(Path::new(".")),
            env::var_os("REVU_STATE_PATH").as_deref(),
        )
        .map_err(message)
    }
}

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    let ["learnings", command] = path else {
        return None;
    };
    let result = match *command {
        "propose-miss" | "apply-miss" | "list-misses" => {
            super::missed_finding::run(command, args).map(json_output)
        }
        "propose" | "apply" => super::learning_proposal::run(command, args).map(json_output),
        "list" | "rm" | "edit" | "promote" => manage(command, args),
        "conflicts" => return Some(conflicts::run(args)),
        _ => return None,
    };
    Some(result.unwrap_or_else(|error| {
        if flag(args, "json") {
            json_error(&error)
        } else {
            Outcome::error(error)
        }
    }))
}

fn json_output(value: Value) -> Outcome {
    let code = value["exitCode"].as_u64().unwrap_or(0) as u8;
    Outcome::stdout(
        format!("{}\n", revu_core::output::js_number::json_stringify(&value)),
        code,
    )
}

fn manage(command: &str, args: &ArgMatches) -> Result<Outcome, String> {
    let fields = if command == "edit" {
        let (Some(statement), Some(scope), Some(pattern)) = (
            value(args, "statement"),
            value(args, "scope"),
            value(args, "pattern"),
        ) else {
            return Err("--statement, --scope, and --pattern are required".into());
        };
        let scope = serde_json::from_value::<LearningScope>(Value::from(scope))
            .map_err(|_| "invalid learning scope")?;
        Some(LearningEdit {
            statement: Some(statement.into()),
            scope: Some(scope),
            pattern: Some(pattern.into()),
            rule_id: value(args, "rule").map(|rule| Some(rule.into())),
            aliases: None,
        })
    } else {
        None
    };
    let context = LocalContext::resolve(args, flag(args, "scan"), false)?;
    let store = &context.learning.store;
    if command == "list" {
        return Ok(Outcome::stdout(list(store, value(args, "rule")), 0));
    }
    let id = value(args, "id").ok_or("missing learning id")?;
    let learning = store
        .load()
        .learnings
        .into_iter()
        .find(|row| row.id == id)
        .ok_or_else(|| format!("learning not found: {id}"))?;
    let hash = learning_record_hash(&learning);
    let stale = "learning changed; refresh and retry";
    match command {
        "edit" => {
            if !store
                .update_if_unchanged(id, &hash, fields.expect("checked edit fields"))
                .map_err(message)?
            {
                return Err(stale.into());
            }
            Ok(Outcome::stdout(format!("Updated learning {id}\n"), 0))
        }
        "rm" => {
            if !store
                .remove_if_unchanged(id, &learning.source.thread, &hash)
                .map_err(message)?
            {
                return Err(stale.into());
            }
            Ok(Outcome::stdout(format!("Removed learning {id}\n"), 0))
        }
        "promote" => {
            let preview = preview_learning_promotion(&context.learning.promotion_root, &learning)
                .map_err(message)?;
            let mut output = io::stdout().lock();
            writeln!(output, "{}", preview.diff()).map_err(message)?;
            if let Some(warning) = preview.warning {
                writeln!(output, "{warning}").map_err(message)?;
            }
            output.flush().map_err(message)?;
            drop(output);
            preview.publish(store, flag(args, "yes")).map_err(message)?;
            Ok(Outcome::stdout(format!("Promoted learning {id}\n"), 0))
        }
        _ => unreachable!("checked management command"),
    }
}

fn list(store: &LearningStore, rule: Option<&str>) -> String {
    let mut output = store
        .load()
        .learnings
        .into_iter()
        .filter(|row| {
            rule.filter(|rule| !rule.is_empty())
                .is_none_or(|rule| row.rule_id.as_deref() == Some(rule))
        })
        .map(|row| {
            let scope = match row.scope {
                LearningScope::File => "file",
                LearningScope::Path => "path",
                LearningScope::Rule => "rule",
                LearningScope::Repo => "repo",
            };
            format!(
                "{}\t{scope}\t{}\t{}\t{}\t{}\t{}\t{}",
                row.id,
                row.pattern,
                row.rule_id.as_deref().unwrap_or("-"),
                row.hits,
                row.last_hit.as_deref().unwrap_or("-"),
                source_label(&row),
                row.statement
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    if output.is_empty() {
        output.push_str("No learnings");
    }
    output.push('\n');
    output
}

fn source_label(row: &Learning) -> String {
    match row.source.origin {
        Some(LearningOrigin::Cli) => "local CLI".into(),
        Some(LearningOrigin::Tui) => "local TUI".into(),
        None => format!("PR #{}", row.source.pr),
    }
}

fn message(error: impl ToString) -> String {
    error.to_string()
}
