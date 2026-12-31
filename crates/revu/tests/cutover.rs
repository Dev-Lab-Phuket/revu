use regex::Regex;
use revu_core::test_support::{ChildLimits, TestContext};
use std::{collections::BTreeSet, ffi::OsStr, fs, path::Path};

fn root() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

fn tracked_files() -> BTreeSet<String> {
    let sandbox = TestContext::new().unwrap();
    let output = sandbox
        .git(&["-C", root().to_str().unwrap(), "ls-files", "-z"])
        .unwrap();
    String::from_utf8(output.stdout)
        .unwrap()
        .split_terminator('\0')
        .map(str::to_owned)
        .collect()
}

#[test]
fn cutover_inventory_legacy_inputs_are_untracked() {
    let tracked = tracked_files();
    assert!(tracked.contains("Cargo.toml"), "not in the Revu worktree");
    let forbidden: Vec<_> = tracked
        .iter()
        .filter(|path| {
            let name = path.rsplit('/').next().unwrap();
            path.starts_with("src/")
                || path.starts_with("test/")
                || [".ts", ".tsx", ".cts", ".mts"]
                    .iter()
                    .any(|ext| path.ends_with(ext))
                || matches!(
                    name,
                    "bun.lock"
                        | "bun.lockb"
                        | "bunfig.toml"
                        | "package.json"
                        | "biome.json"
                        | "biome.jsonc"
                )
                || (name.starts_with("tsconfig") && name.ends_with(".json"))
        })
        .collect();
    assert!(
        forbidden.is_empty(),
        "tracked TypeScript inputs: {forbidden:?}"
    );
}

#[test]
fn cutover_inventory_shipped_data_and_fixtures_exist() {
    let tracked = tracked_files();
    for dir in ["agents", "prompts", "themes", "skills"] {
        let prefix = format!("{dir}/");
        let paths: Vec<_> = tracked
            .iter()
            .filter(|path| path.starts_with(&prefix))
            .collect();
        assert!(!paths.is_empty(), "no tracked assets in {dir}");
        for path in paths {
            assert!(root().join(path).is_file(), "missing asset {path}");
        }
    }

    // Keep a checkout-independent inventory: a fixture deleted from both the
    // worktree and the index must still fail, including dynamically discovered
    // golden cases that the consuming test would otherwise silently skip.
    let inventory = include_str!("cutover-fixtures.txt");
    assert!(!inventory.is_empty(), "empty fixture inventory");
    let missing: Vec<_> = inventory
        .lines()
        .filter(|path| !tracked.contains(*path) || !root().join(path).is_file())
        .collect();
    assert!(
        missing.is_empty(),
        "missing or untracked fixtures: {missing:?}"
    );
}

#[test]
fn cutover_inventory_ci_and_docs_use_rust() {
    let legacy_command = Regex::new(r"(?i)\bbunx?\s+(?:run|test|install|build|x|exec)\b").unwrap();
    for path in [
        "README.md",
        "AGENTS.md",
        "CONTRIBUTING.md",
        "openai-subscription.md",
    ] {
        let body = fs::read_to_string(root().join(path)).unwrap();
        assert!(
            body.contains("cargo build --release --locked -p revu"),
            "no Rust build command in {path}"
        );
        assert!(
            !legacy_command.is_match(&body),
            "legacy build instructions in {path}"
        );
        assert!(
            !body.to_ascii_lowercase().contains("pi-ai"),
            "legacy transport pin in {path}"
        );
    }

    let mut rust_steps = BTreeSet::new();
    let legacy_step = Regex::new(r"(?i)\b(?:bunx?|node(?:js)?|npm|npx)\b").unwrap();
    let action_pin = Regex::new(
        r#"(?:^\s*(?:-\s+)?|[,{]\s*)(?:uses|"uses"|'uses')\s*:\s*["']?([^\s@#,'"{}]+@[0-9a-fA-F]{40})["']?(?:\s*[,}][^#]*)?\s+#\s+v\S+\s*$"#,
    )
    .unwrap();
    for entry in fs::read_dir(root().join(".github/workflows")).unwrap() {
        let path = entry.unwrap().path();
        if !matches!(
            path.extension().and_then(OsStr::to_str),
            Some("yaml" | "yml")
        ) {
            continue;
        }
        let body = fs::read_to_string(&path).unwrap();
        assert!(
            !legacy_step.is_match(&body),
            "legacy CI setup or command in {}",
            path.display()
        );
        // YAML finds every action use, including flow mappings. Only the
        // release comments need to be checked against the source text.
        let workflow: serde_yaml_ng::Value = serde_yaml_ng::from_str(&body)
            .unwrap_or_else(|error| panic!("invalid YAML in {}: {error}", path.display()));
        let mut actions: Vec<_> = workflow["jobs"]
            .as_mapping()
            .unwrap()
            .values()
            .flat_map(|job| {
                std::iter::once(job).chain(job["steps"].as_sequence().into_iter().flatten())
            })
            .filter_map(|step| step.get("uses"))
            .map(|action| action.as_str().expect("uses must be a string"))
            .collect();
        let mut pins: Vec<_> = body
            .lines()
            .filter_map(|line| action_pin.captures(line).map(|pin| pin.extract::<1>().1[0]))
            .collect();
        actions.sort_unstable();
        pins.sort_unstable();
        assert_eq!(
            actions,
            pins,
            "expected a full action commit SHA and release comment for each use in {}",
            path.display()
        );
        for line in body.lines() {
            if let Some(step) = line.trim().strip_prefix("- run: cargo ") {
                rust_steps.insert(step.to_owned());
            }
        }
    }
    for step in [
        "fmt --all -- --check",
        "clippy --workspace --all-targets --locked -- -D warnings",
        "test --workspace --locked",
    ] {
        assert!(rust_steps.contains(step), "missing CI step: cargo {step}");
    }
    let harness = fs::read_to_string(root().join("ci/accept.sh")).unwrap();
    assert!(harness.contains("cargo test --locked") && !legacy_step.is_match(&harness));
}

fn workflow_run_steps(workflow: &str) -> BTreeSet<String> {
    let workflow: serde_yaml_ng::Value = serde_yaml_ng::from_str(workflow).unwrap();
    // Count direct commands in workflow steps, not text inside a shell script.
    workflow["jobs"]
        .as_mapping()
        .expect("expected CI jobs")
        .values()
        .flat_map(|job| job["steps"].as_sequence().into_iter().flatten())
        .filter_map(|step| step.get("run"))
        .map(|run| run.as_str().expect("run must be a string").trim())
        .filter(|run| !run.contains('\n'))
        .map(str::to_owned)
        .collect()
}

#[test]
fn cutover_inventory_ci_does_not_count_shell_text_as_a_step() {
    let workflow = "\
jobs:
  acceptance:
    steps:
      - run: ci/accept.sh providers_context
      - run: |
          cat <<'EOF'
          - run: ci/accept.sh providers_vcs
          EOF
";
    assert_eq!(
        workflow_run_steps(workflow),
        BTreeSet::from(["ci/accept.sh providers_context".to_owned()])
    );
}

#[test]
fn cutover_inventory_ci_runs_release_and_acceptance_checks() {
    let workflow = fs::read_to_string(root().join(".github/workflows/lint.yml")).unwrap();
    let steps = workflow_run_steps(&workflow);
    let smoke_run = "ci/accept.sh release_smoke -p revu --release --test release_smoke";
    for step in [
        "cargo build --release --locked -p revu",
        r#"cp target/release/revu "$RUNNER_TEMP/revu-release""#,
        smoke_run,
    ] {
        assert!(steps.contains(step), "missing CI step: {step}");
    }
    let workflow: serde_yaml_ng::Value = serde_yaml_ng::from_str(&workflow).unwrap();
    assert!(
        workflow["jobs"]
            .as_mapping()
            .expect("expected CI jobs")
            .values()
            .flat_map(|job| job["steps"].as_sequence().into_iter().flatten())
            .any(|step| {
                step["run"].as_str().map(str::trim) == Some(smoke_run)
                    && step["env"]["REVU_RELEASE_SMOKE_BINARY"].as_str()
                        == Some("${{ runner.temp }}/revu-release")
            }),
        "CI release smoke must exercise the saved release binary"
    );

    // Read only the case arms that map a filter to an inventory.
    let harness = fs::read_to_string(root().join("ci/accept.sh")).unwrap();
    let (_, cases) = harness.split_once("\ncase $filter in\n").unwrap();
    let (cases, _) = cases.split_once("\nesac\n").unwrap();
    let filters: Vec<_> = cases
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .map(|line| {
            let (patterns, assignment) = line
                .split_once(')')
                .unwrap_or_else(|| panic!("unrecognized inventory arm in ci/accept.sh: {line}"));
            assert!(
                assignment.trim_start().starts_with("inventory="),
                "unrecognized inventory assignment in ci/accept.sh: {line}"
            );
            patterns
        })
        .flat_map(|patterns| patterns.split('|').map(str::trim))
        .collect();
    assert!(
        !filters.is_empty(),
        "no acceptance inventories in ci/accept.sh"
    );
    let ci_filters: BTreeSet<_> = steps
        .iter()
        .filter_map(|step| step.strip_prefix("ci/accept.sh "))
        .filter_map(|args| args.split_whitespace().next())
        .collect();
    for filter in filters {
        assert!(
            ci_filters.contains(filter),
            "missing CI inventory: {filter}"
        );
    }
}

#[test]
fn cutover_inventory_lint_hook_installation() {
    let context = TestContext::new().unwrap();
    let script = root().join("scripts/test-lint-hook.sh");
    let output = context
        .spawn(
            "/bin/sh",
            &[script.as_os_str(), root().as_os_str()],
            ChildLimits::default(),
        )
        .unwrap()
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
