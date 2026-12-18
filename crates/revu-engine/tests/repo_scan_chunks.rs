use revu_core::input::{ReviewInput, ReviewMode};
use revu_engine::input::chunk::{
    ChunkLimits, LineRange, RowClassification, Treatment, project_owned_rows,
};
use revu_engine::input::scan::{ScanFile, scan_review_chunks};
use std::collections::BTreeMap;

#[test]
fn repo_chunks_scan_typescript_boundaries_and_owned_rows() {
    // IDs and boundaries captured from src/input/scan.ts::scanReviewChunks.
    let files = [
        ("src/a.ts", "a", 2, "a\n"),
        ("src/b.test.ts", "b", 3, "b\nc"),
        ("src/c.ts", "c", 262_145, "huge"),
        ("z.ts", "d", 2, "z\n"),
    ]
    .map(|(path, oid, bytes, text)| ScanFile {
        path: path.into(),
        oid: oid.repeat(40),
        bytes,
        text: text.into(),
    });
    let input = ReviewInput {
        repo: "owner/repo".into(),
        cwd: "/fixture".into(),
        mode: ReviewMode::Scan,
        base_sha: "f".repeat(40),
        head_sha: "f".repeat(40),
        changed_files: files.iter().map(|file| file.path.clone()).collect(),
        hunks: vec![],
        pr: None,
        author_instructions: None,
        source_snapshot: None,
    };
    let limits = ChunkLimits {
        max_files: 3,
        max_diff_lines: 3,
    };
    let chunks = scan_review_chunks(&input, &files, limits, None);
    assert_eq!(
        chunks
            .iter()
            .map(|chunk| chunk.chunk.wire.id.as_str())
            .collect::<Vec<_>>(),
        [
            "296fc931620b11dab1a0573c1825a22b978b1cb7e12fa457332728c3b67ba672",
            "f46800fa6e1ae6503df65384ea863d05631fa543240094077837962f481ddad7",
            "27bbf84f6e7dc5488793ed549e5e8f017324a595f6415e8acf74f3a9baa81af5",
        ]
    );
    assert_eq!(chunks[0].chunk.wire.files, ["z.ts"]);
    assert_eq!(chunks[1].chunk.wire.files, ["src/a.ts", "src/b.test.ts"]);
    assert_eq!(chunks[1].chunk.classification, "mixed");
    assert_eq!(chunks[1].chunk.classification_mix, ["source", "test"]);
    assert_eq!(chunks[2].chunk.wire.files, ["src/c.ts"]);
    assert_eq!(chunks[1].input.hunks[1].text, "@@ -0,0 +1,2 @@\n+b\n+c");
    for chunk in &chunks {
        assert_eq!(chunk.chunk.wire.total, 3);
        for hunk in &chunk.input.hunks {
            let span = [LineRange {
                start: 1,
                end: hunk.new_lines,
            }];
            let rows = project_owned_rows(
                std::slice::from_ref(hunk),
                &span,
                &span,
                Some(hunk.new_lines),
            );
            assert_eq!(rows.len(), hunk.new_lines as usize);
            assert!(
                rows.iter()
                    .all(|row| row.classification == RowClassification::ReportableAdded)
            );
        }
    }
    let treatments = BTreeMap::from([("src/b.test.ts".into(), Treatment::Light)]);
    let treated = scan_review_chunks(&input, &files, limits, Some(&treatments));
    assert_eq!(treated.len(), 4);
    assert_eq!(treated[3].chunk.wire.files, ["src/b.test.ts"]);
    assert_eq!(treated[3].chunk.classification, "test");
    assert_eq!(treated[3].chunk.gate_treatment, Some(Treatment::Light));
}
