use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    thread,
};

use clap::ArgMatches;
use revu_core::child_env::ChildEnv;
use revu_engine::{
    context::snapshot::{
        SNAPSHOT_ANALYZER_VERSION, check_snapshot_analyzer, check_snapshot_source,
    },
    memory::{
        hindsight::{HindsightClient, HindsightOptions, render_review_bank},
        hindsight_enabled,
    },
    runner::routing::TrustedRoutes,
    stages::documentation::{Context7Options, DocumentationProvider, LookupStatus, probe_context7},
};

use super::{CheckOutput, Configured, concurrent::MAX_CHECKS, flag};

pub(super) fn run(output: &mut CheckOutput, loaded: &Configured, args: &ArgMatches) {
    let config = &loaded.config;
    let repos = config["repos"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let context = config["context"]["provider"].as_str().unwrap_or_default();
    let memory = config["memory"]["provider"].as_str().unwrap_or_default();
    output.check(
        "pass",
        "providers",
        format_args!("context={context}, memory={memory}"),
    );
    if context == "gitnexus" {
        let repos: Vec<_> = repos
            .iter()
            .map(|repo| {
                let path = repo["path"].as_str().unwrap_or_default();
                let on_disk =
                    revu_core::path::expand_path(path, loaded.home.as_deref(), &loaded.cwd);
                (path, on_disk)
            })
            .collect();
        gitnexus(output, &repos, &loaded.cwd, &env::vars_os().collect());
    }
    super::qmd::run(output, loaded);
    documentation(
        output,
        &config["documentation"],
        flag(args, "documentation_probe"),
        env::var("CONTEXT7_API_KEY").ok(),
        |key| {
            let provider = DocumentationProvider::new(Context7Options {
                enabled: true,
                api_key: Some(key),
                ..Context7Options::default()
            })
            .ok()?;
            let result = super::runtime().ok()?.block_on(probe_context7(&provider));
            Some((result.status, result.requests.attempted))
        },
    );
    if let Some(keys) = config["legacy_review_keys"].as_array() {
        let keys = keys
            .iter()
            .filter_map(serde_json::Value::as_str)
            .collect::<Vec<_>>();
        if !keys.is_empty() {
            output.check(
                "warn",
                "legacy-review-keys",
                format_args!(
                    "{} is deprecated; use inline_min_severity, nitpicks, max_inline",
                    keys.join(", ")
                ),
            );
        }
    }
    let runner = TrustedRoutes::from_config(config).check(&|name| env::var(name).ok());
    let status = if runner.is_ok() { "pass" } else { "fail" };
    if repos.iter().any(|repo| repo["fix_agent"] == true) {
        output.check(status, "fixer-backend", "backend=direct");
        let model = config["models"]["fixer"]
            .as_str()
            .or_else(|| config["models"]["correctness"].as_str())
            .unwrap_or_default();
        let detail = runner.as_ref().map_or_else(ToString::to_string, |()| {
            format!("direct fixer ({model}): host-scoped edit_file only")
        });
        output.check(status, "fix-agent", detail);
    }
    output.check(
        status,
        "runner",
        runner.map_or_else(|error| error.to_string(), |()| "direct configured".into()),
    );
}

/// Graphs exist only while a review runs, so report whether reviews can build
/// one: the shared analyzer once, then only the repositories that cannot.
fn gitnexus(output: &mut CheckOutput, repos: &[(&str, PathBuf)], cwd: &Path, env: &ChildEnv) {
    let mut checks = Vec::with_capacity(repos.len());
    // Reading every blob size is slow enough to notice across many checkouts.
    for batch in repos.chunks(MAX_CHECKS) {
        thread::scope(|scope| {
            let jobs: Vec<_> = batch
                .iter()
                .map(|(_, path)| {
                    scope.spawn(|| {
                        (
                            check_snapshot_analyzer(Some(path), env),
                            check_snapshot_source(path, env),
                        )
                    })
                })
                .collect();
            checks.extend(jobs.into_iter().map(|job| {
                job.join()
                    .unwrap_or((Err("check failed"), Err("check failed")))
            }));
        });
    }
    // One missing installation affects every repository, so report it once.
    let analyzer = checks
        .iter()
        .map(|(analyzer, _)| *analyzer)
        .reduce(Result::or)
        .unwrap_or_else(|| {
            let checkout = cwd.ancestors().find(|path| path.join(".git").exists());
            check_snapshot_analyzer(checkout, env)
        });
    match analyzer {
        Ok(()) => output.check(
            "pass",
            "gitnexus",
            format_args!("{SNAPSHOT_ANALYZER_VERSION} installed; each review builds its own graph"),
        ),
        Err(reason) => output.check(
            "warn",
            "gitnexus",
            format_args!(
                "reviews run without a graph: {reason}; install Node and GitNexus {SNAPSHOT_ANALYZER_VERSION} on PATH"
            ),
        ),
    }
    let installed = analyzer.is_ok();
    for ((path, _), (analyzer, source)) in repos.iter().zip(checks) {
        let mut warn = |detail| output.check("warn", format_args!("gitnexus:{path}"), detail);
        if let (true, Err(reason)) = (installed, analyzer) {
            warn(format!("reviews run without a graph: {reason}"));
        }
        match source {
            Ok(None) => (),
            Ok(Some(reason)) => warn(format!("no graph for reviews of current HEAD: {reason}")),
            Err(reason) => warn(format!("could not check graph support: {reason}")),
        }
    }
}

fn documentation(
    output: &mut CheckOutput,
    settings: &serde_json::Value,
    probe: bool,
    key: Option<String>,
    request: impl FnOnce(String) -> Option<(LookupStatus, u64)>,
) {
    if settings["enabled"] != true {
        output.check("warn", "documentation", "disabled");
        return;
    }
    let Some(key) = key.filter(|key| !key.is_empty()) else {
        output.check("warn", "documentation", "enabled; CONTEXT7_API_KEY missing");
        return;
    };
    if settings["packages"].as_array().is_none_or(Vec::is_empty) {
        output.check(
            "warn",
            "documentation",
            "enabled; key present; packages empty",
        );
    } else {
        output.check("pass", "documentation", "enabled; key present");
    }
    if probe {
        let (status, attempted) = request(key).unwrap_or((LookupStatus::Unavailable, 0));
        output.check(
            if status == LookupStatus::Ok {
                "pass"
            } else {
                "warn"
            },
            "documentation-probe",
            format_args!("status={}; requests={attempted}", status.as_str()),
        );
    }
}

pub(super) fn background_services(output: &mut CheckOutput, loaded: &Configured) {
    let config = &loaded.config;
    if hindsight_enabled(config) {
        let settings = &config["hindsight"];
        let url = settings["url"].as_str().unwrap_or_default();
        let template = settings["bank_template"].as_str().unwrap_or_default();
        let result = render_review_bank(template, "revu/doctor")
            .and_then(|bank| HindsightClient::new(HindsightOptions::new(url, &bank)));
        match result {
            Ok(client) => {
                let (ok, detail) = super::runtime().map_or_else(
                    |_| (false, "Hindsight runtime unavailable".into()),
                    |runtime| runtime.block_on(client.check()),
                );
                output.check(if ok { "pass" } else { "warn" }, "hindsight", detail);
            }
            Err(error) => output.check("warn", "hindsight", error),
        }
    }
    let data = loaded.home.as_ref().and_then(|home| {
        let file = fs::File::open(home.join("Library/LaunchAgents/com.revu.poll.plist")).ok()?;
        let mut text = String::new();
        file.take(1024 * 1024).read_to_string(&mut text).ok()?;
        Some(text)
    });
    match data {
        Some(text) if text.contains("<key>PATH</key>") => {
            output.check("pass", "launchd", "PATH captured")
        }
        Some(_) => output.check("warn", "launchd", "PATH missing"),
        None => output.check("warn", "launchd", "not installed"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::{ChildLimits, TestContext, shell_fixture};
    use serde_json::json;
    use std::{
        ffi::OsStr,
        os::unix::fs::{PermissionsExt, symlink},
    };

    #[test]
    fn doctor_gitnexus_reports_the_analyzer_once_and_only_unsupported_repos() {
        let fixture = TestContext::new().unwrap();
        let git = |cwd: &Path, args: &[&str]| {
            let args: Vec<_> = args.iter().map(OsStr::new).collect();
            let result = fixture
                .spawn_in("/usr/bin/git", &args, ChildLimits::default(), cwd)
                .unwrap()
                .output()
                .unwrap();
            assert!(result.status.success(), "{result:?}");
            String::from_utf8(result.stdout).unwrap().trim().to_owned()
        };
        // Every path shares one blob, which keeps the large fixtures cheap.
        let checkout = |name: &str, dirs: usize, files: usize, padding: usize| {
            let padding = "n".repeat(padding);
            let path = fixture.root().join(name);
            fs::create_dir(&path).unwrap();
            git(&path, &["init", "-q", "--template="]);
            fs::write(path.join("blob"), "x").unwrap();
            let blob = git(&path, &["hash-object", "-w", "blob"]);
            let index: String = (0..dirs)
                .flat_map(|dir| (0..files).map(move |file| (dir, file)))
                .map(|(dir, file)| format!("100644 {blob}\tdir{dir}/file{file}{padding}\n"))
                .collect();
            fs::write(path.join("index-info"), index).unwrap();
            git(
                &path,
                &[
                    "-c",
                    "alias.load=!git update-index --index-info < index-info",
                    "load",
                ],
            );
            git(
                &path,
                &[
                    "-c",
                    "user.name=Fixture",
                    "-c",
                    "user.email=fixture@example.invalid",
                    "commit",
                    "-q",
                    "-m",
                    "fixture",
                ],
            );
            path
        };
        let repos = [
            ("small", checkout("small", 1, 2, 0)),
            ("limit", checkout("limit", 100, 100, 0)),
            ("large", checkout("large", 73, 137, 0)),
            ("names", checkout("names", 1, 5_000, 200)),
            ("borrowed", checkout("borrowed", 1, 1, 0)),
            ("missing", fixture.root().join("missing")),
        ];
        let objects = fixture.root().join("small/.git/objects");
        fs::write(
            fixture.root().join("borrowed/.git/objects/info/alternates"),
            format!("{}\n", objects.display()),
        )
        .unwrap();

        let package = fixture.root().join("host-gitnexus");
        fs::create_dir_all(package.join("dist/cli")).unwrap();
        fs::create_dir_all(package.join("dist/core/lbug")).unwrap();
        fs::write(package.join("dist/core/lbug/schema.js"), "// schema").unwrap();
        fs::write(package.join("dist/cli/index.js"), "// entrypoint").unwrap();
        let manifest = |version: &str| {
            fs::write(
                package.join("package.json"),
                json!({"name": "gitnexus", "version": version}).to_string(),
            )
            .unwrap();
        };
        let executable = |bin: &Path, mode| {
            fs::set_permissions(bin.join("node"), fs::Permissions::from_mode(mode)).unwrap();
        };
        let install = |bin: &Path| {
            fs::create_dir_all(bin).unwrap();
            fs::write(bin.join("node"), "runtime").unwrap();
            executable(bin, 0o755);
            symlink(package.join("dist/cli/index.js"), bin.join("gitnexus")).unwrap();
        };
        let bin = fixture.root().join("bin");
        install(&bin);
        let repo_bin = repos[0].1.join("bin");
        install(&repo_bin);
        let report = |repos: &[(&str, PathBuf)], cwd: &Path, bin: &Path| {
            let env = [
                (
                    "PATH".into(),
                    env::join_paths([bin, Path::new("/usr/bin"), Path::new("/bin")]).unwrap(),
                ),
                ("HOME".into(), fixture.home.clone().into_os_string()),
            ]
            .into();
            let mut output = CheckOutput::default();
            gitnexus(&mut output, repos, cwd, &env);
            assert_eq!(output.outcome.code, 0);
            output.outcome.stdout
        };
        let unsupported = "\
[warn] gitnexus:large: no graph for reviews of current HEAD: 10001 tracked files (limit 10000)
[warn] gitnexus:names: no graph for reviews of current HEAD: 1342 KiB file list (limit 1024 KiB)
[warn] gitnexus:borrowed: no graph for reviews of current HEAD: Git object alternates are not supported
[warn] gitnexus:missing: could not check graph support: checkout path unavailable
";

        manifest(SNAPSHOT_ANALYZER_VERSION);
        // The installation matters even before any repository is configured.
        assert_eq!(
            report(&[], fixture.root(), &bin),
            "[pass] gitnexus: 1.6.12 installed; each review builds its own graph\n"
        );
        assert_eq!(
            report(&repos, fixture.root(), &bin),
            format!(
                "[pass] gitnexus: 1.6.12 installed; each review builds its own graph\n{unsupported}"
            )
        );
        // A checkout must not supply its own analyzer, even through an outside
        // target. Other repositories may still use it, as they do in reviews.
        assert_eq!(
            report(&repos, fixture.root(), &repo_bin),
            format!(
                "[pass] gitnexus: 1.6.12 installed; each review builds its own graph\n\
                 [warn] gitnexus:small: reviews run without a graph: snapshot installed Node/GitNexus unavailable\n{unsupported}"
            )
        );
        // Nor may it supply the Git executable that inspects it.
        shell_fixture(&repo_bin.join("git"), "exit 1\n").unwrap();
        for repos in [&repos[..1], &[]] {
            assert_eq!(
                report(repos, &fixture.root().join("small/dir0"), &repo_bin),
                "[warn] gitnexus: reviews run without a graph: snapshot installed Node/GitNexus unavailable; install Node and GitNexus 1.6.12 on PATH\n"
            );
        }
        for (version, mode, reason) in [
            (
                SNAPSHOT_ANALYZER_VERSION,
                0o644,
                "snapshot runtime is not executable",
            ),
            (
                "1.6.11",
                0o755,
                "snapshot unsupported analyzer output contract",
            ),
        ] {
            manifest(version);
            executable(&bin, mode);
            assert_eq!(
                report(&repos, fixture.root(), &bin),
                format!(
                    "[warn] gitnexus: reviews run without a graph: {reason}; install Node and GitNexus 1.6.12 on PATH\n{unsupported}"
                )
            );
        }
    }

    #[test]
    fn admin_state_documentation_probe_only_dispatches_when_enabled_keyed_and_selected() {
        for (enabled, keyed, selected) in [
            (false, true, true),
            (true, false, true),
            (true, true, false),
            (true, true, true),
        ] {
            let mut called = false;
            let mut checks = CheckOutput::default();
            documentation(
                &mut checks,
                &json!({"enabled": enabled, "packages": ["public"]}),
                selected,
                keyed.then(|| "fake-key".into()),
                |key| {
                    called = true;
                    assert_eq!(key, "fake-key");
                    let provider = DocumentationProvider::with_fixture(
                        Context7Options {
                            enabled: true,
                            api_key: Some(key),
                            ..Context7Options::default()
                        },
                        |path, query| {
                            assert!(path.ends_with("/search"));
                            assert!(query.iter().any(
                                |(_, value)| value.contains("react") || value.contains("React")
                            ));
                            Err(LookupStatus::Timeout)
                        },
                    )
                    .unwrap();
                    let result = super::super::runtime()
                        .unwrap()
                        .block_on(probe_context7(&provider));
                    Some((result.status, result.requests.attempted))
                },
            );
            assert_eq!(called, enabled && keyed && selected);
            assert_eq!(checks.outcome.code, 0);
            assert!(!checks.outcome.stdout.contains("fake-key"));
            assert_eq!(
                checks
                    .outcome
                    .stdout
                    .contains("[warn] documentation-probe: status=timeout; requests=1"),
                called
            );
        }
    }
}
