//! Scan dispatch: stateless by default, with an explicit leased persistence path.

mod persistence;

use std::{env, io::Write, path::Path, time::Duration};

use clap::ArgMatches;
use revu_core::{
    model_overrides::parse_model_overrides, output::wire::OutputFormat, path::canonical_path,
    types::ModelStats,
};
use revu_engine::{
    cli::{
        local_repo::{optional_review_root, safe_repo_key},
        local_review::{self as review, Mode, Options, new_run_id},
        local_runtime::{CallbackError, CallbackInput, with_prepare_context},
    },
    input::{
        git::{Git, GitOptions, local::PrepareError},
        scan::prepare_scan_input,
    },
    scan::lease::{LeaseError, LeaseHandoff, ScanLease},
    state::{StateDb, state_path},
};
use tokio_util::sync::CancellationToken;

use super::{
    Outcome,
    doctor::{Configured, configured},
    flag, local, utc_now, value,
};

pub(super) fn dispatch(args: &ArgMatches) -> Outcome {
    let loaded = match configured(args) {
        Ok(config) => config,
        Err(error) => return Outcome::error(error),
    };
    local::drive(args, async |cancel, stdout, diagnostic| {
        run(Some(args), &loaded, None, cancel, stdout, diagnostic, None).await
    })
}

pub(super) async fn run_scheduled(
    settings: &Configured,
    checkout: &Path,
    overrides: &ModelStats,
    cancel: &CancellationToken,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
) -> Result<u8, CallbackError> {
    run(
        None,
        settings,
        Some((checkout, overrides)),
        cancel,
        stdout,
        diagnostic,
        None,
    )
    .await
}

async fn run(
    args: Option<&ArgMatches>,
    settings: &Configured,
    scheduled: Option<(&Path, &ModelStats)>,
    cancel: &CancellationToken,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
    handoff: Option<LeaseHandoff<'_>>,
) -> Result<u8, CallbackError> {
    let env = env::vars_os().collect();
    let git = Git::new(&env);
    let value = |name| args.and_then(|args| value(args, name));
    let flag = |name| args.is_some_and(|args| flag(args, name));
    let path = if let Some((checkout, _)) = scheduled {
        checkout.to_owned()
    } else {
        value("repo").map_or_else(
            || settings.cwd.clone(),
            |path| canonical_path(path, settings.home.as_deref(), &settings.cwd),
        )
    };
    let cancelled = || cancel.is_cancelled();
    let git_options = GitOptions {
        timeout: Some(Duration::from_secs(10)),
        stdout_limit: Some(8192),
        cancelled: Some(&cancelled),
        ..GitOptions::default()
    };
    let root = optional_review_root(&git, &path, git_options)
        .map_err(|error| review_error(error, cancel))?
        .unwrap_or(path);
    let format = args.map_or(OutputFormat::Text, local::output_format);
    let overrides = value("model")
        .filter(|s| !s.is_empty())
        .map(parse_model_overrides)
        .transpose()
        .map_err(|error| review_error(error, cancel))?
        .unwrap_or_default();
    let tmp = env::temp_dir();
    let options = Options {
        mode: Mode::Scan,
        repo: &root,
        git: &git,
        tmp: &tmp,
        env: &env,
        config: &settings.config,
        config_home: &settings.config_dir,
        profile: Some(value("profile").unwrap_or("scan")),
        prompt: value("prompt"),
        model_overrides: scheduled.map_or(&overrides, |(_, overrides)| overrides),
        format,
        fail_on: None,
        force: flag("force"),
        fresh: flag("fresh"),
        no_cache: true,
        fix_prompt: false,
        quiet: flag("quiet"),
    };
    let run_id = new_run_id();
    let prepare = || {
        with_prepare_context(
            &git,
            &tmp,
            GitOptions::default(),
            cancel,
            diagnostic,
            |context| prepare_scan_input(context, &root),
        )
    };
    if scheduled.is_none() && !flag("persist") {
        return Ok(review::run_scan_input(
            &options,
            CallbackInput {
                run_id: &run_id,
                state: None,
                cancel,
            },
            prepare(),
            stdout,
            diagnostic,
            async |_| Ok(()),
        )
        .await?
        .exit_code);
    }

    let db_path = state_path(
        settings.home.as_deref().unwrap_or(Path::new("/")),
        env::var_os("REVU_STATE_PATH").as_deref(),
    )
    .map_err(|error| review_error(error, cancel))?;
    let storage = StateDb::open(&db_path).map_err(|error| review_error(error, cancel))?;
    let repo =
        safe_repo_key(&git, &root, git_options).map_err(|error| review_error(error, cancel))?;
    let head = match git.resolve_commit(&root, "HEAD", git_options) {
        Ok(head) => head,
        Err(error) => {
            return Ok(review::run_scan_input(
                &options,
                CallbackInput {
                    run_id: &run_id,
                    state: None,
                    cancel,
                },
                Err(error.into()),
                stdout,
                diagnostic,
                async |_| Ok(()),
            )
            .await?
            .exit_code);
        }
    };
    let lease = match ScanLease::begin(&storage, &repo, &head, &utc_now(), handoff, diagnostic) {
        Ok(lease) => lease,
        Err(LeaseError::Contended) => {
            diagnostic("scan already in progress");
            return Ok(2);
        }
        Err(error) => return Err(review_error(error, cancel)),
    };
    let mut run_state = StateDb::open(&db_path).map_err(|error| review_error(error, cancel))?;
    let scan = prepare().and_then(|scan| {
        if scan.prepared.input.head_sha == head {
            return Ok(scan);
        }
        if let Err(error) = scan.prepared.cleanup(&git) {
            diagnostic(&format!("Worktree cleanup failed: {error}"));
        }
        Err(PrepareError::Message(
            "scan HEAD changed before input preparation".into(),
        ))
    });
    let persistence = persistence::Handler {
        options: &options,
        lease: &lease,
        state: &storage,
        repo: &repo,
        head: &head,
        run_id: &run_id,
        cancel,
        diagnostic,
    };
    let report = review::run_scan_input(
        &options,
        CallbackInput {
            run_id: &run_id,
            state: Some(&mut run_state),
            cancel,
        },
        scan,
        stdout,
        diagnostic,
        async |result| persistence.after_report(result).await,
    )
    .await?;
    Ok(report.exit_code)
}

fn review_error(error: impl std::fmt::Display, cancel: &CancellationToken) -> CallbackError {
    if cancel.is_cancelled() {
        CallbackError::Cancelled
    } else {
        CallbackError::Review(error.to_string())
    }
}
