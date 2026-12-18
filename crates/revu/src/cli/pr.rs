//! Non-TUI pull request review entry point.

use std::{
    env,
    io::Write,
    sync::{Arc, OnceLock},
};

use clap::ArgMatches;
use revu_core::{model_overrides::parse_model_overrides, output::wire::OutputFormat};
use revu_engine::cli::pr::{PrOptions, run_pr_with_events, run_pr_with_owned_events};
use tokio_util::sync::CancellationToken;

use super::{Outcome, doctor::configured, flag, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    match execute(args) {
        Ok(outcome) => outcome,
        Err(error) => Outcome::error(error),
    }
}

fn execute(args: &ArgMatches) -> Result<Outcome, Box<dyn std::error::Error>> {
    let settings = configured(args)?;
    let format = match value(args, "output_format") {
        Some("stream-json") => OutputFormat::StreamJson,
        Some("json") => OutputFormat::Json,
        _ if flag(args, "json") => OutputFormat::Json,
        _ => OutputFormat::Text,
    };
    let cancel = CancellationToken::new();
    let abort_reason = Arc::new(OnceLock::new());
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()?;
    runtime.block_on(async {
        let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
        let signal = cancel.clone();
        let reason = abort_reason.clone();
        let listener = tokio::spawn(async move {
            let name = tokio::select! { _ = terminate.recv() => "SIGTERM", _ = interrupt.recv() => "SIGINT" };
            let _ = reason.set(name);
            signal.cancel();
        });
        let result = review(args, &settings, format, &cancel, Some(&abort_reason), None, std::io::stdout()).await;
        listener.abort();
        Ok::<_, std::io::Error>(result)
    })?
}

pub(super) async fn review(
    args: &ArgMatches,
    settings: &super::doctor::Configured,
    format: OutputFormat,
    cancel: &CancellationToken,
    abort_reason: Option<&OnceLock<&'static str>>,
    run_id: Option<&str>,
    stream: impl Write,
) -> Result<Outcome, Box<dyn std::error::Error>> {
    let number = value(args, "number")
        .and_then(|text| text.parse::<u64>().ok())
        .filter(|&number| number > 0 && i64::try_from(number).is_ok())
        .ok_or("PR number must be a positive integer")?;
    let root = super::tui::repo_context::root(args, settings);
    let state = super::tui::repo_context::database_path(settings)?;
    let overrides = value(args, "model")
        .map(parse_model_overrides)
        .transpose()?
        .unwrap_or_default();
    let options = PrOptions {
        config: &settings.config,
        config_dir: &settings.config_dir,
        root: &root,
        state_path: &state,
        tmp: &env::temp_dir(),
        number,
        profile: value(args, "profile"),
        prompt: value(args, "prompt").filter(|prompt| !prompt.is_empty()),
        overrides: &overrides,
        format,
        dry_run: flag(args, "dry_run"),
        post: run_id.is_none() && flag(args, "post"),
        full: flag(args, "full"),
        fresh: flag(args, "fresh"),
        force: flag(args, "force"),
        no_cache: flag(args, "no_cache"),
        quiet: flag(args, "quiet"),
        fix_prompt: flag(args, "fix_prompt"),
        debug_artifacts: flag(args, "debug_artifacts"),
        cancel,
        abort_reason,
    };
    let result = if let Some(id) = run_id {
        run_pr_with_owned_events(options, stream, Some(id)).await?
    } else {
        run_pr_with_events(options, stream).await?
    };
    Ok(Outcome {
        stdout: result.stdout,
        stderr: result.stderr,
        code: if run_id.is_none()
            && result.code == 130
            && !std::io::IsTerminal::is_terminal(&std::io::stdout())
        {
            1
        } else {
            result.code
        },
    })
}
