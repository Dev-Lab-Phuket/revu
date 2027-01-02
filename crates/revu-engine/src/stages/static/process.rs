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
use revu_core::{
    child_env::{allowlisted_env, checkout_root, resolve_trusted_program},
    types::{ReviewInput, ReviewMode, StaticResult, StaticStatus},
};
use tokio_util::sync::CancellationToken;

use crate::{
    diff::parse::safe_source_path,
    sandbox::{self, SandboxOutcome},
    tools::process::{ProcessError, ProcessOptions, run_command},
    vcs::{ArtifactStatus, ProviderError},
};

use super::{
    StaticRunnerKind, StaticToolConfig, bound,
    parsers::{parse_docker_output, parse_static_output, relative_to_cwd},
    result,
};

const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
const DOCKER_TIMEOUT: Duration = Duration::from_secs(120);
const OUTPUT_LIMIT: usize = 10_000_000;
const ARTIFACT_FILE_LIMIT: u64 = 1_000_000;
const ARTIFACT_TOTAL_LIMIT: u64 = 5_000_000;
const ARTIFACT_COUNT_LIMIT: usize = 50;
const ARTIFACT_ENTRY_LIMIT: usize = 5_000;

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
            env: allowlisted_env(|key| std::env::var_os(key), &[]),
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
            tool.image.as_deref().filter(|s| !s.is_empty())?;
            vec![]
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
    if input.mode == ReviewMode::Pr
        && matches!(tool.runner, StaticRunnerKind::Host | StaticRunnerKind::Mise)
    {
        return result(
            &tool.name,
            StaticStatus::Skipped,
            Some(
                "local execution disabled for untrusted PR checkouts; use the docker runner with an image or CI evidence",
            ),
            vec![],
        );
    }
    let Some(argv) = command_for(tool, input) else {
        return result(
            &tool.name,
            StaticStatus::Skipped,
            Some("missing command or image"),
            vec![],
        );
    };
    if tool.runner == StaticRunnerKind::Docker {
        return run_docker(tool, input, &argv, settings, cancel).await;
    }
    let cwd = Path::new(&input.cwd);
    let program = Path::new(&argv[0]);
    let mut env = allowlisted_env(
        |key| settings.env.get(key).filter(|v| !v.is_empty()).cloned(),
        &[],
    );
    let program = if argv[0].contains('/') {
        std::path::absolute(cwd.join(program)).unwrap_or_else(|_| cwd.join(program))
    } else {
        let excluded = [&*checkout_root(cwd), Path::new(&input.repo)];
        let Some((program, path)) = env
            .get("PATH")
            .and_then(|path| resolve_trusted_program(program.as_os_str(), path, &excluded))
        else {
            let detail = if cancel.is_cancelled() {
                "aborted"
            } else {
                "static command failed to start or read output"
            };
            return result(&tool.name, StaticStatus::Failed, Some(detail), vec![]);
        };
        env.insert("PATH", path);
        program
    };
    let mut command = tokio::process::Command::new(program);
    command
        .args(&argv[1..])
        .current_dir(cwd)
        .env_clear()
        .envs(env);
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
                    ProcessError::Spawn | ProcessError::Io => {
                        "static command failed to start or read output"
                    }
                }),
                vec![],
            );
        }
    };
    let diagnostic_root = &input.cwd;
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

async fn run_docker(
    tool: &StaticToolConfig,
    input: &ReviewInput,
    argv: &[String],
    settings: &ProcessSettings,
    cancel: &CancellationToken,
) -> StaticResult {
    let failed = |detail: &str| result(&tool.name, StaticStatus::Failed, Some(detail), vec![]);
    let Some(image) = tool.image.as_deref() else {
        return failed("Docker image required");
    };
    let output = sandbox::run(
        image,
        argv,
        Path::new(&input.cwd),
        DOCKER_TIMEOUT,
        settings.max_output_bytes.min(OUTPUT_LIMIT),
        cancel,
    )
    .await;
    if !output.removal_confirmed {
        return failed("Docker sandbox removal could not be confirmed");
    }
    match output.outcome {
        SandboxOutcome::Finished => {}
        SandboxOutcome::TimedOut => return failed("Docker sandbox timed out"),
        SandboxOutcome::Cancelled => return failed("Docker sandbox cancelled"),
        SandboxOutcome::OutputLimit => return failed("Docker sandbox output limit exceeded"),
        SandboxOutcome::OutOfMemory => return failed("Docker sandbox ran out of memory"),
        SandboxOutcome::Unavailable(reason) => return failed(&reason),
    }
    let Some(code) = output.exit_code else {
        return failed("Docker sandbox did not report an exit code");
    };
    // The tool can invent paths or create files in its private copy. Only
    // accept reports about regular files in the original reviewed checkout.
    let Ok(root) = Path::new(&input.cwd).canonicalize() else {
        return failed("reviewed checkout unavailable");
    };
    let Ok(text) = std::str::from_utf8(&output.stdout) else {
        return failed("Docker sandbox returned an invalid static report");
    };
    let Ok(mut findings) = parse_docker_output(&tool.name, tool.format.as_deref(), text, |file| {
        reviewed_file(&root, file)
    }) else {
        return failed("Docker sandbox returned an invalid static report");
    };
    let limited = findings.len() > super::builtin::FINDING_LIMIT;
    findings.truncate(super::builtin::FINDING_LIMIT);
    for finding in &mut findings {
        finding.id.retain(|c| !c.is_control());
        if let Some(rule) = &mut finding.rule_id {
            rule.retain(|c| !c.is_control());
        }
    }
    let exit = format!("exited {code}");
    if code != 0 && findings.is_empty() {
        // Never surface arbitrary stderr/stdout as an operational explanation.
        return failed(&exit);
    }
    if limited {
        return result(
            &tool.name,
            StaticStatus::Failed,
            Some(&format!("{exit}; static finding limit exceeded")),
            findings,
        );
    }
    result(
        &tool.name,
        StaticStatus::Ok,
        (code != 0).then_some(exit.as_str()),
        findings,
    )
}

fn reviewed_file(root: &Path, file: &str) -> bool {
    if !safe_source_path(file) || file.chars().any(char::is_control) {
        return false;
    }
    let mut path = root.to_owned();
    let mut components = Path::new(file).components().peekable();
    while let Some(Component::Normal(name)) = components.next() {
        if name.eq_ignore_ascii_case(".git") {
            return false;
        }
        path.push(name);
        let Ok(meta) = path.symlink_metadata() else {
            return false;
        };
        if components.peek().is_none() {
            return meta.is_file() && path.canonicalize().is_ok_and(|actual| actual == path);
        }
        if !meta.is_dir() {
            return false;
        }
    }
    false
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
                Some("artifact missing from completed workflows"),
                vec![],
            ));
        }
        ArtifactStatus::Pending => {
            return Ok(result(
                &tool.name,
                StaticStatus::Pending,
                Some("workflow or artifact listing not ready"),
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
            if files.insert(key, (index, entry.size(), path)).is_some() {
                return failed("artifact ZIP refused: duplicate entry names");
            }
        }
    }
    if files.is_empty() {
        return failed("artifact contained no regular files");
    }
    let mut findings = Vec::new();
    let file_limit = files.len().saturating_sub(ARTIFACT_COUNT_LIMIT);
    let (mut byte_limit, mut parse_errors, mut first_error) = (0, 0, None);
    let (mut unread_members, mut first_unread) = (0, None);
    let mut total = 0_u64;
    for (index, size, path) in files.into_values().take(ARTIFACT_COUNT_LIMIT) {
        let cap = ARTIFACT_FILE_LIMIT.min(ARTIFACT_TOTAL_LIMIT.saturating_sub(total));
        if size > cap || total > ARTIFACT_TOTAL_LIMIT {
            total = total.saturating_add(size);
            byte_limit += 1;
            continue;
        }
        let mut data = Vec::new();
        // ZIP's read_to_end retains up to size + 1 bytes even on a size error.
        let read = archive
            .by_index(index)
            .is_ok_and(|mut entry| entry.read_to_end(&mut data).is_ok());
        total = total.saturating_add(data.len() as u64);
        if !read || data.len() as u64 != size {
            unread_members += 1;
            first_unread.get_or_insert(path);
            continue;
        }
        let text = String::from_utf8_lossy(&data);
        match parse_static_output(&tool.name, tool.format.as_deref(), &text, &input.cwd) {
            Ok(parsed) => findings.extend(parsed),
            Err(error) => {
                parse_errors += 1;
                first_error.get_or_insert_with(|| bound(&error.to_string()));
            }
        }
    }
    let unread = file_limit + byte_limit + unread_members;
    if unread == 0 && parse_errors == 0 {
        return result(&tool.name, StaticStatus::Ok, None, findings);
    }
    let damage = first_unread.map_or_else(String::new, |path| {
        format!(", {unread_members} unread ZIP members; first: {path:?}")
    });
    let mut detail = format!(
        "Partial coverage: {unread} unread ({file_limit} file limit, {byte_limit} byte cap{damage}), {parse_errors} parse errors"
    );
    if let Some(error) = first_error {
        detail.push_str(": ");
        detail.push_str(&error);
    }
    result(&tool.name, StaticStatus::Failed, Some(&detail), findings)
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
