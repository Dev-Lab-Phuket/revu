//! Pinned, renderer-independent local review orchestration.

mod evidence;
mod execute;
mod outcome;
pub(super) use outcome::{review_task_events, verifier_locations};
mod wire;

use std::{
    io::Write,
    path::{Path, PathBuf},
};

use revu_core::{
    child_env::ChildEnv,
    config::Config,
    output::wire::OutputFormat,
    types::{Finding, ModelStats, Severity},
};

use crate::{
    cli::{
        local_repo::{optional_review_root, safe_repo_key},
        local_runtime::{
            CallbackError, CallbackInput, run_review_callback_with_retention, with_prepare_context,
        },
    },
    context::linked::LinkedSkipReason,
    input::{
        chunk::ReviewChunk,
        git::{
            Git, GitOptions,
            local::{
                PrepareContext, PrepareError, PreparedInput, comparison_changes,
                prepare_all_changes_input, prepare_branch_input, prepare_commit_input,
                prepare_staged_input,
            },
        },
        rerun::materialize_recorded_input,
        scan::ScanInput,
    },
    pipeline::linked,
    state::db::transactions::{FinishRun, RunStatus},
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode<'a> {
    Branch(Option<&'a str>),
    Staged,
    Commit(&'a str),
    Changes,
    Scan,
}

impl Mode<'_> {
    pub fn stored_mode(self) -> &'static str {
        match self {
            Self::Changes => "branch",
            _ => self.as_str(),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Branch(_) => "branch",
            Self::Staged => "staged",
            Self::Commit(_) => "commit",
            Self::Changes => "changes",
            Self::Scan => "scan",
        }
    }

    pub fn prepare(
        self,
        context: PrepareContext<'_>,
        repo: &Path,
    ) -> Result<PreparedInput, PrepareError> {
        match self {
            Self::Branch(base) => prepare_branch_input(context, repo, base),
            Self::Staged => prepare_staged_input(context, repo),
            Self::Commit(revision) => prepare_commit_input(context, repo, revision),
            Self::Changes => prepare_all_changes_input(context, repo),
            Self::Scan => Err(PrepareError::Message("scan requires prepared input".into())),
        }
    }
}

pub fn new_run_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

pub struct Options<'a> {
    pub mode: Mode<'a>,
    pub repo: &'a Path,
    pub git: &'a Git,
    pub tmp: &'a Path,
    pub env: &'a ChildEnv,
    pub config: &'a Config,
    pub config_home: &'a Path,
    pub profile: Option<&'a str>,
    pub prompt: Option<&'a str>,
    pub model_overrides: &'a ModelStats,
    pub format: OutputFormat,
    pub fail_on: Option<Severity>,
    pub force: bool,
    pub fresh: bool,
    pub no_cache: bool,
    pub fix_prompt: bool,
    pub quiet: bool,
}

#[derive(Debug)]
pub struct ResultReport {
    pub exit_code: u8,
    pub report_path: Option<PathBuf>,
    pub findings: Vec<Finding>,
    pub status: RunStatus,
    pub scan_scope: Option<crate::scan::ScanScope>,
}

/// Review the pinned scan input without ordinary verifier memo, recorded input or
/// chunk caching. Route preparation failures through the ordinary terminal path.
pub async fn run_scan_input(
    options: &Options<'_>,
    callback: CallbackInput<'_>,
    input: Result<ScanInput, PrepareError>,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
    after_report: impl AsyncFnOnce(&ResultReport) -> Result<(), CallbackError>,
) -> Result<ResultReport, CallbackError> {
    run(
        options,
        callback,
        Some(input),
        None,
        stdout,
        diagnostic,
        after_report,
    )
    .await
}

pub async fn run_local(
    options: &Options<'_>,
    callback: CallbackInput<'_>,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
) -> Result<ResultReport, CallbackError> {
    run(
        options,
        callback,
        None,
        None,
        stdout,
        diagnostic,
        async |_| Ok(()),
    )
    .await
}

/// Review one reconstructed chunk through ordinary guards, never through PR publication.
pub async fn run_exact_chunk(
    options: &Options<'_>,
    callback: CallbackInput<'_>,
    chunk: ReviewChunk,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
) -> Result<ResultReport, CallbackError> {
    if options.profile != Some("deep")
        || options.force
        || options.mode != Mode::Changes
        || chunk.input.mode == revu_core::types::ReviewMode::Pr
    {
        return Err(review_error(
            "exact rerun requires deep profile without guard bypass",
        ));
    }
    if callback.cancel.is_cancelled() {
        return Err(CallbackError::Cancelled);
    }
    run(
        options,
        callback,
        None,
        Some(chunk),
        stdout,
        diagnostic,
        async |_| Ok(()),
    )
    .await
}

async fn run(
    options: &Options<'_>,
    callback: CallbackInput<'_>,
    scan: Option<Result<ScanInput, PrepareError>>,
    mut exact: Option<ReviewChunk>,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
    after_report: impl AsyncFnOnce(&ResultReport) -> Result<(), CallbackError>,
) -> Result<ResultReport, CallbackError> {
    let cancelled = || callback.cancel.is_cancelled();
    let git_options = GitOptions {
        cancelled: Some(&cancelled),
        ..GitOptions::default()
    };
    let root = if scan.is_some() {
        options.repo.to_owned()
    } else {
        optional_review_root(options.git, options.repo, git_options)
            .map_err(|error| {
                if cancelled() {
                    CallbackError::Cancelled
                } else {
                    review_error(error)
                }
            })?
            .unwrap_or_else(|| options.repo.to_owned())
    };
    let repo = safe_repo_key(options.git, &root, git_options);
    let human = |text: &str| {
        if options.format == OutputFormat::Text {
            diagnostic(text);
        }
    };
    let (mut pinned, scan_data, scan_error) = match scan {
        Some(Ok(scan)) => (
            Some(scan.prepared),
            Some((scan.files, scan.exclusions)),
            None,
        ),
        Some(Err(error)) => (None, None, Some(error)),
        None => (None, None, None),
    };
    let stdout = wire::SharedWriter(std::cell::RefCell::new(stdout));
    let result = if let Ok(repo) = repo {
        run_review_callback_with_retention(
            callback,
            &repo,
            options.mode.stored_mode(),
            options.config["retention"]["enabled"] != false,
            &human,
            diagnostic,
            async |run| {
                let mut events = wire::Events::new(run, options.format, &stdout, diagnostic);
                let graph = std::sync::Arc::new(
                    crate::context::gitnexus::diagnostics::GraphMeasurements::default(),
                );
                let result = async {
                    if let Some(error) = scan_error {
                        return if run.cancel.is_cancelled() {
                            Err(CallbackError::Cancelled)
                        } else {
                            Err(prepare_error(options.mode, error))
                        };
                    }
                    if let Some(chunk) = exact.as_mut() {
                        if chunk.input.repo != run.repo {
                            return Err(review_error(
                                "recorded chunk belongs to another repository",
                            ));
                        }
                        let cancelled = || run.cancel.is_cancelled();
                        let git_options = GitOptions {
                            cancelled: Some(&cancelled),
                            ..Default::default()
                        };
                        let materialized = materialize_recorded_input(
                            options.git,
                            &root,
                            options.tmp,
                            &chunk.input,
                            git_options,
                            diagnostic,
                        )
                        .map_err(review_error)?;
                        let mut prepared = PreparedInput {
                            snapshot:
                                crate::input::git::snapshot::RecordedSnapshotCapture::unsupported(),
                            input: materialized.input,
                            checkout: materialized.worktree,
                            prepared_changes: Vec::new(),
                            head_blobs: None,
                            reviewed_tree: String::new(),
                        };
                        let tree = if prepared.input.mode == revu_core::types::ReviewMode::Staged {
                            options
                                .git
                                .text(prepared.cwd(), &["write-tree"], git_options)
                        } else {
                            options.git.text(
                                prepared.cwd(),
                                &["rev-parse", "HEAD^{tree}"],
                                git_options,
                            )
                        };
                        if let Ok(Some(tree)) = &tree {
                            prepared.reviewed_tree = tree.trim().to_owned();
                        }
                        chunk.input = prepared.input.clone();
                        pinned = Some(prepared);
                        if tree.map_err(review_error)?.is_none() {
                            return Err(review_error("recorded tree unavailable"));
                        }
                        let prepared = pinned.as_mut().expect("prepared checkout");
                        let input = &prepared.input;
                        let range = [input.base_sha.as_str(), input.head_sha.as_str()];
                        let range = if input.mode == revu_core::types::ReviewMode::Staged {
                            &["--cached"][..]
                        } else {
                            &range[..]
                        };
                        prepared.prepared_changes = comparison_changes(
                            PrepareContext {
                                git: options.git,
                                tmp: options.tmp,
                                options: git_options,
                                diagnostic,
                            },
                            prepared.cwd(),
                            range,
                        )
                        .map_err(review_error)?;
                    } else if pinned.is_none() {
                        pinned = Some(
                            with_prepare_context(
                                options.git,
                                options.tmp,
                                GitOptions::default(),
                                run.cancel,
                                diagnostic,
                                |context| options.mode.prepare(context, options.repo),
                            )
                            .map_err(|error| {
                                if run.cancel.is_cancelled() {
                                    CallbackError::Cancelled
                                } else {
                                    if options.format == OutputFormat::Text
                                        && matches!(
                                            error,
                                            PrepareError::NoStagedChanges
                                                | PrepareError::NoTrackedChanges
                                        )
                                    {
                                        let links = linked::resolve_paths(
                                            &options.config["repos"],
                                            &root,
                                            options.git,
                                            run.cancel,
                                        );
                                        human(&links.render_status(
                                            None,
                                            Some(LinkedSkipReason::EmptyDiff),
                                        ));
                                    }
                                    prepare_error(options.mode, error)
                                }
                            })?,
                        );
                    }
                    let prepared = pinned.as_mut().expect("prepared checkout");
                    prepared.input.repo = run.repo.to_owned();
                    if exact.is_none() {
                        prepared.input.author_instructions =
                            options.prompt.filter(|p| !p.is_empty()).map(str::to_owned);
                    }
                    execute::review(
                        options,
                        run,
                        prepared,
                        execute::PreparedScope {
                            root: &root,
                            graph: &graph,
                            exact: exact.as_ref(),
                            scan: scan_data.as_ref().map(|(files, exclusions)| {
                                (files.as_slice(), exclusions.as_slice())
                            }),
                        },
                        &mut events,
                        diagnostic,
                        after_report,
                    )
                    .await
                }
                .await;
                let aborted = result.as_ref().is_err_and(|error| {
                    matches!(error, CallbackError::Cancelled) || run.cancel.is_cancelled()
                });
                if let Err(error) = &result {
                    if !events.run_finalized()
                        && let Err(warn) = run.finish(
                            FinishRun {
                                status: if aborted {
                                    RunStatus::Aborted
                                } else {
                                    RunStatus::Failed
                                },
                                metrics: events.failure_metrics(),
                                ..FinishRun::default()
                            },
                            &[],
                        )
                    {
                        human(&format!("Run finalization failed: {warn}"));
                    }
                    if let Err(warn) = events.failed(
                        options.mode,
                        run.repo,
                        error,
                        aborted.then_some("review cancelled"),
                    ) {
                        human(&format!("Failed to emit terminal event: {warn}"));
                    }
                }
                if let (Some(graph), Some(state)) = (graph.read(), run.state())
                    && state.record_gitnexus_diagnostics(run.id, &graph).is_err()
                {
                    human("Warning: GitNexus diagnostics not stored.");
                }
                if aborted {
                    Err(CallbackError::Cancelled)
                } else {
                    result
                }
            },
        )
        .await
    } else if cancelled() {
        Err(CallbackError::Cancelled)
    } else {
        Err(review_error(repo.unwrap_err()))
    };
    if let Some(prepared) = pinned {
        let cwd = prepared.cwd().to_owned();
        if let Err(error) = prepared.cleanup(options.git) {
            let message = match error {
                crate::input::worktree::WorktreeError::Git(_) => {
                    format!("worktree cleanup left registration: {}", cwd.display())
                }
                _ => error.to_string(),
            };
            human(&format!("Cleanup failed: {}", wire::bounded(&message)));
        }
    }
    result
}

fn review_error(error: impl std::fmt::Display) -> CallbackError {
    CallbackError::Review(error.to_string())
}

fn prepare_error(mode: Mode<'_>, error: PrepareError) -> CallbackError {
    use crate::input::git::GitError;
    match error {
        PrepareError::Git(GitError::Revision { revision, source })
        | PrepareError::Worktree(crate::input::worktree::WorktreeError::Git(
            GitError::Revision { revision, source },
        )) => match *source {
            GitError::Exit { code, stderr, .. } => {
                let command = if revision == "HEAD" && !matches!(mode, Mode::Commit(_)) {
                    "rev-parse --verify HEAD".into()
                } else if matches!(mode, Mode::Branch(Some(base)) if base == revision) {
                    format!("rev-parse --verify --end-of-options {revision}")
                } else {
                    format!("rev-parse --verify --end-of-options {revision}^{{commit}}")
                };
                review_error(format!("git {command} failed (exit {code}): {}", stderr))
            }
            other => review_error(other),
        },
        _ => review_error(error),
    }
}
