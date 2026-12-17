use regex::Regex;
use revu_core::test_support::{ChildLimits, TestContext};
use std::{collections::BTreeSet, ffi::OsStr, fs, path::Path};

fn root() -> &'static Path {
    Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
}

fn tracked_files() -> BTreeSet<String> {
    let sandbox = TestContext::new().unwrap();
    let args: Vec<_> = ["-C", root().to_str().unwrap(), "ls-files", "-z"]
        .into_iter()
        .map(OsStr::new)
        .collect();
    let output = sandbox
        .spawn("git", &args, ChildLimits::default())
        .unwrap()
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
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
        rust_steps.extend(
            body.lines()
                .filter_map(|line| line.trim().strip_prefix("- run: cargo ").map(str::to_owned)),
        );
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
