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
    viewer::{KeyCode, TerminalView, Viewer, is_interrupt},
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
            .or_else(|| viewer.selected_run().map(|row| row.repo.as_str()));
        let root = if let Some(repo) = repo {
            action_root(self.args, &settings, &git, repo)?
        } else {
            repo_context::root(self.args, &settings)
        };
        let context = learning_context(&settings, &git, &root, repo)?;
        let run = viewer.run_id().map(str::to_owned);
        let mut service = Learnings::new(&context, run.as_deref(), &[]);
        let mut selected = 0usize;
        loop {
            let loaded = service.list();
            let rows = &loaded.learnings;
            selected = selected.min(rows.len().saturating_sub(1));
            let first = selected.saturating_sub(1);
            let mut lines = vec![
                format!("Learnings · {}", context.repo_key),
                "j/k move · e edit · x remove · p promote · c conflicts · Esc back".into(),
                String::new(),
            ];
            lines.extend(rows.iter().enumerate().skip(first).take(8).map(|(i, row)| {
                format!(
                    "{} {:?} [{}] {}",
                    if i == selected { "▸" } else { " " },
                    row.scope,
                    row.pattern,
                    row.statement
                )
            }));
            if rows.is_empty() {
                lines.push("No learnings".into());
            }
            lines.extend(loaded.diagnostics.iter().map(|text| format!("{text:?}")));
            modal::paint(terminal, &lines.join("\n"))?;
            let Some(key) = modal::input(terminal)? else {
                continue;
            };
            if is_interrupt(key) || matches!(key.code, KeyCode::Esc | KeyCode::Char('q')) {
                return Ok(());
            }
            match key.code {
                KeyCode::Up | KeyCode::Char('k') => selected = selected.saturating_sub(1),
                KeyCode::Down | KeyCode::Char('j') => selected = selected.saturating_add(1),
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
                                    return Ok("Assessment cancelled".into());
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
                                Ok(serde_json::to_string_pretty(&report)?)
                            }
                        },
                    )?;
                    modal::message(terminal, &report)?;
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
                            modal::confirm(
                                terminal,
                                &format!("Remove learning?\n{}", row.statement),
                            )?,
                        ),
                        'p' => {
                            let (diff, warning) = service.preview(row)?;
                            let preview = format!(
                                "Promote learning to .revu.yaml?\n{}\n{diff}",
                                warning.unwrap_or_default()
                            );
                            if !modal::confirm(terminal, &preview)? {
                                service.cancel_preview();
                                continue;
                            }
                            service.promote(row)
                        }
                        _ => unreachable!(),
                    };
                    if let Some(Refresh::Learnings(repo)) = receipt.refresh() {
                        viewer
                            .dashboard
                            .learning_counts
                            .insert(repo.clone(), service.list().learnings.len());
                    }
                    modal::message(
                        terminal,
                        &receipt_text(receipt, |()| "Learning saved".into()),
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
        let track = self.triage.for_run(&target.run_id);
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
                let mut guard = track.lock().await;
                let saved = guard.load_recovered(&mut service, &target).await?;
                let revision = guard
                    .cached_revision(&target)
                    .ok_or("triage revision unavailable")?;
                Ok((saved.finding, revision))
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
                expected_revision: loaded.1,
                author: "local".into(),
                finding: loaded.0,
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
            let mut guard = track.lock().await;
            Ok(if let Some(request) = &request {
                guard.apply(&mut service, request).await
            } else {
                guard.undo(&mut service, &session).await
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
        modal::message(terminal, &receipt_text(receipt, |_| message))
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

fn scope_name(scope: LearningScope) -> &'static str {
    match scope {
        LearningScope::File => "file",
        LearningScope::Path => "path",
        LearningScope::Rule => "rule",
        LearningScope::Repo => "repo",
    }
}
