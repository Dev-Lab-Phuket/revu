use std::{cell::RefCell, sync::OnceLock, time::Duration};

use clap::ArgMatches;
use revu_core::output::wire::OutputFormat;
use revu_engine::{
    cli::{
        local_review::{Mode, new_run_id},
        local_runtime::{CallbackError, CallbackInput},
    },
    state::StateDb,
};
use revu_tui::viewer::{Command, Input, ProgressState, TerminalView, Viewer, is_cancel_key};
use tokio_util::sync::CancellationToken;

use super::super::{event_bridge::LiveEvents, interaction::Shortcuts, repo_context};
use super::{
    Error, TICK,
    cli::{Outcome, doctor::configured, flag, local, pr, value},
    dashboard::{Enrichment, enrich},
    launch,
    reducer::reduce,
    standalone::DetailLoader,
};

const STARTUP_INPUT: Duration = Duration::from_millis(75);

pub(in crate::cli::tui) fn review(
    name: &str,
    args: &ArgMatches,
    shortcuts: &mut Shortcuts<'_>,
) -> Result<Outcome, Error> {
    if name == "pr" && !flag(args, "dry_run") {
        return Err("pr --tui requires --dry-run".into());
    }
    let settings = configured(args)?;
    let root = repo_context::root(args, &settings);
    let mut appearance = launch(&settings, args, root.clone())?;
    let database = repo_context::database_path(&settings)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let id = new_run_id();
    let cancel = CancellationToken::new();
    let detail_cancel = CancellationToken::new();
    let _resources = detail_cancel.clone().drop_guard();
    let diagnostics = RefCell::new(String::new());
    let diagnostic = |line: &str| {
        let mut text = diagnostics.borrow_mut();
        text.push_str(line);
        text.push('\n');
    };
    let events = RefCell::new(Vec::new());
    let abort_reason = std::sync::Arc::new(OnceLock::new());
    let interrupted = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let result = runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let mut interrupt = signal(SignalKind::interrupt())?;
        let mut terminate = signal(SignalKind::terminate())?;
        let mut terminal = TerminalView::open()?;
        terminal.watch_interrupt(interrupted.clone());
        let token = cancel.clone();
        let reason = abort_reason.clone();
        let interrupted_flag = interrupted.clone();
        tokio::spawn(async move {
            let signal = tokio::select! {
                _ = interrupt.recv() => "SIGINT",
                _ = terminate.recv() => "SIGTERM",
            };
            let _ = reason.set(signal);
            interrupted_flag.store(true, std::sync::atomic::Ordering::Relaxed);
            token.cancel();
        });
        let mut viewer = Viewer::default();
        viewer.open(id.clone(),ProgressState::default(),false);
        viewer.set_theme(appearance.theme.clone());
        terminal.draw(|frame| viewer.render(frame))?;
        // Mount and give the first input turn to cancellation, not dispatch.
        let early_input = TerminalView::poll(STARTUP_INPUT)?;
        if terminal.interrupted() || matches!(early_input, Some(Input::Key(key)) if is_cancel_key(key)) {
            return Ok(Outcome::stderr("",130));
        }
        let mut on_event = |event| events.borrow_mut().push(event);
        let callback = async {
            let mut stream = LiveEvents::new(&id,&mut on_event);
            if name == "pr" {
                let mut result = pr::review(args,&settings,OutputFormat::StreamJson,&cancel,Some(&abort_reason),Some(&id),stream).await?;
                result.stdout.clear();
                return Ok::<_, Error>(result);
            }
            let mode = match name {
                "branch" => Mode::Branch(value(args,"reference")),
                "staged" if flag(args,"all") => Mode::Changes,
                "staged" => Mode::Staged,
                "commit" => Mode::Commit(value(args,"reference").ok_or("missing commit ref")?),
                _ => return Err("unsupported review --tui route".into()),
            };
            if cancel.is_cancelled() { return Ok(Outcome::stderr("", 130)); }
            let mut db = StateDb::open(&database)?;
            let result = local::run(args,mode,&settings,OutputFormat::StreamJson,CallbackInput {
                run_id: &id, state: Some(&mut db), cancel: &cancel,
            },&mut stream,&diagnostic).await;
            match result {
                Ok(report) => Ok(Outcome::stderr("",report.exit_code)),
                Err(CallbackError::Cancelled) if cancel.is_cancelled() => Ok(Outcome::stderr("",130)),
                Err(error) => Err(error.into()),
            }
        };
        tokio::pin!(callback);
        let mut settled: Option<Result<Outcome, Error>> = None;
        let ui_result: Result<(),Error> = async {
            let mut next = tokio::time::interval(TICK);
            next.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            let mut redraw = true;
            let mut repos = None;
            let mut enrichment = None;
            let mut detail = DetailLoader::default();
            while !terminal.interrupted() {
                let pending = std::mem::take(&mut *events.borrow_mut());
                for event in pending { reduce(&mut viewer.progress,&event)?; redraw = true; }
                if viewer.progress.run.is_none() {
                    let message = match &settled {
                        Some(Err(error)) => Some(error.to_string()),
                        Some(Ok(result)) if result.code != 0 && !result.stderr.trim().is_empty() => Some(result.stderr.trim().to_owned()),
                        _ => None,
                    };
                    if let Some(message) = message {
                        redraw |= viewer.diagnostic.as_ref() != Some(&message);
                        viewer.diagnostic = Some(message);
                    }
                }
                if let Some(receiver) = &enrichment
                    && let Ok(Enrichment::Repositories(paths)) = std::sync::mpsc::Receiver::try_recv(receiver)
                { repos = Some(paths); }
                if let Some(repos) = &repos { redraw |= detail.update(&mut viewer,repos,&detail_cancel); }
                redraw |= viewer.poll_syntax();
                if redraw { terminal.draw(|frame| viewer.render(frame))?; redraw = false; }
                tokio::select! {
                    biased;
                    _ = cancel.cancelled() => break,
                    result = &mut callback, if settled.is_none() => { settled = Some(result); }
                    _ = next.tick() => {
                        match TerminalView::poll(Duration::ZERO)? {
                            Some(Input::Resize) => redraw = true,
                            Some(Input::Key(key)) => {
                                terminal.record_interrupt(key);
                                redraw = true;
                                match viewer.key(key) {
                                    Command::Quit => {
                                        if terminal.interrupted() { let _ = abort_reason.set("SIGINT"); }
                                        break;
                                    }
                                    Command::Shortcut(key) => {
                                        if let Err(error) = shortcuts.shortcut(key,&mut viewer,&mut appearance,&mut terminal) { viewer.diagnostic = Some(error.to_string()); }
                                        viewer.set_theme(appearance.theme.clone());
                                        if viewer.is_closed() { break; }
                                    }
                                    _ => (),
                                }
                            }
                            None => (),
                        }
                        if enrichment.is_none() {
                            let mut settings = configured(args)?;
                            settings.cwd = root.clone();
                            enrichment = Some(enrich(settings,None,false,detail_cancel.clone()));
                        }
                    }
                }
            }
            viewer.destroy();
            Ok(())
        }.await;
        if terminal.interrupted() && abort_reason.get().is_none() { let _ = abort_reason.set("SIGINT"); }
        drop(terminal);
        if settled.is_none() { cancel.cancel(); settled = Some(callback.await); }
        ui_result?;
        settled.expect("owned callback drained")
    });
    let mut outcome = result.unwrap_or_else(Outcome::error);
    outcome.stderr.insert_str(0, &diagnostics.into_inner());
    Ok(outcome)
}
