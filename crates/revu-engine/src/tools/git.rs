use std::{path::Path, sync::LazyLock, time::Duration};

use regex::Regex;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

use super::{
    path::validate_relative,
    policy::{PrGitScope, ToolContext},
    process::{ProcessError, ProcessOptions, ProcessRunner, PullRequestProcess},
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
    let pr = ctx.worktree().pr_git();
    let secure_runner;
    let runner = if let Some(pr) = pr {
        secure_runner = PullRequestProcess(&pr.git);
        &secure_runner as &dyn ProcessRunner
    } else {
        runner
    };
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
    if let Some(pr) = pr {
        pinned = pin_pr_args(name, before, pr, runner, options).await?;
        base.extend(pinned.iter().map(String::as_str));
    } else if name == "show" {
        pinned = pin_show_args(before, runner, options).await?;
        base.extend(pinned.iter().map(String::as_str));
    } else {
        base.extend(before);
    }
    if matches!(name, "diff" | "show" | "log") {
        base.extend(["--no-ext-diff", "--no-textconv"]);
    }
    if pr.is_some() {
        if matches!(name, "log" | "show") {
            base.extend(["--no-decorate", "--no-notes", "--no-show-signature"]);
        } else if name == "blame" {
            base.push("--no-textconv");
        } else if name == "status" {
            base.extend(["--short", "--no-branch", "--no-show-stash"]);
        }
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

/// Only host-pinned history is visible. Model-supplied names are deliberately
/// not resolved, even if a private branch happens to point into that history.
async fn pin_pr_args(
    command: &str,
    before: &[&str],
    scope: &PrGitScope,
    runner: &dyn ProcessRunner,
    options: ProcessOptions<'_>,
) -> Result<Vec<String>, ProcessError> {
    let mut pinned = Vec::new();
    let mut has_revision = false;
    let mut count_arg = false;
    let mut has_format = false;
    for &arg in before {
        if count_arg || arg.starts_with('-') {
            if let Some(format) = arg.strip_prefix("--format=") {
                if !safe_pr_format(format) {
                    return Err(ProcessError::Io);
                }
                has_format = true;
            }
            has_format |= arg == "--oneline";
            pinned.push(arg.to_owned());
            count_arg = matches!(arg, "-n" | "-L");
            continue;
        }
        has_revision = true;
        let revision = if let Some((start, end)) = arg.split_once("..") {
            let (separator, end) = end
                .strip_prefix('.')
                .map_or(("..", end), |end| ("...", end));
            let start = resolve_pr_commit(start, scope, runner, options).await?;
            let end = resolve_pr_commit(end, scope, runner, options).await?;
            format!("{start}{separator}{end}")
        } else {
            resolve_pr_commit(arg, scope, runner, options).await?
        };
        pinned.push(revision);
    }
    if !has_revision && command != "status" {
        pinned.push(scope.head.clone());
    }
    if matches!(command, "log" | "show") && !has_format {
        pinned.push("--format=medium".into());
    }
    Ok(pinned)
}

async fn resolve_pr_commit(
    revision: &str,
    scope: &PrGitScope,
    runner: &dyn ProcessRunner,
    options: ProcessOptions<'_>,
) -> Result<String, ProcessError> {
    use crate::input::git::is_git_object_id;
    let expression = if let Some(suffix) = revision
        .strip_prefix("HEAD")
        .filter(|suffix| suffix.is_empty() || suffix.starts_with(['~', '^']))
    {
        format!("{}{suffix}", scope.head)
    } else if (4..=64).contains(&revision.len()) && revision.bytes().all(|b| b.is_ascii_hexdigit())
    {
        revision.to_ascii_lowercase()
    } else {
        return Err(ProcessError::Io);
    };
    let result = runner
        .run(
            &[
                "git",
                "rev-parse",
                "--verify",
                "--end-of-options",
                &expression,
            ],
            options,
        )
        .await?;
    let oid = result.stdout.trim_end_matches('\n');
    if result.exit_code != 0
        || result.truncated
        || result.killed_for_output
        || !is_git_object_id(oid)
        || (!revision.starts_with("HEAD") && !oid.starts_with(&expression))
    {
        return Err(ProcessError::Io);
    }
    // Do not peel annotated tags or accept trees/blobs.
    let kind = runner.run(&["git", "cat-file", "-t", oid], options).await?;
    if kind.exit_code != 0 || kind.truncated || kind.killed_for_output || kind.stdout != "commit\n"
    {
        return Err(ProcessError::Io);
    }
    for bound in [&scope.head, &scope.base] {
        let reachable = runner
            .run(&["git", "merge-base", "--is-ancestor", oid, bound], options)
            .await?;
        if reachable.exit_code == 0 && !reachable.truncated && !reachable.killed_for_output {
            return Ok(oid.to_owned());
        }
    }
    Err(ProcessError::Io)
}

// Reject ref decorations, notes, reflog and signature placeholders, including
// extended forms (e.g. %(describe:...)). Only ordinary commit fields may be
// formatted. Fixed built-in formats cannot consult private refs or notes.
fn safe_pr_format(format: &str) -> bool {
    if matches!(
        format,
        "oneline" | "short" | "medium" | "full" | "fuller" | "reference" | "email"
    ) {
        return true;
    }
    let format = format
        .strip_prefix("format:")
        .or_else(|| format.strip_prefix("tformat:"))
        .unwrap_or(format);
    let mut chars = format.chars();
    while let Some(ch) = chars.next() {
        if ch != '%' {
            continue;
        }
        match chars.next() {
            Some('%' | 'n' | 'H' | 'h' | 'T' | 't' | 'P' | 'p' | 's' | 'f' | 'b' | 'B' | 'e') => (),
            Some('a' | 'c')
                if chars
                    .next()
                    .is_some_and(|field| "nNemMdDriIst".contains(field)) => {}
            _ => return false,
        }
    }
    // A bare name without a placeholder could select a configured pretty format.
    format.contains('%')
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        input::git::{Git, GitOptions},
        runner::registry::Registry,
        tools::{
            policy::{ToolPolicy, Worktree},
            process::SystemProcess,
        },
    };
    use std::fs;

    #[tokio::test]
    async fn pr_git_tools_only_read_pinned_history() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().join("repo");
        let home = temp.path().join("home");
        fs::create_dir(&cwd).unwrap();
        fs::create_dir(&home).unwrap();
        let git = Git::new(
            &[
                ("PATH".into(), std::env::var_os("PATH").unwrap()),
                ("HOME".into(), home.as_os_str().to_owned()),
                ("XDG_CONFIG_HOME".into(), home.as_os_str().to_owned()),
                (
                    "REVU_STATE_PATH".into(),
                    home.join("state.db").into_os_string(),
                ),
                ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
                ("GIT_CONFIG_GLOBAL".into(), "/dev/null".into()),
            ]
            .into(),
        );
        let command = |args: &[&str]| {
            git.text(&cwd, args, GitOptions::default())
                .unwrap()
                .unwrap()
                .trim()
                .to_owned()
        };
        command(&["init", "-qb", "main"]);
        command(&["config", "user.name", "Fixture"]);
        command(&["config", "user.email", "fixture@example.invalid"]);
        fs::write(cwd.join("visible"), "ancestor\n").unwrap();
        command(&["add", "visible"]);
        command(&["commit", "-qm", "ancestor"]);
        let ancestor = command(&["rev-parse", "HEAD"]);
        fs::write(cwd.join("visible"), "advertised base\n").unwrap();
        command(&["commit", "-qam", "advertised base"]);
        let base = command(&["rev-parse", "HEAD"]);
        command(&["checkout", "-qb", "topic", &ancestor]);
        fs::write(cwd.join("visible"), "reviewed head\n").unwrap();
        fs::write(cwd.join(".gitattributes"), "visible diff=custom\n").unwrap();
        command(&["add", "."]);
        command(&["commit", "-qm", "reviewed head"]);
        let head = command(&["rev-parse", "HEAD"]);
        let blob = command(&["rev-parse", "HEAD:visible"]);
        let tree = command(&["rev-parse", "HEAD^{tree}"]);
        command(&["tag", "-am", "tag", "private-tag", &head]);
        let tag = command(&["rev-parse", "private-tag"]);
        command(&["branch", "private-ref", &head]);
        command(&["notes", "add", "-m", "PRIVATE NOTE", &head]);
        command(&["checkout", "-qb", "private-branch", &ancestor]);
        fs::write(cwd.join("visible"), "PRIVATE CONTENT\n").unwrap();
        command(&["commit", "-qam", "PRIVATE COMMIT"]);
        let private = command(&["rev-parse", "HEAD"]);
        command(&["checkout", "--detach", &head]);
        command(&["config", "log.decorate", "full"]);
        command(&["config", "format.pretty", "format:%D %N %s"]);
        let mailmap = home.join("private-mailmap");
        fs::write(
            &mailmap,
            "PRIVATE NAME <private@example.invalid> Fixture <fixture@example.invalid>\n",
        )
        .unwrap();
        command(&["config", "mailmap.file", mailmap.to_str().unwrap()]);
        let mailmap_blob = command(&["hash-object", "-w", mailmap.to_str().unwrap()]);
        command(&["config", "mailmap.blob", &mailmap_blob]);
        command(&["config", "diff.custom.textconv", "touch textconv-ran; cat"]);
        let worktree = Worktree::bind_pr(&cwd, &git.for_pull_request(), &head, &base).unwrap();
        let policy = ToolPolicy::new(&[], None);
        let registry = Registry::bundled();
        let agent = registry.get("reviewer").unwrap();
        let cancel = CancellationToken::new();
        let ctx = ToolContext::new(&worktree, &policy, agent, None, &cancel);
        let call = |subcommand: &str, args: &[&str]| {
            let input = json!({"subcommand":subcommand,"args":args});
            let context = &ctx;
            let cancellation = &cancel;
            async move { run(&input, context, &SystemProcess, cancellation).await }
        };
        for command in ["diff", "show", "log", "blame"] {
            for revision in [
                private.as_str(),
                "private-ref",
                "private-branch",
                "stash",
                "HEAD@{1}",
                &blob,
                &tree,
                &tag,
            ] {
                let args = if command == "blame" {
                    vec![revision, "--", "visible"]
                } else {
                    vec![revision]
                };
                assert_eq!(
                    call(command, &args).await,
                    json!({"ok":false,"error":"git failed"}),
                    "{command} {revision}"
                );
            }
        }
        for range in [format!("{head}..{private}"), format!("{private}...{head}")] {
            for command in ["diff", "show", "log"] {
                assert_eq!(
                    call(command, &[&range]).await["ok"],
                    false,
                    "{command} {range}"
                );
            }
        }
        for format in [
            "--format=%D",
            "--format=%d",
            "--format=%N",
            "--format=%G?",
            "--format=%S",
            "--format=%(describe)",
        ] {
            assert_eq!(call("log", &[format]).await["ok"], false, "{format}");
            assert_eq!(call("show", &[format]).await["ok"], false, "{format}");
        }
        for (command, args, expected) in [
            ("log", vec!["-n", "1"], "reviewed head"),
            (
                "log",
                vec!["-n", "1", "--format=%aN <%ae>"],
                "Fixture <fixture@example.invalid>",
            ),
            ("log", vec!["--format=%s", &base], "advertised base"),
            ("show", vec!["HEAD^"], "ancestor"),
            ("diff", vec![&base, &head], "+reviewed head"),
            ("blame", vec!["--", "visible"], "reviewed head"),
        ] {
            let result = call(command, &args).await;
            assert_eq!(result["ok"], true, "{command} {args:?}: {result}");
            let output = result["output"].as_str().unwrap();
            assert!(output.contains(expected), "{command}: {output}");
            for forbidden in ["PRIVATE", "private-ref", "private-tag", "private-branch"] {
                assert!(!output.contains(forbidden), "{command}: {output}");
            }
        }
        assert!(!cwd.join("textconv-ran").exists());
    }
}
