use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    sync::mpsc,
    time::Duration,
};

use chrono::{SecondsFormat, Utc};
use clap::{ArgMatches, CommandFactory};
use revu_core::{
    config::resolve_repo_runtime_config, input::repo_identity::repo_key, path::canonical_path,
    types::TaskCounts,
};
use revu_engine::{
    cli::local_repo::{legacy_review_directories, local_review_root, safe_repo_key},
    input::git::{Git, GitOptions},
    memory::{learning_context::LearningMode, learnings::LearningStore},
    state::StateDb,
};
use revu_tui::viewer::{Progress, ProgressState, RunRow, Viewer};
use tokio_util::sync::CancellationToken;

use super::{
    Error,
    cli::{self, doctor::Configured},
    follow::Follow,
    reducer::number,
};

#[derive(Default)]
pub(super) struct Projection(HashMap<String, (Follow, ProgressState)>);

impl Projection {
    pub fn poll(
        &mut self,
        db: &StateDb,
        viewer: &mut Viewer,
        mut warn: impl FnMut(String),
    ) -> Result<bool, Error> {
        let now = chrono::DateTime::<Utc>::from(std::time::SystemTime::now());
        let since = (now - chrono::Duration::days(7)).to_rfc3339_opts(SecondsFormat::Millis, true);
        let runs = db.admin_runs(&since, None)?;
        let mut ids = HashSet::new();
        let rows = runs
            .iter()
            .map(|row| &row.summary)
            .filter(|row| row["mode"] != "ask")
            .filter_map(|row| {
                let text = |field| row[field].as_str().unwrap_or_default().to_owned();
                let n = |field| number(&row[field]);
                let id = row["id"].as_str()?;
                let status = text("status");
                let progress = if status == "running" {
                    ids.insert(id.to_owned());
                    let current = if let Some((follow, state)) = self.0.get_mut(id) {
                        follow.active = state.terminal.is_none();
                        follow.tick(db, id, state).map(|_| &*state)
                    } else {
                        Follow::open(db, id)
                            .map(|opened| &self.0.entry(id.into()).or_insert(opened).1)
                    };
                    match current {
                        Ok(state) if state.run.is_some() => Some(Progress {
                            completed: state.review.completed + state.verifier.completed,
                            planned: state.review.planned + state.verifier.planned,
                        }),
                        Ok(_) => None,
                        Err(error) => {
                            warn(error.to_string());
                            None
                        }
                    }
                } else {
                    None
                };
                let counts = (|| {
                    Some(TaskCounts {
                        planned: n("planned")?,
                        completed: n("completed")?,
                        successful: n("successful")?,
                        failed: n("failed")?,
                    })
                })();
                Some(RunRow {
                    id: id.into(),
                    repo: text("repo"),
                    pr: n("pr"),
                    mode: text("mode"),
                    profile: text("profile"),
                    status,
                    findings: n("findings_n").unwrap_or(0),
                    tokens: ["tokens_input", "tokens_cache_read", "tokens_output"]
                        .into_iter()
                        .filter_map(n)
                        .sum(),
                    cost: row["cost_usd"].as_f64(),
                    cost_complete: row["cost_complete"] != false,
                    progress,
                    counts,
                })
            })
            .collect::<Vec<_>>();
        self.0.retain(|id, _| ids.contains(id));
        if viewer.dashboard.rows == rows {
            return Ok(false);
        }
        viewer.replace_runs(rows);
        Ok(true)
    }
}

#[derive(Default)]
pub(super) struct Repositories {
    pub paths: BTreeMap<String, PathBuf>,
    pub owners: BTreeMap<String, PathBuf>,
}

pub(super) fn repositories(settings: &Configured, cancel: &CancellationToken) -> Repositories {
    let mut out = Repositories::default();
    let git = Git::default();
    let cancelled = || cancel.is_cancelled();
    let limits = GitOptions {
        timeout: Some(Duration::from_secs(10)),
        stdout_limit: Some(16_384),
        cancelled: Some(&cancelled),
        ..Default::default()
    };
    let candidates = settings.config["repos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|repo| repo["path"].as_str())
        .map(|path| canonical_path(path, settings.home.as_deref(), &settings.cwd))
        .chain(settings.cwd.canonicalize());
    for directory in candidates {
        if cancel.is_cancelled() {
            break;
        }
        let Ok(root) = local_review_root(&git, &directory, limits) else {
            continue;
        };
        let Ok(key) = safe_repo_key(&git, &root, limits) else {
            continue;
        };
        out.paths.entry(key.clone()).or_insert_with(|| root.clone());
        out.owners
            .entry(key.clone())
            .or_insert_with(|| root.clone());
        out.paths
            .entry(directory.to_string_lossy().into_owned())
            .or_insert_with(|| root.clone());
        if key.starts_with("local/") {
            for directory in
                std::iter::once(directory).chain(legacy_review_directories(&git, &root))
            {
                let legacy = repo_key(&directory, None);
                out.paths
                    .entry(legacy.clone())
                    .or_insert_with(|| root.clone());
                out.owners.entry(legacy).or_insert(directory);
            }
        }
    }
    out
}

pub(super) enum Enrichment {
    Repositories(Repositories),
    Learning(String, usize),
    Doctor(String),
}

/// Workers never hold the terminal and results are dropped with the session.
pub(super) fn enrich(
    settings: Configured,
    config: Option<std::ffi::OsString>,
    dashboard: bool,
    cancel: CancellationToken,
) -> mpsc::Receiver<Enrichment> {
    let (tx, rx) = mpsc::channel();
    if dashboard {
        let tx = tx.clone();
        let cancel = cancel.clone();
        std::thread::spawn(move || {
            if cancel.is_cancelled() {
                return;
            }
            let args = doctor_args(config);
            let summary = args.map_or_else(
                || "doctor unavailable".into(),
                |args| {
                    let result = cli::doctor::run(&args);
                    let issues = result
                        .stdout
                        .lines()
                        .filter(|line| line.starts_with("[warn]") || line.starts_with("[fail]"))
                        .count();
                    if result.stdout.is_empty() {
                        "doctor unavailable".into()
                    } else if issues == 0 {
                        "doctor: ok".into()
                    } else {
                        format!("doctor: {issues} issues")
                    }
                },
            );
            let _ = tx.send(Enrichment::Doctor(summary));
        });
    }
    std::thread::spawn(move || {
        if cancel.is_cancelled() {
            return;
        }
        let repos = repositories(&settings, &cancel);
        if dashboard {
            let config_home = std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| {
                    settings
                        .home
                        .as_deref()
                        .unwrap_or(Path::new("/"))
                        .join(".config")
                });
            for (key, owner) in &repos.owners {
                if cancel.is_cancelled() {
                    return;
                }
                let root = &repos.paths[key];
                let configured = cli::rules::configured_repo(&settings, root);
                // Count configured checkouts and legacy learning-owner aliases, not arbitrary cwd.
                if configured.is_none() {
                    continue;
                }
                let Ok((config, _)) =
                    resolve_repo_runtime_config(&settings.config, configured, root)
                else {
                    continue;
                };
                let mode = if config
                    .as_ref()
                    .is_some_and(|config| config["learnings"] == "repo")
                {
                    LearningMode::Repo
                } else {
                    LearningMode::User
                };
                if let Ok(store) = LearningStore::for_repo(mode, key, owner, &config_home) {
                    let result = store.load();
                    if result.diagnostics.is_empty() || !result.learnings.is_empty() {
                        let _ = tx.send(Enrichment::Learning(key.clone(), result.learnings.len()));
                    }
                }
            }
        }
        let _ = tx.send(Enrichment::Repositories(repos));
    });
    rx
}

fn doctor_args(config: Option<std::ffi::OsString>) -> Option<ArgMatches> {
    let mut args = vec!["revu".into(), "doctor".into()];
    if let Some(config) = config {
        args.extend(["--config".into(), config]);
    }
    let mut command = cli::Cli::command();
    cli::presentation::configure(&mut command);
    let matches = command.try_get_matches_from(args).ok()?;
    matches.subcommand_matches("doctor").cloned()
}
