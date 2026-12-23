//! Doctor dispatch, shared host configuration, and typed-decisions diagnostics.

use clap::ArgMatches;
use revu_core::config::{Config, default_config_dir, load_config};
use revu_engine::{
    runner::{
        codex_credentials::CredentialError,
        decision_factory::onnx_options,
        decision_onnx::{OnnxOptions, SessionLoader, native_loader, smoke_bundle},
        laya_bundle::{BundleStatus, DEFAULT_MODEL_DIR, inspect_bundle},
    },
    stages::{
        decision_coordinator::current_calibration,
        decision_state::{CALIBRATION_FILE, load_decision_calibration},
    },
};
use serde_json::Value;
use std::env;
use std::path::{Path, PathBuf};

use super::{Outcome, database_maintenance, doctor_codex, flag, runs, value};

mod concurrent;
mod discovery;
mod github;
mod probe;
mod progress;
mod qmd;
mod readiness;
mod state;

pub(super) use state::duration;

#[derive(Default)]
struct CheckOutput {
    outcome: Outcome,
}

impl CheckOutput {
    fn check(
        &mut self,
        status: &str,
        name: impl std::fmt::Display,
        detail: impl std::fmt::Display,
    ) {
        use std::fmt::Write as _;
        let _ = writeln!(self.outcome.stdout, "[{status}] {name}: {detail}");
        self.outcome.code |= u8::from(status == "fail");
    }

    fn append(&mut self, other: Outcome) {
        self.outcome.stdout.push_str(&other.stdout);
        self.outcome.stderr.push_str(&other.stderr);
        self.outcome.code |= other.code;
    }
}

pub(super) fn runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
}

pub(super) struct Configured {
    pub config: Config,
    pub home: Option<PathBuf>,
    pub cwd: PathBuf,
    pub config_dir: PathBuf,
}

pub(super) fn configured(args: &ArgMatches) -> Result<Configured, String> {
    #[cfg(test)]
    if let Some(paths) = TEST_PATHS.with(|paths| paths.borrow().clone()) {
        return configured_at(args, Some(paths.home), Some(paths.xdg), paths.cwd);
    }
    configured_at(
        args,
        env::var_os("HOME").map(PathBuf::from),
        env::var_os("XDG_CONFIG_HOME").map(PathBuf::from),
        env::current_dir().map_err(|error| error.to_string())?,
    )
}

fn configured_at(
    args: &ArgMatches,
    home: Option<PathBuf>,
    xdg: Option<PathBuf>,
    cwd: PathBuf,
) -> Result<Configured, String> {
    let path = args
        .try_get_one::<std::ffi::OsString>("config")
        .ok()
        .flatten()
        .map(Path::new);
    let expanded = path.and_then(|path| Some(home.as_ref()?.join(path.strip_prefix("~").ok()?)));
    let path = expanded.as_deref().or(path);
    let config = load_config(path, home.as_deref(), xdg.as_deref(), &cwd)
        .map_err(|error| error.to_string())?;
    let config_dir = path.map_or_else(
        || default_config_dir(home.as_deref(), xdg.as_deref()),
        |path| path.parent().unwrap_or_else(|| Path::new("")).to_owned(),
    );
    Ok(Configured {
        config,
        home,
        cwd,
        config_dir,
    })
}

impl Configured {
    pub(super) fn codex_home(&self) -> Result<PathBuf, CredentialError> {
        let home = self.home.as_deref().ok_or(CredentialError::Storage)?;
        if !home.is_absolute() {
            return Err(CredentialError::Path);
        }
        home.canonicalize().map_err(|_| CredentialError::Storage)
    }
}

pub(super) fn run(args: &ArgMatches) -> Outcome {
    run_checks(args, &progress::Progress::default())
}

pub(super) fn run_interactive(args: &ArgMatches) -> Outcome {
    run_checks(args, &progress::Progress::start())
}

fn run_checks(args: &ArgMatches, progress: &progress::Progress) -> Outcome {
    let mut output = CheckOutput::default();
    let model = value(args, "model_probe");
    let loaded = configured(args);
    #[cfg(test)]
    let test_paths = TEST_PATHS.with(|slot| slot.borrow().clone());
    let gh = "gh";
    let state_path = None;
    let temporary = env::temp_dir();
    #[cfg(test)]
    let (gh, state_path, temporary) = match &test_paths {
        Some(paths) => (
            paths.gh.to_str().expect("UTF-8 fixture gh path"),
            Some(paths.state.as_path()),
            paths.cwd.clone(),
        ),
        None => (gh, state_path, temporary),
    };
    #[cfg(not(test))]
    let host_home = env::var_os("HOME").map(PathBuf::from);
    #[cfg(test)]
    let host_home = test_paths
        .as_ref()
        .map(|paths| paths.home.clone())
        .or_else(|| env::var_os("HOME").map(PathBuf::from));
    let home = loaded
        .as_ref()
        .ok()
        .and_then(|loaded| loaded.home.as_deref())
        .or(host_home.as_deref());
    let host_cwd = env::current_dir().ok();
    #[cfg(test)]
    let host_cwd = test_paths
        .as_ref()
        .map(|paths| paths.cwd.clone())
        .or(host_cwd);
    let cwd = loaded
        .as_ref()
        .ok()
        .map(|loaded| loaded.cwd.as_path())
        .or(host_cwd.as_deref());
    let repository = cwd.and_then(|cwd| cwd.ancestors().find(|path| path.join(".git").exists()));
    let home_canonical = home
        .filter(|path| path.is_absolute())
        .and_then(|path| path.canonicalize().ok());
    progress.set("Checking local credentials", None);
    output.append(doctor_codex::auth_checks(
        home_canonical.as_deref(),
        repository,
    ));
    match &loaded {
        Ok(loaded) => {
            let repos = loaded.config["repos"].as_array().map_or(0, Vec::len);
            output.check("pass", "config", format_args!("loaded {repos} repos"));
            progress.set("Checking Codex endpoints", None);
            let mut codex = doctor_codex::run(args, loaded);
            let codex_model = if let Some(start) = codex.stdout.find("[fail] model-probe:") {
                Some(codex.stdout.split_off(start))
            } else {
                None
            };
            output.append(codex);
            progress.set("Checking decision models", None);
            let decisions = &loaded.config["decisions"];
            let options = onnx_options(decisions, loaded.home.as_deref(), &loaded.cwd);
            output
                .outcome
                .stdout
                .push_str(&check_calibration(&loaded.config_dir));
            output
                .outcome
                .stdout
                .push_str(&check(decisions, options, flag(args, "deep")));
            progress.set("Checking local tools", None);
            readiness::run(&mut output, loaded, args);
            let endpoint_selected = args.get_many::<String>("endpoint").is_some();
            match runtime() {
                Ok(runtime) => runtime.block_on(async {
                    discovery::run(&mut output, &loaded.config, progress).await;
                    if model.is_none() || endpoint_selected {
                        progress.set("Checking GitHub access", None);
                        github::run(&mut output, loaded, gh, progress).await;
                    }
                }),
                Err(_) if model.is_none() || endpoint_selected => {
                    output.check("fail", "gh", "gh runtime unavailable")
                }
                Err(_) => (),
            }
            if let Some(model) = model.filter(|_| !endpoint_selected) {
                if let Some(refusal) = codex_model {
                    output.outcome.stdout.push_str(&refusal);
                } else {
                    progress.set("Checking model response", None);
                    probe::run(&mut output, &loaded.config, model);
                }
            } else {
                progress.set("Checking background services", None);
                readiness::background_services(&mut output, loaded);
            }
        }
        Err(_) => output.check(
            "fail",
            "config",
            "Unable to load trusted revu configuration",
        ),
    }
    // Never open local accounting state for either flavor of model probe.
    if model.is_none() {
        progress.set("Checking stored runs", None);
        state::run(&mut output, home, state_path, &temporary);
    }
    output.outcome
}

fn check_calibration(config_dir: &Path) -> String {
    let path = config_dir.join(CALIBRATION_FILE);
    let display = path.display();
    match load_decision_calibration(&path) {
        Ok(rows) => {
            let (count, models) = current_calibration(&rows);
            format!(
                "[pass] decision-calibration: {display}; valid={}; current={count}; models={models}\n",
                rows.len()
            )
        }
        Err(error) => {
            let detail = error.to_string();
            let detail = if detail.encode_utf16().count() > 300 {
                format!(
                    "{}...",
                    String::from_utf16_lossy(&detail.encode_utf16().take(297).collect::<Vec<_>>())
                )
            } else {
                detail
            };
            format!("[warn] decision-calibration: {display}; valid=0; unavailable: {detail}\n")
        }
    }
}

pub(super) fn loader(check_runtime: bool) -> Result<SessionLoader, &'static str> {
    #[cfg(test)]
    if let Some(loader) = TEST_LOADER.with(|slot| slot.borrow().clone()) {
        return Ok(loader);
    }
    native_loader(check_runtime)
}

fn check(decisions: &Value, options: OnnxOptions, deep: bool) -> String {
    use std::fmt::Write as _;
    let backend = decisions["backend"].as_str().unwrap_or("off");
    if backend != "laya-onnx" {
        let extra = if backend == "laya-http" {
            "; ONNX not selected"
        } else {
            ""
        };
        return format!("[pass] decisions-onnx: backend={backend}{extra}\n");
    }
    let Some(dir) = &options.model_dir else {
        return "[warn] decisions-onnx: backend=laya-onnx; [decisions.onnx] unconfigured\n".into();
    };
    let loader = loader(true);
    let is_default = decisions["onnx"]["model_dir"].as_str() == Some(DEFAULT_MODEL_DIR);
    let bundle = inspect_bundle(Some(dir), is_default);
    let status = if matches!(bundle, BundleStatus::Valid(_)) && loader.is_ok() {
        "pass"
    } else {
        "warn"
    };
    let mut output = format!(
        "[{status}] decisions-onnx: backend=laya-onnx; dir={}",
        dir.display()
    );
    let _ = write!(output, "; bundle={}", bundle.as_str());
    if let BundleStatus::Valid(bundle) = &bundle {
        let manifest = bundle.manifest();
        let _ = write!(
            output,
            "; model={}; max_len={}",
            manifest.model_id, manifest.max_len
        );
    }
    match &loader {
        Ok(_) => output.push_str("; sdk=available; laya=available; runtime=available"),
        Err(error) => {
            let _ = write!(output, "; sdk=unavailable; {error}");
        }
    }
    let worker = decisions["onnx"]["worker"].as_str().unwrap_or("auto");
    let _ = writeln!(output, "; worker={worker}; memory≈2GB");
    if let (true, BundleStatus::Valid(_), Ok(loader)) = (deep, bundle, loader) {
        let (status, detail) = match smoke_bundle(options, loader) {
            Ok(Some(latency)) => (
                "pass",
                format!("smoke=valid; latency_ms={}", latency.round()),
            ),
            Ok(None) => ("warn", "smoke=unavailable".into()),
            Err(_) => ("warn", "smoke=failed; local ONNX smoke check failed".into()),
        };
        let _ = writeln!(output, "[{status}] decisions-onnx-deep: {detail}");
    }
    output
}

#[cfg(test)]
#[derive(Clone)]
struct TestPaths {
    home: PathBuf,
    xdg: PathBuf,
    cwd: PathBuf,
    gh: PathBuf,
    state: PathBuf,
}

#[cfg(test)]
thread_local! {
    static TEST_LOADER: std::cell::RefCell<Option<SessionLoader>> = const { std::cell::RefCell::new(None) };
    static TEST_PATHS: std::cell::RefCell<Option<TestPaths>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::fs;
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    use revu_core::test_support::TestContext;
    use revu_engine::runner::{
        decision_onnx::{NativeOutput, NativeSession},
        laya_bundle::stage_bundle,
        laya_protocol::DecisionQuestions,
    };
    use serde_json::{Map, json};

    use super::*;

    #[derive(Clone, Copy)]
    enum Response {
        Valid,
        Invalid,
        Exception,
        Conflict,
    }

    struct Fake {
        response: Response,
        closes: Arc<AtomicUsize>,
        dest: PathBuf,
    }

    impl NativeSession for Fake {
        fn infer(
            &mut self,
            state: &Map<String, Value>,
            questions: &DecisionQuestions,
        ) -> Result<NativeOutput, String> {
            assert_eq!(*state, json!({"files": []}).as_object().unwrap().clone());
            assert_eq!(
                questions["smoke"].instructions(),
                "Return whether this fixed empty decision payload needs review."
            );
            if matches!(self.response, Response::Exception) {
                return Err("fake runtime error".into());
            }
            if matches!(self.response, Response::Conflict) {
                fs::create_dir(&self.dest).unwrap();
                fs::write(self.dest.join("owner"), "competitor").unwrap();
            }
            let body = if matches!(self.response, Response::Invalid) {
                json!({"answers": {}})
            } else {
                json!({"answers": {"smoke": {"noul": 0.0}}})
            };
            Ok(NativeOutput {
                body,
                input_tokens: Some(10),
            })
        }
        fn close(&mut self) -> Result<(), String> {
            self.closes.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
    }

    fn evaluate(ctx: &TestContext, args: &[&str], response: Response, dest: &Path) -> Outcome {
        let closes = Arc::new(AtomicUsize::new(0));
        let counter = closes.clone();
        let dest = dest.to_owned();
        let loads = Arc::new(AtomicUsize::new(0));
        let load_counter = loads.clone();
        let expected_threads = if args.contains(&"doctor") { 2 } else { 4 };
        TEST_LOADER.with(|slot| {
            slot.replace(Some(Arc::new(move |bundle, threads| {
                assert_eq!(
                    bundle.manifest().model_id,
                    "laya-onnx:typed-decisions@07f6b4269962"
                );
                assert_eq!(threads, expected_threads);
                load_counter.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(Fake {
                    response,
                    closes: counter.clone(),
                    dest: dest.clone(),
                }))
            })));
        });
        let gh = ctx.root().join("fixture-gh");
        revu_core::test_support::shell_fixture(&gh, "exit 0\n").unwrap();
        TEST_PATHS.with(|paths| {
            paths.replace(Some(TestPaths {
                home: ctx.home.clone(),
                xdg: ctx.xdg_config.clone(),
                cwd: ctx.repo.clone(),
                gh,
                state: ctx.state.clone(),
            }));
        });
        let outcome = crate::cli::evaluate(
            std::iter::once("revu")
                .chain(args.iter().copied())
                .map(OsString::from),
            false,
            false,
        );
        TEST_PATHS.with(|paths| paths.replace(None));
        TEST_LOADER.with(|slot| slot.replace(None));
        assert_eq!(closes.load(Ordering::SeqCst), loads.load(Ordering::SeqCst));
        outcome
    }

    fn fixture_source(root: &Path) {
        let data: Value =
            serde_json::from_str(include_str!("../../../../parity/decisions/bundle.json")).unwrap();
        let manifest: Value = serde_json::from_str(include_str!(
            "../../../../parity/decisions/bundle-manifest.json"
        ))
        .unwrap();
        fs::create_dir_all(root.join("tokenizer")).unwrap();
        for (name, bytes) in data["artifacts"].as_object().unwrap() {
            fs::write(root.join(name), bytes.as_str().unwrap()).unwrap();
        }
        fs::write(
            root.join("manifest.json"),
            json!({"exporter_commit":"abcdef1", "revision":"1234567", "files":manifest["files"]})
                .to_string(),
        )
        .unwrap();
    }

    fn config(ctx: &TestContext, dest: &Path) -> PathBuf {
        let path = ctx.root().join("onnx.toml");
        fs::write(&path, format!("[decisions]\nbackend = 'laya-onnx'\n[decisions.onnx]\nmodel_dir = '{}'\nthreads = 2\n", dest.display())).unwrap();
        path
    }

    #[test]
    fn decisions_bundle_doctor_deep_command_fake_checks_pass_and_warn() {
        let ctx = TestContext::new().unwrap();
        let source = ctx.root().join("source");
        let dest = ctx.root().join("installed");
        fixture_source(&source);
        stage_bundle(&source, &dest).unwrap().publish().unwrap();
        let config = config(&ctx, &dest);
        let args = ["--config", config.to_str().unwrap(), "doctor", "--deep"];
        for response in [Response::Valid, Response::Invalid, Response::Exception] {
            let result = evaluate(&ctx, &args, response, &dest);
            assert_eq!(
                result.code, 1,
                "unconfigured Direct runner must fail: {}",
                result.stdout
            );
            assert!(
                result
                    .stdout
                    .contains("[fail] runner: no direct models configured")
            );
            assert!(
                result
                    .stdout
                    .contains("[pass] decisions-onnx: backend=laya-onnx")
            );
            assert!(result.stdout.contains("bundle=valid; model=laya-onnx:typed-decisions@07f6b4269962; max_len=2048; sdk=available"));
            assert!(result.stdout.contains("[pass] gh: gh ok"));
            assert!(result.stdout.contains("[pass] accounting:"));
            assert!(ctx.state.is_file());
            if matches!(response, Response::Valid) {
                assert!(
                    result
                        .stdout
                        .contains("[pass] decisions-onnx-deep: smoke=valid; latency_ms=")
                );
            } else {
                assert!(
                    result
                        .stdout
                        .contains("[warn] decisions-onnx-deep: smoke=unavailable")
                );
                assert!(!result.stdout.contains("[pass] decisions-onnx-deep"));
            }
        }
    }

    #[test]
    fn decisions_bundle_setup_command_rejects_invalid_source_or_options() {
        let ctx = TestContext::new().unwrap();
        let source = ctx.root().join("source");
        let dest = ctx.root().join("configured");
        let cfg = config(&ctx, &dest);
        let prefix = ["--config", cfg.to_str().unwrap(), "decisions", "setup"];
        let expect = |suffix: &[&str], message: &str| {
            let args = [&prefix[..], suffix].concat();
            let result = evaluate(&ctx, &args, Response::Valid, &dest);
            assert_ne!(result.code, 0);
            assert!(result.stdout.is_empty());
            assert!(result.stderr.contains(message), "{}", result.stderr);
            assert!(!dest.exists());
        };
        let source_arg = source.to_str().unwrap();
        expect(&["--backend", "laya-onnx"], "--from");
        let args = ["--backend", "laya-onnx", "--from", source_arg];
        expect(&args, "local Laya source");
        fs::create_dir(&source).unwrap();
        expect(&args, "requires manifest.json");
        fs::write(source.join("manifest.json"), "{").unwrap();
        expect(&args, "requires manifest.json");
        fs::write(source.join("manifest.json"), "{}").unwrap();
        expect(&args, "requires usable exporter commit and model revision");
        fixture_source(&source);
        let result = evaluate(
            &ctx,
            &[&prefix[..], &args[..]].concat(),
            Response::Valid,
            &dest,
        );
        assert_eq!(result.code, 0, "{}", result.stderr);
        assert!(dest.join("revu-model.json").is_file());
    }

    #[test]
    fn decisions_bundle_setup_command_smoke_controls_atomic_publication() {
        for response in [
            Response::Valid,
            Response::Invalid,
            Response::Exception,
            Response::Conflict,
        ] {
            let ctx = TestContext::new().unwrap();
            let source = ctx.root().join("source");
            let configured = ctx.root().join("configured");
            let override_dir = ctx.root().join("override");
            fixture_source(&source);
            let cfg = config(&ctx, &configured);
            let mut args = vec![
                "--config",
                cfg.to_str().unwrap(),
                "decisions",
                "setup",
                "--backend",
                "laya-onnx",
                "--from",
                source.to_str().unwrap(),
            ];
            let dest = if matches!(response, Response::Conflict) {
                &configured
            } else {
                args.extend(["--model-dir", override_dir.to_str().unwrap()]);
                &override_dir
            };
            let result = evaluate(&ctx, &args, response, dest);
            if matches!(response, Response::Valid) {
                assert_eq!(result.code, 0, "{}", result.stderr);
                assert!(
                    result
                        .stdout
                        .contains("exporter_commit=abcdef1; revision=1234567")
                );
                assert!(
                    result
                        .stdout
                        .contains("verified=yes; model=laya-onnx:typed-decisions@07f6b4269962")
                );
                assert!(dest.join("revu-model.json").is_file());
                assert!(!configured.exists());
            } else {
                assert_eq!(result.code, 1);
                assert!(result.stdout.is_empty());
                if matches!(response, Response::Conflict) {
                    assert!(result.stderr.contains("destination already exists"));
                    assert_eq!(
                        fs::read_to_string(dest.join("owner")).unwrap(),
                        "competitor"
                    );
                    assert!(!dest.join("revu-model.json").exists());
                } else {
                    assert!(
                        result
                            .stderr
                            .contains("Laya smoke test returned no valid answer")
                    );
                    assert!(!dest.exists());
                }
            }
            assert!(!fs::read_dir(ctx.root()).unwrap().any(|entry| {
                entry
                    .unwrap()
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".revu-laya-")
            }));
        }
    }
}
