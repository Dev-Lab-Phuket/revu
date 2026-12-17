mod admin_files_reference;
mod admin_state_reference;
pub mod local;
pub mod local_preflight;
pub mod local_scan;

use anyhow::{Context, Result, anyhow, bail, ensure};
use revu_core::test_support::{ChildLimits, TestContext};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Case {
    args: Vec<String>,
    #[serde(default)]
    state_fixture: Option<String>,
    #[serde(default)]
    empty_path: bool,
    #[serde(default)]
    groups: Vec<String>,
    #[serde(default)]
    normalize: Vec<Normalization>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Normalization {
    Sandbox,
    EventTimestamp,
}

fn entries(dir: &Path) -> Result<Vec<fs::DirEntry>> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(fs::DirEntry::file_name);
    Ok(entries)
}

fn discover(dir: &Path, cases: &mut Vec<PathBuf>) -> Result<()> {
    let entries = entries(dir)?;
    if entries
        .iter()
        .any(|e| e.file_name() == "case.json" && e.file_type().is_ok_and(|t| t.is_file()))
    {
        cases.push(dir.into());
    } else {
        for e in entries {
            if e.file_type()?.is_dir() {
                discover(&e.path(), cases)?;
            }
        }
    }
    Ok(())
}

fn inventory(root: &Path, relative: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) -> Result<()> {
    for entry in entries(&root.join(relative))? {
        let path = relative.join(entry.file_name());
        let kind = entry.file_type()?;
        if kind.is_dir() {
            inventory(root, &path, files)?;
        } else if kind.is_file() {
            files.insert(path, fs::read(entry.path())?);
        } else {
            bail!("unsupported file type: {}", entry.path().display());
        }
    }
    Ok(())
}

fn optional_files(root: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
    match fs::symlink_metadata(root) {
        Ok(meta) => ensure!(
            meta.file_type().is_dir(),
            "expected directory: {}",
            root.display()
        ),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e.into()),
    }
    let mut files = BTreeMap::new();
    inventory(root, Path::new(""), &mut files)?;
    Ok(files)
}

pub fn run_group(group: &str) -> Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/golden");
    let mut cases = Vec::new();
    discover(&root, &mut cases)
        .with_context(|| format!("cannot read golden inventory {}", root.display()))?;
    let codex =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/codex/mixed-runtime/golden");
    let mut ran = 0;
    if matches!(group, "admin_files" | "ops_learnings" | "admin_state") {
        let ops = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../parity/ops/support/golden")
            .join(group);
        let mut ops_cases = Vec::new();
        discover(&ops, &mut ops_cases)?;
        for dir in ops_cases {
            let spec = serde_json::from_slice(&fs::read(dir.join("case.json"))?)?;
            run_case(&dir, &spec).with_context(|| format!("golden case {}", dir.display()))?;
            ran += 1;
        }
    }
    if group == "auth_offline" {
        let mut auth_cases = Vec::new();
        discover(&codex, &mut auth_cases)?;
        for dir in auth_cases {
            let spec = serde_json::from_slice(&fs::read(dir.join("case.json"))?)?;
            run_case(&dir, &spec).with_context(|| format!("golden case {}", dir.display()))?;
            ran += 1;
        }
    }
    for dir in cases {
        let result = (|| {
            let spec: Case = serde_json::from_slice(&fs::read(dir.join("case.json"))?)?;
            if spec.groups.iter().any(|name| name == group)
                || dir.strip_prefix(&root).unwrap().starts_with(group)
            {
                run_case(&dir, &spec)?;
                ran += 1;
            }
            Ok::<_, anyhow::Error>(())
        })();
        result.with_context(|| {
            format!("golden case {}", dir.strip_prefix(&root).unwrap().display())
        })?;
    }
    ensure!(ran > 0, "no golden cases selected for {group:?}");
    Ok(())
}

pub fn run_pull_case(name: &str) -> Result<()> {
    let case = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../parity/pull/support/golden")
        .join(name);
    let spec = serde_json::from_slice(&fs::read(case.join("case.json"))?)?;
    run_case_with_pull_fixture(&case, &spec, true)
}

fn run_case(dir: &Path, spec: &Case) -> Result<()> {
    run_case_with_pull_fixture(dir, spec, false)
}

fn run_case_with_pull_fixture(dir: &Path, spec: &Case, pull: bool) -> Result<()> {
    let fixture = TestContext::new()?;
    let expected = dir.join("expected");
    let expected_stdout = fs::read(expected.join("stdout")).context("expected stdout")?;
    let expected_stderr = fs::read(expected.join("stderr")).context("expected stderr")?;
    let expected_status: i32 = fs::read_to_string(expected.join("status"))
        .context("expected exit status")?
        .trim()
        .parse()?;
    let expected_files = optional_files(&expected.join("files")).context("expected files")?;
    for (path, data) in optional_files(&dir.join("input")).context("input fixtures")? {
        let dest = fixture.repo.join(path);
        fixture.assert_owned(&dest)?;
        fs::create_dir_all(dest.parent().unwrap())?;
        fs::write(dest, data)?;
    }
    let args: Vec<_> = spec.args.iter().map(OsStr::new).collect();
    // These cases permit no model calls. Hold the ephemeral socket for the
    // whole child lifetime and fail on any connection; never serve a response.
    let model = pull
        .then(|| std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)))
        .transpose()?;
    let mut child = if let Some(model) = &model {
        model.set_nonblocking(true)?;
        let port = model.local_addr()?.port().to_string();
        let support = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../parity/pull/support");
        let script = support.join("replay.sh");
        let mut child_args = vec![
            script.as_os_str(),
            support.as_os_str(),
            OsStr::new(&port),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
        ];
        child_args.extend(args);
        fixture.spawn_in(
            "/bin/sh",
            &child_args,
            ChildLimits::default(),
            &fixture.repo,
        )
    } else if let Some(name) = &spec.state_fixture {
        let name = Path::new(name);
        ensure!(
            matches!(
                name.components().collect::<Vec<_>>().as_slice(),
                [std::path::Component::Normal(_)]
            ),
            "invalid state fixture name"
        );
        let db = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../parity/decisions")
            .join(name);
        let mut child_args = vec![
            OsStr::new("-c"),
            OsStr::new("cp \"$1\" \"$REVU_STATE_PATH\" || exit; shift; exec \"$@\""),
            OsStr::new("golden-state"),
            db.as_os_str(),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
        ];
        child_args.extend(args);
        fixture.spawn_in(
            "/bin/sh",
            &child_args,
            ChildLimits::default(),
            &fixture.repo,
        )
    } else if spec.empty_path {
        // The missing-gh cases must not see a real gh from a CI image.
        let mut child_args = vec![
            OsStr::new("-c"),
            OsStr::new("export PATH=$HOME; exec \"$@\""),
            OsStr::new("golden-empty-path"),
            OsStr::new(env!("CARGO_BIN_EXE_revu")),
        ];
        child_args.extend(args);
        fixture.spawn_in(
            "/bin/sh",
            &child_args,
            ChildLimits::default(),
            &fixture.repo,
        )
    } else {
        fixture.spawn_in(
            env!("CARGO_BIN_EXE_revu"),
            &args,
            ChildLimits::default(),
            &fixture.repo,
        )
    }
    .context("Rust CLI launch")?;
    let child_root = child.root().to_owned();
    let output = child.wait_output().context("Rust CLI execution");
    if let Some(model) = model {
        match model.accept() {
            Ok(_) => bail!("unexpected model request in validation-only pull case"),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => (),
            Err(error) => return Err(error.into()),
        }
    }
    let out = output?;
    let normalize = |data: Vec<u8>| {
        if !spec.normalize.contains(&Normalization::Sandbox) {
            return data;
        }
        replace_bytes(
            replace_bytes(data, fixture.repo.as_os_str().as_encoded_bytes()),
            child_root.as_os_str().as_encoded_bytes(),
        )
    };
    let mut stdout = normalize(out.stdout);
    if spec.normalize.contains(&Normalization::EventTimestamp) {
        let text = std::str::from_utf8(&stdout)?;
        const KEY: &str = "\"ts\":\"";
        let mut normalized = String::new();
        for (index, part) in text.split(KEY).enumerate() {
            if index == 0 {
                normalized.push_str(part);
                continue;
            }
            normalized.push_str(KEY);
            match part.split_once('"') {
                Some((stamp, suffix))
                    if stamp.len() == 24 && chrono::DateTime::parse_from_rfc3339(stamp).is_ok() =>
                {
                    normalized.push_str("<timestamp>\"");
                    normalized.push_str(suffix);
                }
                _ => normalized.push_str(part),
            }
        }
        stdout = normalized.into_bytes();
    }
    compare("stdout", &expected_stdout, &stdout)?;
    compare("stderr", &expected_stderr, &normalize(out.stderr))?;
    compare_status(expected_status, out.status.code())?;
    let mut actual_files = optional_files(&fixture.repo).context("actual written files")?;
    if pull {
        actual_files.retain(|path, _| !path.starts_with(".git"));
        let optional = |path: &Path| match fs::read(path) {
            Ok(bytes) => Ok(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        };
        for name in ["reads", "writes", "unexpected"] {
            let file = format!("gh-{name}");
            compare(
                &file,
                &optional(&expected.join(&file))?,
                &optional(&child_root.join(name))?,
            )?;
        }
    }
    compare_files(&expected_files, &actual_files)?;
    let expected_home =
        optional_files(&expected.join("home-files")).context("expected home files")?;
    let mut actual_home = optional_files(&child_root).context("actual home files")?;
    if pull {
        for artifact in [
            "bin/gh",
            "bin/git",
            "pull.toml",
            "reads",
            "writes",
            "unexpected",
        ] {
            actual_home.remove(Path::new(artifact));
        }
    }
    if spec.state_fixture.is_some() {
        ensure!(
            actual_home.remove(Path::new("state.db")).is_some(),
            "seeded database disappeared"
        );
    }
    compare_files(&expected_home, &actual_home).context("child HOME/XDG/state artifacts")
}

fn compare_files(
    expected: &BTreeMap<PathBuf, Vec<u8>>,
    actual: &BTreeMap<PathBuf, Vec<u8>>,
) -> Result<()> {
    for (path, bytes) in expected {
        let found = actual
            .get(path)
            .ok_or_else(|| anyhow!("missing written file: {}", path.display()))?;
        compare(&format!("written file {}", path.display()), bytes, found)?;
    }
    if let Some(path) = actual.keys().find(|path| !expected.contains_key(*path)) {
        bail!("unexpected written file: {}", path.display());
    }
    Ok(())
}

fn compare_status(expected: i32, actual: Option<i32>) -> Result<()> {
    ensure!(
        actual == Some(expected),
        "exit status: expected {expected}, got {actual:?}"
    );
    Ok(())
}

fn compare(artifact: &str, expected: &[u8], actual: &[u8]) -> Result<()> {
    if expected != actual {
        let first = expected
            .iter()
            .zip(actual)
            .position(|(a, b)| a != b)
            .unwrap_or(expected.len().min(actual.len()));
        bail!(
            "{artifact} differs at byte {first} (expected {} bytes, got {})",
            expected.len(),
            actual.len()
        );
    }
    Ok(())
}

fn replace_bytes(data: Vec<u8>, needle: &[u8]) -> Vec<u8> {
    let mut output = Vec::new();
    let mut rest = data.as_slice();
    while let Some(index) = rest
        .windows(needle.len())
        .position(|window| window == needle)
    {
        output.extend_from_slice(&rest[..index]);
        output.extend_from_slice(b"<sandbox>");
        rest = &rest[index + needle.len()..];
    }
    output.extend_from_slice(rest);
    output
}

#[test]
fn harness_reports_artifact_mismatch() {
    assert!(
        compare_status(2, Some(1))
            .unwrap_err()
            .to_string()
            .contains("exit status")
    );
    assert!(compare_status(2, None).is_err());
    for artifact in ["stdout", "stderr"] {
        assert!(
            compare(artifact, b"same", b"sand")
                .unwrap_err()
                .to_string()
                .contains(artifact)
        );
    }
    let expected = BTreeMap::from([(PathBuf::from("artifact"), vec![1])]);
    let actual = BTreeMap::from([(PathBuf::from("artifact"), vec![2])]);
    assert!(
        compare_files(&expected, &actual)
            .unwrap_err()
            .to_string()
            .contains("written file artifact")
    );
    assert!(compare_files(&expected, &BTreeMap::new()).is_err());
    assert!(compare_files(&BTreeMap::new(), &actual).is_err());
}
