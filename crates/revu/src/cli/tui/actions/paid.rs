use super::{Error, Position, selection, visit_history};
use revu_core::{output::wire::OutputFormat, types::ReviewMode};
use revu_engine::{
    ask::service::{AskOptions, AskOutcome, ask, ask_about_finding, validate_question},
    cli::{
        local_review::{Mode, Options, run_exact_chunk},
        local_runtime::{CallbackError, CallbackInput},
        run_completion::get_run_input,
    },
    input::{
        git::{Git, GitOptions},
        rerun::{
            RerunManifestV2, RerunManifestV3, reconstruct_inline_chunk, reconstruct_recorded_chunk,
        },
    },
    output::protocol::EventKind,
    state::StateDb,
};
use revu_tui::actions::{FindingRef, Receipt};
use serde_json::Value;
use std::{io, path::Path};

#[cfg(test)]
mod tests;

pub(crate) enum AskReply {
    Service(Box<AskOutcome>),
    Failed(String),
    Refused(&'static str),
}

pub(crate) async fn ask_finding(
    state: &StateDb,
    target: &FindingRef,
    options: AskOptions<'_>,
) -> AskReply {
    if options.cancel.is_cancelled() {
        return AskReply::Service(Box::new(ask(options).await));
    }
    let (run, finding) = match state.get_run(&target.run_id) {
        Ok(Some(run)) => match selection(state, target) {
            Ok((finding, _)) => (run, finding),
            Err(error) => return AskReply::Failed(error.to_string()),
        },
        Ok(None) => return AskReply::Failed("finding not found for run".into()),
        Err(error) => return AskReply::Failed(error.to_string()),
    };
    let Some(number) = run
        .pr
        .and_then(|num| u64::try_from(num).ok())
        .filter(|num| *num > 0)
    else {
        return AskReply::Refused("ask needs a PR");
    };
    let options = AskOptions { number, ..options };
    if let Some(refused) = validate_question(number, options.question) {
        return AskReply::Service(Box::new(refused));
    }
    let git = Git::new(options.env);
    let cancelled = || options.cancel.is_cancelled();
    let origin = git.text(
        options.cwd,
        &["config", "--get", "remote.origin.url"],
        GitOptions {
            cancelled: Some(&cancelled),
            ..Default::default()
        },
    );
    if cancelled() {
        return AskReply::Service(Box::new(ask(options).await));
    }
    match origin {
        Ok(Some(url))
            if revu_core::path::parse_github_origin(url.trim())
                .ok()
                .as_deref()
                == Some(&run.repo) => {}
        Ok(Some(_)) => return AskReply::Failed("repository does not match the stored run".into()),
        Ok(None) => return AskReply::Failed("repository origin unavailable".into()),
        Err(error) => return AskReply::Failed(error.to_string()),
    }
    AskReply::Service(Box::new(ask_about_finding(options, &finding).await))
}

pub(crate) async fn rerun_finding(
    options: &Options<'_>,
    state_path: &Path,
    mut callback: CallbackInput<'_>,
    target: &FindingRef,
    stream: &mut dyn io::Write,
    diagnostic: &dyn Fn(&str),
) -> Receipt<()> {
    if callback.cancel.is_cancelled() {
        return aborted();
    }
    let Some(state) = callback.state.as_deref_mut() else {
        return Receipt::Failed("state unavailable".into());
    };
    let chunk = match recorded_chunk(state, target, options.repo) {
        Ok(chunk) => chunk,
        Err(error) => return Receipt::Failed(error.to_string()),
    };
    if chunk.input.mode == ReviewMode::Pr {
        let Some(number) = chunk.input.pr.filter(|pr| *pr > 0) else {
            return Receipt::Failed("rerun input unavailable".into());
        };
        let result = revu_engine::cli::pr::run_pr_exact_chunk(
            revu_engine::cli::pr::PrOptions {
                config: options.config,
                config_dir: options.config_home,
                root: options.repo,
                state_path,
                tmp: options.tmp,
                number,
                profile: Some("deep"),
                prompt: None,
                overrides: options.model_overrides,
                format: OutputFormat::StreamJson,
                dry_run: true,
                post: false,
                full: true,
                fresh: true,
                no_cache: true,
                force: false,
                quiet: true,
                fix_prompt: false,
                debug_artifacts: false,
                cancel: callback.cancel,
                abort_reason: None,
            },
            stream,
            callback.run_id,
            chunk,
        )
        .await;
        return match result {
            _ if callback.cancel.is_cancelled() => aborted(),
            Ok(output)
                if output.code == 0 && !output.stderr.contains("Worktree cleanup failed:") =>
            {
                Receipt::Committed {
                    value: (),
                    refresh: None,
                }
            }
            Ok(output) if output.code != 0 => {
                let detail = output.stderr.trim();
                let message = if detail.is_empty() {
                    format!("rerun refused (exit {})", output.code)
                } else {
                    format!(
                        "rerun refused (exit {}): {}",
                        output.code,
                        revu_core::control::utf16_prefix(detail, 500)
                    )
                };
                Receipt::Failed(message)
            }
            Ok(_) => Receipt::Failed("cleanup failed for recorded PR checkout".into()),
            Err(error) => Receipt::Failed(error.to_string()),
        };
    }
    let guarded = Options {
        mode: Mode::Changes,
        repo: options.repo,
        git: options.git,
        tmp: options.tmp,
        env: options.env,
        config: options.config,
        config_home: options.config_home,
        profile: Some("deep"),
        prompt: None,
        model_overrides: options.model_overrides,
        format: OutputFormat::StreamJson,
        fail_on: None,
        force: false,
        fresh: true,
        no_cache: true,
        fix_prompt: false,
        quiet: true,
    };
    if callback.cancel.is_cancelled() {
        return aborted();
    }
    let cancel = callback.cancel;
    let cleanup = std::cell::RefCell::new(None);
    let report_diagnostic = |line: &str| {
        if let Some(message) = line
            .strip_prefix("Cleanup failed: ")
            .or_else(|| line.strip_prefix("cleanup failed: "))
        {
            let warning = format!(
                "cleanup failed: {}",
                message.chars().take(200).collect::<String>()
            );
            diagnostic(&warning);
            cleanup.replace(Some(warning));
        } else {
            diagnostic(line);
        }
    };
    let result = run_exact_chunk(&guarded, callback, chunk, stream, &report_diagnostic).await;
    let mut receipt = match result {
        Ok(report) if !cancel.is_cancelled() && report.exit_code == 0 => Receipt::Committed {
            value: (),
            refresh: None,
        },
        Err(CallbackError::Cancelled) => aborted(),
        _ if cancel.is_cancelled() => aborted(),
        Ok(report) => Receipt::Failed(format!("rerun refused (exit {})", report.exit_code)),
        Err(error) => Receipt::Failed(error.to_string()),
    };
    if let Some(cleanup) = cleanup.into_inner() {
        match &mut receipt {
            Receipt::Failed(error) | Receipt::Aborted(error) => {
                error.push_str("; ");
                error.push_str(&cleanup);
            }
            Receipt::Committed { .. } => receipt = Receipt::Failed(cleanup),
            _ => (),
        }
    }
    receipt
}
fn aborted<T>() -> Receipt<T> {
    Receipt::Aborted("rerun aborted".into())
}

pub(crate) fn recorded_chunk(
    state: &StateDb,
    target: &FindingRef,
    cwd: &Path,
) -> Result<revu_engine::input::chunk::ReviewChunk, Error> {
    const UNAVAILABLE: &str = "rerun input unavailable";
    let run = state.get_run(&target.run_id)?.ok_or(UNAVAILABLE)?;
    let mut selected = None;
    let mut started = None;
    let mut terminal = false;
    visit_history(state, &target.run_id, Position::default(), |row| {
        match row.event.kind() {
            EventKind::RunStarted => started = Some(serde_json::to_value(row.event)?),
            EventKind::FindingAdded => {
                let event = serde_json::to_value(row.event)?;
                if event["finding"]["id"] == target.finding_id {
                    match &selected {
                        Some(first) if first == &event => (),
                        Some(_) => return Err(UNAVAILABLE.into()),
                        None => selected = Some(event),
                    }
                }
            }
            EventKind::RunCompleted | EventKind::RunFailed => terminal = true,
            _ => (),
        }
        Ok(())
    })
    .map_err(|_| UNAVAILABLE)?;
    if !terminal {
        return Err(UNAVAILABLE.into());
    }
    let started = started.ok_or(UNAVAILABLE)?;
    let selected = selected.ok_or(UNAVAILABLE)?;
    let file = selected["finding"]["file"].as_str().ok_or(UNAVAILABLE)?;
    let identity = selected["chunk_id"]
        .as_str()
        .zip(selected["manifest_digest"].as_str());
    if selected["chunk_id"].is_null() != selected["manifest_digest"].is_null()
        || (!selected["chunk_id"].is_null() && identity.is_none())
    {
        return Err(UNAVAILABLE.into());
    }
    let manifests = started["rerun"]["chunks"].as_array().ok_or(UNAVAILABLE)?;
    if started["repo"] != run.repo {
        return Err(UNAVAILABLE.into());
    }
    let matches = manifests
        .iter()
        .filter(|entry| match (entry["version"].as_u64(), identity) {
            (Some(3), Some((id, digest))) => entry["chunk_id"] == id && entry["digest"] == digest,
            (Some(2), Some((id, digest))) => {
                entry["chunk"]["id"] == id && entry["source"]["digest"] == digest
            }
            (Some(2), None) => entry["chunk"]["files"]
                .as_array()
                .is_some_and(|files| files.iter().any(|entry| entry == file)),
            _ => false,
        })
        .collect::<Vec<&Value>>();
    let &[entry] = matches.as_slice() else {
        return Err(UNAVAILABLE.into());
    };
    let cwd = cwd.to_str().ok_or(UNAVAILABLE)?;
    let chunk = if entry["version"] == 3 {
        let manifest: RerunManifestV3 =
            serde_json::from_value(entry.clone()).map_err(|_| UNAVAILABLE)?;
        let record = get_run_input(state, &target.run_id, &run.repo, &manifest.input_ref)?
            .ok_or(UNAVAILABLE)?;
        reconstruct_recorded_chunk(&record, &manifest, cwd)?
    } else {
        let manifest: RerunManifestV2 =
            serde_json::from_value(entry.clone()).map_err(|_| UNAVAILABLE)?;
        if manifest.source.repo != run.repo {
            return Err(UNAVAILABLE.into());
        }
        reconstruct_inline_chunk(&manifest, cwd)?
    };
    if !chunk.chunk.wire.files.iter().any(|path| path == file)
        || (chunk.input.mode == ReviewMode::Pr) != (run.mode == "pr")
        || (chunk.input.mode == ReviewMode::Pr
            && chunk.input.pr != run.pr.and_then(|n| u64::try_from(n).ok()))
    {
        return Err(UNAVAILABLE.into());
    }
    Ok(chunk)
}
