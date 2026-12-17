use super::{Position, selection, visit_history};
use revu_core::{
    child_env::{ChildEnv, sanitized_child_env},
    config::Config,
    path::is_repo_relative_path,
    types::{Finding, Outcome, ReviewInput, ReviewMode, Verdict},
};
use revu_engine::{
    cli::{local_repo::safe_repo_key, run_completion::get_run_input},
    input::{
        git::{Git, GitOptions, is_git_object_id},
        rerun::materialize_recorded_input,
    },
    output::{
        fix_prompt::{FixPromptInput, FixPromptOutcome, render_fix_prompt},
        protocol::EventKind,
    },
    state::StateDb,
};
use revu_tui::actions::{FindingRef, Receipt};
use std::{
    fs::{self, File},
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};
use tokio::io::AsyncWriteExt;
use tokio_util::sync::CancellationToken;

pub(crate) fn edit_recorded(
    state: &StateDb,
    target: &FindingRef,
    root: &Path,
    tmp: &Path,
    env: &ChildEnv,
    git: &Git,
    diagnostic: &dyn Fn(&str),
) -> Receipt<PathBuf> {
    let result = (|| -> Result<_, super::Error> {
        let (finding, _) = selection(state, target)?;
        if finding.line == 0 {
            return Err("editor unavailable: line must be a positive integer".into());
        }
        if !is_repo_relative_path(&finding.file) {
            return Err("editor unavailable: file escapes repository".into());
        }
        let input = editor_input(state, &target.run_id, root, git)?;
        let prepared =
            materialize_recorded_input(git, root, tmp, &input, GitOptions::default(), diagnostic)?;
        let result = editor(prepared.worktree.cwd(), &finding.file, finding.line, env);
        let cleanup = prepared.worktree.cleanup(git);
        match (result, cleanup) {
            (Ok(path), Ok(())) => Ok(path),
            (Ok(_), Err(error)) => Err(format!("cleanup failed: {}", bounded(error)).into()),
            (Err(original), Ok(())) => Err(original.into()),
            (Err(original), Err(error)) => {
                diagnostic(&format!("cleanup failed: {}", bounded(error)));
                Err(original.into())
            }
        }
    })();
    match result {
        Ok(value) => Receipt::Committed {
            value,
            refresh: None,
        },
        Err(error) => Receipt::Failed(error.to_string()),
    }
}

fn run_start(state: &StateDb, run_id: &str) -> Result<serde_json::Value, super::Error> {
    let mut result = None;
    visit_history(state, run_id, Position::default(), |row| {
        if row.event.kind() == EventKind::RunStarted {
            result = Some(serde_json::to_value(row.event)?);
        }
        Ok(())
    })?;
    result.ok_or_else(|| "run start metadata unavailable".into())
}

fn editor_input(
    state: &StateDb,
    run_id: &str,
    root: &Path,
    git: &Git,
) -> Result<ReviewInput, super::Error> {
    const UNAVAILABLE: &str = "editor unavailable: recorded run ref unavailable";
    let run = state.get_run(run_id)?.ok_or(UNAVAILABLE)?;
    let start = run_start(state, run_id).map_err(|_| UNAVAILABLE)?;
    if start["repo"] != run.repo || safe_repo_key(git, root, GitOptions::default())? != run.repo {
        return Err("editor unavailable: repository does not match the stored run".into());
    }
    let head = start["head_sha"]
        .as_str()
        .filter(|value| is_git_object_id(value))
        .ok_or(UNAVAILABLE)?;
    let mode = start["mode"].as_str().ok_or(UNAVAILABLE)?;
    let mut input = ReviewInput {
        mode: match mode {
            "pr" => ReviewMode::Pr,
            "branch" | "commit" => ReviewMode::Branch,
            "changes" | "staged" => ReviewMode::Staged,
            _ => return Err(UNAVAILABLE.into()),
        },
        repo: run.repo.clone(),
        cwd: root.to_string_lossy().into_owned(),
        pr: run.pr.and_then(|p| u64::try_from(p).ok()),
        base_sha: start["base_sha"]
            .as_str()
            .filter(|value| is_git_object_id(value))
            .unwrap_or(head)
            .into(),
        head_sha: head.into(),
        changed_files: vec![],
        hunks: vec![],
        author_instructions: None,
        source_snapshot: None,
    };
    if matches!(mode, "staged" | "changes" | "commit") {
        let unavailable = if mode == "commit" {
            UNAVAILABLE
        } else {
            "editor unavailable: immutable recorded input unavailable"
        };
        let reference = start["rerun"]["chunks"]
            .as_array()
            .and_then(|entries| entries.iter().find_map(|entry| entry["input_ref"].as_str()))
            .ok_or(unavailable)?;
        let recorded = get_run_input(state, run_id, &run.repo, reference)?.ok_or(unavailable)?;
        let source = &recorded.chunks.first().ok_or(unavailable)?.source;
        if source.mode != input.mode || !source.head_sha.eq_ignore_ascii_case(head) {
            return Err(unavailable.into());
        }
        input.base_sha.clone_from(&source.base_sha);
        input.head_sha.clone_from(&source.head_sha);
        input.changed_files.clone_from(&source.changed_files);
        input.hunks.clone_from(&source.hunks);
        input.source_snapshot = recorded.source_snapshot;
        if matches!(mode, "staged" | "changes") && input.source_snapshot.is_none() {
            return Err(unavailable.into());
        }
    }
    Ok(input)
}

fn bounded(error: impl std::fmt::Display) -> String {
    error.to_string().chars().take(200).collect()
}

/// Caller suspends rendering, input, and the subscription before invoking this.
fn editor(root: &Path, file: &str, line: u64, env: &ChildEnv) -> Result<PathBuf, String> {
    if line == 0 {
        return Err("editor unavailable: line must be a positive integer".into());
    }
    let executable = env
        .get(std::ffi::OsStr::new("EDITOR"))
        .and_then(|v| v.to_str())
        .filter(|v| !v.is_empty() && !v.chars().any(char::is_whitespace))
        .filter(|v| Path::new(v).is_absolute() || !v.contains('/'))
        .ok_or("editor unavailable: EDITOR must name one executable")?;
    if !is_repo_relative_path(file) {
        return Err("editor unavailable: file escapes repository".into());
    }
    let unavailable = |error| format!("editor unavailable: {}", bounded(error));
    let root = root.canonicalize().map_err(unavailable)?;
    let path = root.join(file).canonicalize().map_err(unavailable)?;
    if path == root
        || !path.starts_with(&root)
        || !fs::metadata(&path).map_err(unavailable)?.is_file()
    {
        return Err("editor unavailable: file is not a regular repository file".into());
    }
    let status = command(executable, env)
        .current_dir(&root)
        .arg(format!("+{line}"))
        .arg(&path)
        .status()
        .map_err(unavailable)?;
    if !status.success() {
        return Err(status.code().map_or_else(
            || format!("editor failed: {status}"),
            |code| format!("editor failed: exit {code}"),
        ));
    }
    Ok(path)
}

/// Remove configured endpoint credentials even when their names do not look secret.
pub(in crate::cli::tui) fn action_env(env: &ChildEnv, config: &Config) -> ChildEnv {
    let mut env = env.clone();
    if let Some(endpoints) = config["engine"]["direct"]["endpoints"].as_object() {
        for name in endpoints
            .values()
            .filter_map(|endpoint| endpoint["api_key_env"].as_str())
        {
            env.remove(std::ffi::OsStr::new(name));
        }
    }
    env
}

fn command(executable: &str, env: &ChildEnv) -> Command {
    let mut command = Command::new(executable);
    let mut child = sanitized_child_env(env);
    child.retain(|key, _| {
        let key = key.to_string_lossy();
        let upper = key.to_ascii_uppercase();
        !upper.starts_with("REVU_")
            && !upper.starts_with("DYLD_")
            && !upper.starts_with("LD_")
            && !upper.ends_with("_API_KEY")
            && !upper.ends_with("_TOKEN")
            && !upper.ends_with("_SECRET")
            && !upper.ends_with("_PASSWORD")
    });
    command.env_clear().envs(child);
    let paths = env.get(std::ffi::OsStr::new("PATH")).map(|path| {
        std::env::split_paths(path)
            .filter(|path| path.is_absolute())
            .collect::<Vec<_>>()
    });
    if let Some(paths) = paths
        .filter(|paths| !paths.is_empty())
        .and_then(|paths| std::env::join_paths(paths).ok())
    {
        command.env("PATH", paths);
    } else {
        command.env("PATH", "/usr/bin:/bin");
    }
    command
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Copied {
    pub count: usize,
    pub destination: CopyDestination,
}
#[derive(Debug, Eq, PartialEq)]
pub(crate) enum CopyDestination {
    Clipboard,
    File(PathBuf),
}

pub(crate) async fn copy_run(
    state: &StateDb,
    run_id: &str,
    target: Option<&FindingRef>,
    root: &Path,
    env: &ChildEnv,
    cancel: &CancellationToken,
) -> Receipt<Copied> {
    if cancel.is_cancelled() {
        return copy_cancelled();
    }
    let prepared = (|| -> Result<_, super::Error> {
        let run = state.get_run(run_id)?.ok_or("run not found")?;
        let mut findings = Vec::new();
        let mut unique = std::collections::BTreeSet::new();
        if let Some(target) = target {
            findings.push(selection(state, target)?.0);
        } else {
            visit_history(state, run_id, Position::default(), |row| {
                if row.event.kind() == EventKind::FindingAdded {
                    let event = serde_json::to_value(row.event)?;
                    let finding: Finding = serde_json::from_value(event["finding"].clone())?;
                    if finding.verdict == Verdict::Real && unique.insert(finding.id.clone()) {
                        findings.push(finding);
                    }
                }
                Ok(())
            })?;
        }
        if findings.is_empty() {
            return Ok(None);
        }
        let start = run_start(state, run_id)?;
        if start["repo"] != run.repo
            || safe_repo_key(&Git::new(env), root, GitOptions::default())? != run.repo
        {
            return Err("repository does not match the stored run".into());
        }
        let mut outcomes = std::collections::BTreeMap::new();
        for finding in &findings {
            let outcome = if finding.fingerprint.is_some() {
                state
                    .read_tui_finding(&run.repo, run_id, &finding.id)?
                    .outcome
            } else {
                None
            };
            let outcome = match outcome {
                Some(Outcome::Accepted) => FixPromptOutcome::Accepted,
                Some(Outcome::Rejected) => FixPromptOutcome::Rejected,
                Some(Outcome::Fixed) => FixPromptOutcome::Fixed,
                Some(Outcome::Question) => FixPromptOutcome::Question,
                _ => continue,
            };
            outcomes.insert(finding.id.clone(), outcome);
        }
        let count = findings
            .iter()
            .filter(|finding| {
                !matches!(
                    outcomes.get(&finding.id),
                    Some(FixPromptOutcome::Rejected | FixPromptOutcome::Fixed)
                )
            })
            .count();
        if count == 0 {
            return Ok(None);
        }
        let prompt = render_fix_prompt(&FixPromptInput {
            repo: &root.to_string_lossy(),
            base: start["base_sha"].as_str().unwrap_or("unavailable"),
            head: start["head_sha"].as_str().unwrap_or("unavailable"),
            findings: &findings,
            outcomes: Some(&outcomes),
        });
        Ok(Some((prompt, count)))
    })();
    match prepared {
        Ok(Some((prompt, count))) => copy(root, env, count, cancel, || Ok(prompt)).await,
        Ok(None) => Receipt::Failed("No verified findings to copy.".into()),
        Err(error) => Receipt::Failed(format!("fix prompt unavailable: {error}")),
    }
}

async fn copy(
    root: &Path,
    env: &ChildEnv,
    count: usize,
    cancel: &CancellationToken,
    render: impl FnOnce() -> Result<String, String>,
) -> Receipt<Copied> {
    let prompt = match render() {
        Ok(prompt) => prompt,
        Err(error) => return Receipt::Failed(format!("fix prompt unavailable: {error}")),
    };
    for (executable, args) in [
        ("pbcopy", &[][..]),
        ("xclip", &["-selection", "clipboard"][..]),
    ] {
        if cancel.is_cancelled() {
            return copy_cancelled();
        }
        if clipboard(executable, args, env, prompt.as_bytes(), cancel).await {
            return copied(count, CopyDestination::Clipboard);
        }
    }
    if cancel.is_cancelled() {
        return copy_cancelled();
    }
    match publish(root, prompt.as_bytes(), |file, bytes| file.write_all(bytes)) {
        Ok(path) => copied(count, CopyDestination::File(path)),
        Err(error) => Receipt::Failed(format!("fix prompt unavailable: {error}")),
    }
}

fn copied(count: usize, destination: CopyDestination) -> Receipt<Copied> {
    Receipt::Committed {
        value: Copied { count, destination },
        refresh: None,
    }
}

fn copy_cancelled() -> Receipt<Copied> {
    Receipt::Aborted("fix prompt copy aborted".into())
}

async fn clipboard(
    executable: &str,
    args: &[&str],
    env: &ChildEnv,
    prompt: &[u8],
    cancel: &CancellationToken,
) -> bool {
    let Ok(mut child) = tokio::process::Command::from(command(executable, env))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
    else {
        return false;
    };
    let result = tokio::select! {
        biased;
        () = cancel.cancelled() => None,
        result = tokio::time::timeout(Duration::from_secs(5), async {
            let mut stdin = child.stdin.take().expect("clipboard stdin is piped");
            let written = stdin.write_all(prompt).await.is_ok();
            drop(stdin);
            Ok::<_, io::Error>(child.wait().await?.success() && written)
        }) => result.ok().and_then(Result::ok),
    };
    if result.is_none() {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
    result.unwrap_or(false)
}

fn publish(
    repo: &Path,
    prompt: &[u8],
    write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
) -> io::Result<PathBuf> {
    let root = repo.canonicalize()?;
    if !root.is_dir() {
        return Err(io::Error::other("repository is not a directory"));
    }
    let dir = root.join(".revu");
    match fs::create_dir(&dir) {
        Ok(()) => (),
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => (),
        Err(error) => return Err(error),
    }
    let metadata = fs::symlink_metadata(&dir)?;
    if !metadata.is_dir() || dir.canonicalize()? != dir {
        return Err(io::Error::other(".revu is not a directory in repository"));
    }
    let target = dir.join("fix-prompt.md");
    let check = |phase: &str| -> io::Result<()> {
        let now = fs::symlink_metadata(&dir)?;
        if !now.is_dir()
            || (now.dev(), now.ino()) != (metadata.dev(), metadata.ino())
            || dir.canonicalize()? != dir
        {
            return Err(io::Error::other(format!(".revu changed {phase}")));
        }
        match fs::symlink_metadata(&target) {
            Ok(_) => {
                let path = target.canonicalize()?;
                if !path.starts_with(&dir) || !fs::metadata(&path)?.is_file() {
                    return Err(io::Error::other(
                        "fix prompt target is not a regular repository file",
                    ));
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error),
        }
        Ok(())
    };
    check("before write")?;
    let flags = rustix::fs::OFlags::RDONLY
        | rustix::fs::OFlags::DIRECTORY
        | rustix::fs::OFlags::NOFOLLOW
        | rustix::fs::OFlags::CLOEXEC;
    let directory = File::from(rustix::fs::open(&dir, flags, rustix::fs::Mode::empty())?);
    let pinned = directory.metadata()?;
    if (pinned.dev(), pinned.ino()) != (metadata.dev(), metadata.ino()) {
        return Err(io::Error::other(".revu changed before write"));
    }
    publish_owned(&directory, prompt, write, check, |directory, name| {
        rustix::fs::unlinkat(directory, name, rustix::fs::AtFlags::empty()).map_err(Into::into)
    })?;
    let _ = directory.sync_all();
    Ok(target)
}

fn publish_owned(
    directory: &File,
    prompt: &[u8],
    write: impl FnOnce(&mut File, &[u8]) -> io::Result<()>,
    check: impl Fn(&str) -> io::Result<()>,
    unlink: impl FnOnce(&File, &str) -> io::Result<()>,
) -> io::Result<()> {
    use rustix::fs::{Mode, OFlags, fstat, openat, renameat};
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let mut candidate = None;
    for _ in 0..32 {
        let name = format!(
            ".fix-prompt.{}-{}.tmp",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        );
        let flags =
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        match openat(directory, name.as_str(), flags, Mode::RUSR | Mode::WUSR) {
            Ok(fd) => {
                candidate = Some((name, File::from(fd)));
                break;
            }
            Err(rustix::io::Errno::EXIST) => (),
            Err(error) => return Err(error.into()),
        }
    }
    let (name, mut file) =
        candidate.ok_or_else(|| io::Error::other("fix prompt temporary name unavailable"))?;
    let result = (|| {
        write(&mut file, prompt)?;
        file.sync_all()?;
        check("during write")?;
        check("before rename")?;
        let stat = fstat(&file)?;
        let leaf = rustix::fs::statat(
            directory,
            name.as_str(),
            rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
        )?;
        if (stat.st_dev, stat.st_ino) != (leaf.st_dev, leaf.st_ino) {
            return Err(io::Error::other("fix prompt temporary file changed"));
        }
        renameat(directory, name.as_str(), directory, "fix-prompt.md")?;
        Ok(())
    })();
    if result.is_err()
        && let (Ok(ours), Ok(leaf)) = (
            fstat(&file),
            rustix::fs::statat(
                directory,
                name.as_str(),
                rustix::fs::AtFlags::SYMLINK_NOFOLLOW,
            ),
        )
        && (ours.st_dev, ours.st_ino) == (leaf.st_dev, leaf.st_ino)
    {
        let _ = unlink(directory, &name);
    }
    result
}

#[cfg(test)]
mod tests;
