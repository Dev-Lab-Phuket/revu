use revu_core::config::{
    ConfigError, default_config_path, load_config, parse_config, repo_runtime_overrides,
    resolve_repo_runtime_config,
};
use revu_core::test_support::TestContext;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
struct Vectors {
    paths: Vec<Discovery>,
    cases: Vec<Case>,
}

#[derive(Deserialize)]
struct Discovery {
    home: Option<String>,
    xdg: Option<String>,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Case {
    name: String,
    #[serde(default)]
    xdg: bool,
    explicit: Option<PathBuf>,
    #[serde(default)]
    files: BTreeMap<PathBuf, String>,
    #[serde(default)]
    directories: Vec<PathBuf>,
    config: Option<Value>,
    host_error: Option<String>,
    runtime: Option<Value>,
    effective: Option<Value>,
    effective_error: Option<String>,
}

#[test]
fn base_config_qmd_requires_canonical_bounded_distinct_bindings() {
    let fixture = TestContext::new().unwrap();
    let parse = |key, value| {
        parse_config(
            &format!("[context]\nqmd = true\n[context.qmd_collections]\n{key} = {value}"),
            Some(&fixture.home),
            &fixture.repo,
        )
    };
    let valid = parse("'owner/repo.v2'", "['team-docs', 'API_notes']").unwrap();
    assert_eq!(
        valid["context"]["qmd_collections"]["owner/repo.v2"],
        json!(["team-docs", "API_notes"])
    );
    for (key, value) in [
        ("'Owner/Repo'", "['docs']"),
        ("'repo'", "['docs']"),
        ("'owner/repo.git'", "['docs']"),
        ("'owner/repo/extra'", "['docs']"),
        ("'owner/repo'", "[]"),
        ("'owner/repo'", "'docs'"),
        ("'owner/repo'", "[1]"),
        ("'owner/repo'", "['docs', 'docs']"),
        ("'owner/repo'", "['']"),
        ("'owner/repo'", "['--index']"),
        ("'owner/repo'", "['docs,all']"),
        ("'owner/repo'", "['docs/other']"),
        ("'owner/repo'", "['docs *']"),
        ("'owner/repo'", "['á']"),
        ("'owner/repo'", "['a','b','c','d','e','f','g','h','i']"),
    ] {
        let error = parse(key, value).unwrap_err().to_string();
        assert!(
            error.contains("context.qmd_collections"),
            "{key} {value}: {error}"
        );
    }
    assert!(parse("'owner/repo'", &format!("['{}']", "a".repeat(65))).is_err());
}

#[test]
fn base_config_qmd_ignores_implicit_checkout_relative_bindings() {
    let fixture = TestContext::new().unwrap();
    let root = &fixture.repo;
    let default = Path::new(".config/revu/config.toml");
    fs::create_dir_all(root.join(default.parent().unwrap())).unwrap();
    fs::write(
        root.join(default),
        "[review]\nmax_inline = 7\n[context]\nqmd = true\n[context.qmd_collections]\n'owner/repo' = ['docs']\n",
    )
    .unwrap();
    for xdg in [None, Some(Path::new(".config"))] {
        let config = load_config(None, None, xdg, root).unwrap();
        assert_eq!(config["review"]["max_inline"], 7);
        assert_eq!(config["context"]["qmd"], false);
        assert!(config["context"].get("qmd_collections").is_none());
    }
    let explicit = load_config(Some(default), None, None, root).unwrap();
    assert_eq!(explicit["context"]["qmd"], true);
    assert_eq!(
        explicit["context"]["qmd_collections"]["owner/repo"],
        json!(["docs"])
    );
}

fn vectors() -> Vectors {
    serde_json::from_str(include_str!("../../../parity/vectors/config/composed.json")).unwrap()
}

fn relocate(value: &str, fixture: &TestContext) -> String {
    value.replace("<sandbox>", fixture.root().to_str().unwrap())
}

fn normalize(value: &mut Value, fixture: &TestContext) {
    match value {
        Value::String(text) => *text = text.replace(fixture.root().to_str().unwrap(), "<sandbox>"),
        Value::Array(values) => values
            .iter_mut()
            .for_each(|value| normalize(value, fixture)),
        Value::Object(values) => values
            .values_mut()
            .for_each(|value| normalize(value, fixture)),
        _ => (),
    }
}

fn diagnostics(values: Vec<String>) -> Vec<String> {
    values
        .into_iter()
        .map(|value| {
            [
                "Repo config ignored:",
                ".revu.yaml: revu ignored:",
                ".revu.yml: revu ignored:",
            ]
            .into_iter()
            .find(|prefix| value.starts_with(prefix))
            .map_or(value, str::to_string)
        })
        .collect()
}

#[test]
fn base_config_typescript_discovery_paths() {
    let fixture = TestContext::new().unwrap();
    let paths = vectors().paths;
    assert!(!paths.is_empty());
    for case in paths {
        let home = case.home.as_deref().map(|value| relocate(value, &fixture));
        let xdg = case.xdg.as_deref().map(|value| relocate(value, &fixture));
        assert_eq!(
            default_config_path(
                home.as_deref().map(Path::new),
                xdg.as_deref().map(Path::new)
            ),
            PathBuf::from(relocate(&case.path, &fixture))
        );
    }
}

#[test]
fn base_config_typescript_composed_settings() {
    let cases = vectors().cases;
    assert!(!cases.is_empty());
    for case in cases {
        run_case(&case);
    }
}

fn run_case(case: &Case) {
    let fixture = TestContext::new().unwrap();
    for relative in &case.directories {
        let path = fixture.root().join(relative);
        fixture.assert_owned(&path).unwrap();
        fs::create_dir(&path).unwrap();
    }
    for (relative, text) in &case.files {
        let path = fixture.root().join(relative);
        fixture.assert_owned(&path).unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    if let Some(path) = &case.explicit {
        fixture.assert_owned(&fixture.repo.join(path)).unwrap();
    }
    let result = load_config(
        case.explicit.as_deref(),
        Some(&fixture.home),
        case.xdg.then_some(&fixture.root().join("xdg")),
        &fixture.repo,
    );
    if let Some(reference_error) = &case.host_error {
        let error = result.expect_err(&case.name);
        if case.name == "bad-toml" {
            assert!(matches!(error, ConfigError::Parse(_)), "{error}");
            assert!(reference_error.starts_with("Invalid TOML document:"));
        } else {
            assert!(matches!(error, ConfigError::Invalid(_)), "{error}");
            let issue: Value = serde_json::from_str(reference_error).unwrap();
            let first = &issue[0];
            let path = first["path"]
                .as_array()
                .unwrap()
                .iter()
                .map(|part| part.as_str().unwrap())
                .collect::<Vec<_>>()
                .join(".");
            let message = error.to_string();
            if first["code"] == "unrecognized_keys" {
                assert!(message.contains(&path), "{}: {message}", case.name);
                let key = first["keys"][0].as_str().unwrap();
                assert!(message.contains(key), "{}: {message}", case.name);
            } else {
                assert!(
                    message.contains(first["message"].as_str().unwrap()),
                    "{}: {message}",
                    case.name
                );
            }
        }
    } else {
        let config = result.unwrap_or_else(|error| panic!("{}: {error}", case.name));
        let check = |mut actual: Value, expected: &Value, part: &str| {
            normalize(&mut actual, &fixture);
            assert_eq!(&actual, expected, "{}: {part}", case.name);
        };
        let mut expected = case.config.clone().unwrap();
        // The historical capture includes developer-bank settings.
        if let Some(section) = expected["hindsight"].as_object_mut() {
            section.remove("recall_dev_bank");
            section.remove("dev_bank_bindings");
        }
        check(config.as_value().clone(), &expected, "host");
        let runtime = repo_runtime_overrides(&fixture.repo);
        check(
            json!({ "overrides": runtime.overrides, "diagnostics": diagnostics(runtime.diagnostics) }),
            case.runtime.as_ref().unwrap(),
            "repository YAML",
        );
        let configured = config["repos"]
            .as_array()
            .unwrap()
            .iter()
            .find(|repo| repo["path"].as_str().map(Path::new) == Some(fixture.repo.as_path()));
        let effective = resolve_repo_runtime_config(&config, configured, &fixture.repo);
        if let Some(expected) = &case.effective_error {
            check(
                json!(effective.expect_err(&case.name).to_string()),
                &json!(expected),
                "effective error",
            );
        } else {
            let (repo, notes) = effective.unwrap_or_else(|error| panic!("{}: {error}", case.name));
            check(
                json!({ "repo": repo, "diagnostics": diagnostics(notes) }),
                case.effective.as_ref().unwrap(),
                "effective repository",
            );
        }
    }
    for (relative, text) in &case.files {
        assert_eq!(
            fs::read(fixture.root().join(relative)).unwrap(),
            text.as_bytes(),
            "{} rewrote {}",
            case.name,
            relative.display()
        );
    }
}
