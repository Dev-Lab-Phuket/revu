use std::{
    cell::RefCell,
    fs,
    io::Write,
    os::unix::fs::symlink,
    path::{Path, PathBuf},
    time::Duration,
};

use revu_core::test_support::shell_fixture;
use revu_core::types::{DiffHunk, ReviewInput, ReviewMode, StaticResult, StaticStatus};
use revu_engine::{
    stages::r#static::{process::ProcessSettings, *},
    vcs::{Annotation, ArtifactStatus, CheckAnnotations, CheckStatus, Gh},
};
use serde_json::{Value, json};

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../parity/stages/static/outputs.json")).unwrap()
}

fn input(root: &Path, mode: ReviewMode, changed: &[&str]) -> ReviewInput {
    ReviewInput {
        repo: "fixture/revu".into(),
        cwd: root.to_str().unwrap().into(),
        mode,
        pr: (mode == ReviewMode::Pr).then_some(17),
        base_sha: "b".repeat(40),
        head_sha: "a".repeat(40),
        hunks: vec![],
        changed_files: changed.iter().map(|s| s.to_string()).collect(),
        author_instructions: None,
        source_snapshot: None,
    }
}

fn config(name: &str, runner: StaticRunnerKind) -> StaticToolConfig {
    StaticToolConfig {
        name: name.into(),
        runner,
        cmd: None,
        image: None,
        source: None,
        artifact: None,
        format: None,
        check: None,
    }
}

fn zip_options() -> zip::write::SimpleFileOptions {
    zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated)
}

fn zip_bytes(files: &[(&str, String)]) -> Vec<u8> {
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(Vec::new()));
    for (name, text) in files {
        writer.start_file(*name, zip_options()).unwrap();
        writer.write_all(text.as_bytes()).unwrap();
    }
    writer.finish().unwrap().into_inner()
}

#[derive(Clone)]
enum Download<'a> {
    Missing,
    Pending,
    Error,
    Files(Vec<(&'a str, String)>),
    WithExternalSymlink(PathBuf),
    Archive(Vec<u8>),
    Empty,
}

struct Vcs<'a> {
    calls: RefCell<Vec<(String, String, String)>>,
    dirs: RefCell<Vec<PathBuf>>,
    status: CheckStatus,
    artifact: Download<'a>,
}

impl<'a> Vcs<'a> {
    fn new(status: CheckStatus, artifact: Download<'a>) -> Self {
        Self {
            calls: RefCell::default(),
            dirs: RefCell::default(),
            status,
            artifact,
        }
    }
}

impl ActionsProvider for Vcs<'_> {
    fn check_run_annotations<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        name: &'a str,
    ) -> ActionsFuture<'a, CheckAnnotations> {
        Box::pin(async move {
            self.calls.borrow_mut().push((
                "annotation".into(),
                format!("{repo}@{head}"),
                name.into(),
            ));
            Ok(CheckAnnotations {
                status: self.status,
                annotations: serde_json::from_value(fixture()["annotations"].clone()).unwrap(),
            })
        })
    }
    fn download_artifact<'a>(
        &'a self,
        repo: &'a str,
        head: &'a str,
        name: &'a str,
        dest: &'a Path,
    ) -> ActionsFuture<'a, ArtifactStatus> {
        Box::pin(async move {
            self.calls.borrow_mut().push((
                "artifact".into(),
                format!("{repo}@{head}"),
                name.into(),
            ));
            self.dirs.borrow_mut().push(dest.parent().unwrap().into());
            match &self.artifact {
                Download::Missing => Ok(ArtifactStatus::Missing),
                Download::Pending => Ok(ArtifactStatus::Pending),
                Download::Error => Err(std::io::Error::other("fixture download error").into()),
                Download::Empty => {
                    fs::write(dest, zip_bytes(&[]))?;
                    Ok(ArtifactStatus::Ok)
                }
                Download::WithExternalSymlink(target) => {
                    let mut zip = zip::ZipWriter::new(fs::File::create(dest)?);
                    zip.start_file("only-report.json", zip_options()).unwrap();
                    zip.write_all(eslint_report("inside.ts").as_bytes())?;
                    zip.add_symlink("outside.json", target.to_str().unwrap(), zip_options())
                        .unwrap();
                    zip.finish().unwrap();
                    Ok(ArtifactStatus::Ok)
                }
                Download::Files(files) => {
                    fs::write(dest, zip_bytes(files))?;
                    Ok(ArtifactStatus::Ok)
                }
                Download::Archive(bytes) => {
                    fs::write(dest, bytes)?;
                    Ok(ArtifactStatus::Ok)
                }
            }
        })
    }
}

#[tokio::test]
async fn stages_static_ci_status_and_scope_use_reviewed_head_even_when_filtered_empty() {
    let temp = tempfile::tempdir().unwrap();
    let pr = input(temp.path(), ReviewMode::Pr, &[]);
    let check = StaticToolConfig {
        check: Some("head-check".into()),
        source: Some(CiSource::Annotations),
        ..config("check", StaticRunnerKind::Ci)
    };
    for (status, expected, detail) in [
        (CheckStatus::Ok, StaticStatus::Ok, None),
        (
            CheckStatus::Failed,
            StaticStatus::Failed,
            Some("check run failed or incomplete"),
        ),
        (
            CheckStatus::Pending,
            StaticStatus::Pending,
            Some("check run not completed yet"),
        ),
        (
            CheckStatus::Missing,
            StaticStatus::Pending,
            Some("check run not created yet"),
        ),
    ] {
        let vcs = Vcs::new(status, Download::Missing);
        let results = run_static_stage(
            std::slice::from_ref(&check),
            &pr,
            StaticStageOptions {
                vcs: Some(&vcs),
                ..StaticStageOptions::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].status, expected);
        assert_eq!(results[0].detail.as_deref(), detail);
        if matches!(status, CheckStatus::Ok | CheckStatus::Failed) {
            assert_eq!(
                serde_json::to_value(&results[0].findings).unwrap(),
                fixture()["annotationFindings"]
            );
        } else {
            assert!(results[0].findings.is_empty());
        }
        assert_eq!(
            *vcs.calls.borrow(),
            [(
                "annotation".into(),
                format!("fixture/revu@{}", pr.head_sha),
                "head-check".into()
            )]
        );
        let checks = project_static_checks(&results, &["check"]);
        assert_eq!(checks[0].tool, "check");
        assert_eq!(checks[0].detail.as_deref(), detail);
    }
    let vcs = Vcs::new(CheckStatus::Ok, Download::Missing);
    let artifact = StaticToolConfig {
        source: Some(CiSource::Artifact),
        ..config("bundle", StaticRunnerKind::Ci)
    };
    let tools = [check, artifact, config("local", StaticRunnerKind::Host)];
    let local = input(temp.path(), ReviewMode::Branch, &[]);
    let results = run_static_stage(
        &tools,
        &local,
        StaticStageOptions {
            vcs: Some(&vcs),
            ..StaticStageOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(results.iter().all(|r| r.status == StaticStatus::Skipped));
    assert!(vcs.calls.borrow().is_empty());
    let results = run_static_stage(
        &tools,
        &pr,
        StaticStageOptions {
            vcs: Some(&vcs),
            repo_slug: Some("unsafe/repo/extra"),
            ..StaticStageOptions::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(results[0].detail.as_deref(), Some("invalid ci repo slug"));
    assert_eq!(results[1].status, StaticStatus::Failed);
    assert!(vcs.calls.borrow().is_empty());
    let results = run_static_stage(&tools, &pr, StaticStageOptions::default())
        .await
        .unwrap();
    assert_eq!(
        results[0].detail.as_deref(),
        Some("ci provider unavailable")
    );
    assert_eq!(results[2].status, StaticStatus::Skipped);
}

#[tokio::test]
async fn stages_static_artifacts_all_formats_mixed_limits_and_cleanup() {
    let temp = tempfile::tempdir().unwrap();
    let pr = input(temp.path(), ReviewMode::Pr, &[]);
    for case in fixture()["formats"].as_array().unwrap() {
        let format = case["format"].as_str().unwrap();
        let tool = StaticToolConfig {
            format: Some(format.into()),
            source: Some(CiSource::Artifact),
            ..config(format, StaticRunnerKind::Ci)
        };
        let usable = case["input"]
            .to_string()
            .replace("/fixture/worktree", &pr.cwd);
        for (contents, expected, detail) in [
            (
                Download::Missing,
                StaticStatus::Skipped,
                Some("artifact missing from completed workflows"),
            ),
            (
                Download::Pending,
                StaticStatus::Pending,
                Some("workflow or artifact listing not ready"),
            ),
            (
                Download::Error,
                StaticStatus::Failed,
                Some("fixture download error"),
            ),
            (
                Download::Empty,
                StaticStatus::Failed,
                Some("artifact contained no regular files"),
            ),
            (
                Download::Files(vec![("a.json", "".into())]),
                StaticStatus::Ok,
                None,
            ),
            (
                Download::Files(vec![("bad.json", "{".into())]),
                StaticStatus::Failed,
                Some("Partial coverage: 0 unread (0 file limit, 0 byte cap), 1 parse errors: EOF"),
            ),
            (
                Download::Files(vec![
                    ("a.json", usable.clone()),
                    ("b.json", "{".into()),
                    ("c.json", "x".repeat(1_000_001)),
                ]),
                StaticStatus::Failed,
                Some("Partial coverage: 1 unread (0 file limit, 1 byte cap), 1 parse errors: EOF"),
            ),
        ] {
            let mixed = detail.is_some_and(|text| text.starts_with("Partial coverage: 1 unread"));
            let vcs = Vcs::new(CheckStatus::Ok, contents);
            let results = run_static_stage(
                std::slice::from_ref(&tool),
                &pr,
                StaticStageOptions {
                    vcs: Some(&vcs),
                    temp_root: Some(temp.path()),
                    ..StaticStageOptions::default()
                },
            )
            .await
            .unwrap();
            let result = &results[0];
            assert_eq!(result.status, expected, "{format}: {:?}", result.detail);
            if let Some(detail) = detail {
                assert!(
                    result.detail.as_ref().unwrap().contains(detail),
                    "{:?}",
                    result.detail
                );
            } else {
                assert!(result.detail.is_none());
            }
            if mixed {
                assert_eq!(
                    serde_json::to_value(&result.findings).unwrap(),
                    case["findings"]
                );
            } else {
                assert!(result.findings.is_empty());
            }
            assert_eq!(
                *vcs.calls.borrow(),
                [(
                    "artifact".into(),
                    format!("fixture/revu@{}", pr.head_sha),
                    format!("revu-static-{format}")
                )]
            );
            assert_eq!(vcs.dirs.borrow().len(), 1);
            assert!(!vcs.dirs.borrow()[0].exists());
        }
        let files = Download::Files(vec![
            ("a", usable.clone()),
            ("b", " ".repeat(1_000_000)),
            ("c", " ".repeat(1_000_000)),
            ("d", " ".repeat(1_000_000)),
            ("e", " ".repeat(1_000_000)),
            ("f", " ".repeat(1_000_000)),
            ("g", usable),
        ]);
        let vcs = Vcs::new(CheckStatus::Ok, files);
        let results = run_static_stage(
            &[tool],
            &pr,
            StaticStageOptions {
                vcs: Some(&vcs),
                temp_root: Some(temp.path()),
                ..StaticStageOptions::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(results[0].findings.len(), 1);
        assert_eq!(results[0].status, StaticStatus::Failed);
        assert_eq!(
            results[0].detail.as_deref(),
            Some("Partial coverage: 2 unread (0 file limit, 2 byte cap), 0 parse errors")
        );
        assert!(!vcs.dirs.borrow()[0].exists());
    }
}

fn eslint_report(file: &str) -> String {
    json!([{"filePath":file,"messages":[{"line":1,"ruleId":"test","message":"finding"}]}])
        .to_string()
}

fn artifact_tool() -> StaticToolConfig {
    StaticToolConfig {
        format: Some("eslint-json".into()),
        source: Some(CiSource::Artifact),
        ..config("bundle", StaticRunnerKind::Ci)
    }
}

#[tokio::test]
async fn stages_static_artifact_ignores_readable_external_symlink() {
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside.json");
    fs::write(&outside, eslint_report("outside.ts")).unwrap();
    let vcs = Vcs::new(CheckStatus::Ok, Download::WithExternalSymlink(outside));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Ok);
    assert!(rows[0].detail.is_none());
    assert_eq!(rows[0].findings.len(), 1);
    assert_eq!(rows[0].findings[0].file, "inside.ts");
}

#[tokio::test]
async fn stages_static_artifact_refuses_corrupt_and_excess_entry_archives() {
    let temp = tempfile::tempdir().unwrap();
    let filenames: Vec<_> = (0..5_001).map(|i| format!("{i:04}.json")).collect();
    let too_many = zip_bytes(
        &filenames
            .iter()
            .map(|name| (name.as_str(), eslint_report("hit.ts")))
            .collect::<Vec<_>>(),
    );
    let mut duplicates = too_many.clone();
    // Rename every central directory entry to the same name. The ZIP crate's
    // distinct-name count is then one, but there are still 5001 entries.
    let headers: Vec<_> = duplicates
        .windows(4)
        .enumerate()
        .filter_map(|(i, window)| (window == b"PK\x01\x02").then_some(i))
        .collect();
    assert_eq!(headers.len(), 5_001);
    for i in headers {
        duplicates[i + 46..i + 50].copy_from_slice(b"0000");
    }
    let mut corrupt = zip_bytes(&[("report", eslint_report("hit.ts"))]);
    corrupt.truncate(corrupt.len() / 2);
    for (bytes, detail) in [
        (too_many, "artifact ZIP exceeds 5000 entries"),
        (duplicates, "artifact ZIP refused: duplicate entry names"),
        (
            zip_bytes(&[
                ("reports/result.json", eslint_report("hit.ts")),
                ("reports/./result.json", "[]".into()),
            ]),
            "artifact ZIP refused: duplicate entry names",
        ),
        (corrupt, "artifact ZIP corrupt or unsupported"),
    ] {
        let vcs = Vcs::new(CheckStatus::Ok, Download::Archive(bytes));
        let rows = run_static_stage(
            &[artifact_tool()],
            &input(temp.path(), ReviewMode::Pr, &[]),
            StaticStageOptions {
                vcs: Some(&vcs),
                temp_root: Some(temp.path()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(rows[0].status, StaticStatus::Failed);
        assert_eq!(rows[0].detail.as_deref(), Some(detail));
        assert!(rows[0].findings.is_empty());
        assert!(!vcs.dirs.borrow()[0].exists());
    }
}

#[tokio::test]
async fn stages_static_artifact_keeps_good_report_when_a_member_checksum_is_wrong() {
    let temp = tempfile::tempdir().unwrap();
    let mut bytes = zip_bytes(&[
        ("damaged.json", eslint_report("damaged.ts")),
        ("valid.json", eslint_report("valid.ts")),
    ]);
    // Change the bad member's CRC in both headers without altering its payload.
    for (signature, offset) in [(b"PK\x03\x04", 14), (b"PK\x01\x02", 16)] {
        let crc = bytes
            .windows(4)
            .position(|window| window == signature)
            .unwrap()
            + offset;
        bytes[crc] ^= 1;
    }
    let vcs = Vcs::new(CheckStatus::Ok, Download::Archive(bytes));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    let detail = rows[0].detail.as_deref().unwrap();
    assert!(detail.starts_with("Partial coverage: 1 unread"), "{detail}");
    assert!(detail.contains("1 unread ZIP members"), "{detail}");
    assert!(detail.contains("damaged.json"), "{detail}");
    assert_eq!(rows[0].findings.len(), 1);
    assert_eq!(rows[0].findings[0].file, "valid.ts");
}

#[tokio::test]
async fn stages_static_artifact_rejects_underreported_expansion() {
    let temp = tempfile::tempdir().unwrap();
    let mut report = eslint_report("oversized.ts");
    report.push_str(&" ".repeat(1_000_001));
    let mut archive = zip_bytes(&[("report.json", report)]);
    assert!(archive.len() < 10_000, "fixture must genuinely compress");
    // Understate the uncompressed length in both headers, leaving the actual
    // compressed payload and its CRC unchanged.
    for (signature, offset) in [(b"PK\x03\x04", 22), (b"PK\x01\x02", 24)] {
        let index = archive
            .windows(4)
            .position(|window| window == signature)
            .unwrap()
            + offset;
        archive[index..index + 4].copy_from_slice(&100u32.to_le_bytes());
    }
    let vcs = Vcs::new(CheckStatus::Ok, Download::Archive(archive));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    assert!(rows[0].findings.is_empty());
    let detail = rows[0].detail.as_deref().unwrap();
    assert!(
        detail.starts_with("Partial coverage: 1 unread") && detail.contains("report.json"),
        "{detail}"
    );
}

#[tokio::test]
async fn stages_static_artifact_charges_underreported_bytes_to_the_total_cap() {
    let temp = tempfile::tempdir().unwrap();
    let padded_report = |file, len| {
        let mut report = eslint_report(file);
        report.push_str(&" ".repeat(len - report.len()));
        report
    };
    let empty_report = "[]".to_owned() + &" ".repeat(999_998);
    let mut archive = zip_bytes(&[
        ("0-damaged.json", "[]".into()),
        ("1.json", padded_report("kept.ts", 999_800)),
        ("2.json", empty_report.clone()),
        ("3.json", empty_report.clone()),
        ("4.json", empty_report.clone()),
        ("5.json", empty_report),
        ("6.json", padded_report("over-cap.ts", 200)),
    ]);
    // The two decoded bytes do not fit in the one byte declared by this member.
    for (signature, offset) in [(b"PK\x03\x04", 22), (b"PK\x01\x02", 24)] {
        let index = archive
            .windows(4)
            .position(|window| window == signature)
            .unwrap()
            + offset;
        archive[index..index + 4].copy_from_slice(&1u32.to_le_bytes());
    }
    let vcs = Vcs::new(CheckStatus::Ok, Download::Archive(archive));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    assert_eq!(
        rows[0].detail.as_deref(),
        Some(
            "Partial coverage: 2 unread (0 file limit, 1 byte cap, 1 unread ZIP members; first: \"0-damaged.json\"), 0 parse errors"
        )
    );
    assert_eq!(rows[0].findings.len(), 1);
    assert_eq!(rows[0].findings[0].file, "kept.ts");
}

#[tokio::test]
async fn stages_static_artifact_ignores_unsafe_zip_paths() {
    let temp = tempfile::tempdir().unwrap();
    let outside = temp.path().join("outside.json");
    let unsafe_names = [
        "../outside.json",
        outside.to_str().unwrap(),
        "nested/../../unsafe.json",
        "C:/unsafe.json",
        "a\\..\\unsafe.json",
    ];
    // Write safe equal-length names first: the ZIP writer may normalize paths.
    // Replace the exact local and central directory names to test raw input.
    let placeholders: Vec<_> = unsafe_names
        .iter()
        .enumerate()
        .map(|(i, name)| format!("{i}{}", "x".repeat(name.len() - 1)))
        .collect();
    let mut files: Vec<_> = placeholders
        .iter()
        .map(|name| (name.as_str(), eslint_report("unsafe.ts")))
        .collect();
    files.push(("nested/report.json", eslint_report("inside.ts")));
    let mut archive = zip_bytes(&files);
    for (placeholder, unsafe_name) in placeholders.iter().zip(unsafe_names) {
        let positions: Vec<_> = archive
            .windows(placeholder.len())
            .enumerate()
            .filter_map(|(i, bytes)| (bytes == placeholder.as_bytes()).then_some(i))
            .collect();
        assert_eq!(positions.len(), 2);
        for position in positions {
            archive[position..position + placeholder.len()].copy_from_slice(unsafe_name.as_bytes());
        }
    }
    let vcs = Vcs::new(CheckStatus::Ok, Download::Archive(archive));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Ok);
    assert_eq!(rows[0].findings.len(), 1);
    assert_eq!(rows[0].findings[0].file, "inside.ts");
    assert!(!outside.exists());
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
}

#[tokio::test]
async fn stages_static_artifact_selects_first_fifty_sorted_reports() {
    let temp = tempfile::tempdir().unwrap();
    let mut paths = (1..=49).map(|i| format!("{i:02}.ts")).collect::<Vec<_>>();
    // UTF-16 ordering (as used before extraction was removed) puts the
    // supplementary-plane name before the BMP private-use name.
    paths.extend(["\u{10000}.ts".into(), "\u{e000}.ts".into()]);
    // Create reports in reverse order so archive order cannot be used as the cap.
    let files = paths
        .iter()
        .rev()
        .map(|path| (path.as_str(), eslint_report(path)))
        .collect();
    let vcs = Vcs::new(CheckStatus::Ok, Download::Files(files));
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&vcs),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    assert_eq!(
        rows[0].detail.as_deref(),
        Some("Partial coverage: 1 unread (1 file limit, 0 byte cap), 0 parse errors")
    );
    assert!(!vcs.dirs.borrow()[0].exists());
    let actual: Vec<_> = rows[0].findings.iter().map(|f| f.file.as_str()).collect();
    assert_eq!(actual, paths[..50]);
}

#[tokio::test]
async fn stages_static_gh_artifact_uses_pinned_head_and_bounded_reports() {
    let temp = tempfile::tempdir().unwrap();
    let bin = temp.path().join("gh");
    let archive = temp.path().join("fixture.zip");
    fs::write(
        &archive,
        zip_bytes(&[
            ("nested/report.json", eslint_report("hit.ts")),
            ("oversized.json", "x".repeat(1_000_001)),
        ]),
    )
    .unwrap();
    let head = "a".repeat(40);
    let runs = json!([{"total_count":2,"workflow_runs":[{"id":8,"head_sha":"b".repeat(40)},{"id":9,"head_sha":head,"status":"completed"}]}]);
    fake(
        &bin,
        &format!(
            r#"
case "$*" in
  'api repos/fixture/revu/actions/runs?head_sha={head}&per_page=100 --paginate --slurp') printf '%s' '{runs}';;
  'api repos/fixture/revu/actions/runs/9/artifacts?per_page=100 --paginate --slurp')
    printf '%s' '[{{"total_count":3,"artifacts":[{{"id":17,"name":"revu-static-bundle","expired":true}},{{"id":18,"name":"other","expired":false}},{{"id":19,"name":"revu-static-bundle","expired":false}}]}}]';;
  'api repos/fixture/revu/actions/artifacts/19/zip') /bin/cat '{}';;
  *) printf 'unexpected gh arguments\n' >&2; exit 90;;
esac"#,
            archive.display()
        ),
    );
    let gh = Gh::new(bin, &Default::default());
    let rows = run_static_stage(
        &[artifact_tool()],
        &input(temp.path(), ReviewMode::Pr, &[]),
        StaticStageOptions {
            vcs: Some(&gh),
            temp_root: Some(temp.path()),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(rows[0].status, StaticStatus::Failed);
    assert_eq!(
        rows[0].detail.as_deref(),
        Some("Partial coverage: 1 unread (0 file limit, 1 byte cap), 0 parse errors")
    );
    assert_eq!(rows[0].findings.len(), 1);
    assert_eq!(rows[0].findings[0].file, "hit.ts");
    assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 3);
}

#[test]
fn stages_static_zero_start_lines_are_normalized_before_assembling_findings() {
    let report = json!([{"filePath":"src.ts","messages":[
        {"line":2,"endLine":3,"ruleId":"valid"},
        {"line":0,"endLine":0,"ruleId":"file-level"}
    ]}]);
    let rows =
        parsers::parse_static_output("eslint", Some("eslint-json"), &report.to_string(), "/repo")
            .unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0].line, rows[0].end_line), (2, Some(3)));
    assert_eq!((rows[1].line, rows[1].end_line), (1, None));
    assert_eq!(rows[1].id, "eslint:1:src.ts:1:file-level");

    let annotations = [Annotation {
        path: "src.ts".into(),
        start_line: Some(0),
        end_line: Some(0),
        annotation_level: None,
        message: None,
    }];
    let rows = parsers::parse_check_run_annotations("check", &annotations, "/repo").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!((rows[0].line, rows[0].end_line), (1, None));
}

fn fake(path: &Path, script: &str) {
    shell_fixture(path, script).unwrap();
}

#[tokio::test]
async fn stages_static_host_mise_child_path_and_filtered_files() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("worktree");
    let bin = temp.path().join("bin");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&bin).unwrap();
    fs::write(root.join("filtered.ts"), "").unwrap();
    fs::write(root.join("hidden.json"), "{invalid").unwrap();
    let raw = input(&root, ReviewMode::Branch, &["filtered.ts", "hidden.json"]);
    let filtered = input(&root, ReviewMode::Branch, &["filtered.ts"]);
    for exe in ["check", "mise"] {
        fake(
            &bin.join(exe),
            "printf '%s\\n' \"${0##*/}\" \"$@\" > invocation\n/usr/bin/env > environment\n/bin/cat evidence\nexit 1",
        );
        fake(&root.join(exe), ": > checkout-started; exit 99");
    }
    let original_path = std::env::var_os("PATH");
    let settings = ProcessSettings {
        env: [
            (
                "PATH",
                std::env::join_paths([Path::new("."), &root, &bin]).unwrap(),
            ),
            ("HOME", temp.path().into()),
            ("LANG", "C".into()),
            ("LC_ALL", "C".into()),
            ("TMPDIR", temp.path().into()),
            ("MODEL_KEY", "must-not-pass".into()),
        ]
        .into(),
        ..ProcessSettings::default()
    };
    for runner in [StaticRunnerKind::Host, StaticRunnerKind::Mise] {
        for case in fixture()["formats"].as_array().unwrap() {
            let format = case["format"].as_str().unwrap();
            let diagnostic_root = &filtered.cwd;
            let output = case["input"]
                .to_string()
                .replace("/fixture/worktree", diagnostic_root);
            fs::write(root.join("evidence"), output).unwrap();
            let tool = StaticToolConfig {
                cmd: Some("check 'quoted argument' {files}".into()),
                image: Some("fixture:tag".into()),
                format: Some(format.into()),
                ..config(format, runner)
            };
            let results = run_static_stage(
                &[tool],
                &filtered,
                StaticStageOptions {
                    builtin_input: Some(&raw),
                    process: Some(&settings),
                    ..StaticStageOptions::default()
                },
            )
            .await
            .unwrap();
            assert_eq!(
                results.iter().map(|r| r.tool.as_str()).collect::<Vec<_>>(),
                ["config-syntax", "secrets", "osv", "tsc", "biome", format]
            );
            assert_eq!(results[0].findings[0].file, "hidden.json");
            assert_eq!(results[3].status, StaticStatus::Skipped);
            assert_eq!(results[4].status, StaticStatus::Skipped);
            let actual = &results[5];
            assert_eq!(actual.status, StaticStatus::Ok, "{:?}", actual.detail);
            assert_eq!(actual.detail.as_deref(), Some("exited 1"));
            assert_eq!(
                serde_json::to_value(&actual.findings).unwrap(),
                case["findings"]
            );
            let suffix = "check\nquoted argument\n--\nfiltered.ts\n";
            let expected = match runner {
                StaticRunnerKind::Host => suffix.into(),
                StaticRunnerKind::Mise => format!("mise\nexec\n--\n{suffix}"),
                StaticRunnerKind::Docker | StaticRunnerKind::Ci => unreachable!(),
            };
            assert_eq!(
                fs::read_to_string(root.join("invocation")).unwrap(),
                expected
            );
            let environment = fs::read_to_string(root.join("environment")).unwrap();
            let mut vars: Vec<_> = environment
                .lines()
                .map(|line| line.split_once('=').unwrap())
                .filter(|(name, _)| !matches!(*name, "PWD" | "SHLVL" | "_"))
                .collect();
            vars.sort_unstable();
            let home = temp.path().to_str().unwrap();
            let path = bin.canonicalize().unwrap();
            assert_eq!(
                vars,
                [
                    ("HOME", home),
                    ("LANG", "C"),
                    ("LC_ALL", "C"),
                    ("PATH", path.to_str().unwrap()),
                    ("TMPDIR", home),
                ]
            );
            assert!(!root.join("checkout-started").exists());
            assert_eq!(std::env::var_os("PATH"), original_path);
        }
    }
    fs::remove_file(root.join("invocation")).unwrap();
    let docker = StaticToolConfig {
        cmd: Some("check {files}".into()),
        ..config("docker", StaticRunnerKind::Docker)
    };
    let tools = [docker, config("host", StaticRunnerKind::Host)];
    let results = run_static_stage(
        &tools,
        &filtered,
        StaticStageOptions {
            process: Some(&settings),
            ..StaticStageOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(
        results[5..]
            .iter()
            .all(|r| r.status == StaticStatus::Skipped)
    );
    assert!(!root.join("invocation").exists());

    fake(&root.join("checker"), ": > ran-local-checker");
    let explicit = StaticToolConfig {
        cmd: Some("./checker {files}".into()),
        format: Some("eslint-json".into()),
        ..config("host", StaticRunnerKind::Host)
    };
    let cancel = tokio_util::sync::CancellationToken::new();
    let local = process::run_configured_process(&explicit, &filtered, &settings, &cancel).await;
    assert_eq!(local.status, StaticStatus::Ok);
    assert!(root.join("ran-local-checker").is_file());
}

#[test]
fn stages_static_docker_in_isolated_child() {
    use revu_core::test_support::{ChildLimits, TestContext};
    use std::ffi::OsStr;

    let ctx = TestContext::new().unwrap();
    let bin = ctx.root().join("bin");
    let missing = ctx.root().join("missing");
    fs::create_dir(&bin).unwrap();
    fs::create_dir(&missing).unwrap();
    fake(
        &bin.join("docker"),
        &format!(
            "[ \"${{0##*/}}\" = docker ] || exit 99\n{}",
            include_str!("../../revu/tests/pipeline_pr/adapters/cli/static_docker.sh"),
        ),
    );
    assert!(bin.join("docker").is_symlink());
    for program in ["check", "mise"] {
        fake(
            &bin.join(program),
            "printf 'unexpected host execution' > \"${0%/*}/host-started\"; exit 99",
        );
    }
    let executable = std::env::current_exe().unwrap();
    for path in [&bin, &missing] {
        // The launcher resolves Docker from the process environment, so isolate
        // the entire process rather than mutating PATH in a parallel test suite.
        let child = ctx
            .spawn(
                "/bin/sh",
                &[
                    OsStr::new("-c"),
                    OsStr::new(
                        "export PATH=\"$1\" REVU_STATIC_TEST_ROOT=\"$2\"; shift 2; exec \"$@\"",
                    ),
                    OsStr::new("static-test"),
                    path.as_os_str(),
                    ctx.root().as_os_str(),
                    executable.as_os_str(),
                    OsStr::new("--exact"),
                    OsStr::new("stages_static_docker_child"),
                    OsStr::new("--ignored"),
                ],
                ChildLimits::default(),
            )
            .unwrap();
        let output = child.output().unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }
    assert!(!bin.join("host-started").exists());
}

#[tokio::test]
#[ignore = "spawned by the isolated PATH test"]
async fn stages_static_docker_child() {
    let fixture_root = PathBuf::from(std::env::var_os("REVU_STATIC_TEST_ROOT").unwrap());
    let bin = fixture_root.join("bin");
    let root = fixture_root.join("checkout");
    fs::create_dir_all(root.join("src")).unwrap();
    for file in [
        "filtered.ts",
        "src/example.ts",
        "src/example.rb",
        "src/example file.ts",
        ".git",
    ] {
        fs::write(root.join(file), "").unwrap();
    }
    let external = fixture_root.join("external");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("outside.ts"), "").unwrap();
    if !root.join("link").exists() {
        symlink(&external, root.join("link")).unwrap();
        symlink(external.join("outside.ts"), root.join("symlink.ts")).unwrap();
    }
    let pr = input(&root, ReviewMode::Pr, &["filtered.ts"]);
    let docker = StaticToolConfig {
        cmd: Some("check 'quoted argument' {files}".into()),
        image: Some("fixture:tag".into()),
        format: Some("eslint-json".into()),
        ..config("docker", StaticRunnerKind::Docker)
    };
    let host = StaticToolConfig {
        cmd: Some("check {files}".into()),
        ..config("host", StaticRunnerKind::Host)
    };
    let mise = StaticToolConfig {
        cmd: Some("check {files}".into()),
        ..config("mise", StaticRunnerKind::Mise)
    };
    let settings = ProcessSettings {
        env: [("PATH", bin.clone().into_os_string())].into(),
        ..Default::default()
    };
    let tools = [docker.clone(), host, mise];
    let path = std::env::var_os("PATH").unwrap();
    let missing = Path::new(&path) == fixture_root.join("missing");
    if missing {
        let rows = run_static_stage(
            &tools,
            &pr,
            StaticStageOptions {
                process: Some(&settings),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let rows = &rows[rows.len() - 3..];
        assert_eq!(rows[0].status, StaticStatus::Failed);
        assert!(
            rows[0]
                .detail
                .as_deref()
                .unwrap()
                .contains("Docker executable not found")
        );
        assert!(rows[1..].iter().all(|r| r.status == StaticStatus::Skipped));
        return;
    }
    for case in fixture()["formats"].as_array().unwrap() {
        let format = case["format"].as_str().unwrap();
        fs::write(
            bin.join("docker-report"),
            case["input"]
                .to_string()
                .replace("/fixture/worktree", "/app"),
        )
        .unwrap();
        let tool = StaticToolConfig {
            name: format.into(),
            format: Some(format.into()),
            ..docker.clone()
        };
        let rows = run_static_stage(&[tool], &pr, Default::default())
            .await
            .unwrap();
        let row = rows.last().unwrap();
        assert_eq!(row.status, StaticStatus::Ok, "{:?}", row.detail);
        assert_eq!(row.detail.as_deref(), Some("exited 1"));
        assert_eq!(
            serde_json::to_value(&row.findings).unwrap(),
            case["findings"]
        );
    }
    let mut report = vec![json!({"filePath":"/app/filtered.ts","messages":[
        {"line":1,"ruleId":"safe\u{1b}rule","message":format!("hello\u{1b}\u{85}{}", "界".repeat(2000))},
        {"line":2,"ruleId":"界".repeat(201),"message":"long rule"}
    ]})];
    for path in [
        "/app/missing.ts",
        "/outside/../app/filtered.ts",
        "/app/../app/filtered.ts",
        "../filtered.ts",
        "file://remote/app/filtered.ts",
        "file:///app/%2e%2e/app/filtered.ts",
        "file:///app/filtered.ts%00",
        "link/outside.ts",
        "symlink.ts",
        ".git",
        "src",
    ] {
        report.push(json!({"filePath":path,"messages":[{"line":1,"message":"forged"}]}));
    }
    fs::write(
        bin.join("docker-report"),
        serde_json::to_vec(&report).unwrap(),
    )
    .unwrap();
    let rows = run_static_stage(
        &tools,
        &pr,
        StaticStageOptions {
            process: Some(&settings),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let rows = &rows[rows.len() - 3..];
    assert_eq!(rows[0].status, StaticStatus::Ok);
    let [finding, long] = rows[0].findings.as_slice() else {
        panic!("expected only the two findings for the reviewed file");
    };
    assert_eq!(finding.file, "filtered.ts");
    assert_eq!(finding.id, "docker:0:filtered.ts:1:saferule");
    assert_eq!(finding.rule_id.as_deref(), Some("static:docker:saferule"));
    let bounded = "界".repeat(200);
    assert_eq!(long.id, format!("docker:1:filtered.ts:2:{bounded}"));
    assert_eq!(long.rule_id, Some(format!("static:docker:{bounded}")));
    assert!(finding.title.starts_with("hello界"));
    assert_eq!(finding.title, finding.body);
    assert!(finding.title.len() <= 4096 && finding.title.len() > 4092);
    assert!(!finding.id.chars().any(char::is_control));
    assert!(!finding.title.chars().any(char::is_control));
    for row in &rows[1..] {
        assert_eq!(row.status, StaticStatus::Skipped);
        assert!(
            row.detail
                .as_deref()
                .unwrap()
                .contains("docker runner with an image or CI")
        );
    }
    for (report, limit, expected) in [
        (
            "untrusted malformed report".into(),
            settings.max_output_bytes,
            "Docker sandbox returned an invalid static report",
        ),
        (
            eslint_report("/app/fabricated.ts"),
            settings.max_output_bytes,
            "exited 1",
        ),
        (
            "x".repeat(4096),
            128,
            "Docker sandbox output limit exceeded",
        ),
    ] {
        fs::write(bin.join("docker-report"), report).unwrap();
        let bounded = ProcessSettings {
            max_output_bytes: limit,
            ..ProcessSettings::default()
        };
        let row = process::run_configured_process(
            &docker,
            &pr,
            &bounded,
            &tokio_util::sync::CancellationToken::new(),
        )
        .await;
        assert_eq!(row.status, StaticStatus::Failed);
        assert_eq!(row.detail.as_deref(), Some(expected));
        assert!(row.findings.is_empty());
        assert!(!bin.join("docker-name").exists());
    }
    for (count, status) in [(500, StaticStatus::Ok), (501, StaticStatus::Failed)] {
        let messages = vec![json!({"line": 1, "message":"finding"}); count];
        fs::write(
            bin.join("docker-report"),
            json!([
                {"filePath":"/app/fabricated.ts","messages":messages},
                {"filePath":"/app/filtered.ts","messages":messages}
            ])
            .to_string(),
        )
        .unwrap();
        let row = process::run_configured_process(
            &docker,
            &pr,
            &settings,
            &tokio_util::sync::CancellationToken::new(),
        )
        .await;
        assert_eq!(row.status, status);
        assert_eq!(row.findings.len(), 500);
        assert!(row.findings.iter().all(|f| f.file == "filtered.ts"));
        for mode in [ReviewMode::Pr, ReviewMode::Branch] {
            let notes =
                execution_notes(&tools, std::slice::from_ref(&row), mode).collect::<Vec<_>>();
            if count == 500 {
                assert!(notes.is_empty());
            } else {
                assert_eq!(
                    notes,
                    ["Static check docker: exited 1; static finding limit exceeded"]
                );
            }
        }
        assert!(!bin.join("docker-name").exists());
    }
    let calls = fs::read_to_string(bin.join("docker-calls")).unwrap();
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.starts_with("info "))
            .count(),
        1
    );
    assert_eq!(
        calls
            .lines()
            .filter(|line| line.starts_with("container start "))
            .count(),
        fixture()["formats"].as_array().unwrap().len() + 6
    );
    assert!(calls.contains("check quoted argument -- filtered.ts"));
}

#[tokio::test]
async fn stages_static_process_distinguishes_spawn_timeout_output_and_nonzero() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().join("worktree");
    let bin = temp.path().join("bin");
    fs::create_dir(&root).unwrap();
    fs::create_dir(&bin).unwrap();
    fs::write(root.join("source.rs"), "").unwrap();
    fake(
        &bin.join("stuck"),
        "printf '%s' $$ > child.pid\nwhile :; do :; done",
    );
    fake(
        &bin.join("loud"),
        "printf '%s' $$ > child.pid\nwhile :; do printf '123456789012345678901234567890'; done",
    );
    fake(
        &bin.join("ordinary"),
        "printf 'fixture nonzero diagnostic' >&2\nexit 9",
    );
    let input = input(&root, ReviewMode::Branch, &["source.rs"]);
    let settings = ProcessSettings {
        timeout: Duration::from_secs(2),
        max_output_bytes: 128,
        env: [("PATH", bin.into_os_string())].into(),
    };
    for (cmd, diagnostic) in [
        ("missing", "static command failed to start or read output"),
        ("stuck", "timed out"),
        ("loud", "output limit exceeded"),
        ("ordinary", "fixture nonzero diagnostic"),
    ] {
        let tool = StaticToolConfig {
            cmd: Some(format!("{cmd} {{files}}")),
            format: Some("eslint-json".into()),
            ..config("fixture", StaticRunnerKind::Host)
        };
        let results = run_static_stage(
            &[tool],
            &input,
            StaticStageOptions {
                process: Some(&settings),
                ..StaticStageOptions::default()
            },
        )
        .await
        .unwrap();
        let result = results.last().unwrap();
        assert_eq!(result.status, StaticStatus::Failed);
        assert_eq!(result.detail.as_deref(), Some(diagnostic), "{cmd}");
        assert!(result.findings.is_empty());
        if matches!(cmd, "stuck" | "loud") {
            let pid = fs::read_to_string(root.join("child.pid")).unwrap();
            assert!(
                !std::process::Command::new("/bin/kill")
                    .args(["-0", &pid])
                    .output()
                    .unwrap()
                    .status
                    .success(),
                "unreaped child {pid}"
            );
            fs::remove_file(root.join("child.pid")).unwrap();
        }
    }
}

#[tokio::test]
async fn stages_static_builtins_keep_valid_siblings_and_do_not_emit_secret_text() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::write(root.join("broken.json"), "{\n  \"a\":\n").unwrap();
    fs::write(root.join("big.toml"), "x".repeat(2 * 1024 * 1024 + 1)).unwrap();
    symlink("broken.json", root.join("symlink.json")).unwrap();
    let token = format!("ghp_{}", "0123456789abcdefghijklmnopqrstuvwxyz");
    let mut raw = input(
        root,
        ReviewMode::Pr,
        &["broken.json", "big.toml", "symlink.json", "source.ts"],
    );
    raw.hunks.push(DiffHunk { file:"source.ts".into(),text:format!("@@ -1,2 +1,3 @@\n const prior = '{token}';\n+const candidate = '{token}';\n+const untrusted = '{token}';"),new_start:1,new_lines:3,added_lines:vec![2] });
    let filtered = input(root, ReviewMode::Pr, &[]);
    let results = run_static_stage(
        &[],
        &filtered,
        StaticStageOptions {
            builtin_input: Some(&raw),
            ..StaticStageOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(has_failed_builtin(&results));
    assert_eq!(results[0].status, StaticStatus::Failed);
    assert_eq!(
        results[0].detail.as_deref(),
        Some("incomplete config coverage: read limit exceeded=1, unreadable file=1")
    );
    assert_eq!(results[0].findings.len(), 1);
    assert_eq!(
        results[0].findings[0].rule_id.as_deref(),
        Some("static:config-syntax:json")
    );
    assert_eq!(results[0].findings[0].line, 2);
    assert_eq!(results[1].findings.len(), 1);
    assert_eq!(results[1].findings[0].line, 2);
    assert_eq!(
        results[1].findings[0].rule_id.as_deref(),
        Some("static:secrets:github")
    );
    assert!(!serde_json::to_string(&results).unwrap().contains(&token));
    let skipped = run_static_stage(
        &[],
        &raw,
        StaticStageOptions {
            config_syntax: Some(false),
            secrets: Some(false),
            ..StaticStageOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(
        skipped[..2]
            .iter()
            .all(|r| r.status == StaticStatus::Skipped
                && r.findings.is_empty()
                && r.detail.as_deref() == Some("disabled"))
    );
    raw.changed_files = (0..201).map(|i| format!("config-{i}.json")).collect();
    let capped = run_static_stage(&[], &raw, StaticStageOptions::default())
        .await
        .unwrap();
    assert_eq!(capped[0].status, StaticStatus::Failed);
    assert_eq!(
        capped[0].detail.as_deref(),
        Some("incomplete config coverage: read limit exceeded=1")
    );
    assert!(
        run_static_stage(&[], &filtered, StaticStageOptions::default())
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn stages_static_secret_scan_rejects_raw_byte_and_row_budget_overruns() {
    let temp = tempfile::tempdir().unwrap();
    let mut review = input(temp.path(), ReviewMode::Pr, &[]);
    // Exercise the aggregate byte cap with small row counts, and the row cap with
    // a diff far below the byte cap. Deleted rows still count toward input work.
    let context = format!("-{}", "x".repeat(4 * 1024 * 1024));
    let rows = "+\n".repeat(128 * 1024);
    for texts in [vec![context.as_str(), &context], vec![rows.as_str()]] {
        review.hunks = texts
            .into_iter()
            .map(|text| DiffHunk {
                file: "src.txt".into(),
                text: text.into(),
                new_start: 1,
                new_lines: 1,
                added_lines: vec![1],
            })
            .collect();
        let results = run_static_stage(&[], &review, StaticStageOptions::default())
            .await
            .unwrap();
        assert_eq!(results[1].tool, "secrets");
        assert_eq!(results[1].status, StaticStatus::Failed);
        assert_eq!(results[1].detail.as_deref(), Some("scan limit exceeded"));
        assert!(results[1].findings.is_empty());
    }
}

#[tokio::test]
async fn stages_static_builtin_format_and_secret_findings_match_pinned_reference() {
    let oracle: Value =
        serde_json::from_str(include_str!("../../../parity/stages/static/builtin.json")).unwrap();
    let root = tempfile::tempdir().unwrap();
    let files = oracle["config"].as_object().unwrap();
    for (file, text) in files {
        fs::write(root.path().join(file), text.as_str().unwrap()).unwrap();
    }
    let mut review = input(
        root.path(),
        ReviewMode::Pr,
        &files.keys().map(String::as_str).collect::<Vec<_>>(),
    );
    let token = format!("ghp_{}", "0123456789abcdefghijklmnopqrstuvwxyz");
    review.hunks.push(DiffHunk {
        file: "src/example.ts".into(),
        text: format!("@@ -1 +1,2 @@\n const old = '{token}';\n+const added = '{token}';"),
        new_start: 1,
        new_lines: 2,
        added_lines: vec![2],
    });
    let evidence = run_static_stage(&[], &review, StaticStageOptions::default())
        .await
        .unwrap();
    let mut normalized = serde_json::to_value(&evidence[..2]).unwrap();
    for row in normalized.as_array_mut().unwrap() {
        assert_eq!(
            row.as_object_mut().unwrap().remove("builtin"),
            Some(Value::Bool(true))
        );
        for finding in row["findings"].as_array_mut().unwrap() {
            finding.as_object_mut().unwrap().remove("id");
        }
    }
    assert_eq!(normalized, oracle["results"]);
}

#[test]
fn stages_static_projection_matches_reference_at_and_above_cap() {
    let fixture = fixture();
    let rows: Vec<_> = (0..103)
        .map(|i| StaticResult {
            tool: format!("tool-{i}"),
            status: StaticStatus::Skipped,
            detail: Some(format!("detail-{i}")),
            findings: vec![],
            builtin: i % 2 == 0,
        })
        .collect();
    for (input, name) in [
        (&rows[..100], "coverageAtCap"),
        (&rows[..], "coverageAboveCap"),
    ] {
        let actual = project_static_checks(input, &[]);
        assert_eq!(
            json!({"length":actual.len(),"first":actual.first(),"last":actual.last()}),
            fixture[name]
        );
        for (i, row) in actual[..99].iter().enumerate() {
            assert_eq!(row.tool, format!("tool-{i}"));
            assert_eq!(row.detail.is_some(), i % 2 == 0);
        }
    }
    let mut huge: Vec<_> = rows
        .into_iter()
        .take(100)
        .map(|r| StaticResult {
            builtin: true,
            detail: Some("界".repeat(501)),
            ..r
        })
        .collect();
    let projected = project_static_checks(&huge, &[]);
    assert!(serde_json::to_vec(&projected).unwrap().len() <= 64 * 1024);
    assert_eq!(projected.len(), 100);
    assert!(projected[0].detail.is_none());
    assert_eq!(
        projected
            .last()
            .unwrap()
            .detail
            .as_ref()
            .unwrap()
            .chars()
            .count(),
        500
    );
    huge[0].builtin = false;
    huge[0].status = StaticStatus::Pending;
    let projected = project_static_checks(&huge, &["tool-0"]);
    assert_eq!(
        projected[0].detail.as_deref(),
        Some("界".repeat(500).as_str())
    );
    assert!(projected[1].detail.is_none());
    assert!(serde_json::to_vec(&projected).unwrap().len() <= 64 * 1024);
}

#[test]
fn stages_static_projection_trims_the_omission_detail_before_ci_details() {
    let detail = "界".repeat(500);
    let rows: Vec<_> = (0..101)
        .map(|i| StaticResult {
            tool: format!("tool-{i}"),
            status: StaticStatus::Pending,
            detail: Some(detail.clone()),
            findings: vec![],
            builtin: false,
        })
        .collect();
    let ci_tools: Vec<_> = rows.iter().map(|row| row.tool.as_str()).collect();
    let projected = project_static_checks(&rows, &ci_tools);
    assert_eq!(projected.len(), 100);
    for (projected, original) in projected[..99].iter().zip(&rows) {
        assert_eq!(projected.tool, original.tool);
        assert_eq!(projected.status, original.status);
    }
    assert_eq!(projected[99].tool, "static-checks");
    assert_eq!(projected[99].status, StaticStatus::Failed);
    assert!(projected[99].detail.is_none());
    assert_eq!(projected[98].detail.as_deref(), Some(detail.as_str()));
    assert!(serde_json::to_vec(&projected).unwrap().len() <= 64 * 1024);
}
