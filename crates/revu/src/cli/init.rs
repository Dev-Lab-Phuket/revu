//! Create or validate host configuration and preview repository setup.
use std::{
    env, fs,
    io::{self, IsTerminal, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

use clap::ArgMatches;
use revu_core::{config, control::js_whitespace, path::expand_path};
use revu_engine::{
    rules::repo_write::RepoWritePreview,
    tools::process::{ProcessOptions, ProcessRunner, SystemProcess},
};
use tokio_util::sync::CancellationToken;

use super::{Outcome, flag};

const DEFAULT_CONFIG: &str = r#"# Direct is the sole runner. Uncomment and configure an endpoint before reviewing.
[engine]
# default_backend = "direct"

# [engine.direct.endpoints.api]
# transport = "openai-compatible"
# base_url = "https://api.openai.com/v1"
# api_key_env = "OPENAI_API_KEY"
# prompt_cache_key = true
# reasoning_effort = true
# [engine.direct.endpoints.api.model_map]
# "openai/gpt-5.5" = "gpt-5.5"
# "openai/gpt-5.4-mini" = "gpt-5.4-mini"
# "openai/gpt-5.6-luna" = "gpt-5.6-luna"
# [engine.direct.models]
# "openai/**" = "api"

# Optional 9Router gateway alternatives (exact IDs from GET /v1/models; no nine/* prefix).
# [engine.direct.endpoints.ninerouter_api]
# transport = "openai-compatible"
# base_url = "http://localhost:20128/v1"
# api_key_env = "NINEROUTER_KEY"
# billing = "metered"
# [engine.direct.endpoints.ninerouter_api.model_map]
# "gateway/api" = "openai/gpt-5"
# [engine.direct.endpoints.ninerouter_subscription]
# transport = "openai-compatible"
# base_url = "http://localhost:20128/v1"
# api_key_env = "NINEROUTER_KEY"
# billing = "subscription"
# [engine.direct.endpoints.ninerouter_subscription.model_map]
# "gateway/subscription" = "mycodex"
# Add to the SINGLE [engine.direct.models] table above:
# "gateway/api" = "ninerouter_api"
# "gateway/subscription" = "ninerouter_subscription"
# These are examples, not guaranteed inventory: select configured upstreams/combos.
# Set [models] stages to these logical IDs; map EVERY enabled stage.
# Subscription prices are notional, not $0 or an invoice; excluded from spend guards.
# A combo containing paid fallback must be metered; revu cannot inspect upstream billing.

[context]
provider = "git"

[memory]
provider = "file"

# Set CONTEXT7_API_KEY in your environment, never here.
[documentation]
enabled = false
packages = []

[checks]
secrets = true
config_syntax = true
osv_packages = []
"#;

pub(super) fn dispatch(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    (names == ["init"]).then(|| {
        let result = if flag(args, "repo") {
            env::current_dir()
                .and_then(|root| run_repo(&root, false).map(|_| Outcome::default()))
                .map_err(|error| error.to_string())
        } else {
            run_host(args)
        };
        result.unwrap_or_else(Outcome::error)
    })
}

/// The warning is part of the helper result, not CLI output.
pub(super) fn run_repo(root: &Path, yes: bool) -> io::Result<Option<&'static str>> {
    run_repo_with(root, |diff, path| {
        confirm(diff, &format!("create {}? [y/N] ", path.display()), yes)
    })
}

fn run_repo_with(
    root: &Path,
    confirm: impl FnOnce(&str, &Path) -> io::Result<bool>,
) -> io::Result<Option<&'static str>> {
    let preview = RepoWritePreview::init(root)?;
    let approved = confirm(&preview.init_diff(), preview.path())?;
    let created = preview.publish(approved).map_err(io::Error::other)?;
    Ok((!created).then_some("repo init declined"))
}

pub(super) fn confirm(diff: &str, prompt: &str, yes: bool) -> io::Result<bool> {
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    if !diff.is_empty() {
        writeln!(stdout, "{diff}")?;
        stdout.flush()?;
    }
    if yes || !stdin.is_terminal() {
        return Ok(yes);
    }
    write!(stdout, "{prompt}")?;
    stdout.flush()?;
    let mut answer = String::new();
    stdin.read_line(&mut answer)?;
    Ok(answer.trim_matches(js_whitespace).eq_ignore_ascii_case("y"))
}

fn run_host(args: &ArgMatches) -> Result<Outcome, String> {
    let cwd = env::current_dir().map_err(|e| e.to_string())?;
    let home = env::var_os("HOME").map(PathBuf::from);
    let xdg = env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    let selected = args
        .try_get_one::<std::ffi::OsString>("config")
        .ok()
        .flatten()
        .filter(|path| !path.is_empty());
    let display_path = match selected {
        Some(path) => match path.to_str() {
            Some(path) => expand_path(path, home.as_deref(), &cwd),
            None => cwd.join(path),
        },
        None => config::default_config_path(home.as_deref(), xdg.as_deref()),
    };
    let path = if let Some(path) = display_path.to_str() {
        expand_path(path, home.as_deref(), &cwd)
    } else {
        cwd.join(&display_path)
    };
    let parent = path
        .parent()
        .filter(|_| path.file_name().is_some())
        .ok_or("invalid config path")?;
    secure_directory(parent).map_err(|e| e.to_string())?;
    let safe_path = system_alias(&path);
    let created = write_template(&safe_path)
        .map_err(|error| format!("could not create config {}: {error}", path.display()))?;
    let metadata = fs::symlink_metadata(&safe_path).map_err(|e| e.to_string())?;
    if !metadata.is_file() {
        return Err(format!("unsafe engine file: {}", path.display()));
    }
    let mut text = String::new();
    let mut file = fs::File::open(&safe_path).map_err(|e| e.to_string())?;
    let opened = file.metadata().map_err(|e| e.to_string())?;
    if !opened.is_file() || (metadata.dev(), metadata.ino()) != (opened.dev(), opened.ino()) {
        return Err(format!("config changed: {}", path.display()));
    }
    file.read_to_string(&mut text).map_err(|e| e.to_string())?;
    config::parse_config(&text, home.as_deref(), &cwd).map_err(|e| e.to_string())?;
    let label = if created { "created" } else { "existing" };
    let mut stdout = format!("{label} {}\n", display_path.display());
    if let Some(warning) = gh_warning(&cwd)? {
        stdout.push_str(&format!("warn gh auth warning: {warning}\n"));
    }
    Ok(Outcome::stdout(stdout, 0))
}

fn write_template(path: &Path) -> io::Result<bool> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let parent = path.parent().expect("config parent");
    for _ in 0..32 {
        let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
        let temporary = parent.join(format!(".revu-init-{}-{sequence}.tmp", std::process::id()));
        let mut file = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&temporary)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        };
        let result = (|| {
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
            file.write_all(DEFAULT_CONFIG.as_bytes())?;
            let opened = file.metadata()?;
            let staged = fs::symlink_metadata(&temporary)?;
            if !staged.is_file() || (opened.dev(), opened.ino()) != (staged.dev(), staged.ino()) {
                return Err(io::Error::other("config template staging file changed"));
            }
            match fs::hard_link(&temporary, path) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
                Err(error) => Err(error),
            }
        })();
        if let (Ok(opened), Ok(staged)) = (file.metadata(), fs::symlink_metadata(&temporary))
            && (opened.dev(), opened.ino()) == (staged.dev(), staged.ino())
        {
            fs::remove_file(&temporary)?;
        }
        return result;
    }
    Err(io::Error::other("could not stage config template"))
}

fn system_alias(path: &Path) -> PathBuf {
    if cfg!(target_os = "macos") {
        for prefix in ["/tmp", "/var"] {
            if let Ok(rest) = path.strip_prefix(prefix) {
                return Path::new("/private")
                    .join(prefix.trim_start_matches('/'))
                    .join(rest);
            }
        }
    }
    path.to_owned()
}

fn secure_directory(path: &Path) -> io::Result<()> {
    let mut ancestors: Vec<_> = path.ancestors().collect();
    ancestors.reverse();
    for ancestor in ancestors {
        match fs::symlink_metadata(ancestor) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                fs::DirBuilder::new().mode(0o700).create(ancestor)?;
            }
            Err(error) => return Err(error),
            Ok(metadata) if metadata.is_dir() => (),
            Ok(metadata)
                if metadata.is_symlink()
                    && system_alias(ancestor) != ancestor
                    && matches!(ancestor.to_str(), Some("/tmp" | "/var")) => {}
            Ok(metadata) if metadata.is_symlink() => {
                return Err(io::Error::other(format!(
                    "unsafe symlink: {}",
                    ancestor.display()
                )));
            }
            Ok(_) => {
                return Err(io::Error::other(format!(
                    "unsafe engine directory: {}",
                    ancestor.display()
                )));
            }
        }
    }
    let path_for_open = system_alias(path);
    let expected = fs::symlink_metadata(&path_for_open)?;
    let directory = fs::File::open(&path_for_open)?;
    let opened = directory.metadata()?;
    if !expected.is_dir()
        || !opened.is_dir()
        || path.parent().is_none()
        || (expected.dev(), expected.ino()) != (opened.dev(), opened.ino())
    {
        return Err(io::Error::other(format!(
            "unsafe engine directory: {}",
            path.display()
        )));
    }
    directory.set_permissions(fs::Permissions::from_mode(0o700))
}

fn gh_warning(cwd: &Path) -> Result<Option<String>, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let cancel = CancellationToken::new();
    match runtime.block_on(SystemProcess.run(
        &["gh", "auth", "status"],
        ProcessOptions {
            cwd,
            git: false,
            timeout: Duration::from_secs(10),
            max_output_bytes: 16 * 1024,
            cancel: &cancel,
        },
    )) {
        Ok(result) if result.exit_code == 0 => Ok(None),
        Ok(result) => Ok(Some(
            [
                result.stderr.as_str(),
                result.stdout.as_str(),
                "not authenticated",
            ]
            .into_iter()
            .find(|line| !line.is_empty())
            .unwrap_or_default()
            .trim_matches(js_whitespace)
            .into(),
        )),
        Err(revu_engine::tools::process::ProcessError::Io) => {
            Err("Executable not found in $PATH: \"gh\"".into())
        }
        Err(_) => Ok(Some("could not check gh auth status".into())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::TestContext;

    #[test]
    fn admin_files_repo_init_reports_decline_to_helper_only() -> io::Result<()> {
        let sandbox = TestContext::new()?;
        let warning = run_repo_with(&sandbox.repo, |diff, path| {
            assert!(diff.starts_with(&format!("--- {}\n+++ {}\n", path.display(), path.display())));
            assert!(diff.contains("+revu: {}\n+"));
            assert!(!path.exists());
            Ok(false)
        })?;
        assert_eq!(warning, Some("repo init declined"));
        assert!(!sandbox.repo.join(".revu.yaml").exists());
        Ok(())
    }

    #[test]
    fn admin_files_repo_init_publishes_only_after_affirmative_preview() -> io::Result<()> {
        let sandbox = TestContext::new()?;
        let result = run_repo_with(&sandbox.repo, |diff, path| {
            assert!(diff.contains("+revu: {}\n+"));
            assert!(!path.exists());
            Ok(true)
        })?;
        assert_eq!(result, None);
        assert_eq!(fs::read(sandbox.repo.join(".revu.yaml"))?, b"$schema: https://raw.githubusercontent.com/Dev-Lab-Phuket/revu/main/docs/revu.schema.json\nrevu: {}\n");
        Ok(())
    }

    #[test]
    fn admin_files_repo_init_does_not_shadow_an_alias_created_at_prompt() -> io::Result<()> {
        let sandbox = TestContext::new()?;
        let alias = sandbox.repo.join(".coderabbit.yml");
        let err = run_repo_with(&sandbox.repo, |_, path| {
            assert!(!path.exists());
            fs::write(&alias, "competing configuration")?;
            Ok(true)
        })
        .unwrap_err();
        assert!(err.to_string().contains("run revu rules migrate"));
        assert_eq!(fs::read(alias)?, b"competing configuration");
        assert!(!sandbox.repo.join(".revu.yaml").exists());
        Ok(())
    }
}
