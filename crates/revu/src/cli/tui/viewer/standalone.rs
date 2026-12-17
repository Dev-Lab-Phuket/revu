use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

use clap::ArgMatches;
use revu_engine::state::StateDb;
use revu_tui::viewer::{Command, DetailRequest, Excerpt, Input, TerminalView, Viewer};
use tokio_util::sync::CancellationToken;

use super::super::repo_context;
use super::{
    Error, Shortcuts, TICK, attach,
    cli::{Outcome, doctor::configured, value},
    dashboard::{Enrichment, Projection, Repositories, enrich},
    excerpt::excerpt,
    follow::{Follow, Interval, POLL},
    launch,
};

pub(in crate::cli::tui) fn standalone(
    args: &ArgMatches,
    shortcuts: &mut impl Shortcuts,
) -> Result<Outcome, Error> {
    let duration = attach::timeout(value(args, "attach_timeout"))?;
    let settings = configured(args)?;
    let attached = args.get_one::<Option<String>>("attach");
    let run = value(args, "run");
    let mut appearance = launch(&settings, args, settings.cwd.clone())?;
    let db = StateDb::open(repo_context::database_path(&settings)?)?;
    use tokio::signal::unix::{SignalKind, signal};
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let interrupted = Arc::new(AtomicBool::new(false));
    {
        let _entered = runtime.enter();
        let mut interrupt = signal(SignalKind::interrupt())?;
        let mut terminate = signal(SignalKind::terminate())?;
        let flag = interrupted.clone();
        runtime.spawn(async move {
            tokio::select! { _ = interrupt.recv() => (), _ = terminate.recv() => () }
            flag.store(true, Ordering::Relaxed);
        });
    }
    let mut screen = TerminalView::open()?;
    screen.watch_interrupt(interrupted);
    let id = if let Some(prefix) = attached {
        let Some(id) = attach::wait(&db, run.or(prefix.as_deref()), duration, &screen)? else {
            return Ok(Outcome::stderr("attach aborted\n", 1));
        };
        Some(id)
    } else {
        run.filter(|id| !id.is_empty()).map(str::to_owned)
    };
    let attach = attached.is_some();
    let dashboard = id.is_none();
    let cancel = CancellationToken::new();
    let _cleanup = cancel.clone().drop_guard();
    let mut viewer = Viewer::default();
    let mut projection = Projection::default();
    let mut dashboard_poll = dashboard;
    let mut follow = None;
    let attached_id = id.as_ref().filter(|_| attach).cloned();
    let mut attach_exit = None;
    if let Some(id) = id {
        let (opened, state) = Follow::open(&db, &id)?;
        viewer.open(id, state, false);
        follow = Some(opened);
    } else {
        projection.poll(&db, &mut viewer.dashboard, |_| ())?;
    }
    viewer.set_theme(appearance.theme.clone());
    screen.draw(|frame| viewer.render(frame))?;
    let config = args
        .try_get_one::<std::ffi::OsString>("config")
        .ok()
        .flatten()
        .cloned();
    let mut settings = Some(settings);
    let mut enrichment = None;
    let mut repos = None;
    let mut detail = DetailLoader::default();
    let mut timer = Interval::new(Instant::now(), POLL);
    let mut redraw = false;
    while !screen.interrupted() {
        match TerminalView::poll(if redraw { Duration::ZERO } else { TICK })? {
            Some(Input::Resize) => redraw = true,
            Some(Input::Key(key)) => {
                screen.record_interrupt(key);
                redraw = true;
                match viewer.key(key) {
                    Command::Quit => break,
                    Command::Detach => follow = None,
                    Command::Open(id) => match Follow::open(&db, &id) {
                        Ok((opened, state)) => {
                            viewer.open(id, state, true);
                            follow = Some(opened);
                        }
                        Err(error) => viewer.diagnostic = Some(error.to_string()),
                    },
                    Command::Shortcut(key) => {
                        let previous_run = viewer.run_id().map(str::to_owned);
                        let before = viewer
                            .progress
                            .terminal
                            .as_ref()
                            .map(|event| event.exit_code() as u8);
                        if let Err(error) =
                            shortcuts.shortcut(key, &mut viewer, &mut appearance, &mut screen)
                        {
                            viewer.diagnostic = Some(error.to_string());
                        }
                        viewer.set_theme(appearance.theme.clone());
                        if previous_run.as_deref() != viewer.run_id() {
                            if attached_id.is_some() && previous_run == attached_id {
                                attach_exit = before;
                            }
                            follow = None;
                        }
                        if viewer.is_closed() {
                            break;
                        }
                    }
                    Command::None => (),
                }
            }
            None => (),
        }
        if let Some(settings) = settings.take() {
            enrichment = Some(enrich(settings, config.clone(), dashboard, cancel.clone()));
        }
        if let Some(messages) = &enrichment {
            for message in messages.try_iter() {
                match message {
                    Enrichment::Repositories(value) => repos = Some(value),
                    Enrichment::Learning(repo, n) => {
                        viewer.dashboard.learning_counts.insert(repo, n);
                        redraw |= viewer.run_id().is_none();
                    }
                    Enrichment::Doctor(summary) => {
                        viewer.dashboard.doctor = summary;
                        redraw |= viewer.run_id().is_none();
                    }
                }
            }
        }
        if !viewer.is_suspended() && timer.due(Instant::now()) {
            if dashboard_poll {
                let mut diagnostic = None;
                match projection.poll(&db, &mut viewer.dashboard, |error| diagnostic = Some(error))
                {
                    Ok(changed) => redraw |= changed && viewer.run_id().is_none(),
                    Err(error) => {
                        dashboard_poll = false;
                        diagnostic = Some(error.to_string());
                    }
                }
                if let Some(error) = diagnostic.filter(|_| viewer.run_id().is_none()) {
                    redraw |= viewer.diagnostic.as_ref() != Some(&error);
                    viewer.diagnostic = Some(error);
                }
            }
            if let Some((current, id)) = follow.as_mut().zip(viewer.run_id().map(str::to_owned)) {
                let was_active = current.active;
                match current.tick(&db, &id, &mut viewer.progress) {
                    Ok(changed) => redraw |= changed,
                    Err(error) => {
                        viewer.diagnostic = Some(error.to_string());
                        redraw = true;
                    }
                }
                if attached_id.as_deref() == Some(id.as_str())
                    && was_active
                    && !current.active
                    && viewer.progress.run.is_none()
                    && let Ok(Some(row)) = db.get_run(&id)
                {
                    eprintln!("attach: {}", row.status);
                }
            }
        }
        if let Some(repos) = &repos {
            redraw |= detail.update(&mut viewer, repos, &cancel);
        }
        redraw |= viewer.poll_syntax();
        if redraw {
            screen.draw(|frame| viewer.render(frame))?;
            redraw = false;
        }
    }
    let code = if attach {
        attach_exit.unwrap_or_else(|| {
            viewer
                .progress
                .terminal
                .as_ref()
                .map_or(1, |event| event.exit_code() as u8)
        })
    } else {
        0
    };
    let stderr = viewer
        .diagnostic
        .map_or_else(String::new, |error| format!("{error}\n"));
    Ok(Outcome::stderr(stderr, code))
}

type DetailResult = (DetailRequest, Result<Option<Excerpt>, String>);

#[derive(Default)]
pub(super) struct DetailLoader {
    request: Option<DetailRequest>,
    result: Option<mpsc::Receiver<DetailResult>>,
    cancel: Option<tokio_util::sync::DropGuard>,
}

impl DetailLoader {
    pub fn update(
        &mut self,
        viewer: &mut Viewer,
        repos: &Repositories,
        cancel: &CancellationToken,
    ) -> bool {
        let request = viewer.detail_request();
        if self.request != request {
            self.cancel = None;
            self.result = None;
            self.request = request.clone();
            if let Some((request, (run, finding))) = request.zip(
                viewer
                    .progress
                    .run
                    .clone()
                    .zip(viewer.selected_finding().cloned()),
            ) {
                let root = repos.paths.get(&run.repo).cloned();
                let terminal = viewer.progress.terminal.is_some();
                let worker_cancel = cancel.child_token();
                self.cancel = Some(worker_cancel.clone().drop_guard());
                let (tx, rx) = mpsc::sync_channel(1);
                self.result = Some(rx);
                std::thread::spawn(move || {
                    if worker_cancel.is_cancelled() {
                        return;
                    }
                    let result = root
                        .ok_or_else(|| format!("no configured repo path for {}", run.repo))
                        .and_then(|root| {
                            excerpt(&root, &run, &finding, terminal, &|| {
                                worker_cancel.is_cancelled()
                            })
                            .map_err(|error| error.to_string())
                        });
                    let _ = tx.send((request, result));
                });
            }
        }
        if let Some(result) = &self.result
            && let Ok((request, result)) = result.try_recv()
        {
            self.result = None;
            return viewer.apply_excerpt(request, result);
        }
        false
    }
}
