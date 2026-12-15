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
fn base_config_checkout_rejects_symlinks_and_oversize_files() {
    use std::fs;
    use std::os::unix::fs::symlink;

    let fixture = revu_core::test_support::TestContext::new().unwrap();
    let root = &fixture.repo;
    let config = parse_config("", None, root).unwrap();
    let yaml = root.join(".revu.yaml");
    let outside = fixture.home.join("outside.yaml");
    fs::write(&outside, "revu:\n  profile: deep\n").unwrap();
    symlink(&outside, &yaml).unwrap();
    let (effective, diagnostics) = resolve_repo_runtime_config(&config, None, root).unwrap();
    assert!(effective.is_none());
    assert!(diagnostics[0].contains("expected a regular file"));
    fs::remove_file(&yaml).unwrap();
    fs::write(
        &yaml,
        format!("revu:\n  profile: deep\n#{}", " ".repeat(1024 * 1024)),
    )
    .unwrap();
    let (effective, diagnostics) = resolve_repo_runtime_config(&config, None, root).unwrap();
    assert!(effective.is_none());
    assert!(diagnostics[0].contains("exceeds 1 MiB"));
    fs::write(&yaml, "revu:\n  profile: deep\n").unwrap();
    let (effective, diagnostics) = resolve_repo_runtime_config(&config, None, root).unwrap();
    assert_eq!(effective.unwrap()["profile"], "deep");
    assert!(diagnostics.is_empty());
}

#[test]
fn base_config_oracle() {
    let root = Path::new("/revu-oracle");
    let vectors: Vec<Value> =
        serde_json::from_str(include_str!("../../../parity/vectors/identity/config.json")).unwrap();
    for case in vectors {
        let result = parse_config(case["toml"].as_str().unwrap(), None, root);
        if case.get("error").is_some() {
            assert!(result.is_err(), "{}", case["name"]);
        } else {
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
