use revu_core::config::{
    apply_repo_runtime_overrides, load_config, parse_config, repo_runtime_overrides_with,
    resolve_repo_runtime_config,
};
use serde_json::{Value, json};
use std::io;
use std::path::Path;

#[test]
fn base_config_ignores_non_finite_toml_in_unknown_keys_only() {
    let root = Path::new("/revu-oracle");
    let config = parse_config(
        "[extra]\nvalue = inf\n[nested]\nvalues = [nan, -inf]",
        None,
        root,
    )
    .unwrap();
    assert_eq!(config["review"]["profile"], "standard");
    assert!(config.get("extra").is_none());
    assert!(parse_config("[review]\nsamples = inf", None, root).is_err());
}

#[test]
fn base_config_all_reference_fields_survive_load_and_model_resolution() {
    use revu_core::{
        model_overrides::resolve_effective_models,
        types::{ModelStage, ModelStats},
    };
    let fixture = revu_core::test_support::TestContext::new().unwrap();
    let path = fixture.root().join("config.toml");
    let text = include_str!("fixtures/config-all.toml");
    std::fs::write(&path, text).unwrap();
    let config = load_config(Some(&path), Some(&fixture.home), None, &fixture.repo).unwrap();
    let raw: toml::Value = toml::from_str(text).unwrap();
    // Every explicit leaf must survive, except reference-derived or normalized fields.
    fn assert_fields(raw: &Value, resolved: &Value, path: &str) {
        match raw {
            Value::Object(fields) => {
                for (key, value) in fields {
                    let field = format!("{path}.{key}");
                    assert!(resolved.get(key).is_some(), "missing {field}");
                    assert_fields(value, &resolved[key], &field);
                }
            }
            Value::Array(items) if items.iter().all(Value::is_object) => {
                for (index, item) in items.iter().enumerate() {
                    assert_fields(item, &resolved[index], &format!("{path}[{index}]"));
                }
            }
            _ if matches!(
                path,
                ".review.inline_min_severity"
                    | ".review.max_inline"
                    | ".review.nitpicks"
                    | ".review_profile_explicit"
                    | ".review_explicit_overrides"
                    | ".profile_explicit_overrides.custom"
                    | ".legacy_review_keys"
                    | ".documentation.packages"
                    | ".checks.osv_packages"
            ) || path.starts_with(".repos[")
                && [".path", ".linked", ".authors", ".scan_fallback_owner"]
                    .iter()
                    .any(|key| path.ends_with(key)) => {}
            _ => assert_eq!(raw, resolved, "{path}"),
        }
    }
    assert_fields(&serde_json::to_value(raw).unwrap(), config.as_value(), "");
    assert_eq!(config["review"]["inline_min_severity"], "high");
    assert_eq!(config["review"]["max_inline"], 9);
    assert_eq!(config["review"]["nitpicks"], true);
    assert_eq!(config["review_profile_explicit"], true);
    assert_eq!(
        config["review_explicit_overrides"],
        json!([
            "samples",
            "chunk_max_files",
            "chunk_max_lines",
            "max_tool_reads",
            "reviewers"
        ])
    );
    assert_eq!(
        config["profile_explicit_overrides"]["custom"],
        config["review_explicit_overrides"]
    );
    assert_eq!(
        config["legacy_review_keys"],
        json!(["min_severity", "max_comments"])
    );
    assert_eq!(config["documentation"]["packages"], json!(["example"]));
    assert_eq!(config["checks"]["osv_packages"], json!(["@scope/name"]));
    assert_eq!(config["repos"][0]["authors"], json!(["author"]));
    assert_eq!(config["repos"][0]["scan_fallback_owner"], "Fixture");
    assert_eq!(config["repos"][0]["linked"][0], config["repos"][1]["path"]);
    let models = resolve_effective_models(&config, &ModelStats::new()).unwrap();
    assert_eq!(models[&ModelStage::Fixer], "sample/fix");
    assert_eq!(models.len(), 10);
}

#[test]
fn base_config_unknown_keys_match_reference_strictness() {
    let root = tempfile::tempdir().unwrap();
    let config = parse_config("extra=true\n[models]\nfixer='fixture/fix'\nextra=true\n[review]\nextra=true\n[profiles.custom]\nextra=true\n[[repos]]\npath='fixture'\nextra=true", None, root.path()).unwrap();
    assert_eq!(config["models"]["fixer"], "fixture/fix");
    for node in [
        config.as_value(),
        &config["models"],
        &config["review"],
        &config["profiles"]["custom"],
        &config["repos"][0],
    ] {
        assert!(node.get("extra").is_none());
    }
    for table in [
        "engine",
        "engine.direct",
        "retention",
        "checks",
        "webhook",
        "github",
        "review.samples",
        "review.reviewer_effort",
        "review.task_timeout_ms",
        "review.max_turns",
        "decisions",
        "decisions.onnx",
        "decisions.gate",
        "decisions.second_sample",
        "decisions.verify_prefilter",
        "decisions.reply",
    ] {
        let error = parse_config(&format!("[{table}]\nextra=true"), None, root.path()).unwrap_err();
        assert_eq!(error.to_string(), format!("{table}.extra: unknown key"));
    }
    for extra in [
        "[prices.fixture]\ninput=1\noutput=1\nextra=true",
        "[engine.direct.endpoints.fixture]\ntransport='openai-compatible'\nbase_url='http://localhost'\nextra=true",
        "[engine.direct.endpoints.fixture]\ntransport='openai-codex'\nextra=true",
        "[engine.direct.endpoints.fixture]\ntransport='anthropic'\nbase_url='http://localhost'\nmax_tokens=20000\n[engine.direct.endpoints.fixture.thinking_budgets]\nextra=true",
    ] {
        assert!(
            parse_config(extra, None, root.path())
                .unwrap_err()
                .to_string()
                .ends_with("extra: unknown key")
        );
    }
}

#[test]
fn base_config_reference_review_spread_and_positive_numbers() {
    let root = tempfile::tempdir().unwrap();
    let config = parse_config(
        "review=42\n[fix]\nmax_cost_usd=1e-310\n[webhook]\nmax_command_age_hours=1e-310",
        None,
        root.path(),
    )
    .unwrap();
    assert_eq!(config["review"]["profile"], "standard");
    assert_eq!(config["fix"]["max_cost_usd"].as_f64(), Some(1e-310));
    assert_eq!(
        config["webhook"]["max_command_age_hours"].as_f64(),
        Some(1e-310)
    );
    for text in [
        "[fix]\nmax_cost_usd=0",
        "[webhook]\nmax_command_age_hours=0",
    ] {
        assert!(parse_config(text, None, root.path()).is_err());
    }
}

#[test]
fn base_config_oracle() {
    let root = Path::new("/revu-oracle");
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../../../parity/vectors/identity/config.json")).unwrap();
    for mut case in vectors {
        let result = parse_config(case["toml"].as_str().unwrap(), None, root);
        if case.get("error").is_some() {
            assert!(result.is_err(), "{}", case["name"]);
        } else {
            // Historical capture predates removal of developer-bank settings.
            if let Some(section) = case["result"]["hindsight"].as_object_mut() {
                section.remove("recall_dev_bank");
                section.remove("dev_bank_bindings");
            }
            assert_eq!(
                result.unwrap().as_value(),
                &case["result"],
                "{}",
                case["name"]
            );
        }
    }
}

#[test]
fn base_config_discovery_and_runtime_boundaries() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let home = root.join("home");
    let xdg = root.join("xdg");
    for (dir, data) in [
        (home.join(".config/revu"), "[review]\nmax_inline=7"),
        (xdg.join("revu"), "[review]\nmax_inline=8"),
    ] {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("config.toml"), data).unwrap();
    }
    assert_eq!(
        load_config(None, Some(&home), None, root).unwrap()["review"]["max_inline"],
        7
    );
    assert_eq!(
        load_config(None, Some(&home), Some(&xdg), root).unwrap()["review"]["max_inline"],
        8
    );
    let missing = root.join("missing.toml");
    assert_eq!(
        load_config(Some(&missing), Some(&home), Some(&xdg), root).unwrap()["review"]["max_inline"],
        100
    );
    assert!(!missing.exists());

    for yaml in ["", "revu:", "revu: false", "revu: hi"] {
        let out = repo_runtime_overrides_with(|name| {
            Ok(match name {
                ".revu.yaml" => Some(yaml.into()),
                ".revu.yml" => Some("revu: {scan: true}".into()),
                _ => None,
            })
        });
        assert_eq!(out.overrides, json!({}));
        assert_eq!(out.diagnostics, [".revu.yaml: ignored .revu.yml"]);
    }
    for yaml in ["revu: [", "revu: {nitpicks: 'false'}"] {
        let out =
            repo_runtime_overrides_with(|name| Ok((name == ".revu.yaml").then(|| yaml.into())));
        assert!(out.diagnostics[0].starts_with(".revu.yaml: revu ignored:"));
    }
    let blocked = repo_runtime_overrides_with(|_| {
        Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "fixture permission",
        ))
    });
    assert_eq!(
        blocked.diagnostics,
        ["Repo config ignored: fixture permission"]
    );
    let rabbit = repo_runtime_overrides_with(|name| {
        Ok((name == ".coderabbit.yml").then(|| "revu: {scan: true}".into()))
    });
    assert_eq!(rabbit.overrides, json!({}));
    let selected = repo_runtime_overrides_with(|name| {
        Ok((name == ".revu.yml")
            .then(|| "revu: {scan: false, ignore: [], engine: {direct: {}}}".into()))
    });
    let effective = apply_repo_runtime_overrides(
        Some(&json!({"path":root,"scan":true,"ignore":["old"]})),
        root,
        &selected.overrides,
    )
    .unwrap()
    .unwrap();
    assert_eq!(effective["scan"], false);
    assert_eq!(effective["ignore"], json!([]));
    assert!(effective.get("engine").is_none());
}

#[test]
fn fix_verify_image_is_host_only() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let config = parse_config(
        "[[repos]]\npath='fixture'\nfix_verify='cargo test'\nfix_verify_image='checks:local'",
        None,
        root,
    )
    .unwrap();
    let host = &config["repos"][0];
    assert_eq!(host["fix_verify_image"], "checks:local");
    let default = parse_config("[[repos]]\npath='fixture'", None, root).unwrap();
    assert!(default["repos"][0].get("fix_verify_image").is_none());
    assert!(
        parse_config(
            "[[repos]]\npath='fixture'\nfix_verify_image=true",
            None,
            root
        )
        .is_err()
    );
    for file in [".revu.yaml", ".revu.yml", ".coderabbit.yaml"] {
        let runtime = repo_runtime_overrides_with(|name| {
            Ok((name == file).then(|| {
                "revu: {fix_verify: evil, fix_verify_image: 'evil:latest', fix_agent: true}".into()
            }))
        });
        assert_eq!(runtime.overrides, json!({}), "{file}");
        assert_eq!(
            apply_repo_runtime_overrides(Some(host), root, &runtime.overrides)
                .unwrap()
                .unwrap(),
            *host,
            "{file}"
        );
        assert!(
            apply_repo_runtime_overrides(None, root, &runtime.overrides)
                .unwrap()
                .is_none()
        );
    }
}

#[test]
fn legacy_developer_bank_settings_are_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let clean = "[memory]\nprovider = 'hindsight'\n[hindsight]\nenabled = true\n";
    let old = format!(
        "{clean}recall_dev_bank = true\n\
         [[hindsight.dev_bank_bindings]]\npath = '/checkout'\n\
         repo = 'Owner/Repo'\nbank = 'opencode::fixture'"
    );
    let load = |text| parse_config(text, None, dir.path()).unwrap();
    assert_eq!(load(&old), load(clean));
}

#[test]
fn base_config_yaml_selection_does_not_rewrite_and_resolves_profiles() {
    let fixture = revu_core::test_support::TestContext::new().unwrap();
    let primary = fixture.repo.join(".revu.yaml");
    let fallback = fixture.repo.join(".coderabbit.yaml");
    let host = parse_config("[profiles.local]", Some(&fixture.home), &fixture.repo).unwrap();
    let selected = "revu: {profile: local, nitpicks: false, ignore: []}\n";
    let rabbit = "revu: {profile: unknown, nitpicks: true}\n";
    std::fs::write(&primary, selected).unwrap();
    std::fs::write(&fallback, rabbit).unwrap();
    let (repo, diagnostics) = resolve_repo_runtime_config(&host, None, &fixture.repo).unwrap();
    let repo = repo.unwrap();
    assert_eq!(repo["profile"], "local");
    assert_eq!(repo["nitpicks"], false);
    assert_eq!(repo["ignore"], json!([]));
    assert_eq!(diagnostics, [".revu.yaml: ignored .coderabbit.yaml"]);
    assert_eq!(std::fs::read_to_string(&primary).unwrap(), selected);
    assert_eq!(std::fs::read_to_string(&fallback).unwrap(), rabbit);
    std::fs::remove_file(&primary).unwrap();
    assert_eq!(
        resolve_repo_runtime_config(&host, None, &fixture.repo).unwrap(),
        (None, vec![])
    );
    assert_eq!(std::fs::read_to_string(&fallback).unwrap(), rabbit);
}

#[test]
fn base_config_rejects_routes_and_canonical_links() {
    let root = Path::new("/revu-oracle");
    for (toml, marker) in [
        ("[engine]\nrunner='opencode'", "Remove engine.runner"),
        ("[engine.direct]\nunknown=true", "unknown key"),
        (
            "[engine.direct.endpoints.api]\ntransport='openai-compatible'\nbase_url='http://127.1/v1'",
            "base_url",
        ),
        (
            "[engine.direct.endpoints.api]\ntransport='openai-compatible'\nbase_url='https://example.com'",
            "api_key_env",
        ),
        (
            "[engine.direct.endpoints.api]\ntransport='anthropic'\nbase_url='http://localhost'\nmax_tokens=1024\nthinking=true",
            "thinking budgets",
        ),
        ("[engine.direct.fallback]\nx='y'", "fallback"),
        (
            "[[repos]]\npath='a'\nlinked=['./a']",
            "must not reference itself",
        ),
        (
            "[[repos]]\npath='a'\nlinked=['b','./b']\n[[repos]]\npath='b'",
            "duplicates linked",
        ),
        (
            "[[repos]]\npath='a'\nlinked=['b']",
            "must reference a configured repo",
        ),
        (
            "[[repos]]\npath='a'\nlinked=['b']\n[[repos]]\npath='./a'",
            "duplicates canonical",
        ),
    ] {
        assert!(
            parse_config(toml, None, root)
                .unwrap_err()
                .to_string()
                .contains(marker),
            "{toml}"
        );
    }
}
