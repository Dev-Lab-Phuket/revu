//! Render and obtain approval for a migration without opening review state.
use std::{
    env,
    path::{Path, PathBuf},
    time::Duration,
};

use clap::ArgMatches;
use revu_core::{
    config::resolve_repo_runtime_config, control::js_whitespace, path::parse_github_origin,
};
use revu_engine::{
    input::git::{Git, GitOptions},
    memory::{learning_context::LearningMode, learnings::LearningStore},
    rules::migration,
};

use super::{Outcome, doctor, flag, init, rules, value};

pub(super) fn dispatch(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    (names == ["rules", "migrate"]).then(|| run(args).unwrap_or_else(Outcome::error))
}

fn run(args: &ArgMatches) -> Result<Outcome, Box<dyn std::error::Error>> {
    let host = doctor::configured(args)?;
    let root = host.cwd.canonicalize()?;
    let git = Git::default();
    let remote = git
        .text(
            &root,
            &["config", "--get", "remote.origin.url"],
            GitOptions {
                timeout: Some(Duration::from_secs(10)),
                stdout_limit: Some(8 * 1024),
                ..Default::default()
            },
        )?
        .unwrap_or_default();
    let key = parse_github_origin(remote.trim_matches(js_whitespace))?;
    let (effective, _) =
        resolve_repo_runtime_config(&host.config, rules::configured_repo(&host, &root), &root)?;
    let mode = if effective
        .as_ref()
        .and_then(|repo| repo["learnings"].as_str())
        == Some("repo")
    {
        LearningMode::Repo
    } else {
        LearningMode::User
    };
    let config_home = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            host.home
                .as_deref()
                .unwrap_or(Path::new("."))
                .join(".config")
        });
    let store = LearningStore::for_repo(mode, &key, &root, &config_home)?;
    let dir = value(args, "dir");
    if let Some(count) = migration::recover(&root, dir, &store)? {
        return Ok(render("recovered", count));
    }
    let preview = migration::prepare(&root, dir, &store)?;
    let approved = init::confirm(
        &preview.render(),
        "apply rules migration? [y/N] ",
        flag(args, "yes"),
    )?;
    Ok(match preview.publish(&store, approved)? {
        Some(count) => render("complete", count),
        None => Outcome::stdout("rules migration aborted\n", 0),
    })
}

fn render(status: &str, count: usize) -> Outcome {
    let plural = if count == 1 { "" } else { "s" };
    Outcome::stdout(
        format!("rules migration {status}: {count} configuration{plural}\n"),
        0,
    )
}
