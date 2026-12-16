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
    tools::process::{ProcessError, ProcessOptions, run_process},
    vcs::{
        ArtifactStatus, ProviderError,
        actions::{
            ARTIFACT_COUNT_LIMIT, ARTIFACT_ENTRY_LIMIT, ARTIFACT_FILE_LIMIT, ARTIFACT_TOTAL_LIMIT,
        },
    },
};

use super::{
    StaticRunnerKind, StaticToolConfig, bound,
    parsers::{parse_static_output, relative_to_cwd},
    result,
};

const PROCESS_TIMEOUT: Duration = Duration::from_secs(30);
const OUTPUT_LIMIT: usize = 10_000_000;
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
    // Use a fixed env executable to provide child-only environment with the shared
    // supervisor; no shell or command interpretation is involved.
    let program = Path::new(&argv[0]);
    let cwd = Path::new(&input.cwd);
    let executable = |path: &Path| {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|stat| stat.is_file() && stat.permissions().mode() & 0o111 != 0)
    };
    let resolved = if argv[0].contains('/') {
        Some(cwd.join(program))
    } else {
        let path = settings
            .env
            .get("PATH")
            .map_or(std::ffi::OsStr::new("/usr/bin:/bin"), OsString::as_os_str);
        std::env::split_paths(path)
            .map(|dir| cwd.join(dir).join(program))
            .find(|path| executable(path))
    };
    let Some(program) = resolved
        .and_then(|path| std::path::absolute(path).ok())
        .filter(|path| executable(path))
    else {
        return result(
            &tool.name,
            StaticStatus::Failed,
            Some("static command failed to start or read output"),
            vec![],
        );
    };
    let Some(program) = program.to_str() else {
        return result(
            &tool.name,
            StaticStatus::Failed,
            Some("static command failed to start or read output"),
            vec![],
        );
    };
    let mut child = vec!["/usr/bin/env".to_owned(), "-i".into(), "--".into()];
    for key in ENV_KEYS {
        if let Some(value) = settings
            .env
            .get(key)
            .and_then(|v| v.to_str())
            .filter(|s| !s.is_empty())
        {
            child.push(format!("{key}={value}"));
        }
    }
    child.push(program.to_owned());
    child.extend(argv.into_iter().skip(1));
    let args: Vec<_> = child.iter().map(String::as_str).collect();
    let output = run_process(
        &args,
        ProcessOptions {
            cwd: Path::new(&input.cwd),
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
    let files = regular_files(temp.path())?;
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
            let mut options = fs::OpenOptions::new();
            use std::os::unix::fs::OpenOptionsExt;
            let handle = options
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
                .open(file)?;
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
    // Best-first traversal preserves global UTF-16 order. Bound visited entries
    // separately: even an ignored entry costs work, and a wide directory can
    // fill the queue before we select the first report.
    let mut queue = BTreeMap::new();
    let mut remaining = ARTIFACT_ENTRY_LIMIT;
    enqueue(root, &mut queue, &mut remaining)?;
    let mut files = Vec::new();
    while let Some((_, (path, is_directory))) = queue.pop_first() {
        if is_directory {
            enqueue(&path, &mut queue, &mut remaining)?;
        } else {
            files.push(path);
            if files.len() == ARTIFACT_COUNT_LIMIT {
                break;
            }
        }
    }
    Ok(files)
}

fn enqueue(
    dir: &Path,
    queue: &mut BTreeMap<Vec<u16>, (PathBuf, bool)>,
    remaining: &mut usize,
) -> std::io::Result<()> {
    for entry in fs::read_dir(dir)? {
        *remaining = remaining
            .checked_sub(1)
            .ok_or_else(|| std::io::Error::other("artifact directory entry cap exceeded"))?;
        let entry = entry?;
        let ty = entry.file_type()?;
        if ty.is_file() || ty.is_dir() {
            let path = entry.path();
            let mut key: Vec<_> = path.to_string_lossy().encode_utf16().collect();
            if ty.is_dir() {
                key.push(b'/' as u16);
            }
            queue.insert(key, (path, ty.is_dir()));
        }
    }
    Ok(())
}
