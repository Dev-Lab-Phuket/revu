use std::path::Path;

use revu_core::{
    child_env::ChildEnv,
    types::{LearningOrigin, LearningScope, Outcome},
};
use revu_engine::{
    feedback::{
        classify::{Classifier, LearningCandidate},
        triage::{Triage, TriageRequest},
    },
    input::git::Git,
    memory::{
        file::FileMemory,
        learning_conflicts::Conflicts,
        learning_context::{LearningContext, LearningContextOptions, resolve_learning_context},
        learnings::LearningEdit,
    },
    providers::build_memory_provider,
    runner::{contracts::Runner, direct::create_runner, routing::TrustedRoutes},
    state::StateDb,
    tools::policy::{ToolPolicy, Worktree},
};
use revu_tui::{
    actions::{FindingRef, Refresh},
    viewer::{KeyCode, StyledLine, TerminalView, Viewer, is_interrupt},
};
use tokio_util::sync::CancellationToken;

use super::{
    Error, Shortcuts, action_root,
    actions::admin::{Learnings, propose_rejection},
    configured, modal, new_run_id, receipt_text, repo_context,
};
use crate::cli::doctor::Configured;

impl Shortcuts<'_> {
    pub(super) fn learnings(
        &self,
        viewer: &mut Viewer,
        terminal: &mut TerminalView,
    ) -> Result<(), Error> {
        let settings = configured(self.args)?;
        let git = Git::default();
        let repo = viewer
            .progress
            .run
            .as_ref()
            .filter(|_| viewer.run_id().is_some())
            .map(|run| run.repo.as_str())
            .or_else(|| viewer.rendered_selection().map(|row| row.repo.as_str()));
        let root = if let Some(repo) = repo {
            action_root(self.args, &settings, &git, repo)?
        } else {
            repo_context::root(self.args, &settings)
        };
        let context = learning_context(&settings, &git, &root, repo)?;
        let service = Learnings(&context);
        let mut selected = 0usize;
        loop {
            let loaded = service.list();
            let rows = &loaded.learnings;
            selected = selected.min(rows.len().saturating_sub(1));
            let first = selected.saturating_sub(1);
            let mut lines = vec![
                StyledLine::from(format!("Learnings · {}", context.repo_key))
                    .fg("heading")
                    .bold(true),
                "".into(),
            ];
            lines.extend(rows.iter().enumerate().skip(first).take(8).map(|(i, row)| {
                let line = StyledLine::from(format!(
                    "{} {:?} [{}] {}",
                    if i == selected { "▸" } else { " " },
                    row.scope,
                    row.pattern,
                    row.statement
                ));
                if i == selected {
                    line.selected().bold(true)
                } else {
                    line
                }
            }));
            if rows.is_empty() {
                lines.push("No learnings".into());
            }
            lines.push(if loaded.diagnostics.is_empty() {
                StyledLine::from("d details · j/k move · e edit · x remove · p promote · c conflicts · Esc back").fg("muted")
            } else {
                StyledLine::from("Incomplete · d details · j/k · e edit · x remove · p promote · c conflicts · Esc").fg("warning")
            });
            modal::paint_selection(terminal, &lines)?;
            let Some(key) = modal::input(terminal)? else {
                continue;
            };
            if is_interrupt(key) || matches!(key.code, KeyCode::Esc | KeyCode::Char('q')) {
                return Ok(());
            }
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => selected = selected.saturating_sub(1),
                KeyCode::Down | KeyCode::Char('j') => selected = selected.saturating_add(1),
                KeyCode::Char('d') => {
                    let mut details = vec![
                        StyledLine::from("Learning details")
                            .fg("heading")
                            .bold(true),
                    ];
                    if let Some(row) = rows.get(selected) {
                        details.extend([
                            format!("Scope: {:?}", row.scope).into(),
                            "Pattern:".into(),
                            StyledLine::from(row.pattern.clone()).preserve_whitespace(),
                            "Statement:".into(),
                            StyledLine::from(row.statement.clone()).preserve_whitespace(),
                        ]);
                    } else {
                        details.push("No learnings".into());
                    }
                    if !loaded.diagnostics.is_empty() {
                        details.push(StyledLine::from("Incomplete load").fg("warning").bold(true));
                        details.extend(loaded.diagnostics.iter().map(|text| {
                            StyledLine::from(format!("{text:?}"))
                                .preserve_whitespace()
                                .fg("warning")
                        }));
                    }
                    modal::message_rows(terminal, &details)?;
                }
                KeyCode::Char('c') => {
                    let configured = &settings.config;
                    let report = modal::run(
                        terminal,
                        "Assessing learning conflicts…",
                        true,
                        |cancel| {
                            // Own the contextual read in the worker; the UI never sends a row or prompt.
                            let service = &service;
                            let git = &git;
                            async move {
                                if cancel.is_cancelled() {
                                    return Ok(vec![
                                        StyledLine::from("Assessment cancelled").fg("warning"),
                                    ]);
                                }
                                let model = classifier_model(configured);
                                let sandbox = model.map(|_| tempfile::tempdir()).transpose()?;
                                let mut runner = model
                                    .zip(sandbox.as_ref())
                                    .map(|(model, sandbox)| {
                                        classifier_runner(configured, sandbox.path(), model)
                                    })
                                    .transpose()?;
                                let classifier = runner.as_mut().zip(model).map(|(runner, model)| revu_engine::memory::learning_conflicts::ConflictClassifier {
                                    runner, model, changed_files: &[], timeout: std::time::Duration::from_secs(30), cancel: &cancel,
                                });
                                let report = service.assess(git, classifier).await;
                                Ok(vec![conflict_line(&report)?])
                            }
                        },
                    )?;
                    modal::message_rows(terminal, &report)?;
                }
                KeyCode::Char(action @ ('e' | 'x' | 'p')) => {
                    let Some(row) = rows.get(selected) else {
                        continue;
                    };
                    let receipt = match action {
                        'e' => {
                            let Some(statement) =
                                modal::text(terminal, "Learning statement", &row.statement)?
                            else {
                                continue;
                            };
                            let Some(scope) = modal::text(
                                terminal,
                                "Scope (file, path, rule, repo)",
                                scope_name(row.scope),
                            )?
                            else {
                                continue;
                            };
                            let scope = match scope.as_str() {
                                "file" => LearningScope::File,
                                "path" => LearningScope::Path,
                                "rule" => LearningScope::Rule,
                                "repo" => LearningScope::Repo,
                                _ => {
                                    modal::message(terminal, "Invalid learning scope")?;
                                    continue;
                                }
                            };
                            let pattern = if scope == LearningScope::Repo {
                                "**".into()
                            } else {
                                let Some(pattern) =
                                    modal::text(terminal, "Learning pattern", &row.pattern)?
                                else {
                                    continue;
                                };
                                pattern
                            };
                            service.edit(
                                row,
                                LearningEdit {
                                    statement: Some(statement),
                                    scope: Some(scope),
                                    pattern: Some(pattern),
                                    ..Default::default()
                                },
                            )
                        }
                        'x' => service.remove(
                            row,
                            modal::confirm_rows(
                                terminal,
                                &[
                                    StyledLine::from("Remove learning?").fg("error").bold(true),
                                    row.statement.clone().into(),
                                ],
                            )?,
                        ),
                        'p' => {
                            let preview = service.preview(row)?;
                            let mut prompt = vec![
                                StyledLine::from("Promote learning to .revu.yaml?")
                                    .fg("heading")
                                    .bold(true),
                            ];
                            if let Some(warning) = &preview.warning {
                                prompt.push(StyledLine::from(*warning).fg("warning").bold(true));
                            }
                            prompt.extend(preview.diff().lines().map(|line| {
                                StyledLine::from(line).preserve_whitespace().fg(
                                    match line.chars().next() {
                                        Some('+') => "diff_add",
                                        Some('-') => "diff_del",
                                        _ => "diff_ctx",
                                    },
                                )
                            }));
                            if !modal::confirm_rows(terminal, &prompt)? {
                                continue;
                            }
                            service.promote(preview)
                        }
                        _ => unreachable!(),
                    };
                    if let Some(Refresh::Learnings(repo)) = receipt.refresh() {
                        viewer
                            .dashboard
                            .learning_counts
                            .insert(repo.clone(), service.list().learnings.len());
                    }
                    modal::message_rows(
                        terminal,
                        &[receipt_text(receipt, |()| "Learning saved".into())],
                    )?;
                }
                _ => (),
            }
        }
    }

    pub(super) fn triage(
        &mut self,
        action: char,
        target: FindingRef,
        repo: &str,
        root: &Path,
        viewer: &mut Viewer,
        terminal: &mut TerminalView,
    ) -> Result<(), Error> {
        let settings = configured(self.args)?;
        let path = repo_context::database_path(&settings)?;
        let context = learning_context(&settings, &Git::default(), root, Some(repo))?;
        let store_path = context.store.path();
        let session = self
            .sessions
            .entry((
                repo.to_owned(),
                store_path
                    .canonicalize()
                    .unwrap_or_else(|_| store_path.to_owned()),
            ))
            .or_insert_with(new_run_id)
            .clone();
        let mut request = None;
        if action != 'u' {
            let loaded = modal::run(terminal, "Loading triage state…", false, |_| async {
                let mut db = StateDb::open(&path)?;
                let memory = build_memory_provider(
                    &settings.config,
                    FileMemory::new(context.store.clone()),
                    repo,
                    None,
                    None,
                    |_| {},
                );
                let mut service = Triage {
                    db: &mut db,
                    store: &context.store,
                    memory: Some(memory.as_ref()),
                    repo,
                };
                Ok(self.triage.load(&mut service, &target).await?)
            })?;
            let (reason, learning) = if action == 'r' {
                let Some(reason) = modal::text(terminal, "Rejection reason", "")? else {
                    return Ok(());
                };
                let proposed = modal::run(
                    terminal,
                    "Preparing rejection proposal…",
                    true,
                    |cancel| async {
                        proposal(&settings, root, &path, &target, &reason, cancel).await
                    },
                )?;
                let Some(candidate) = proposed else {
                    return Ok(());
                };
                let Some(statement) = modal::text(
                    terminal,
                    "Review proposed learning statement",
                    &candidate.statement,
                )?
                else {
                    return Ok(());
                };
                let candidate = LearningCandidate {
                    statement,
                    ..candidate
                };
                if !modal::confirm(
                    terminal,
                    &format!(
                        "Reject finding and save learning?\n{:?} · {}",
                        candidate.kind, candidate.statement
                    ),
                )? {
                    return Ok(());
                }
                (Some(reason), Some(candidate))
            } else {
                (None, None)
            };
            request = Some(TriageRequest {
                request_id: new_run_id(),
                session_id: session.clone(),
                run_id: target.run_id.clone(),
                finding_id: target.finding_id.clone(),
                expected_revision: loaded.revision,
                author: "local".into(),
                finding: loaded.finding,
                outcome: match action {
                    'a' => Outcome::Accepted,
                    'd' => Outcome::Question,
                    _ => Outcome::Rejected,
                },
                reason,
                evidence: None,
                origin: Some(LearningOrigin::Tui),
                retention: None,
                learning,
            });
        }
        if terminal.interrupted() {
            return Ok(());
        }
        let receipt = modal::run(terminal, "Writing triage receipt…", false, |_| async {
            let mut db = StateDb::open(&path)?;
            let memory = build_memory_provider(
                &settings.config,
                FileMemory::new(context.store.clone()),
                repo,
                None,
                None,
                |_| {},
            );
            let mut service = Triage {
                db: &mut db,
                store: &context.store,
                memory: Some(memory.as_ref()),
                repo,
            };
            Ok(if let Some(request) = &request {
                self.triage.apply(&mut service, request).await
            } else {
                self.triage
                    .undo(&mut service, &target.run_id, &session)
                    .await
            })
        })?;
        let mut message = "Triage saved".to_owned();
        if let Some(Refresh::Finding(affected)) = receipt.refresh() {
            let db = StateDb::open(&path)?;
            let saved = db.read_tui_finding(repo, &affected.run_id, &affected.finding_id)?;
            message = saved
                .outcome
                .map_or("Triage: open".into(), |value| format!("Triage: {value:?}"));
            viewer.set_finding_outcome(&affected.run_id, &affected.finding_id, saved.outcome);
        }
        modal::message_rows(terminal, &[receipt_text(receipt, |_| message)])
    }
}

async fn proposal(
    settings: &Configured,
    root: &Path,
    path: &Path,
    target: &FindingRef,
    reason: &str,
    cancel: CancellationToken,
) -> Result<Option<LearningCandidate>, Error> {
    if cancel.is_cancelled() {
        return Ok(None);
    }
    let db = StateDb::open(path)?;
    let env: ChildEnv = std::env::vars_os().collect();
    let git = Git::new(&env);
    let tmp = std::env::temp_dir();
    let model = classifier_model(&settings.config)
        .ok_or("rejection proposal unavailable: classifier runner is not configured")?;
    let sandbox = tempfile::tempdir_in(&tmp)?;
    let mut runner = classifier_runner(&settings.config, sandbox.path(), model)?;
    let classifier = Classifier {
        runner: &mut runner,
        model,
        timeout: std::time::Duration::from_secs(30),
        cancel: &cancel,
    };
    let result = propose_rejection(&db, target, root, &tmp, &git, reason, Some(classifier)).await;
    if cancel.is_cancelled() {
        return Ok(None);
    }
    Ok(Some(result?))
}

fn classifier_model(config: &revu_core::config::Config) -> Option<&str> {
    let routes = TrustedRoutes::from_config(config);
    config["models"]["classifier"].as_str().filter(|model| {
        !routes.targets_codex(model) && routes.freeze_with_cooldown(&[model], |_| Ok(None)).is_ok()
    })
}

fn classifier_runner(
    config: &revu_core::config::Config,
    root: &Path,
    model: &str,
) -> Result<revu_engine::runner::direct::DirectRunner, Error> {
    // Classifier tools are disabled and its worktree never points at the host checkout.
    let mut runner = create_runner(
        config,
        Worktree::bind(root)?,
        ToolPolicy::from_config(config),
        None,
        Box::new(|key| std::env::var(key).ok()),
    )?;
    runner.freeze_routes(&[model])?;
    Ok(runner)
}

fn learning_context(
    settings: &Configured,
    git: &Git,
    root: &Path,
    repo: Option<&str>,
) -> Result<LearningContext, Error> {
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            settings
                .home
                .as_deref()
                .unwrap_or(Path::new("/"))
                .join(".config")
        });
    Ok(resolve_learning_context(
        &settings.config,
        git,
        LearningContextOptions {
            cwd: root,
            config_home: &config_home,
            repo_key: repo,
            canonical: true,
            git_root_patterns: true,
        },
    )?)
}

pub(super) fn conflict_line(report: &Conflicts) -> Result<StyledLine, Error> {
    let token = if report.status != "ok" {
        "warning"
    } else if report.conflicts.is_empty() {
        "success"
    } else {
        "error"
    };
    Ok(StyledLine::from(serde_json::to_string_pretty(report)?).fg(token))
}

fn scope_name(scope: LearningScope) -> &'static str {
    match scope {
        LearningScope::File => "file",
        LearningScope::Path => "path",
        LearningScope::Rule => "rule",
        LearningScope::Repo => "repo",
    }
}
