use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    time::Duration,
};

use regex::Regex;
use revu_core::{
    child_env::ChildEnv,
    input::{
        DiffHunk, ReviewInput, ReviewMode,
        repo_contracts::{BaseTreeReadOutcome, ChangeStatus, PreparedChange},
    },
    test_support::TestContext,
    types::MatchedRule,
};
use revu_engine::input::{
    chunk::{
        ChunkLimits, ChunkOptions, ChunkWork, FallbackReason, LineRange, RowClassification,
        RulesByFile, Treatment, chunk_review_input, chunk_rules, project_owned_rows,
    },
    docs_contract::{docs_contract_owns, read_head_document, select_docs_contract},
    docs_contract_markdown::markdown_prose_lines,
    docs_drift::{
        DocsTask, DocumentationSelectionTask, OmittedBytes, UnknownBytes,
        prepare_chunk_documentation, select_documentation_projections,
    },
    git::{
        Git, GitError, GitOptions,
        local::{PrepareContext, prepare_all_changes_input, prepare_staged_input},
        snapshot::snapshot_digest,
    },
    producer_consumer::render_producer_consumer_pairs,
    recorded_input::{
        RecordError, build_recorded_run_input, parse_recorded_run_input, recorded_run_input_digest,
        serialize_recorded_run_input,
    },
    rerun::{
        MaterializeError, ReconstructionError, RerunManifestV2, RerunManifestV3,
        chunk_rerun_manifest_v3, materialize_recorded_input, reconstruct_inline_chunk,
        reconstruct_recorded_chunk, rerun_manifest_v3_digest,
    },
    reviewed_source::{BaseTreeReader, ReviewedSource, ReviewedSources},
    selection::FileClassification,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

fn vector() -> Value {
    serde_json::from_str(include_str!(
        "../../revu/tests/golden/repo_chunks/vectors.json"
    ))
    .expect("repo_chunks/vectors.json")
}
fn input() -> ReviewInput {
    serde_json::from_value(vector()["input"].clone()).unwrap()
}
fn limits() -> ChunkLimits {
    ChunkLimits {
        max_files: 1,
        max_diff_lines: 500,
    }
}
fn hunk(file: &str, start: u64, rows: &[&str]) -> DiffHunk {
    DiffHunk {
        file: file.into(),
        text: format!("@@ -0,0 +{start},{} @@\n{}", rows.len(), rows.join("\n")),
        new_start: start,
        new_lines: rows.len() as u64,
        added_lines: rows
            .iter()
            .enumerate()
            .filter_map(|(i, row)| row.starts_with('+').then_some(start + i as u64))
            .collect(),
    }
}
fn with_hunks(hunks: Vec<DiffHunk>) -> ReviewInput {
    ReviewInput {
        changed_files: hunks
            .iter()
            .map(|h| h.file.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect(),
        hunks,
        ..input()
    }
}

#[test]
fn repo_chunks_typescript_boundaries_recorded_input_and_rerun() {
    let _context = TestContext::new().unwrap();
    let fixture = vector();
    let input = input();
    let plan = || {
        chunk_review_input(
            &input,
            &RulesByFile::new(),
            limits(),
            ChunkOptions::default(),
        )
    };
    let chunks = plan();
    assert_eq!(chunks, plan(), "repo_chunks repeated preparation");
    let boundaries: Vec<_> = chunks
        .iter()
        .map(|c| json!({"id":c.chunk.wire.id,"files":c.chunk.wire.files}))
        .collect();
    assert_eq!(
        json!(boundaries),
        fixture["boundaries"],
        "repo_chunks boundaries"
    );
    let recorded = build_recorded_run_input(&chunks).unwrap();
    let wire = serialize_recorded_run_input(&recorded).unwrap();
    assert_eq!(wire, fixture["recorded"], "repo_chunks recorded v2 bytes");
    assert_eq!(
        recorded_run_input_digest(&recorded).unwrap(),
        fixture["digest"],
        "repo_chunks recorded v2 digest"
    );
    assert_eq!(parse_recorded_run_input(wire.as_bytes()).unwrap(), recorded);
    for (i, expected) in fixture["manifests"].as_array().unwrap().iter().enumerate() {
        let chunk = &chunks[i];
        let manifest = chunk_rerun_manifest_v3(&recorded, &chunk.chunk.wire.id).unwrap();
        assert_eq!(json!(manifest), *expected, "repo_chunks manifest {i}");
        assert_eq!(
            reconstruct_recorded_chunk(&recorded, &manifest, &input.cwd).unwrap(),
            *chunk,
            "repo_chunks reconstruction {i}"
        );
    }
    for (limit, expected) in [(3, 2), (5, 2), (6, 1), (7, 1)] {
        let chunks = chunk_review_input(
            &input,
            &RulesByFile::new(),
            ChunkLimits {
                max_files: 3,
                max_diff_lines: limit,
            },
            ChunkOptions::default(),
        );
        assert_eq!(chunks.len(), expected, "repo_chunks maxDiffLines={limit}");
        if expected == 1 {
            assert_eq!(
                chunks[0].chunk.wire.id,
                "e6f2496cddc4f576b921adfb50b58e5ce85e86c187d67322ad0632a093be630d"
            );
        }
        assert_eq!(
            chunks
                .iter()
                .flat_map(|chunk| &chunk.input.hunks)
                .map(|hunk| (&hunk.file, &hunk.added_lines))
                .collect::<BTreeSet<_>>(),
            input
                .hunks
                .iter()
                .map(|hunk| (&hunk.file, &hunk.added_lines))
                .collect()
        );
    }
}

// Legacy expectations captured directly from chunk.ts on the same committed v2 seed.
const INLINE_V2: &str = r#"{"version":2,"source":{"repo":"owner/repo","mode":"branch","base_sha":"1111111111111111111111111111111111111111","head_sha":"2222222222222222222222222222222222222222","changed_files":["src/a.ts"],"hunks":[{"file":"src/a.ts","text":"@@ -0,0 +1,2 @@\n+export const greeting = '🐈';\n+export const n = 2;","new_start":1,"new_lines":2,"added_lines":[1,2]}],"snapshot":"eda6254e8af80d4fdaefb39ae5667ae8405aa95d238cb85c29f3a0dd774e46f3","digest":"0db9dd879c9525d074425a9a7c0ee1fe82233422a13d8bead9b9194bf326aef9"},"chunk":{"id":"fc44d475bb689e0a53ce448dbe9f5ffc05d8f353ed7a90f0fa8b8c7582278da1","index":0,"total":2,"files":["src/a.ts"],"other_files":[{"path":"src/b.ts","hunks":1}]},"rerun":{"profile":"deep","post":false}}"#;

#[test]
fn repo_chunks_legacy_shapes_and_reconstruction_refusals() {
    let fixture = vector();
    let mut recorded =
        parse_recorded_run_input(fixture["recorded"].as_str().unwrap().as_bytes()).unwrap();
    recorded.version = 1;
    for record in &mut recorded.chunks {
        record.work = None;
    }
    let wire = serialize_recorded_run_input(&recorded).unwrap();
    assert_eq!(
        recorded_run_input_digest(&recorded).unwrap(),
        "0c16588fd48f7fbcea1ada92c14569b09491d9bc1948235fb0c000ac67b0301c",
        "recorded-input v1 digest"
    );
    assert!(!wire.contains("\"work\":"));
    let recorded = parse_recorded_run_input(wire.as_bytes()).unwrap();
    let inline: RerunManifestV2 = serde_json::from_str(INLINE_V2).unwrap();
    assert_eq!(
        serde_json::to_string(&inline).unwrap(),
        INLINE_V2,
        "inline manifest v2 shape"
    );
    let manifest = chunk_rerun_manifest_v3(&recorded, &inline.chunk.id).unwrap();
    let result = reconstruct_recorded_chunk(&recorded, &manifest, "/fixture").unwrap();
    assert_eq!(
        reconstruct_inline_chunk(&inline, "/fixture").unwrap(),
        result
    );
    for value in [
        RerunManifestV3 {
            version: 4,
            ..manifest.clone()
        },
        RerunManifestV3 {
            input_ref: "bad".into(),
            ..manifest.clone()
        },
        RerunManifestV3 {
            digest: "bad".into(),
            ..manifest.clone()
        },
    ] {
        assert_eq!(
            reconstruct_recorded_chunk(&recorded, &value, "/fixture"),
            Err(ReconstructionError::Unavailable)
        );
    }
    let with_id = |id: &str| RerunManifestV3 {
        chunk_id: id.into(),
        digest: rerun_manifest_v3_digest(&manifest.input_ref, id),
        ..manifest.clone()
    };
    assert_eq!(
        reconstruct_recorded_chunk(&recorded, &with_id("missing"), "/fixture"),
        Err(ReconstructionError::Unavailable)
    );
    assert_eq!(
        reconstruct_recorded_chunk(&recorded, &with_id("docs-contract-v1:fixture"), "/fixture"),
        Err(ReconstructionError::DocumentationContractUnsupported)
    );
    let mut duplicate = recorded.clone();
    duplicate.chunks.push(duplicate.chunks[0].clone());
    assert_eq!(
        reconstruct_recorded_chunk(&duplicate, &manifest, "/fixture"),
        Err(ReconstructionError::Unavailable)
    );
    let mut modified = inline;
    modified.source.hunks[0].text.push_str("tampered");
    assert_eq!(
        reconstruct_inline_chunk(&modified, "/fixture"),
        Err(ReconstructionError::Unavailable)
    );
}

#[test]
fn repo_chunks_replays_typescript_v1_in_insertion_order() {
    let fixture = vector();
    let capture = &fixture["reorderedV1"];
    let payload = capture["payload"].as_str().unwrap();
    assert!(payload.starts_with("{\"chunks\":"));
    let pretty =
        serde_json::to_string_pretty(&serde_json::from_str::<Value>(payload).unwrap()).unwrap();
    let input = parse_recorded_run_input(pretty.as_bytes()).unwrap();
    let manifest: RerunManifestV3 = serde_json::from_value(capture["manifest"].clone()).unwrap();
    assert_eq!(serialize_recorded_run_input(&input).unwrap(), payload);
    assert_eq!(
        recorded_run_input_digest(&input).unwrap(),
        manifest.input_ref
    );
    let chunk = reconstruct_recorded_chunk(&input, &manifest, "/fixture").unwrap();
    assert_eq!(chunk.input.changed_files, ["src/a.ts"]);
    assert_eq!(chunk.input.hunks[0].added_lines, [1, 2]);
    assert_eq!(chunk.work, ChunkWork::ordinary(&manifest.chunk_id));

    let mut altered = input;
    altered.chunks[0].source.hunks[0].text.push_str(" changed");
    assert_eq!(
        reconstruct_recorded_chunk(&altered, &manifest, "/fixture"),
        Err(ReconstructionError::Unavailable)
    );
}

#[test]
fn repo_chunks_rejects_unknown_persisted_hunk_key() {
    let fixture = vector();
    let payload = fixture["recorded"].as_str().unwrap();
    assert!(parse_recorded_run_input(payload.as_bytes()).is_ok());
    let invalid = payload.replacen(
        "\"added_lines\":",
        "\"unexpected\":true,\"added_lines\":",
        1,
    );
    assert_ne!(invalid, payload);
    assert_eq!(
        parse_recorded_run_input(invalid.as_bytes()),
        Err(RecordError::Unsafe)
    );
}

#[test]
fn repo_chunks_record_rejects_empty_mixed_and_oversized() {
    assert_eq!(build_recorded_run_input(&[]), Err(RecordError::Empty));
    let mut chunks = chunk_review_input(
        &input(),
        &RulesByFile::new(),
        limits(),
        ChunkOptions::default(),
    );
    let repo = chunks[1].input.repo.clone();
    chunks[1].input.repo = "other/repo".into();
    assert_eq!(build_recorded_run_input(&chunks), Err(RecordError::Mixed));
    chunks[1].input.repo = repo;
    chunks[1].input.source_snapshot = Some(std::sync::Arc::new(
        revu_core::input::RecordedInputSnapshot {
            version: revu_core::types::SnapshotVersion,
            patch: b"fixture".to_vec(),
            entries: vec![],
            digest: "fixture".into(),
        },
    ));
    assert_eq!(build_recorded_run_input(&chunks), Err(RecordError::Mixed));
    chunks[1].input.source_snapshot = None;
    chunks[1].input.author_instructions = Some("猫".repeat(3 * 1024 * 1024));
    assert_eq!(
        build_recorded_run_input(&chunks),
        Err(RecordError::TooLarge)
    );
}

#[test]
fn repo_chunks_partition_rules_treatment_precedence_and_hunkless_files() {
    let files = [
        "z/core.ts",
        "a/spec.test.ts",
        "b/util.ts",
        "docs/Doc.md",
        "c/sub/f.ts",
        "c/f.ts",
    ];
    let hunks: Vec<_> = files
        .iter()
        .enumerate()
        .map(|(i, file)| DiffHunk {
            file: (*file).into(),
            text: format!("@@ -0,0 +1 @@\n+{i}"),
            new_start: 1,
            new_lines: 1,
            added_lines: vec![1],
        })
        .collect();
    let input = ReviewInput {
        changed_files: files
            .into_iter()
            .chain(["bin.dat", "z.log"])
            .map(str::to_owned)
            .collect(),
        hunks,
        ..input()
    };
    let rule = |source: &str| {
        vec![MatchedRule {
            rule_id: "rule".into(),
            path: "**".into(),
            instructions: "fixture".into(),
            source: source.into(),
            docs: vec![],
        }]
    };
    let rules = BTreeMap::from([
        ("c/sub/f.ts".into(), rule("/fixture/c/sub/.revu.yaml")),
        ("b/util.ts".into(), rule("/fixture/b/.revu.yaml")),
    ]);
    let limits = ChunkLimits {
        max_files: 2,
        max_diff_lines: 4,
    };
    let plan = |options| chunk_review_input(&input, &rules, limits, options);
    let plain = plan(ChunkOptions::default());
    assert_eq!(
        plain
            .iter()
            .map(|c| c.chunk.wire.id.as_str())
            .collect::<Vec<_>>(),
        [
            "8f93c175a67651ce6a2a17dff9ba714ba6379a4b8b7b757c12235e25d0bd8209",
            "ba2820ea6868c344e5ecdb3486a30d6394b751843e82a727e019706f940a061e",
            "3e963337a97c11202aa15bd812190fcf1c602b86f14b00c61de27a030b1e85f9",
            "7134769f6811e52c00b4c396f069c5f8645d3eb3c929070c8b6454029267cc54"
        ]
    );
    assert_eq!(plain[0].chunk.classification_mix, ["source", "test"]);
    let file_treatments = BTreeMap::from([
        ("z/core.ts".into(), Treatment::Full),
        ("a/spec.test.ts".into(), Treatment::Skip),
        ("docs/Doc.md".into(), Treatment::Light),
        ("bin.dat".into(), Treatment::Skip),
        ("z.log".into(), Treatment::Light),
    ]);
    let hunk_treatments = BTreeMap::from([
        (0, Treatment::Skip),
        (1, Treatment::Light),
        (3, Treatment::Full),
    ]);
    let chunks = plan(ChunkOptions {
        file_treatments: Some(&file_treatments),
        hunk_treatments: Some(&hunk_treatments),
        ..ChunkOptions::default()
    });
    let expected = [
        (
            "816c31925cf0b4e65523e67fa47e44c1923818c34f808c58e3655644b1cb5588",
            vec!["b/util.ts", "c/sub/f.ts"],
            vec!["c/f.ts", "docs/Doc.md", "z/core.ts"],
            "source",
            Treatment::Full,
        ),
        (
            "a02ae96a2d91c88608cb20eb085b92622779ff250d696f0881294a20c29366e2",
            vec!["c/f.ts", "z/core.ts"],
            vec!["b/util.ts", "c/sub/f.ts", "docs/Doc.md"],
            "source",
            Treatment::Full,
        ),
        (
            "7134769f6811e52c00b4c396f069c5f8645d3eb3c929070c8b6454029267cc54",
            vec!["docs/Doc.md"],
            vec!["b/util.ts", "c/f.ts", "c/sub/f.ts", "z/core.ts"],
            "docs",
            Treatment::Full,
        ),
        (
            "6a88c8c987c6f137c25e87b0bff4ddb47685aa7f0da978d3117d4837b62e246b",
            vec!["a/spec.test.ts"],
            vec![],
            "test",
            Treatment::Light,
        ),
        (
            "33fa2366e5495ed840ea13598e9222d4055cf59c386632a3d8575bee497038d6",
            vec!["bin.dat", "z.log"],
            vec![],
            "source",
            Treatment::Full,
        ),
    ];
    assert_eq!(chunks.len(), expected.len());
    for (index, (chunk, (id, files, other, class, treatment))) in
        chunks.iter().zip(expected).enumerate()
    {
        let meta = &chunk.chunk;
        assert_eq!(
            (meta.wire.id.as_str(), meta.wire.index, meta.wire.total),
            (id, index, 5)
        );
        assert_eq!(meta.wire.files, files);
        assert_eq!(
            meta.wire
                .other_files
                .iter()
                .map(|file| {
                    assert_eq!(file.hunks, 1);
                    file.path.as_str()
                })
                .collect::<Vec<_>>(),
            other
        );
        assert_eq!(
            (
                meta.classification,
                meta.classification_mix.as_slice(),
                meta.gate_treatment
            ),
            (class, &[class][..], Some(treatment))
        );
        assert_eq!(chunk.work.semantic_id(), id);
        assert_eq!(
            chunk.input.hunks.len(),
            if index == 4 { 0 } else { files.len() }
        );
        assert!(chunk.input.hunks.iter().all(|hunk| hunk.added_lines == [1]));
    }
    assert_eq!(
        chunk_rules(&rules, &chunks[0])
            .iter()
            .map(|(file, _)| *file)
            .collect::<Vec<_>>(),
        ["b/util.ts", "c/sub/f.ts"]
    );
    assert!(chunk_rules(&rules, &chunks[1]).is_empty());
}

fn declarations(size: usize) -> (ReviewInput, String) {
    let file = "src/big.ts";
    let mut lines = vec!["// file header".into()];
    for (name, count) in [("alpha", size), ("beta", 200)] {
        lines.push(format!("export function {name}() {{"));
        lines.extend(std::iter::repeat_n("  noop();".into(), count - 2));
        lines.push("}".into());
    }
    lines.push("// end".into());
    let added: Vec<_> = lines.iter().map(|line| format!("+{line}")).collect();
    let rows: Vec<_> = added.iter().map(String::as_str).collect();
    (
        with_hunks(vec![hunk(file, 1, &rows)]),
        lines.join("\n") + "\n",
    )
}

#[test]
fn repo_chunks_declarations_at_limit_companion_and_snapshot_fallbacks() {
    let file = "src/big.ts";
    let plan = |input: &ReviewInput, sources: &ReviewedSources| {
        chunk_review_input(
            input,
            &RulesByFile::new(),
            limits(),
            ChunkOptions {
                sources: Some(sources),
                ..ChunkOptions::default()
            },
        )
    };
    for (n, digest) in [
        (
            200,
            "77c5119220b3d5e1aa890cc1673777992d8207d6d840cbe22413c7bbfcabb7ee",
        ),
        (
            300,
            "7f04601bab6eb2243f2c21bbc22111eed7576d7c5ab6b087e0a03696f54f1470",
        ),
        (
            301,
            "bf3cd1fe734386045ce8937177548708eae5d052c1ca776adf4242ba3ad16692",
        ),
    ] {
        let (input, text) = declarations(n);
        let chunks = plan(
            &input,
            &BTreeMap::from([(file.into(), ReviewedSource::Ok { text })]),
        );
        let record = build_recorded_run_input(&chunks).unwrap();
        assert_eq!(
            recorded_run_input_digest(&record).unwrap(),
            digest,
            "declarations n={n} recorded work and metadata"
        );
        if n <= 300 {
            assert_eq!(chunks.len(), 3);
            let ChunkWork::FileLevel {
                file_end, exports, ..
            } = &chunks[2].work
            else {
                panic!("missing companion");
            };
            assert_eq!(
                exports
                    .iter()
                    .map(|item| item.name.as_str())
                    .collect::<Vec<_>>(),
                ["alpha", "beta"]
            );
            let entire = [LineRange {
                start: 1,
                end: *file_end,
            }];
            assert_eq!(
                project_owned_rows(&chunks[2].input.hunks, &entire, &entire, Some(*file_end)).len(),
                n + 202
            );
            for chunk in &chunks[..2] {
                let ChunkWork::Body {
                    ranges,
                    owned_added,
                    file_end,
                    ..
                } = &chunk.work
                else {
                    panic!("missing body");
                };
                let projected =
                    project_owned_rows(&chunk.input.hunks, ranges, owned_added, Some(*file_end));
                assert!(
                    projected
                        .iter()
                        .all(|row| row.classification == RowClassification::ReportableAdded)
                );
                assert_eq!(projected.first().unwrap().new_line, ranges[0].start);
                assert_eq!(projected.last().unwrap().new_line, ranges[0].end);
            }
        } else {
            assert!(
                matches!(&chunks[0].work, ChunkWork::Ordinary { fallback: Some(f), .. } if f.reason == FallbackReason::OversizedDeclaration)
            );
        }
    }
    let (mut input, text) = declarations(200);
    input
        .hunks
        .push(hunk("src/neighbor.ts", 1, &["+export const neighbor = 1;"]));
    input.changed_files.push("src/neighbor.ts".into());
    let fallback = |input: &ReviewInput, source: ReviewedSource, reason| {
        let chunks = plan(input, &BTreeMap::from([(file.into(), source)]));
        assert_eq!(chunks.len(), 2);
        assert!(
            matches!(&chunks[0].work, ChunkWork::Ordinary { fallback: Some(f), .. } if f.reason == reason)
        );
        assert_eq!(chunks[1].input.changed_files, ["src/neighbor.ts"]);
    };
    fallback(&input, ReviewedSource::Unsafe, FallbackReason::Unsafe);
    fallback(&input, ReviewedSource::Oversized, FallbackReason::Oversized);
    fallback(
        &input,
        ReviewedSource::SnapshotUnavailable,
        FallbackReason::SnapshotUnavailable,
    );
    fallback(
        &input,
        ReviewedSource::Ok {
            text: text.replace("noop", "other"),
        },
        FallbackReason::SnapshotMismatch,
    );
    let mut duplicate = input.clone();
    duplicate.hunks.push(duplicate.hunks[0].clone());
    fallback(
        &duplicate,
        ReviewedSource::Ok { text: text.clone() },
        FallbackReason::SnapshotMismatch,
    );
    input.hunks[0].new_lines += 1;
    fallback(
        &input,
        ReviewedSource::Ok { text },
        FallbackReason::SnapshotMismatch,
    );
}

#[test]
fn repo_chunks_positioned_gfm_and_exact_omission_reasons() {
    let fixture = vector();
    let gfm = &fixture["gfm"];
    let excluded = Regex::new(&format!("(?i){}", gfm["excluded"].as_str().unwrap())).unwrap();
    let text = gfm["markdown"].as_str().unwrap();
    let positioned = |text: &str| {
        text.split('\n')
            .enumerate()
            .map(|(i, text)| (i as u64 + 1, text.to_owned()))
            .collect::<Vec<_>>()
    };
    let apply = |rows: &[(u64, String)]| {
        let mut omissions = vec![];
        let borrowed: Vec<_> = rows
            .iter()
            .map(|(line, text)| (*line, text.as_str()))
            .collect();
        let coordinates = markdown_prose_lines(&borrowed, &excluded, |key, count| {
            omissions.push((key, count))
        });
        (json!(coordinates), json!(omissions))
    };
    let (coords, omissions) = apply(&positioned(text));
    assert_eq!(coords, gfm["prose"], "positioned GFM coordinates");
    assert_eq!(omissions, gfm["omissions"], "positioned GFM omissions");
    assert_eq!(
        apply(&[(2, "unmapped".into())]),
        (json!([]), json!([["markdown_position_unmapped", 1]]))
    );
    assert_eq!(
        apply(&positioned("---\ntitle: open")),
        (json!([]), json!([["unterminated_front_matter", 1]]))
    );
    assert_eq!(
        apply(&positioned(&"猫".repeat(90_000))),
        (json!([]), json!([["markdown_bytes", 1]]))
    );
    assert_eq!(
        apply(&positioned(&"A paragraph.\n\n".repeat(4200))),
        (json!([]), json!([["markdown_traversal_limit", 1]]))
    );
}

fn fixture_git(context: &TestContext) -> Git {
    let mut env = ChildEnv::from([
        ("PATH".into(), "/usr/bin:/bin".into()),
        ("LC_ALL".into(), "C".into()),
    ]);
    for (key, path) in [
        ("HOME", &context.home),
        ("XDG_CONFIG_HOME", &context.xdg_config),
        ("XDG_DATA_HOME", &context.xdg_data),
        ("REVU_STATE_PATH", &context.state),
    ] {
        env.insert(key.into(), path.into());
    }
    env.insert("TMPDIR".into(), context.root().into());
    Git::new(&env)
}
fn git_run(context: &TestContext, args: &[&str]) -> String {
    let output = context.git(args).unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout)
        .unwrap()
        .trim_end()
        .to_owned()
}
fn init(context: &TestContext) {
    git_run(context, &["init", "-b", "fixture"]);
    git_run(context, &["config", "user.name", "Fixture"]);
    git_run(
        context,
        &["config", "user.email", "fixture@example.invalid"],
    );
    git_run(
        context,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/owner/repo.git",
        ],
    );
}
fn commit(context: &TestContext) -> String {
    git_run(context, &["add", "--all"]);
    git_run(context, &["commit", "-m", "fixture"]);
    git_run(context, &["rev-parse", "HEAD"])
}
fn git_options() -> GitOptions<'static> {
    GitOptions {
        timeout: Some(Duration::from_secs(10)),
        ..GitOptions::default()
    }
}

#[test]
fn repo_chunks_documentation_contract_fallback_support_and_owned_rows() {
    let input = with_hunks(vec![
        hunk(
            "docs/API.md",
            1,
            &[
                "+The gateway uses the `parseGateway` operation.",
                "+The service supports unrelated capacity limits.",
            ],
        ),
        hunk("src/gateway.ts", 1, &["+export const parseGateway = 1;"]),
    ]);
    let contract = select_docs_contract(&input, &BTreeMap::new(), |_| Ok(None)).unwrap();
    assert_eq!(
        contract.digest, "9ba405c4e085228f09437b70a3885164bfac2d6c5426b5c1d80ebe188b122872",
        "docs-contract fallback selection digest"
    );
    assert_eq!(
        contract.omissions.0,
        [("structure_unverified", 1), ("unmatched_claims", 1)]
    );
    assert_eq!(contract.hunks[0].added_lines, [1]);
    assert_eq!(contract.evidence[0].matches[0].score, 7);
    assert!(docs_contract_owns(&contract, "docs/API.md", 1, 1));
    assert!(!docs_contract_owns(&contract, "docs/API.md", 1, 2));
    assert_eq!(
        format!("{:x}", Sha256::digest(&contract.block)),
        "dd156ffd9ec7d04bb2170dc86d6d7ad98c559b86e3b16a0a62675a52e64cf881"
    );
    let mut ranked = input.clone();
    ranked.hunks.push(hunk(
        "src/a.ts",
        1,
        &[
            &format!("+{}", "x".repeat(5000)),
            "+const parseGateway = 2;",
            "+const alt = 3;",
        ],
    ));
    ranked
        .hunks
        .push(hunk("src/z.ts", 1, &["+const parseGateway = 4;"]));
    let ranked = select_docs_contract(&ranked, &BTreeMap::new(), |_| Ok(None)).unwrap();
    assert_eq!(
        ranked.digest,
        "5eb0e962c01c088f7db6b302e3e84bbabf6fa8bc211d37781ec0409198aa90aa"
    );
    assert_eq!(
        format!("{:x}", Sha256::digest(&ranked.block)),
        "b5da53c2d3b663d62af442d903c8b84a23a3a9b691a9da0f2d478c8936136921"
    );
    assert_eq!(
        ranked
            .evidence
            .iter()
            .map(|e| (e.file.as_str(), e.new_start, e.truncated))
            .collect::<Vec<_>>(),
        [
            ("src/a.ts", 2, true),
            ("src/gateway.ts", 1, false),
            ("src/z.ts", 1, false)
        ]
    );
    let mut mid = input.clone();
    mid.hunks[0].new_start = 2;
    mid.hunks[0].added_lines = vec![2, 3];
    let unavailable = select_docs_contract(&mid, &BTreeMap::new(), |_| Ok(None)).unwrap();
    assert_eq!(
        unavailable.omissions.0,
        [("structure_unverified", 1), ("uncertain_structure", 1)]
    );
    assert!(unavailable.hunks.is_empty());
}

#[test]
fn repo_chunks_docs_contract_reads_pinned_blob_not_live_bytes() {
    let context = TestContext::new().unwrap();
    let git = fixture_git(&context);
    init(&context);
    fs::create_dir(context.repo.join("docs")).unwrap();
    let path = context.repo.join("docs/API.md");
    fs::write(
        &path,
        "# API\n\nThe gateway uses the `parseGateway` operation.\n",
    )
    .unwrap();
    commit(&context);
    let oid = git_run(&context, &["rev-parse", "HEAD:docs/API.md"]);
    fs::write(&path, "# Roadmap\n\nWrong checkout content.\n").unwrap();
    let input = with_hunks(vec![
        hunk(
            "docs/API.md",
            3,
            &["+The gateway uses the `parseGateway` operation."],
        ),
        hunk("src/gateway.ts", 1, &["+export const parseGateway = 1;"]),
    ]);
    let select = |oid: &str| {
        select_docs_contract(&input, &BTreeMap::new(), |_| {
            read_head_document(&git, &context.repo, oid, git_options())
        })
        .unwrap()
    };
    let verified = select(&oid);
    assert_eq!(verified.structure[0].mode, "head");
    assert_eq!(verified.claims[0].line, 3);
    assert!(verified.omissions.0.is_empty());
    let unavailable = select(&"c".repeat(40));
    assert_eq!(
        unavailable.omissions.0,
        [("structure_unverified", 1), ("uncertain_structure", 1)]
    );
    assert!(unavailable.claims.is_empty());
}

#[test]
fn repo_chunks_docs_drift_projects_unchanged_pinned_base_and_rendered_evidence() {
    let context = TestContext::new().unwrap();
    init(&context);
    let git = fixture_git(&context);
    let path = context.repo.join("README.md");
    fs::write(
        &path,
        "# Gateway\n\nThe gateway uses the parseGateway operation.\n",
    )
    .unwrap();
    let base = commit(&context);
    fs::write(&path, "LIVE MUST NOT BE READ").unwrap();
    let reader = BaseTreeReader {
        git: &git,
        cwd: &context.repo,
        tree: &base,
    };
    let input = with_hunks(vec![hunk(
        "src/gateway.ts",
        1,
        &["+export const parseGateway = 1;"],
    )]);
    let chunks = chunk_review_input(
        &input,
        &RulesByFile::new(),
        limits(),
        ChunkOptions::default(),
    );
    let oracle_base = "1".repeat(40);
    let read = |file: &str, bytes, deadline| reader.read(file, bytes, deadline, None);
    let outputs = prepare_chunk_documentation(&oracle_base, &chunks, &[], read, None).unwrap();
    let output = &outputs[&chunks[0].chunk.wire.id];
    assert_eq!(
        output.owned_added_by_file["src/gateway.ts"],
        [LineRange { start: 1, end: 1 }]
    );
    let p = &output.projection;
    let id = "docs:8141976e582a3542ed6c11f28a544371cad15a41955047c309b8ec10bde93052";
    assert_eq!(
        p.digest, "f9cf8fdaa263cbb2b70dda298618dc697dc48031caa8384c5c5437280fba9796",
        "pinned base digest"
    );
    assert_eq!(
        p.block,
        format!(
            "## Repository documentation claims (non-authoritative evidence)\nselector: docs-drift-v1\nbase: {oracle_base}\n\n[{id}] README.md:1-4\n# Gateway\n\nThe gateway uses the parseGateway operation.\n\n\nomitted: {{\"documents\":0,\"sections\":0,\"source_bytes\":0}}"
        )
    );
    let changed = [PreparedChange {
        status: ChangeStatus::Modified,
        old_path: Some("README.md".into()),
        new_path: Some("README.md".into()),
    }];
    let excluded =
        prepare_chunk_documentation(&oracle_base, &chunks, &changed, read, None).unwrap();
    let p = &excluded[&chunks[0].chunk.wire.id].projection;
    assert!(p.claims.is_empty());
    assert_eq!(p.omissions.documents, 1);
    assert_eq!(p.omissions.source_bytes, OmittedBytes::Known(56));
}

#[test]
fn repo_chunks_docs_drift_shared_budgets_and_cancellation() {
    let task = |key: &str, files: Vec<String>| DocumentationSelectionTask {
        task_key: key.into(),
        files: files
            .into_iter()
            .map(|file| DocsTask {
                file,
                owned_added: vec![LineRange { start: 1, end: 1 }],
                classification: Some(FileClassification::Source),
                trivial: false,
            })
            .collect(),
    };
    let mut probes = vec![];
    let tasks = [
        task("second", vec!["z/file.ts".into()]),
        task(
            "first",
            (0..70).map(|i| format!("a{i:02}/file.ts")).collect(),
        ),
    ];
    let result = select_documentation_projections(
        "base",
        &tasks,
        &[],
        |path, cap, _| {
            probes.push((path.to_owned(), cap));
            let outcome = match path {
                "a00/README.md" => BaseTreeReadOutcome::Oversized { size: 850_000 },
                "README.md" => BaseTreeReadOutcome::Missing,
                "docs/DESIGN.md" => BaseTreeReadOutcome::Failure {
                    size: Some(100_000),
                },
                "a01/README.md" => BaseTreeReadOutcome::Blob {
                    bytes: vec![0xff; 100_000],
                    size: 100_000,
                },
                _ => BaseTreeReadOutcome::Missing,
            };
            Ok(outcome)
        },
        None,
    )
    .unwrap();
    assert_eq!(
        probes,
        [
            ("a00/README.md".into(), 262144),
            ("README.md".into(), 198576),
            ("docs/DESIGN.md".into(), 198576),
            ("a01/README.md".into(), 98576)
        ]
    );
    assert_eq!(result["first"].omissions.documents, 71);
    assert_eq!(result["second"].omissions.documents, 2);
    assert_eq!(
        result["second"].omissions.source_bytes,
        OmittedBytes::Unknown(UnknownBytes::Unknown)
    );
    let cancelled = std::cell::Cell::new(false);
    let result = select_documentation_projections(
        "base",
        &tasks,
        &[],
        |_, _, _| {
            cancelled.set(true);
            Ok(BaseTreeReadOutcome::Missing)
        },
        Some(&|| cancelled.get()),
    );
    assert!(matches!(result, Err(GitError::Cancelled)));
}

#[test]
fn repo_chunks_producer_consumer_preserves_lexical_state_and_ignores_live_content() {
    let context = TestContext::new().unwrap();
    init(&context);
    let mut input = with_hunks(vec![
        hunk("src/a.ts", 1, &["+export const parseGateway = 1;"]),
        hunk("src/b.ts", 1, &[" /* open"]),
        hunk(
            "src/b.ts",
            8,
            &["+parseGateway();", " */", "+parseGateway();"],
        ),
        hunk("src/hidden.ts", 1, &["+parseGateway();"]),
        hunk(
            "src/b.ts",
            15,
            &[
                "-parseGateway();",
                " parseGateway();",
                "+// parseGateway();",
                "+'parseGateway';",
                "+/parseGateway/;",
            ],
        ),
    ]);
    input.changed_files.retain(|file| file != "src/hidden.ts");
    input.cwd = context.repo.to_string_lossy().into_owned();
    let expected = "## Producer to consumer pairs\nCandidate identifier references, not proven calls; evidence only, not expanded reportable scope. Check each consumer against every value shape the producer can emit. Confirm the contract in source before reporting a concrete defect. At most 20 pairs and 2,000 UTF-8 bytes are shown.\n\nsrc/a.ts:1 parseGateway -> src/b.ts:10";
    assert_eq!(render_producer_consumer_pairs(&input), expected);
    fs::create_dir(context.repo.join("src")).unwrap();
    fs::write(
        context.repo.join("src/b.ts"),
        "export const different = 42;\n",
    )
    .unwrap();
    git_run(&context, &["add", "src/b.ts"]);
    fs::write(context.repo.join("src/b.ts"), "parseGateway();\n").unwrap();
    assert_eq!(render_producer_consumer_pairs(&input), expected);
    input.changed_files.retain(|file| file != "src/b.ts");
    assert_eq!(render_producer_consumer_pairs(&input), "");
}

#[test]
fn repo_chunks_producer_consumer_skips_oversized_pairs_before_later_matches() {
    let oversize = format!("a{}.ts", "猫".repeat(700));
    let mut hunks = vec![
        hunk("producer.ts", 1, &["+export const parseGateway = 1;"]),
        hunk(&oversize, 1, &["+parseGateway();"]),
    ];
    for i in 0..25 {
        hunks.push(hunk(&format!("z{i:02}.ts"), 1, &["+parseGateway();"]));
    }
    let rendered = render_producer_consumer_pairs(&with_hunks(hunks));
    assert!(rendered.len() <= 2000);
    let pairs: Vec<_> = rendered
        .lines()
        .filter(|line| line.contains(" -> "))
        .collect();
    assert_eq!(pairs.len(), 20);
    assert_eq!(pairs[0], "producer.ts:1 parseGateway -> z00.ts:1");
    assert_eq!(pairs[19], "producer.ts:1 parseGateway -> z19.ts:1");
}

fn assert_rerun_cleaned_up(context: &TestContext, rerun_tmp: &Path, worktrees_before: &str) {
    assert_eq!(
        git_run(context, &["worktree", "list", "--porcelain"]),
        worktrees_before,
        "failed rerun left a Git worktree registered"
    );
    assert!(
        fs::read_dir(rerun_tmp).unwrap().next().is_none(),
        "failed rerun left a temporary worktree directory"
    );
}

#[test]
fn repo_chunks_materializes_commit_after_ref_moves() {
    let context = TestContext::new().unwrap();
    init(&context);
    let git = fixture_git(&context);
    let file = context.repo.join("path.ts");
    fs::write(&file, "original\n").unwrap();
    let head = commit(&context);
    let reviewed = ReviewInput {
        head_sha: head,
        changed_files: vec!["path.ts".into()],
        hunks: vec![],
        ..input()
    };
    fs::rename(&file, context.repo.join("renamed.ts")).unwrap();
    commit(&context);
    let prepared = materialize_recorded_input(
        &git,
        &context.repo,
        context.root(),
        &reviewed,
        git_options(),
        |_| {},
    )
    .unwrap();
    assert_eq!(
        fs::read(prepared.worktree.cwd().join("path.ts")).unwrap(),
        b"original\n"
    );
    assert!(!prepared.worktree.cwd().join("renamed.ts").exists());
    prepared.worktree.cleanup(&git).unwrap();

    // A tag object can be detached, but its peeled commit is not the recorded ID.
    git_run(&context, &["tag", "-a", "unexpected", "-m", "fixture"]);
    let tag = git_run(&context, &["rev-parse", "refs/tags/unexpected"]);
    let mismatched = ReviewInput {
        head_sha: tag.clone(),
        ..reviewed
    };
    let rerun_tmp = context.root().join("rerun-tmp");
    fs::create_dir(&rerun_tmp).unwrap();
    let worktrees_before = git_run(&context, &["worktree", "list", "--porcelain"]);
    assert!(matches!(
        materialize_recorded_input(&git, &context.repo, &rerun_tmp, &mismatched, git_options(), |_| {}),
        Err(MaterializeError::CheckoutMismatch { side: "HEAD", expected, actual })
            if expected == tag && actual != tag
    ));
    assert_rerun_cleaned_up(&context, &rerun_tmp, &worktrees_before);
}

#[test]
fn repo_chunks_materializes_staged_and_changes_snapshots_after_live_mutations() {
    for (all_changes, reviewed_bytes) in [
        (false, b"reviewed bytes\n".as_slice()),
        (true, b"reviewed bytes\n".as_slice()),
        (false, b"reviewed \xff bytes\n".as_slice()),
        (true, b"reviewed \xff bytes\n".as_slice()),
    ] {
        let context = TestContext::new().unwrap();
        init(&context);
        let git = fixture_git(&context);
        fs::write(context.repo.join("file.ts"), "base\n").unwrap();
        commit(&context);
        fs::write(context.repo.join("file.ts"), reviewed_bytes).unwrap();
        if !all_changes {
            git_run(&context, &["add", "file.ts"]);
        }
        let ctx = PrepareContext {
            git: &git,
            tmp: context.root(),
            options: git_options(),
            diagnostic: &|_| {},
        };
        let original = if all_changes {
            prepare_all_changes_input(ctx, &context.repo)
        } else {
            prepare_staged_input(ctx, &context.repo)
        }
        .unwrap();
        let review = original.input.clone();
        assert_eq!(review.mode, ReviewMode::Staged);
        let snapshot = review.source_snapshot.as_ref().unwrap();
        assert!(std::sync::Arc::ptr_eq(
            snapshot,
            original.snapshot.snapshot().unwrap()
        ));
        assert!(
            snapshot
                .patch
                .windows(reviewed_bytes.len())
                .any(|row| row == reviewed_bytes)
        );
        original.cleanup(&git).unwrap();
        fs::write(context.repo.join("file.ts"), "changed index\n").unwrap();
        git_run(&context, &["add", "file.ts"]);
        fs::write(context.repo.join("file.ts"), "changed working tree\n").unwrap();
        let chunks = chunk_review_input(
            &review,
            &RulesByFile::new(),
            limits(),
            ChunkOptions::default(),
        );
        let record = build_recorded_run_input(&chunks).unwrap();
        let reference = chunk_rerun_manifest_v3(&record, &chunks[0].chunk.wire.id).unwrap();
        let wire = serialize_recorded_run_input(&record).unwrap();
        assert_eq!(
            wire.contains("\"patch\":\"base64:"),
            reviewed_bytes.contains(&0xff)
        );
        let record = parse_recorded_run_input(wire.as_bytes()).unwrap();
        assert_eq!(record.source_snapshot.as_deref(), Some(snapshot.as_ref()));
        let mut rebuilt = reconstruct_recorded_chunk(&record, &reference, "/unused")
            .unwrap()
            .input;
        let rerun_tmp = context.root().join("rerun-tmp");
        fs::create_dir(&rerun_tmp).unwrap();
        let worktrees_before = git_run(&context, &["worktree", "list", "--porcelain"]);
        let materialize = |review: &ReviewInput| {
            materialize_recorded_input(
                &git,
                &context.repo,
                &rerun_tmp,
                review,
                git_options(),
                |_| {},
            )
        };
        let prepared = materialize(&rebuilt).unwrap();
        assert_eq!(
            fs::read(prepared.worktree.cwd().join("file.ts")).unwrap(),
            reviewed_bytes
        );
        prepared.worktree.cleanup(&git).unwrap();
        let snapshot = rebuilt.source_snapshot.as_mut().unwrap();
        let snapshot = std::sync::Arc::make_mut(snapshot);
        snapshot.entries[0].oid = Some("f".repeat(40));
        snapshot.digest = snapshot_digest(snapshot).unwrap();
        assert!(
            matches!(materialize(&rebuilt), Err(MaterializeError::ContentMismatch(path)) if path == "file.ts")
        );
        assert_rerun_cleaned_up(&context, &rerun_tmp, &worktrees_before);
        rebuilt.source_snapshot = None;
        assert!(matches!(
            materialize(&rebuilt),
            Err(MaterializeError::SnapshotMissing)
        ));
    }
}
