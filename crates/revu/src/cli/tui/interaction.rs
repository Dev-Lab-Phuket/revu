//! Translate viewer shortcuts into checked, receipt-based binary actions.
mod admin;
mod modal;

use std::{
    path::{Path, PathBuf},
    time::Duration,
};

use clap::ArgMatches;
use revu_core::{
    child_env::ChildEnv, model_overrides::parse_model_overrides, output::wire::OutputFormat,
};
use revu_engine::{
    ask::service::AskOptions,
    cli::{
        local_repo::{legacy_review_directories, optional_review_root, safe_repo_key},
        local_review::{Mode, Options, new_run_id},
        local_runtime::CallbackInput,
    },
    input::git::{Git, GitOptions},
    state::StateDb,
};
use revu_tui::{
    actions::{FindingRef, Receipt, ask_lines},
    viewer::{KeyCode, KeyEvent, Page, StyledLine, TerminalView, Viewer},
};

use super::{
    Error,
    actions::{self, paid::AskReply, system::CopyDestination},
    appearance::Appearance,
    repo_context, viewer,
};
use crate::cli::{
    doctor::{Configured, configured},
    value,
};

pub(super) struct Shortcuts<'a> {
    args: &'a ArgMatches,
    sessions: std::collections::BTreeMap<(String, PathBuf), String>,
    triage: actions::admin::TriageCallbacks,
}

impl<'a> Shortcuts<'a> {
    pub(super) fn new(args: &'a ArgMatches) -> Self {
        Self {
            args,
            sessions: Default::default(),
            triage: Default::default(),
        }
    }
}

impl Shortcuts<'_> {
    pub(super) fn shortcut(
        &mut self,
        key: KeyEvent,
        viewer: &mut Viewer,
        appearance: &mut Appearance,
        terminal: &mut TerminalView,
    ) -> Result<(), Error> {
        terminal.set_theme(appearance.theme.clone());
        if key.code == KeyCode::Char('t') {
            return modal::pick_theme(terminal, appearance);
        }
        if key.code == KeyCode::Char('l')
            && matches!(viewer.page(), Page::Dashboard | Page::Findings)
            && (viewer.run_id().is_none() || viewer.progress.terminal.is_some())
        {
            return self.learnings(viewer, terminal);
        }
        if viewer.page() != Page::Findings || viewer.progress.terminal.is_none() {
            return Ok(());
        }
        let KeyCode::Char(action @ ('A' | 'R' | 'f' | 'F' | 'o' | 'a' | 'd' | 'r' | 'u')) =
            key.code
        else {
            return Ok(());
        };
        let Some((run_id, finding)) = viewer.run_id().zip(viewer.selected_finding()) else {
            return Ok(());
        };
        let target = FindingRef {
            run_id: run_id.into(),
            finding_id: finding.id.clone(),
        };
        let settings = configured(self.args)?;
        let path = repo_context::database_path(&settings)?;
        let env: ChildEnv = std::env::vars_os().collect();
        let git = Git::new(&env);
        let db = StateDb::open(&path)?;
        let run = db.get_run(&target.run_id)?.ok_or("run not found")?;
        let root = action_root(self.args, &settings, &git, &run.repo)?;
        let tmp = std::env::temp_dir();
        let message = match action {
            'a' | 'd' | 'r' | 'u' => {
                return self.triage(action, target, &run.repo, &root, viewer, terminal);
            }
            'o' => {
                let env = actions::system::action_env(&env, &settings.config);
                let git = Git::new(&env);
                let receipt = terminal.with_editor(|| {
                    actions::system::edit_recorded(&db, &target, &root, &tmp, &env, &git, &|_| {})
                });
                if matches!(receipt, Ok(Receipt::Committed { .. })) {
                    viewer.invalidate_excerpt();
                }
                vec![receipt_text(receipt?, |_| "Editor closed".into())]
            }
            'f' | 'F' => {
                let env = actions::system::action_env(&env, &settings.config);
                let receipt = modal::run(terminal, "Copying fix prompt…", true, |cancel| {
                    let selected = (action == 'f').then_some(&target);
                    let run_id = &target.run_id;
                    let (path, root, env) = (&path, &root, &env);
                    async move {
                        let db = StateDb::open(path)?;
                        Ok(
                            actions::system::copy_run(&db, run_id, selected, root, env, &cancel)
                                .await,
                        )
                    }
                })?;
                vec![receipt_text(receipt, |copy| match copy.destination {
                    CopyDestination::Clipboard => {
                        format!("Copied fix prompt ({} findings)", copy.count)
                    }
                    CopyDestination::File(path) => {
                        format!("Wrote fix prompt to {}", path.display())
                    }
                })]
            }
            'A' => {
                if !run.pr.is_some_and(|number| number > 0) {
                    return modal::message(terminal, "Ask needs a PR");
                }
                let Some(question) = modal::text(terminal, "Ask about the selected finding", "")?
                else {
                    return Ok(());
                };
                let overrides =
                    parse_model_overrides(value(self.args, "model").unwrap_or_default())?;
                modal::run(
                    terminal,
                    "Asking about selected finding…",
                    true,
                    |cancel| async move {
                        if cancel.is_cancelled() {
                            return Ok(vec![StyledLine::from("Ask aborted").fg("warning")]);
                        }
                        let db = StateDb::open(path)?;
                        let reply = actions::paid::ask_finding(
                            &db,
                            &target,
                            AskOptions {
                                number: 0,
                                question: &question,
                                config: &settings.config,
                                model_overrides: &overrides,
                                cwd: &root,
                                home: settings.home.as_deref(),
                                tmp: &tmp,
                                env: &env,
                                cancel: &cancel,
                                diagnostic: &|_| {},
                            },
                        )
                        .await;
                        Ok(match reply {
                            AskReply::Service(outcome) => {
                                ask_lines(&outcome.result, outcome.usage_complete)
                            }
                            AskReply::Failed(error) => vec![StyledLine::from(error).fg("error")],
                            AskReply::Refused(error) => vec![StyledLine::from(error).fg("warning")],
                        })
                    },
                )?
            }
            'R' => {
                if !modal::confirm(
                    terminal,
                    "Rerun this recorded chunk with the deep profile? This may incur model costs.",
                )? {
                    return Ok(());
                }
                let overrides =
                    parse_model_overrides(value(self.args, "model").unwrap_or_default())?;
                return self.rerun(
                    path, target, &root, &tmp, &env, &settings, &overrides, viewer, terminal,
                );
            }
            _ => unreachable!(),
        };
        modal::message_rows(terminal, &message)
    }
}

impl Shortcuts<'_> {
    #[allow(clippy::too_many_arguments)]
    fn rerun(
        &self,
        path: PathBuf,
        target: FindingRef,
        root: &Path,
        tmp: &Path,
        env: &ChildEnv,
        settings: &Configured,
        overrides: &revu_core::types::ModelStats,
        viewer: &mut Viewer,
        terminal: &mut TerminalView,
    ) -> Result<(), Error> {
        let id = new_run_id();
        let run_id = id.clone();
        let state_path = path.clone();
        let receipt = modal::run(
            terminal,
            "Rerunning the recorded chunk…",
            true,
            |cancel| async move {
                if cancel.is_cancelled() {
                    return Ok(Receipt::Aborted("rerun aborted".into()));
                }
                let mut db = StateDb::open(&path)?;
                let git = Git::new(env);
                let options = Options {
                    mode: Mode::Changes,
                    repo: root,
                    git: &git,
                    tmp,
                    env,
                    config: &settings.config,
                    config_home: &settings.config_dir,
                    profile: Some("deep"),
                    prompt: None,
                    model_overrides: overrides,
                    format: OutputFormat::StreamJson,
                    fail_on: None,
                    force: false,
                    fresh: true,
                    no_cache: true,
                    fix_prompt: false,
                    quiet: true,
                };
                Ok(actions::paid::rerun_finding(
                    &options,
                    &path,
                    CallbackInput {
                        run_id: &run_id,
                        state: Some(&mut db),
                        cancel: &cancel,
                    },
                    &target,
                    &mut std::io::sink(),
                    &|_| {},
                )
                .await)
            },
        )?;
        if matches!(receipt, Receipt::Committed { .. }) {
            let progress = viewer::replay_run(&StateDb::open(state_path)?, &id)?;
            viewer.open(id, progress, viewer.has_dashboard());
            Ok(())
        } else {
            modal::message_rows(terminal, &[receipt_text(receipt, |_| unreachable!())])
        }
    }
}

fn action_root(
    args: &ArgMatches,
    settings: &Configured,
    git: &Git,
    repo: &str,
) -> Result<PathBuf, Error> {
    let limits = GitOptions {
        timeout: Some(Duration::from_secs(10)),
        stdout_limit: Some(16_384),
        ..Default::default()
    };
    let candidates = std::iter::once(repo_context::root(args, settings)).chain(
        settings.config["repos"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|row| row["path"].as_str())
            .map(|path| {
                revu_core::path::canonical_path(path, settings.home.as_deref(), &settings.cwd)
            }),
    );
    let mut first_error = None;
    for invoked in candidates {
        let candidate = optional_review_root(git, &invoked, limits).and_then(|root| {
            root.map(|root| safe_repo_key(git, &root, limits).map(|key| (root, key)))
                .transpose()
        });
        let (root, key) = match candidate {
            Ok(Some(candidate)) => candidate,
            Ok(None) => continue,
            Err(error) if error.is_cancelled() => return Err(error.into()),
            Err(error) => {
                first_error.get_or_insert(error);
                continue;
            }
        };
        if key == repo
            || (repo.starts_with("local/")
                && std::iter::once(invoked)
                    .chain(legacy_review_directories(git, &root))
                    .any(|path| revu_core::input::repo_identity::repo_key(&path, None) == repo))
        {
            return Ok(root);
        }
    }
    Err(first_error.map_or_else(
        || format!("no configured repo path for {repo}").into(),
        Into::into,
    ))
}

fn receipt_text<T>(receipt: Receipt<T>, success: impl FnOnce(T) -> String) -> StyledLine {
    let (message, token) = match receipt {
        Receipt::Committed { value, .. } => (success(value), "success"),
        Receipt::Failed(error) | Receipt::Conflict(error) => (error, "error"),
        Receipt::Refused(error) | Receipt::Aborted(error) => (error, "warning"),
        Receipt::Pending => ("Action pending".into(), "warning"),
    };
    StyledLine::from(message).fg(token).bold(true)
}

#[cfg(test)]
#[test]
fn tui_action_skips_failed_candidates_without_matching_their_aliases() {
    use revu_core::{
        input::repo_identity::repo_key,
        test_support::{TestContext, origin_git_shim},
    };

    let ctx = TestContext::new().unwrap();
    ctx.git(&["init", "-q"]).unwrap();
    ctx.git(&[
        "config",
        "remote.origin.url",
        "https://github.com/fixture/repo.git",
    ])
    .unwrap();
    let healthy = ctx.repo.join("healthy");
    std::fs::create_dir(&healthy).unwrap();
    ctx.git(&["-C", "healthy", "init", "-q"]).unwrap();
    ctx.git(&[
        "-C",
        "healthy",
        "config",
        "remote.origin.url",
        "https://github.com/fixture/healthy.git",
    ])
    .unwrap();
    let nested = ctx.repo.join("nested");
    std::fs::create_dir(&nested).unwrap();
    let config = format!("[[repos]]\npath = {healthy:?}\n");
    let mut settings = Configured {
        config: revu_core::config::parse_config(&config, Some(&ctx.home), &nested).unwrap(),
        home: Some(ctx.home.clone()),
        cwd: nested.clone(),
        config_dir: ctx.xdg_config.clone(),
    };
    let alias = repo_key(&nested, None);
    let bin = ctx.root().join("bin");
    let git = Git::new(&ChildEnv::from([
        ("HOME".into(), ctx.home.as_os_str().into()),
        ("XDG_CONFIG_HOME".into(), ctx.xdg_config.as_os_str().into()),
        (
            "PATH".into(),
            format!("{}:/usr/bin:/bin", bin.display()).into(),
        ),
    ]));
    let args = ArgMatches::default();
    assert_eq!(
        action_root(&args, &settings, &git, &alias).unwrap(),
        ctx.repo
    );
    origin_git_shim(
        &bin,
        "if [ \"${PWD##*/}\" = repo ]; then printf 'origin unavailable' >&2; exit 128; fi",
    )
    .unwrap();
    for cwd in [&nested, &ctx.root().join("missing")] {
        settings.cwd = cwd.clone();
        assert_eq!(
            action_root(&args, &settings, &git, "fixture/healthy").unwrap(),
            healthy
        );
    }
    settings.cwd = nested;
    let error = action_root(&args, &settings, &git, &alias).unwrap_err();
    assert_eq!(
        error.to_string(),
        "cannot resolve repository identity: git config --get remote.origin.url failed (exit 128): origin unavailable"
    );
}
