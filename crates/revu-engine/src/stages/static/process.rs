//! Bounded configured processes and temporary artifact ingestion.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::File,
    io::Read,
    path::{Component, Path, PathBuf},
    sync::LazyLock,
    time::Duration,
};

use regex::Regex;
use revu_core::types::{ReviewInput, StaticResult, StaticStatus};
use tokio_util::sync::CancellationToken;

use crate::{
    tools::process::{ProcessError, ProcessOptions, run_command},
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
const ARTIFACT_ENTRY_LIMIT: usize = 5_000;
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
    let archive = temp.path().join("artifact.zip");
    match vcs
        .download_artifact(repo, &input.head_sha, name, &archive)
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
    Ok(parse_artifact_zip(tool, input, &archive))
}

fn parse_artifact_zip(
    tool: &StaticToolConfig,
    input: &ReviewInput,
    archive: &Path,
) -> StaticResult {
    let failed = |detail| result(&tool.name, StaticStatus::Failed, Some(detail), vec![]);
    let Ok(handle) = File::open(archive) else {
        return failed("artifact ZIP unreadable");
    };
    let Ok(mut archive) = zip::ZipArchive::new(handle) else {
        return failed("artifact ZIP corrupt or unsupported");
    };
    if archive.len() > ARTIFACT_ENTRY_LIMIT {
        return failed("artifact ZIP exceeds 5000 entries");
    }
    // zip counts distinct names, so a duplicate-name archive cannot prove
    // that its raw central directory entry count fits the limit.
    if archive.has_duplicate_names() {
        return failed("artifact ZIP refused: duplicate entry names");
    }
    // Enumerate before reading any payload, preserving the former on-disk
    // UTF-16 path ordering and taking only the first 50 regular files.
    let mut files = BTreeMap::new();
    for index in 0..archive.len() {
        let Ok(entry) = archive.by_index_data(index) else {
            return failed("artifact ZIP corrupt or unsupported");
        };
        if let Some(path) = regular_path(&entry) {
            let key = path.to_string_lossy().encode_utf16().collect::<Vec<_>>();
            if files.insert(key, (index, entry.size())).is_some() {
                return failed("artifact ZIP refused: duplicate entry names");
            }
        }
    }
    if files.is_empty() {
        return failed("artifact contained no regular files");
    }
    let mut findings = Vec::new();
    let mut errors = Vec::new();
    let mut total = 0_u64;
    for (index, size) in files.into_values().take(ARTIFACT_COUNT_LIMIT) {
        let cap = ARTIFACT_FILE_LIMIT.min(ARTIFACT_TOTAL_LIMIT.saturating_sub(total));
        // Preserve the old selection and accounting for oversized files, but
        // never trust the advertised size as the bound on decompression.
        if size > cap || total > ARTIFACT_TOTAL_LIMIT {
            total = total.saturating_add(size);
            errors.push("artifact byte cap exceeded".into());
            continue;
        }
        let Ok(entry) = archive.by_index(index) else {
            return failed("artifact ZIP corrupt or unsupported");
        };
        let mut data = Vec::new();
        if entry.take(cap + 1).read_to_end(&mut data).is_err() {
            return failed("artifact ZIP corrupt or unsupported");
        }
        total = total.saturating_add(data.len() as u64);
        if data.len() as u64 > cap {
            errors.push("artifact byte cap exceeded".into());
            continue;
        }
        if data.len() as u64 != size {
            return failed("artifact ZIP corrupt or unsupported");
        }
        let text = String::from_utf8_lossy(&data);
        match parse_static_output(&tool.name, tool.format.as_deref(), &text, &input.cwd) {
            Ok(parsed) => findings.extend(parsed),
            Err(error) => errors.push(bound(&error.to_string())),
        }
    }
    let status = if findings.is_empty() && !errors.is_empty() {
        StaticStatus::Failed
    } else {
        StaticStatus::Ok
    };
    let detail = (!errors.is_empty()).then(|| errors.join("; "));
    result(&tool.name, status, detail.as_deref(), findings)
}

fn regular_path(entry: &zip::read::ZipFileEntry<'_>) -> Option<PathBuf> {
    let name = entry.name().ok()?;
    if !entry.is_file()
        || entry
            .unix_mode()
            .is_some_and(|mode| !matches!(mode & 0o170000, 0 | 0o100000))
        || name.starts_with('/')
        || name.split('/').any(|part| part == "..")
        || name.contains('\\')
        || name.as_bytes().get(1) == Some(&b':') && name.as_bytes()[0].is_ascii_alphabetic()
    {
        return None;
    }
    let path = entry.enclosed_name()?;
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Normal(name) => normalized.push(name),
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!normalized.as_os_str().is_empty()).then_some(normalized)
}
