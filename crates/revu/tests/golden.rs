mod golden_harness;
mod pipeline_replay;
mod pull_golden;
mod service_golden;
mod tui_reference;
mod tui_support;
mod tui_viewer;

macro_rules! pipeline_case {
    ($test:ident, $name:literal, $pr:literal) => {
        #[test]
        fn $test() {
            pipeline_replay::run($name, $pr).unwrap_or_else(|error| panic!("{error:#}"));
        }
    };
}

pipeline_case!(pipeline_local_branch, "branch", false);
pipeline_case!(pipeline_local_staged, "staged", false);
pipeline_case!(pipeline_local_commit, "commit", false);
pipeline_case!(pipeline_local_changes, "changes", false);
pipeline_case!(pipeline_local_scan, "scan", false);
pipeline_case!(
    pipeline_local_walkthrough_disabled,
    "walkthrough-disabled",
    false
);
pipeline_case!(
    pipeline_local_walkthrough_malformed,
    "walkthrough-malformed",
    false
);
pipeline_case!(pipeline_pr_post, "post", true);
pipeline_case!(pipeline_local_enabled_stages, "local-stages", false);
pipeline_case!(pipeline_local_shadow_gate, "local-shadow-gate", false);
pipeline_case!(
    pipeline_local_pre_gate_no_cache,
    "local-pre-gate-no-cache",
    false
);
pipeline_case!(pipeline_pr_enabled_stages, "pr-stages", true);

#[test]
fn pipeline_pr_fixcheck_documentation() {
    pipeline_replay::pr_fixcheck().unwrap_or_else(|error| panic!("{error:#}"));
}

#[test]
fn pipeline_pr_selected_config_calibration() {
    pipeline_replay::pr_context(false).unwrap_or_else(|error| panic!("{error:#}"));
}

#[test]
fn pipeline_pr_graph_and_linked_reviewer_pack() {
    pipeline_replay::pr_context(true).unwrap_or_else(|error| panic!("{error:#}"));
}

macro_rules! pipeline_local_post_review {
    ($name:ident, $case:literal) => {
        #[test]
        fn $name() {
            pipeline_replay::local_post_review($case).unwrap_or_else(|error| panic!("{error:#}"));
        }
    };
}

pipeline_local_post_review!(pipeline_local_equivalence, "equivalence");
pipeline_local_post_review!(pipeline_local_cost_before_walkthrough, "before-walkthrough");
pipeline_local_post_review!(pipeline_local_cost_after_walkthrough, "after-walkthrough");
pipeline_local_post_review!(pipeline_local_abort_walkthrough, "abort-walkthrough");
pipeline_local_post_review!(pipeline_local_walkthrough_markup, "walkthrough-markup");
pipeline_local_post_review!(pipeline_local_failed_verification, "failed-verification");

macro_rules! local_review_case {
    ($test:ident, $case:literal) => {
        #[test]
        fn $test() {
            golden_harness::local::run($case).unwrap_or_else(|e| panic!("{e:#}"));
        }
    };
}

local_review_case!(local_review_branch_stream, "branch_stream");
local_review_case!(local_review_staged_json, "staged_json");
local_review_case!(local_review_commit_text, "commit_text");
local_review_case!(local_review_changes_stream, "changes_stream");
local_review_case!(local_review_staged_all_json, "staged_all_json");

#[test]
fn local_review_preflight_rejects_without_dispatch() {
    golden_harness::local_preflight::run();
}

#[test]
fn local_state_cache_cold_warm_fresh_and_disabled_match_typescript() {
    golden_harness::local::run_state_cache().unwrap_or_else(|error| panic!("{error:#}"));
}

#[test]
fn local_scan_required_state_and_lease_contention_match_typescript() {
    golden_harness::local_scan::diagnostics().unwrap_or_else(|error| panic!("{error:#}"));
}

#[cfg(unix)]
#[test]
fn local_review_signal_cancellation_exits_130_and_writes_one_terminal_event() {
    golden_harness::local::assert_cancellation(&["changes"], true).unwrap();
}

#[cfg(unix)]
#[test]
fn local_review_cancel_during_qmd_before_gate_dispatch() {
    golden_harness::local::assert_qmd_cancellation_before_gate().unwrap();
}

#[cfg(unix)]
#[test]
fn local_scan_signal_cancellation_exits_130_and_does_not_persist() {
    golden_harness::local::assert_cancellation(&["scan"], false).unwrap();
    golden_harness::local::assert_cancellation(&["scan", "--persist"], true).unwrap();
}

#[test]
fn bench_offline() {
    use revu_core::test_support::{ChildLimits, TestContext};
    use std::{ffi::OsStr, fs, path::Path};

    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden/bench_offline");
    let parity = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/bench");
    let ctx = TestContext::new().unwrap();
    ctx.git(&["init", "-b", "main"]).unwrap();
    ctx.git(&["remote", "add", "origin", "git@github.com:owner/repo.git"])
        .unwrap();
    let fake_bin = ctx.root().join("bin");
    fs::create_dir(&fake_bin).unwrap();
    let fake_gh = fake_bin.join("gh");
    revu_core::test_support::shell_fixture(&fake_gh, fs::read(parity.join("fake-gh.sh")).unwrap())
        .unwrap();
    let config = ctx.root().join("config.toml");
    fs::write(&config, "").unwrap();
    let db = parity.join("bench.db");
    fs::copy(parity.join("threads.json"), fake_bin.join("threads.json")).unwrap();
    let run = |name: &str, args: &[&str]| {
        let mut argv = vec![
            OsStr::new("-c"),
            OsStr::new(
                r#"cp "$1" "$REVU_STATE_PATH" || exit; export PATH="$2:$PATH"; shift 2; exec "$@""#,
            ),
            OsStr::new("bench-golden"),
            db.as_os_str(),
            fake_bin.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
            OsStr::new("--config"),
            config.as_os_str(),
            OsStr::new("bench"),
        ];
        argv.extend(args.iter().map(OsStr::new));
        let result = ctx
            .spawn_in("/bin/sh", &argv, ChildLimits::default(), &ctx.repo)
            .unwrap()
            .output()
            .unwrap();
        let expected = fixtures.join(name);
        let stdout = String::from_utf8(result.stdout)
            .unwrap()
            .replace(ctx.repo.canonicalize().unwrap().to_str().unwrap(), "<repo>");
        assert_eq!(
            stdout,
            fs::read_to_string(expected.join("stdout")).unwrap(),
            "{name} stdout; stderr: {}",
            String::from_utf8_lossy(&result.stderr),
        );
        assert_eq!(
            result.stderr,
            fs::read(expected.join("stderr")).unwrap(),
            "{name} stderr",
        );
        let status = fs::read_to_string(expected.join("status")).unwrap();
        assert_eq!(
            result.status.code(),
            Some(status.trim().parse().unwrap()),
            "{name} status",
        );
    };

    run("record", &["record", "7"]);
    let golden = ctx.repo.join(".revu/bench/owner/repo/7.yaml");
    let recorded = fs::read_to_string(&golden).unwrap();
    let stamp = recorded
        .lines()
        .find_map(|line| line.strip_prefix("captured_at: "))
        .expect("recorded YAML timestamp");
    assert!(stamp.ends_with('Z') && chrono::DateTime::parse_from_rfc3339(stamp).is_ok());
    assert_eq!(
        recorded.replacen(
            &format!("captured_at: {stamp}"),
            "captured_at: <timestamp>",
            1
        ),
        fs::read_to_string(fixtures.join("record/recorded.yaml")).unwrap(),
    );
    run("record-existing", &["record", "7"]);
    assert_eq!(fs::read_to_string(&golden).unwrap(), recorded);
    fs::copy(fixtures.join("score.yaml"), &golden).unwrap();
    run("score", &["score", "7", "--json"]);
    run("score-text", &["score", "7", "--run", "matching"]);
    for id in ["stale", "partial", "incomplete"] {
        run(id, &["score", "7", "--run", id, "--json"]);
    }
    fs::copy(
        fixtures.join("bounded.yaml"),
        golden.with_file_name("8.yaml"),
    )
    .unwrap();
    run("bounded", &["score", "8"]);
}

#[test]
fn auth_offline() {
    golden_harness::run_group("auth_offline").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn cli_help_runs() {
    golden_harness::run_group("cli_surface/help/runs").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn admin_files() {
    golden_harness::run_group("admin_files").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn ops_learnings() {
    golden_harness::run_group("ops_learnings").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn admin_state() {
    golden_harness::run_group("admin_state").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn admin_state_inspect_memory_diagnostics() {
    use revu_core::test_support::{ChildLimits, TestContext};
    use revu_engine::state::StateDb;
    use serde_json::{Value, json};
    use std::ffi::OsStr;

    let ctx = TestContext::new().unwrap();
    let stamp = "2099-01-02T00:00:00.000Z";
    let reviewer = json!({"fresh_submissions":2,"uncertain_submissions":1,
        "rendered_hits":{"review":3,"developer":1}});
    {
        let state = StateDb::open(&ctx.state).unwrap();
        let db = state.connection();
        db.execute("INSERT INTO runs(id, repo, mode, started_at) VALUES ('run-memory', 'o/r', 'branch', ?)", [stamp]).unwrap();
        let event = json!({"type":"memory.checkpoint",
            "stage":"memory-diagnostics:reviewer","counts":reviewer,
            "receipt":"private-receipt-sentinel"});
        db.execute(
            "INSERT INTO run_events VALUES ('run-memory', 0, ?)",
            [event.to_string()],
        )
        .unwrap();
    }
    let argv = [
        OsStr::new("-c"),
        OsStr::new(r#"export REVU_STATE_PATH="$1"; shift; exec "$@""#),
        OsStr::new("inspect-memory-golden"),
        ctx.state.as_os_str(),
        OsStr::new(env!("CARGO_BIN_EXE_revu")),
        OsStr::new("runs"),
        OsStr::new("inspect"),
        OsStr::new("run-memory"),
    ];
    let output = ctx
        .spawn("/bin/sh", &argv, ChildLimits::default())
        .unwrap()
        .wait_output()
        .unwrap();
    assert_eq!(output.status.code(), Some(0));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(!stdout.contains("private-receipt-sentinel"));
    let result: Value = serde_json::from_str(&stdout).unwrap();
    assert_eq!(result["schema"], 1);
    assert_eq!(
        result["memory_diagnostics"],
        json!({
            "recall":null,"reviewer":reviewer,"retention":null
        })
    );
    assert_eq!(
        result["events"],
        json!({"status":"available","capped":false,"rows":[]})
    );
}

fn vector(group: &str) -> serde_json::Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(group)
        .join("vectors.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn providers_context_tui_refuses_without_a_terminal() {
    golden_harness::run_group("providers_context").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn providers_context_uses_trusted_config_and_bridge() {
    use revu_core::{child_env::ChildEnv, config::parse_config};
    use revu_engine::{
        context::{GitContextProvider, snapshot::SnapshotPreparation},
        providers::build_context_provider,
    };
    use std::{
        path::Path,
        sync::{Arc, atomic::AtomicBool},
    };

    let cwd = Path::new("/");
    let config = parse_config("[context]\nprovider = 'gitnexus'\nqmd = true\n", None, cwd).unwrap();
    let env = ChildEnv::new();
    let cancelled = Arc::new(AtomicBool::new(false));
    let build = |config, snapshot, enabled, injected| {
        build_context_provider(config, &env, snapshot, cancelled.clone(), enabled, injected)
    };
    assert_eq!(config["context"]["qmd"], true);
    let configured = build(
        &config,
        Some(SnapshotPreparation::Unavailable("fixture unavailable")),
        true,
        None,
    );
    assert_eq!(configured.context.name(), "gitnexus");
    let result = configured
        .gitnexus_tools
        .unwrap()
        .run("impact", serde_json::json!({"symbol":"x"}))
        .unwrap();
    assert_eq!(result["ok"], false);
    let disabled = build(&config, None, false, None);
    assert_eq!(disabled.context.name(), "gitnexus");
    assert!(disabled.gitnexus_tools.is_none());
    let injected = build(
        &config,
        None,
        true,
        Some(Box::new(GitContextProvider::new(&env))),
    );
    assert_eq!(injected.context.name(), "git");
    assert!(injected.gitnexus_tools.is_none());
    let default = parse_config("", None, cwd).unwrap();
    let local = build(&default, None, true, None);
    assert_eq!(local.context.name(), "git");
    assert!(local.gitnexus_tools.is_none());
}

#[test]
fn providers_vcs_selects_gh_or_app_from_trusted_config() {
    use revu_core::{child_env::ChildEnv, config::parse_config};
    use revu_engine::{providers::build_github_vcs_provider, vcs::GhError};
    use std::path::Path;

    let cwd = Path::new("/");
    let make = |settings| {
        let config = parse_config(settings, None, cwd).unwrap();
        build_github_vcs_provider(
            &config,
            "unused-gh",
            &ChildEnv::new(),
            Some("invalid-repo"),
            None,
        )
    };
    assert!(
        make("").is_ok(),
        "ordinary gh ignores the App-only default repo"
    );
    assert!(matches!(
        make("[github]\nauth = 'app'\napp_id = 42\n"),
        Err(GhError::Invalid("repository"))
    ));
}

#[test]
fn providers_memory_docs_hindsight_constructor_falls_back_without_leaking_errors() {
    use revu_core::config::parse_config;
    use revu_engine::{
        memory::{file::FileMemory, learnings::LearningStore},
        providers::build_memory_provider,
    };

    let dir = revu_core::test_support::TestContext::new().unwrap();
    let path = dir.root().join("learnings.yaml");
    let config = parse_config("[memory]\nprovider = 'hindsight'\n", None, dir.root()).unwrap();
    let mut warning = String::new();
    let provider = build_memory_provider(
        &config,
        FileMemory::new(LearningStore::new(&path).unwrap()),
        "example/project",
        None,
        Some("synthetic private token\n"),
        |text| warning.push_str(text),
    );
    assert_eq!(provider.name(), "file");
    assert_eq!(provider.learning_store().path(), path);
    assert_eq!(
        warning,
        "memory fallback to file: Hindsight initialization failed"
    );
}

#[test]
fn repo_git_typescript_diff_hunks() {
    let fixture = vector("repo_git");
    let actual =
        revu_engine::diff::parse::parse_unified_diff(fixture["diff"].as_str().unwrap()).unwrap();
    assert_eq!(serde_json::to_value(actual).unwrap(), fixture["hunks"]);
}

#[test]
fn repo_rules_typescript_issue_identity_and_rule_slug() {
    use revu_core::rules::coderabbit::rule_id;
    use revu_core::scan::issues::{has_scan_issue_identity, scan_issue_marker};
    let fixture = vector("repo_rules");
    for case in fixture["identity"].as_array().unwrap() {
        let actual = scan_issue_marker(
            case["repo"].as_str().unwrap(),
            case["fingerprint"].as_str().unwrap(),
        );
        if let Some(expected) = case["marker"].as_str() {
            assert_eq!(actual.unwrap(), expected);
        } else {
            assert_eq!(
                actual.unwrap_err().to_string(),
                case["error"].as_str().unwrap()
            );
        }
    }
    for case in fixture["recognition"].as_array().unwrap() {
        assert_eq!(
            has_scan_issue_identity(case["body"].as_str().unwrap()),
            case["managed"].as_bool().unwrap()
        );
    }
    let rule = &fixture["rule"];
    assert_eq!(
        rule_id(
            serde_json::from_value(rule["source"].clone()).unwrap(),
            rule["path"].as_str().unwrap(),
            rule["instructions"].as_str().unwrap()
        ),
        rule["id"].as_str().unwrap()
    );
}

#[test]
fn direct_identity_cli_dispatch() {
    golden_harness::run_group("direct_identity").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn decisions_export() {
    golden_harness::run_group("decisions_export").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn decisions_export_canonical_state_and_calibration() {
    use revu_core::test_support::TestContext;
    use revu_engine::stages::decision_state::*;
    use serde_json::{Value, json};

    let fixture: Value =
        serde_json::from_str(include_str!("../../../parity/decisions/state.json")).unwrap();
    let instructions = fixture["instructions"].as_str().unwrap();
    let criteria = fixture["criteria"].as_object().unwrap();
    let version = fixture["version"].as_str().unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    for (index, case) in cases.iter().enumerate() {
        let actual = build_decision_state(
            case["source"].as_object().unwrap(),
            instructions,
            version,
            criteria,
        );
        assert_eq!(json!(actual), case["result"], "case {index}");
        if let Some(actual) = actual {
            assert_eq!(
                canonical_json(&json!(actual.state)),
                case["canonical"].as_str().unwrap(),
                "case {index}"
            );
            assert_eq!(canonical_json(&json!({"state": actual.state, "instructions": instructions, "criteria": criteria})).len(), case["bytes"].as_u64().unwrap() as usize);
        }
    }
    let context = TestContext::new().unwrap();
    let path = context.repo.join("decisions/calibration.json");
    assert!(read_decision_calibration(&context.repo).is_empty());
    std::fs::create_dir_all(&path).unwrap();
    assert!(read_decision_calibration(&context.repo).is_empty());
    std::fs::remove_dir(&path).unwrap();
    std::fs::write(&path, b"{").unwrap();
    assert!(read_decision_calibration(&context.repo).is_empty());
    let calibration = fixture["calibration"]
        .to_string()
        .replace("\"temperature\":0", "\"temperature\":1e400");
    std::fs::write(&path, calibration).unwrap();
    let rows = read_decision_calibration(&context.repo);
    assert_eq!(rows.len(), 1);
    assert_eq!(
        calibration_digest(&rows),
        fixture["calibration_digest"].as_str().unwrap()
    );
    let options = ["full".into(), "skip".into()];
    assert_eq!(
        calibration_for(&rows, "fixture-sidecar", "gate", &options, "v1"),
        rows.first()
    );
    assert!(calibration_for(&rows, "other-model", "gate", &options, "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "reply", &options, "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "gate", &options[..1], "v1").is_none());
    assert!(calibration_for(&rows, "fixture-sidecar", "gate", &options, "v2").is_none());
}
