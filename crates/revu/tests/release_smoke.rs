use revu_core::test_support::{ChildLimits, TestContext};
use std::{
    ffi::OsStr,
    fs,
    path::{Path, PathBuf},
};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");

fn binary() -> PathBuf {
    // Cargo may relink the CLI with dev-dependency features when building tests.
    std::env::var_os("REVU_RELEASE_SMOKE_BINARY")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_BIN_EXE_revu")))
}

#[test]
fn release_smoke_standalone_cli() {
    let repo = Path::new(ROOT).canonicalize().unwrap();
    let context = TestContext::new().unwrap();
    assert!(!context.root().starts_with(repo));
    let executable = context.root().join("revu");
    // Copy in a separate, single-purpose process so no sibling test can
    // inherit the writable executable descriptor from this test process.
    assert!(
        std::process::Command::new("/bin/cp")
            .arg(binary())
            .arg(&executable)
            .status()
            .unwrap()
            .success()
    );
    // Preserve the existing init contract without consulting a real gh login.
    let gh = context.root().join("gh");
    revu_core::test_support::shell_fixture(&gh, "#!/bin/sh\n[ \"$*\" = 'auth status' ] || exit 99\nprintf 'offline gh fixture\\n' >&2\nexit 1\n").unwrap();

    let run = |args: &[&str]| {
        let mut launch = vec![
            OsStr::new("-c"),
            OsStr::new(
                "export PATH=${1%/*} XDG_CACHE_HOME=$HOME/cache XDG_STATE_HOME=$HOME/state; exec \"$@\"",
            ),
            OsStr::new("revu-smoke"),
            executable.as_os_str(),
        ];
        launch.extend(args.iter().map(OsStr::new));
        let mut child = context
            .spawn("/bin/sh", &launch, ChildLimits::default())
            .unwrap();
        let result = child.wait_output().unwrap();
        assert!(
            result.status.success(),
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(result.stderr.is_empty(), "{args:?}: {:?}", result.stderr);
        (String::from_utf8(result.stdout).unwrap(), child)
    };

    let (help, _) = run(&["--help"]);
    for text in ["Usage:", "revu", "init", "skills"] {
        assert!(help.contains(text), "missing {text:?} in {help}");
    }
    assert_eq!(run(&["--version"]).0.trim(), env!("CARGO_PKG_VERSION"));

    let (init, child) = run(&["init"]);
    let sandbox = child.root();
    let config = sandbox.join("revu/config.toml");
    assert!(
        init.starts_with(&format!("created {}\n", config.display())),
        "{init}"
    );
    assert!(
        init.ends_with("warn gh auth warning: offline gh fixture\n"),
        "{init}"
    );
    let text = fs::read_to_string(&config).unwrap();
    assert!(text.contains("# [engine.direct.endpoints.api]"), "{text}");
    assert!(!sandbox.join("state.db").exists());
    assert!(!sandbox.join("revu/engine").exists());

    let (_, child) = run(&["skills", "install", "--to", "universal"]);
    let sandbox = child.root();
    let skills = Path::new(ROOT).join("skills");
    for path in files_under(&skills) {
        let relative = path.strip_prefix(&skills).unwrap();
        assert_eq!(
            fs::read(sandbox.join(".agents/skills").join(relative)).unwrap(),
            fs::read(&path).unwrap(),
            "{}",
            relative.display()
        );
    }
}

fn files_under(dir: &Path) -> Vec<PathBuf> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).unwrap() {
        let entry = entry.unwrap();
        if entry.file_type().unwrap().is_dir() {
            files.extend(files_under(&entry.path()));
        } else {
            files.push(entry.path());
        }
    }
    files
}

#[test]
fn release_smoke_embedded_assets_match_repository_bytes() {
    // Search the executable, not the integration-test binary: compiling a second
    // copy into the test could pass even if the shipped executable omitted it.
    let binary = fs::read(binary()).unwrap();
    let root = Path::new(ROOT);
    let mut assets = Vec::new();
    for dir in ["agents", "prompts", "themes", "skills"] {
        let files = files_under(&root.join(dir));
        assert!(!files.is_empty(), "missing assets in {dir}");
        for file in files {
            let text = fs::read_to_string(&file).unwrap();
            assert!(!text.is_empty(), "empty asset: {}", file.display());
            assets.push((file, text));
        }
    }
    // These assets are all UTF-8. Search only valid runs of bytes, with no lossy
    // decoding or normalization. Every full asset must occur contiguously.
    let shortest = assets.iter().map(|(_, text)| text.len()).min().unwrap();
    for chunk in binary.utf8_chunks() {
        let valid = chunk.valid();
        if valid.len() >= shortest {
            assets.retain(|(_, text)| !valid.contains(text.as_str()));
            if assets.is_empty() {
                break;
            }
        }
    }
    let missing: Vec<_> = assets
        .iter()
        .map(|(path, _)| path.strip_prefix(root).unwrap())
        .collect();
    assert!(
        missing.is_empty(),
        "missing or changed executable assets: {missing:?}"
    );
}
