//! Command-scoped hardening, without modifying any Git configuration file.
use super::{Git, GitError, GitOptions};
use std::{
    collections::BTreeSet,
    ffi::{OsStr, OsString},
    path::Path,
    time::{Duration, Instant},
};

pub const PR_COMPARISON_LIMIT: usize = 64 * 1024 * 1024;
const CONFIG_LIMIT: usize = 1024 * 1024;

pub(crate) const SAFE_OBJECT_ARGS: &[&str] = &[
    "--no-pager",
    "--no-optional-locks",
    "--no-replace-objects",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.attributesFile=/dev/null",
    "-c",
    "submodule.recurse=false",
    "-c",
    "diff.submodule=short",
    "-c",
    "fetch.recurseSubmodules=false",
    "-c",
    "maintenance.auto=false",
    "-c",
    "gc.auto=0",
    "-c",
    "log.showSignature=false",
    "-c",
    "gpg.program=/dev/null",
    "-c",
    "gpg.openpgp.program=/dev/null",
    "-c",
    "gpg.x509.program=/dev/null",
    "-c",
    "gpg.ssh.program=/dev/null",
];

#[derive(Clone, Copy)]
pub(super) enum Policy {
    Local,
    NoHooks,
    PullRequest,
}

impl Git {
    /// A PR handle may be used in both the source repository and its detached
    /// checkout. Resolve effective configuration in the actual command cwd.
    /// Callers supply trusted, fixed commands, beginning with the subcommand
    /// (not the executable or arbitrary global flags). Model arguments need their own
    /// command/revision allowlist before reaching this executor.
    pub fn for_pull_request(&self) -> Self {
        let mut git = self.clone();
        git.policy = Policy::PullRequest;
        git
    }

    pub fn is_pull_request(&self) -> bool {
        matches!(self.policy, Policy::PullRequest)
    }

    pub(crate) fn without_hooks(&self) -> Self {
        let mut git = self.clone();
        if matches!(git.policy, Policy::Local) {
            git.policy = Policy::NoHooks;
        }
        git
    }
}

pub(crate) fn probe_no_lazy_fetch(
    git: &Git,
    cwd: &Path,
    options: GitOptions<'_>,
) -> Result<bool, GitError> {
    match git
        .with_c_locale()
        .raw_bytes(cwd, &["--no-lazy-fetch", "--version"], options, None)
    {
        Ok(Some(version)) if version.starts_with(b"git version ") => Ok(true),
        Err(GitError::Exit {
            code: 129, stderr, ..
        }) if stderr.lines().next() == Some("unknown option: --no-lazy-fetch") => Ok(false),
        Err(error @ (GitError::Cancelled | GitError::Timeout { .. } | GitError::Io(_))) => {
            Err(error)
        }
        _ => Err(GitError::Policy("Git capability check failed")),
    }
}

impl Policy {
    pub(super) fn execute<S: AsRef<OsStr>>(
        self,
        git: &Git,
        cwd: &Path,
        args: &[S],
        mut options: GitOptions<'_>,
    ) -> Result<Option<Vec<u8>>, GitError> {
        match self {
            Self::Local => git.raw_bytes(cwd, args, options, None),
            Self::NoHooks => {
                let mut child = git.clone();
                child.env.insert("GIT_CONFIG_COUNT".into(), "1".into());
                child
                    .env
                    .insert("GIT_CONFIG_KEY_0".into(), "core.hooksPath".into());
                child
                    .env
                    .insert("GIT_CONFIG_VALUE_0".into(), "/dev/null".into());
                child.raw_bytes(cwd, args, options, None)
            }
            Self::PullRequest => {
                let comparison_limit = PR_COMPARISON_LIMIT;
                let mut secure: Vec<OsString> = Vec::new();
                // The fixer and line mapper need these exact, host-selected
                // read-only global options; never forward arbitrary -c options.
                let (global, args) = match args {
                    [flag, command, ..]
                        if flag.as_ref() == "--literal-pathspecs" && command.as_ref() == "diff" =>
                    {
                        args.split_at(1)
                    }
                    [flag, setting, command, ..]
                        if flag.as_ref() == "-c"
                            && ((setting.as_ref() == "core.filemode=true"
                                && command.as_ref() == "status")
                                || (setting.as_ref() == "core.autocrlf=false"
                                    && command.as_ref() == "diff")) =>
                    {
                        args.split_at(2)
                    }
                    _ => args.split_at(0),
                };
                let command = args
                    .first()
                    .and_then(|arg| arg.as_ref().to_str())
                    .filter(|command| !command.is_empty() && !command.starts_with('-'))
                    .ok_or(GitError::Policy(
                        "expected a Git subcommand, not global options",
                    ))?;
                let fetch = command == "fetch";
                let mut child = git.clone();
                child.env.insert("GIT_NO_LAZY_FETCH".into(), "1".into());
                if !fetch {
                    // Unlike protocol.allow, this also overrides protocol-specific config.
                    child.env.insert("GIT_ALLOW_PROTOCOL".into(), "".into());
                }
                let started = Instant::now();
                let mut query_options = GitOptions {
                    stdout_limit: Some(CONFIG_LIMIT),
                    stderr_limit: Some(CONFIG_LIMIT),
                    timeout: Some(
                        options
                            .timeout
                            .unwrap_or(Duration::from_secs(10))
                            .min(Duration::from_secs(10)),
                    ),
                    cancelled: options.cancelled,
                    stdin: None,
                };
                let no_lazy = probe_no_lazy_fetch(&child, cwd, query_options)?;
                query_options.timeout = query_options
                    .timeout
                    .map(|limit| limit.saturating_sub(started.elapsed()));
                secure.extend(SAFE_OBJECT_ARGS.iter().map(OsString::from));
                if no_lazy {
                    secure.push("--no-lazy-fetch".into());
                }
                if !fetch {
                    secure.extend([
                        "-c".into(),
                        "protocol.allow=never".into(),
                        "-c".into(),
                        "credential.helper=".into(),
                    ]);
                }
                // Include all scopes, including includeIf gitdir/onbranch. Only keys
                // leave Git, and diagnostics from this query are intentionally opaque.
                let mut query = secure.clone();
                query.extend([
                    "config".into(),
                    "--includes".into(),
                    "--null".into(),
                    "--name-only".into(),
                    "--list".into(),
                ]);
                let keys = child
                    .raw_bytes(cwd, &query, query_options, None)
                    .map_err(|e| {
                        if e.is_cancelled() {
                            e
                        } else {
                            GitError::Policy("cannot read effective Git configuration")
                        }
                    })?
                    .ok_or(GitError::Policy(
                        "effective Git configuration exceeded its bound",
                    ))?;
                let keys = std::str::from_utf8(&keys)
                    .map_err(|_| GitError::Policy("effective Git configuration is not UTF-8"))?;
                let mut filters = BTreeSet::new();
                for key in keys.split('\0') {
                    if !no_lazy
                        && (key == "extensions.partialclone"
                            || key.starts_with("remote.") && key.ends_with(".promisor"))
                    {
                        return Err(GitError::Policy(
                            "legacy Git cannot disable lazy fetching for promisor sources",
                        ));
                    }
                    if let Some((name, _)) = key
                        .strip_prefix("filter.")
                        .and_then(|rest| rest.rsplit_once('.'))
                    {
                        filters.insert(name);
                    }
                }
                let mut count = 0;
                for name in filters {
                    for (suffix, value) in [
                        ("clean", ""),
                        ("smudge", ""),
                        ("process", ""),
                        ("required", "false"),
                    ] {
                        child.env.insert(
                            format!("GIT_CONFIG_KEY_{count}").into(),
                            format!("filter.{name}.{suffix}").into(),
                        );
                        child
                            .env
                            .insert(format!("GIT_CONFIG_VALUE_{count}").into(), value.into());
                        count += 1;
                    }
                }
                child
                    .env
                    .insert("GIT_CONFIG_COUNT".into(), count.to_string().into());
                let mut comparison_bound = None;
                secure.extend(global.iter().map(|arg| arg.as_ref().to_owned()));
                secure.push(command.into());
                match command {
                    "diff" | "diff-tree" | "diff-index" | "diff-files" | "log" | "show" => {
                        secure.extend(["--no-ext-diff".into(), "--no-textconv".into()]);
                    }
                    "blame" => secure.push("--no-textconv".into()),
                    "fetch" => secure.extend([
                        "--no-recurse-submodules".into(),
                        "--no-auto-maintenance".into(),
                    ]),
                    _ => (),
                }
                if matches!(command, "log" | "show") {
                    secure.push("--no-show-signature".into());
                }
                if command == "diff" {
                    if options
                        .stdout_limit
                        .is_none_or(|limit| limit >= comparison_limit)
                    {
                        comparison_bound = Some(comparison_limit);
                    }
                    options.stdout_limit = Some(
                        options
                            .stdout_limit
                            .unwrap_or(comparison_limit)
                            .min(comparison_limit),
                    );
                }
                secure.extend(args[1..].iter().map(|arg| arg.as_ref().to_owned()));
                options.timeout = options
                    .timeout
                    .map(|limit| limit.saturating_sub(started.elapsed()));
                child
                    .raw_bytes(
                        cwd,
                        &secure,
                        options,
                        (command == "diff").then_some(comparison_limit),
                    )
                    .map_err(|mut error| {
                        if let GitError::Exit { command, .. } | GitError::Timeout { command, .. } =
                            &mut error
                        {
                            *command = args
                                .iter()
                                .map(|arg| arg.as_ref().to_string_lossy())
                                .collect::<Vec<_>>()
                                .join(" ");
                        }
                        error
                    })
                    .and_then(|output| match (output, comparison_bound) {
                        (None, Some(bytes)) => Err(GitError::ComparisonLimit { bytes }),
                        (output, _) => Ok(output),
                    })
            }
        }
    }
}
