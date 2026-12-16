//! Offline benchmark CLI dispatch; provider and scoring stay in the engine.

mod score;

use std::{
    env,
    path::Path,
    sync::{Arc, Mutex},
};

use clap::ArgMatches;
use revu_engine::{
    bench::record::{Target, record},
    input::git::Git,
    providers::build_github_vcs_provider,
    state::{StateDb, state_path},
};

use super::{
    Outcome,
    doctor::{Configured, configured},
    flag, value,
};

pub(super) fn dispatch(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    let recording = match path {
        ["bench", "record"] => true,
        ["bench", "score"] => false,
        _ => return None,
    };
    let Some(pr) = value(args, "pr").and_then(|text| text.parse::<u64>().ok()) else {
        return Some(Outcome::error("PR number must be a positive integer"));
    };
    let settings = match configured(args) {
        Ok(settings) => settings,
        Err(error) => return Some(Outcome::error(error)),
    };
    let target = Target::resolve(
        &Git::default(),
        &settings.cwd,
        settings.home.as_deref(),
        value(args, "repo"),
        pr,
    );
    Some(if recording {
        match target
            .map_err(|e| e.to_string())
            .and_then(|target| run_record(&settings, &target))
        {
            Ok(text) => Outcome::stdout(text, 0),
            Err(error) => Outcome::stdout(format!("Benchmark record unavailable: {error}\n"), 1),
        }
    } else {
        let json = flag(args, "json");
        match target {
            Ok(target) => score::run(&settings, &target, value(args, "run"), json),
            Err(error) => score::unavailable(&error.to_string(), None, json),
        }
    })
}

fn open_state(settings: &Configured) -> Result<StateDb, String> {
    let home = settings.home.as_deref().unwrap_or(Path::new("/"));
    let path =
        state_path(home, env::var_os("REVU_STATE_PATH").as_deref()).map_err(|e| e.to_string())?;
    StateDb::open(path).map_err(|e| e.to_string())
}

fn run_record(settings: &Configured, target: &Target) -> Result<String, String> {
    let state = Arc::new(Mutex::new(open_state(settings)?));
    let env = env::vars_os().collect();
    let provider = build_github_vcs_provider(
        &settings.config,
        "gh",
        &env,
        &target.root,
        Some(&target.reference.repo),
        Some(state),
    )
    .map_err(|e| e.to_string())?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let (path, golden) = runtime
        .block_on(record(target, &provider))
        .map_err(|e| e.to_string())?;
    Ok(format!(
        "Recorded {} ({} inline review threads, {})\n",
        path.display(),
        golden.entries.len(),
        golden.head_sha
    ))
}
