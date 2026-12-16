//! Binary adapter for branch, staged, commit and changes.

use std::{cell::RefCell, env, io::Write, path::Path};

use clap::ArgMatches;
use revu_core::{
    model_overrides::parse_model_overrides, output::wire::OutputFormat, path::canonical_path,
};
use revu_engine::{
    cli::{
        local_review::{self as review, Mode, Options},
        local_runtime::{CallbackError, CallbackInput},
    },
    input::git::Git,
    state::{StateDb, state_path},
};
use tokio_util::sync::CancellationToken;

use super::{
    Outcome,
    doctor::{Configured, configured},
    flag, value,
};

pub(super) fn dispatch(args: &ArgMatches, mode: Mode<'_>) -> Outcome {
    let settings = match configured(args) {
        Ok(settings) => settings,
        Err(error) => return Outcome::error(error),
    };
    drive(args, async |cancel, stdout, diagnostic| {
        run(args, mode, &settings, cancel, stdout, diagnostic).await
    })
}

pub(super) fn drive(
    args: &ArgMatches,
    run: impl AsyncFnOnce(
        &CancellationToken,
        &mut dyn Write,
        &dyn Fn(&str),
    ) -> Result<u8, CallbackError>,
) -> Outcome {
    // Git preparation is synchronous; keep signal handling on a separate worker.
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => return Outcome::error(error),
    };
    let cancel = CancellationToken::new();
    let signal = cancel.clone();
    let signals = runtime.spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal as listen};
            if let Ok(mut term) = listen(SignalKind::terminate()) {
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = term.recv() => {} }
                signal.cancel();
                return;
            }
        }
        if tokio::signal::ctrl_c().await.is_ok() {
            signal.cancel();
        }
    });
    let stderr = RefCell::new(String::new());
    let diagnostic = |message: &str| {
        let mut text = stderr.borrow_mut();
        text.push_str(message);
        text.push('\n');
    };
    let mut stdout = Vec::new();
    let result = if output_format(args) == OutputFormat::StreamJson {
        let mut live = std::io::stdout().lock();
        runtime.block_on(run(&cancel, &mut Flushed(&mut live), &diagnostic))
    } else {
        runtime.block_on(run(&cancel, &mut stdout, &diagnostic))
    };
    signals.abort();
    let code = match result {
        Ok(code) => code,
        Err(CallbackError::Cancelled) => 130,
        Err(error) => {
            diagnostic(&error.to_string());
            1
        }
    };
    Outcome {
        code,
        stderr: stderr.into_inner(),
        stdout: String::from_utf8(stdout).expect("UTF-8 review output"),
    }
}

pub(super) fn output_format(args: &ArgMatches) -> OutputFormat {
    match value(args, "output_format") {
        Some("stream-json") => OutputFormat::StreamJson,
        Some("json") => OutputFormat::Json,
        Some("text") => OutputFormat::Text,
        _ if flag(args, "json") => OutputFormat::Json,
        _ => OutputFormat::Text,
    }
}

struct Flushed<'a>(&'a mut dyn Write);

impl Write for Flushed<'_> {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        let len = self.0.write(bytes)?;
        self.0.flush()?;
        Ok(len)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}

async fn run(
    args: &ArgMatches,
    mode: Mode<'_>,
    settings: &Configured,
    cancel: &CancellationToken,
    stdout: &mut dyn Write,
    diagnostic: &dyn Fn(&str),
) -> Result<u8, CallbackError> {
    let env = env::vars_os().collect();
    let git = Git::new(&env);
    let repo = value(args, "repo").map_or_else(
        || settings.cwd.clone(),
        |path| canonical_path(path, settings.home.as_deref(), &settings.cwd),
    );
    let format = output_format(args);
    let overrides = value(args, "model")
        .filter(|s| !s.is_empty())
        .map(parse_model_overrides)
        .transpose()
        .map_err(|error| CallbackError::Review(error.to_string()))?
        .unwrap_or_default();
    let fail_on = value(args, "fail_on")
        .filter(|s| !s.is_empty())
        .and_then(|s| serde_json::from_value(serde_json::json!(s)).ok());
    let mut state = match state_path(
        settings.home.as_deref().unwrap_or(Path::new("/")),
        env::var_os("REVU_STATE_PATH").as_deref(),
    )
    .and_then(StateDb::open)
    {
        Ok(state) => Some(state),
        Err(error) => {
            if format == OutputFormat::Text {
                diagnostic(&format!(
                    "State DB unavailable; cost guard and verifier memo disabled: {error}"
                ));
            }
            None
        }
    };
    let tmp = env::temp_dir();
    let options = Options {
        mode,
        repo: &repo,
        git: &git,
        tmp: &tmp,
        env: &env,
        config: &settings.config,
        config_home: &settings.config_dir,
        profile: value(args, "profile"),
        prompt: value(args, "prompt"),
        model_overrides: &overrides,
        format,
        fail_on,
        force: flag(args, "force"),
        fresh: flag(args, "fresh"),
        no_cache: flag(args, "no_cache"),
        fix_prompt: flag(args, "fix_prompt"),
        quiet: flag(args, "quiet"),
    };
    let run_id = review::new_run_id();
    let result = review::run_local(
        &options,
        CallbackInput {
            run_id: &run_id,
            state: state.as_mut(),
            cancel,
        },
        stdout,
        diagnostic,
    )
    .await?;
    Ok(result.exit_code)
}
