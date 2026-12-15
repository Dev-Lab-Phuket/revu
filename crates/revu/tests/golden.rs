mod golden_harness;

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

fn vector(group: &str) -> serde_json::Value {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/golden")
        .join(group)
        .join("vectors.json");
    serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
}

#[test]
fn providers_context_later_command_remains_unimplemented() {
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
            cwd,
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
fn providers_vcs_public_constructor_implements_checkout_provider() {
    use revu_core::{child_env::ChildEnv, config::parse_config};
    use revu_engine::{providers::build_github_vcs_provider, vcs::VcsProvider};
    use std::path::Path;

    let cwd = Path::new("/");
    let config = parse_config("", None, cwd).unwrap();
    let provider =
        build_github_vcs_provider(&config, "unused-gh", &ChildEnv::new(), cwd, None, None)
            .expect("default provider should construct without invoking gh");
    let _: &dyn VcsProvider = &provider;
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
