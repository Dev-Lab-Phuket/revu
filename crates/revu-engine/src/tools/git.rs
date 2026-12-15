use std::{path::Path, sync::LazyLock, time::Duration};

use regex::Regex;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    path::validate_relative,
    policy::ToolContext,
    process::{ProcessError, ProcessOptions, ProcessRunner},
};

const MAX_BYTES: usize = 256 * 1024;

pub async fn run(
    input: &Value,
    ctx: &ToolContext<'_>,
    runner: &dyn ProcessRunner,
    cancel: &CancellationToken,
) -> Value {
    run_inner(input, ctx, runner, cancel).await.unwrap_or_else(|error| {
        json!({"ok":false,"error":if cancel.is_cancelled() || error == ProcessError::Aborted {"aborted"} else {"git failed"}})
    })
}

async fn run_inner(
    input: &Value,
    ctx: &ToolContext<'_>,
    runner: &dyn ProcessRunner,
    cancel: &CancellationToken,
) -> Result<Value, ProcessError> {
    if cancel.is_cancelled() {
        return Err(ProcessError::Aborted);
    }
    let name = input["subcommand"].as_str().ok_or(ProcessError::Io)?;
    if !ctx.allows_git(name) {
        return Err(ProcessError::Io);
    }
    let args: Vec<_> = input["args"]
        .as_array()
        .ok_or(ProcessError::Io)?
        .iter()
        .map(Value::as_str)
        .collect::<Option<_>>()
        .ok_or(ProcessError::Io)?;
    let (before, paths) = validate(name, &args, ctx)?;
    let options = ProcessOptions {
        cwd: ctx.worktree().root(),
        git: true,
        timeout: Duration::from_secs(10),
        max_output_bytes: MAX_BYTES,
        cancel,
    };
    // Pin show to commit IDs before any output is requested. A non-commit
    // object can emit raw content even in a name-only invocation.
    let pinned;
    let mut base = vec!["git", name];
    if name == "show" {
        pinned = pin_show_args(before, runner, options).await?;
        base.extend(pinned.iter().map(String::as_str));
    } else {
        base.extend(before);
    }
    if matches!(name, "diff" | "show" | "log") {
        base.extend(["--no-ext-diff", "--no-textconv"]);
    }
    let ignores = !ctx.policy().ignores().is_empty();
    if ignores && matches!(name, "diff" | "show") {
        let mut preflight = base.clone();
        // Remove competing output formats before installing the fixed name-only format.
        preflight.retain(|arg| !matches!(*arg, "--stat" | "--name-only" | "--name-status"));
        preflight.extend(["--name-only", "-z", "--no-renames"]);
        if name == "show" {
            preflight.push("--format=");
        }
        preflight.push("--");
        preflight.extend(paths);
        let result = runner.run(&preflight, options).await?;
        if result.exit_code != 0
            || result.truncated
            || result.killed_for_output
            || result
                .stdout
                .split('\0')
                .filter(|path| !path.is_empty())
                .any(|path| !safe_pathspec(path, ctx))
        {
            return Err(ProcessError::Io);
        }
    }
    if cancel.is_cancelled() {
        return Err(ProcessError::Aborted);
    }
    // A bare word must remain a revision; it must never become an implicit pathspec.
    base.push("--");
    base.extend(paths);
    let result = runner.run(&base, options).await?;
    if result.exit_code != 0 && !result.killed_for_output {
        return Err(ProcessError::Io);
    }
    let truncated = result.truncated || result.killed_for_output;
    let mut value = json!({"ok":true,"output":result.stdout,"truncated":truncated});
    if truncated {
        value["notice"] = json!("Output truncated after 262144 bytes.");
    }
    Ok(value)
}

async fn pin_show_args(
    before: &[&str],
    runner: &dyn ProcessRunner,
    options: ProcessOptions<'_>,
) -> Result<Vec<String>, ProcessError> {
    let mut pinned = Vec::with_capacity(before.len() + 1);
    let mut has_revision = false;
    let mut count_arg = false;
    for &arg in before {
        if count_arg || arg.starts_with('-') {
            pinned.push(arg.to_owned());
            count_arg = arg == "-n";
            continue;
        }
        has_revision = true;
        let revision = if let Some((start, end)) = arg.split_once("..") {
            let (separator, end) = end
                .strip_prefix('.')
                .map_or(("..", end), |end| ("...", end));
            let start = resolve_commit(start, runner, options).await?;
            let end = resolve_commit(end, runner, options).await?;
            format!("{start}{separator}{end}")
        } else {
            resolve_commit(arg, runner, options).await?
        };
        pinned.push(revision);
    }
    if !has_revision {
        pinned.push(resolve_commit("HEAD", runner, options).await?);
    }
    Ok(pinned)
}

async fn resolve_commit(
    revision: &str,
    runner: &dyn ProcessRunner,
    options: ProcessOptions<'_>,
) -> Result<String, ProcessError> {
    let commit = format!("{revision}^{{commit}}");
    let result = runner
        .run(
            &["git", "rev-parse", "--verify", "--end-of-options", &commit],
            options,
        )
        .await?;
    let oid = result.stdout.strip_suffix('\n').ok_or(ProcessError::Io)?;
    if result.exit_code != 0
        || result.truncated
        || result.killed_for_output
        || !matches!(oid.len(), 40 | 64)
        || !oid.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(ProcessError::Io);
    }
    Ok(oid.to_owned())
}

fn validate<'a>(
    command: &str,
    args: &'a [&'a str],
    ctx: &ToolContext<'_>,
) -> Result<(&'a [&'a str], &'a [&'a str]), ProcessError> {
    let split = args
        .iter()
        .position(|arg| *arg == "--")
        .unwrap_or(args.len());
    let before = &args[..split];
    let paths = if split == args.len() {
        &[]
    } else {
        &args[split + 1..]
    };
    if (command == "blame" && paths.len() != 1)
        || paths
            .iter()
            .any(|path| *path == "--" || !safe_pathspec(path, ctx))
    {
        return Err(ProcessError::Io);
    }
    let mut index = 0;
    while let Some(arg) = before.get(index) {
        if arg.starts_with('-') {
            if !safe_option(command, arg, before.get(index + 1).copied().unwrap_or("")) {
                return Err(ProcessError::Io);
            }
            if matches!(*arg, "-n" | "-L") {
                index += 1;
            }
        } else if command == "status" || !safe_ref(arg) {
            return Err(ProcessError::Io);
        }
        index += 1;
    }
    Ok((before, paths))
}

fn safe_pathspec(path: &str, ctx: &ToolContext<'_>) -> bool {
    if validate_relative(path).is_err() || path.contains([':', '*', '?', '[', ']', '{', '}', '!']) {
        return false;
    }
    let normalized = path
        .split('/')
        .filter(|part| !part.is_empty() && *part != ".")
        .collect::<Vec<_>>()
        .join("/");
    if ctx.policy().is_ignored(path) || ctx.policy().is_ignored(&normalized) {
        return false;
    }
    // Deleted and historical paths need not exist. Check every existing ancestor,
    // since a deleted leaf under an ignored or escaping symlink is still unsafe.
    for ancestor in Path::new(&normalized)
        .ancestors()
        .filter(|p| !p.as_os_str().is_empty())
    {
        let target = ctx.worktree().root().join(ancestor);
        match target.symlink_metadata() {
            Ok(_) => {
                if ancestor.to_str().is_none_or(|p| ctx.resolve(p).is_err()) {
                    return false;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return false,
        }
    }
    true
}

fn safe_option(command: &str, option: &str, next: &str) -> bool {
    if matches!(
        option,
        "--no-color" | "--color=never" | "--stat" | "--name-only" | "--name-status"
    ) {
        return true;
    }
    match command {
        "diff" => {
            matches!(option, "--cached" | "--staged")
                || option
                    .strip_prefix("-U")
                    .or_else(|| option.strip_prefix("--unified="))
                    .is_some_and(digits)
        }
        "log" | "show" => {
            option == "--oneline"
                || option.strip_prefix("--max-count=").is_some_and(digits)
                || option.strip_prefix("--format=").is_some_and(|s| {
                    !s.is_empty() && s.encode_utf16().count() <= 200 && !s.contains('\0')
                })
                || (option == "-n" && digits(next))
        }
        "blame" => {
            matches!(option, "--porcelain" | "--line-porcelain")
                || (option == "-L"
                    && next
                        .split_once(',')
                        .map_or_else(|| digits(next), |(a, b)| digits(a) && digits(b)))
        }
        _ => false,
    }
}

fn digits(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit())
}

fn safe_ref(value: &str) -> bool {
    static REF: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\A(?:[A-Za-z0-9][A-Za-z0-9._/@-]*|HEAD(?:[~^][0-9]*)+)\z").unwrap()
    });
    // Validate endpoint syntax separately so a range cannot introduce a second option or path.
    if let Some((start, tail)) = value.split_once("..") {
        let end = tail.strip_prefix('.').unwrap_or(tail);
        return REF.is_match(start) && REF.is_match(end) && !end.contains("..");
    }
    REF.is_match(value)
}
