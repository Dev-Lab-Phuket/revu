use std::{ffi::OsStr, path::Path};

use revu_core::{child_env::ChildEnv, types::QmdStatus};
use revu_engine::{
    cli::local_repo::safe_repo_key,
    context::qmd::{QMD_TIMEOUT, QmdCollectionHealth, QmdOptions, QmdScope, collection_health},
    input::git::{Git, GitOptions},
};
use serde_json::Value;

use super::{CheckOutput, Configured};

pub(super) fn run(output: &mut CheckOutput, loaded: &Configured) {
    let context = &loaded.config["context"];
    if context["qmd"] == true {
        check(output, context, &loaded.cwd, &std::env::vars_os().collect());
    }
}

fn check(output: &mut CheckOutput, context: &Value, cwd: &Path, env: &ChildEnv) {
    let git = Git::new(env);
    let git_options = GitOptions {
        timeout: Some(QMD_TIMEOUT),
        ..Default::default()
    };
    let scope = safe_repo_key(&git, cwd, git_options)
        .map_err(|_| QmdStatus::Unmapped.into())
        .and_then(|repo| QmdScope::resolve(context, &git, cwd, Some(&repo), git_options, env));
    let scope = match scope {
        Ok(scope) => scope,
        Err(error) => {
            if let Some(dir) = error.project {
                let advice = if error.status == QmdStatus::Unmapped {
                    "no matching collections; check collection paths"
                } else {
                    "unavailable; check the project config and index.sqlite"
                };
                output.check(
                    "warn",
                    "qmd",
                    format_args!("project index {}: {advice}", dir.display()),
                );
            } else if error.status == QmdStatus::Unavailable {
                output.check("warn", "qmd", "cannot locate the main checkout; check Git");
            } else {
                output.check("warn", "qmd", "no trusted repository collection binding; check remote.origin.url and run revu qmd sync");
            }
            return;
        }
    };
    if let Some(dir) = scope.project() {
        output.check(
            "pass",
            "qmd",
            format_args!("project index {}", dir.display()),
        );
    } else {
        output.check("pass", "qmd", "home index");
    }
    let options = QmdOptions {
        scope: &scope,
        executable: OsStr::new("qmd"),
        env,
        timeout: QMD_TIMEOUT,
        cancelled: None,
    };
    for collection in scope.collections() {
        let label = format_args!("qmd:{collection}");
        match collection_health(&options, collection) {
            QmdCollectionHealth::Available(Some(count)) => {
                output.check(
                    "pass",
                    label,
                    format_args!("available ({count} indexed documents)"),
                );
            }
            QmdCollectionHealth::Available(None) => {
                output.check("pass", label, "available (document count unavailable)");
            }
            QmdCollectionHealth::Unavailable => {
                output.check(
                    "warn",
                    label,
                    if scope.project().is_some() {
                        "unavailable; check the QMD CLI and project index"
                    } else {
                        "unavailable; check the QMD CLI and host index, then run revu qmd sync"
                    },
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::{ChildLimits, TestContext, shell_fixture};
    use serde_json::json;
    use std::fs;

    #[test]
    fn doctor_qmd_reports_only_scoped_counts_and_health() {
        let fixture = TestContext::new().unwrap();
        let git = |args: &[&str]| {
            let args: Vec<_> = args.iter().map(OsStr::new).collect();
            let result = fixture
                .spawn_in("/usr/bin/git", &args, ChildLimits::default(), &fixture.repo)
                .unwrap()
                .output()
                .unwrap();
            assert!(result.status.success(), "{result:?}");
        };
        git(&["init", "-q", "--template="]);
        git(&[
            "remote",
            "add",
            "origin",
            "https://github.com/Owner/Repo.git",
        ]);
        let bin = fixture.root().join("bin");
        fs::create_dir(&bin).unwrap();
        let qmd = bin.join("qmd");
        shell_fixture(&qmd, r#"printf '%s\n' "$*" >> "$HOME/qmd-calls"
case "$*" in
  '--index index ls docs') printf '%s\n' '2 B  Jan 01 00:00  qmd://docs/private-filename-canary.md';;
  '--index index ls empty') printf '%s\n' 'No files found in collection: empty';;
  '--index index ls unknown-count') printf '%17000s' 'private listing canary';;
  '--index index collection show unknown-count') printf '%s\n' 'private path canary';;
  *) printf '%s\n' 'private error canary' >&2; exit 1;;
esac
"#).unwrap();
        let env = [
            (
                "PATH".into(),
                std::env::join_paths([bin.as_path(), Path::new("/usr/bin"), Path::new("/bin")])
                    .unwrap(),
            ),
            ("HOME".into(), fixture.home.clone().into_os_string()),
            (
                "XDG_CONFIG_HOME".into(),
                fixture.root().join("config").into_os_string(),
            ),
            (
                "XDG_CACHE_HOME".into(),
                fixture.root().join("cache").into_os_string(),
            ),
        ]
        .into();
        let index = fixture.root().join("cache/qmd/index.sqlite");
        fs::create_dir_all(index.parent().unwrap()).unwrap();
        fs::write(index, "").unwrap();
        let context = json!({"qmd": true, "qmd_collections": {
            "owner/repo": ["docs", "empty", "unknown-count", "missing"], "owner/foreign": ["foreign"]
        }});
        let mut output = CheckOutput::default();
        check(&mut output, &context, &fixture.repo, &env);
        assert_eq!(output.outcome.code, 0);
        let stdout = output.outcome.stdout;
        for expected in [
            "[pass] qmd:docs: available (1 indexed documents)",
            "[pass] qmd:empty: available (0 indexed documents)",
            "[pass] qmd:unknown-count: available (document count unavailable)",
            "[warn] qmd:missing: unavailable; check the QMD CLI and host index, then run revu qmd sync",
        ] {
            assert!(stdout.contains(expected), "{stdout}");
        }
        assert!(
            !stdout.contains("canary") && !stdout.contains("foreign"),
            "{stdout}"
        );
        let calls = fixture.home.join("qmd-calls");
        assert_eq!(
            fs::read_to_string(&calls)
                .unwrap()
                .lines()
                .collect::<Vec<_>>(),
            [
                "--index index ls docs",
                "--index index ls empty",
                "--index index ls unknown-count",
                "--index index collection show unknown-count",
                "--index index ls missing"
            ]
        );
        fs::remove_file(&calls).unwrap();
        git(&[
            "config",
            "--add",
            "remote.origin.url",
            "https://github.com/owner/foreign.git",
        ]);
        let mut output = CheckOutput::default();
        check(&mut output, &context, &fixture.repo, &env);
        assert!(
            output
                .outcome
                .stdout
                .contains("no trusted repository collection binding; check remote.origin.url and run revu qmd sync")
        );
        assert!(!calls.exists());
    }
}
