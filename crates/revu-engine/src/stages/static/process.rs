//! Bounded configured processes and temporary artifact ingestion.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use revu_core::types::{ReviewInput, StaticResult, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    tools::{
        path::open_absolute_nofollow,
        process::{ProcessError, ProcessOptions, run_command},
    },
    vcs::{ArtifactStatus, ProviderError},
};

use super::{
    StaticRunnerKind, StaticToolConfig, bound,
    parsers::{parse_static_output, relative_to_cwd},
    result,
};

const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_LIMIT: usize = 10_000_000;
const ARTIFACT_FILE_LIMIT: u64 = 1_000_000;
const ARTIFACT_TOTAL_LIMIT: u64 = 5_000_000;
const ARTIFACT_COUNT_LIMIT: usize = 50;
const DOCKER_ROOT: &str = "/app";
const ENV_KEYS: [&str; 5] = ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];

pub struct ProcessSettings {
    pub timeout: Duration,
    pub max_output_bytes: usize,
    /// The static child receives only the reference allowlist, never the host environment.
    pub env: BTreeMap<&'static str, OsString>,
}

impl Default for ProcessSettings {
    fn default() -> Self {
        Self {
            timeout: PROCESS_TIMEOUT,
            max_output_bytes: OUTPUT_LIMIT,
            env: ENV_KEYS
                .iter()
                .filter_map(|&key| std::env::var_os(key).map(|value| (key, value)))
                .collect(),
        }
    }
}

static COMMAND_PARTS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?:[^\s"']+|"[^"]*"|'[^']*')+"#).expect("command parser regex"));

pub fn command_for(tool: &StaticToolConfig, input: &ReviewInput) -> Option<Vec<String>> {
    let cmd = tool.cmd.as_deref().filter(|s| !s.is_empty())?;
    let cwd = Path::new(&input.cwd);
    let root = cwd.canonicalize().ok()?;
    let mut files: Vec<_> = input
        .changed_files
        .iter()
        .filter_map(|file| relative_to_cwd(file, &input.cwd).filter(|file| !file.contains('\0')))
        .filter(|file| {
            let full = cwd.join(file);
            full.symlink_metadata().is_ok_and(|stat| stat.is_file())
                && full.canonicalize().is_ok_and(|p| p.starts_with(&root))
        })
        .collect();
    if files.is_empty() {
        return None;
    }
    files.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let mut argv = match tool.runner {
        StaticRunnerKind::Host => vec![],
        StaticRunnerKind::Mise => ["mise", "exec", "--"].map(str::to_owned).to_vec(),
        StaticRunnerKind::Docker => {
            let image = tool.image.as_deref().filter(|s| !s.is_empty())?;
            let ids = format!(
                "{}:{}",
                rustix::process::getuid().as_raw(),
                rustix::process::getgid().as_raw()
            );
            let mount = format!("{}:{DOCKER_ROOT}:ro", input.cwd);
            [
                "docker",
                "run",
                "--rm",
                "--network",
                "none",
                "-u",
                &ids,
                "-v",
                &mount,
                "-w",
                DOCKER_ROOT,
                image,
            ]
            .map(str::to_owned)
            .to_vec()
        }
        StaticRunnerKind::Ci => return None,
    };
    let before = argv.len();
    for m in COMMAND_PARTS.find_iter(cmd) {
        let raw = m.as_str();
        let arg = if matches!(raw.as_bytes().first(), Some(b'\'' | b'"'))
            && raw.as_bytes().first() == raw.as_bytes().last()
        {
            &raw[1..raw.len() - 1]
        } else {
            raw
        };
        if arg == "{files}" {
            argv.push("--".into());
            argv.extend(files.iter().cloned());
        } else {
            argv.push(arg.into());
        }
    }
    (argv.len() > before && !argv[before].is_empty()).then_some(argv)
}

pub async fn run_configured_process(
    tool: &StaticToolConfig,
    input: &ReviewInput,
    settings: &ProcessSettings,
    cancel: &CancellationToken,
) -> StaticResult {
    let Some(argv) = command_for(tool, input) else {
        return result(
            &tool.name,
            StaticStatus::Skipped,
            Some("missing command or image"),
            vec![],
        );
    };
    let cwd = Path::new(&input.cwd);
    let program = Path::new(&argv[0]);
    let program = if argv[0].contains('/') {
        std::path::absolute(cwd.join(program)).unwrap_or_else(|_| cwd.join(program))
    } else {
        program.to_owned()
    };
    let mut command = tokio::process::Command::new(program);
    command
        .args(&argv[1..])
        .current_dir(cwd)
        .env_clear()
        .envs(ENV_KEYS.iter().filter_map(|&key| {
            settings
                .env
                .get(key)
                .filter(|v| !v.is_empty())
                .map(|v| (key, v))
        }));
    let output = run_command(
        command,
        ProcessOptions {
            cwd,
            git: false,
            timeout: settings.timeout.min(PROCESS_TIMEOUT),
            max_output_bytes: settings.max_output_bytes.min(OUTPUT_LIMIT),
            cancel,
        },
    )
    .await;
    let output = match output {
        Ok(output) if output.killed_for_output || output.truncated => {
            return result(
                &tool.name,
                StaticStatus::Failed,
                Some("output limit exceeded"),
                vec![],
            );
        }
        Ok(output) => output,
        Err(error) => {
            return result(
                &tool.name,
                StaticStatus::Failed,
                Some(match error {
                    ProcessError::Timeout => "timed out",
                    ProcessError::Aborted => "aborted",
                    ProcessError::Io => "static command failed to start or read output",
                }),
                vec![],
            );
        }
    };
    let diagnostic_root = if tool.runner == StaticRunnerKind::Docker {
        DOCKER_ROOT
    } else {
        &input.cwd
    };
    match parse_static_output(
        &tool.name,
        tool.format.as_deref(),
        &output.stdout,
        diagnostic_root,
    ) {
        Ok(findings) => {
            let code = output.exit_code;
            let exit = format!("exited {code}");
            if code != 0 && findings.is_empty() {
                let detail = [&output.stderr, &output.stdout, &exit]
                    .into_iter()
                    .find(|s| !s.is_empty())
                    .expect("exit diagnostic");
                return result(&tool.name, StaticStatus::Failed, Some(detail), findings);
            }
            result(
                &tool.name,
                StaticStatus::Ok,
                (code != 0).then_some(&exit),
                findings,
            )
        }
        Err(error) => result(
            &tool.name,
            StaticStatus::Failed,
            Some(&error.to_string()),
            vec![],
        ),
    }
}

pub async fn parse_downloaded_artifact(
    tool: &StaticToolConfig,
    input: &ReviewInput,
    vcs: &dyn super::ActionsProvider,
    repo: &str,
    name: &str,
    temp_root: Option<&Path>,
) -> Result<StaticResult, ProviderError> {
    let mut builder = tempfile::Builder::new();
    builder.prefix("revu-static-");
    let temp = match temp_root {
        Some(root) => builder.tempdir_in(root)?,
        None => builder.tempdir()?,
    };
    match vcs
        .download_artifact(repo, &input.head_sha, name, temp.path())
        .await?
    {
        ArtifactStatus::Missing => {
            return Ok(result(
                &tool.name,
                StaticStatus::Skipped,
                Some("artifact missing"),
                vec![],
            ));
        }
        ArtifactStatus::Pending => {
            return Ok(result(
                &tool.name,
                StaticStatus::Pending,
                Some("workflow run pending"),
                vec![],
            ));
        }
        ArtifactStatus::Ok => {}
    }
    let files = regular_files(&temp.path().canonicalize()?)?;
    if files.is_empty() {
        return Ok(result(
            &tool.name,
            StaticStatus::Failed,
            Some("artifact contained no regular files"),
            vec![],
        ));
    }
    let mut findings = Vec::new();
    let mut errors = Vec::new();
    let mut total = 0_u64;
    for file in files {
        let read = (|| -> std::io::Result<Option<String>> {
            let handle = open_absolute_nofollow(&file)?;
            let stat = handle.metadata()?;
            if !stat.is_file() {
                return Err(std::io::Error::other("artifact is not a regular file"));
            }
            total = total.saturating_add(stat.len());
            if stat.len() > ARTIFACT_FILE_LIMIT || total > ARTIFACT_TOTAL_LIMIT {
                return Ok(None);
            }
            let available = ARTIFACT_TOTAL_LIMIT - (total - stat.len());
            let cap = ARTIFACT_FILE_LIMIT.min(available);
            let mut data = Vec::new();
            handle.take(cap + 1).read_to_end(&mut data)?;
            if data.len() as u64 > cap {
                return Ok(None);
            }
            total = total - stat.len() + data.len() as u64;
            Ok(Some(String::from_utf8_lossy(&data).into_owned()))
        })();
        match read {
            Ok(Some(text)) => {
                match parse_static_output(&tool.name, tool.format.as_deref(), &text, &input.cwd) {
                    Ok(parsed) => findings.extend(parsed),
                    Err(error) => errors.push(bound(&error.to_string())),
                }
            }
            Ok(None) => errors.push("artifact byte cap exceeded".into()),
            Err(_) => errors.push("artifact file unreadable".into()),
        }
    }
    let status = if findings.is_empty() && !errors.is_empty() {
        StaticStatus::Failed
    } else {
        StaticStatus::Ok
    };
    let detail = (!errors.is_empty()).then(|| errors.join("; "));
    Ok(result(&tool.name, status, detail.as_deref(), findings))
}

fn regular_files(root: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut directories = vec![root.to_owned()];
    let mut files = Vec::new();
    while let Some(dir) = directories.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let ty = entry.file_type()?;
            if ty.is_dir() {
                directories.push(entry.path());
            } else if ty.is_file() {
                files.push(entry.path());
            }
        }
    }
    files.sort_by_cached_key(|path| path.to_string_lossy().encode_utf16().collect::<Vec<_>>());
    files.truncate(ARTIFACT_COUNT_LIMIT);
    Ok(files)
}
