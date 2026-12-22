use super::*;
use crate::input::{
    chunk::{ChunkLimits, chunk_review_input},
    pack::{
        InputPackContext, assemble_input_pack, input_pack_cache_parts, prompt_digest, qmd_inclusion,
    },
};
use revu_core::types::ReviewMode;
use serde_json::json;

#[test]
fn qmd_inclusion_counts_bytes_per_planned_chunk() {
    let evidence = QmdEvidence {
        hits: vec![QmdHit {
            uri: "qmd://docs/shared.md".into(),
            title: "Shared ledger".into(),
            snippet: "Ledger documentation".into(),
            context: String::new(),
        }],
        digest: String::new(),
    };
    let mut included = QmdInclusion::default();

    included.record(0, &evidence, 100);
    assert_eq!(included.counts(), (1, 100));
    included.record(1, &evidence, 100);
    assert_eq!(included.counts(), (1, 200));
    included.record(0, &evidence, 100);
    assert_eq!(included.counts(), (1, 200));
}

const FILES: [&str; 4] = [
    "alpha_ledger.rs",
    "beta_ledger.rs",
    "gamma_ledger.rs",
    "zebra_ledger.rs",
];
const LABELS: [&[&str]; 4] = [
    &["qmd://docs/alpha.md", "qmd://docs/shared.md"],
    &["qmd://docs/beta.md", "qmd://docs/shared.md"],
    &["qmd://docs/gamma.md"],
    &["qmd://docs/zebra.md"],
];

fn response(topic: &str) -> Vec<Value> {
    let row = |file, score, snippet| json!({"file":file,"score":score,"snippet":snippet});
    let shared = row("qmd://docs/shared.md", 0.8, "Shared ledger");
    match topic {
        "alpha ledger" => vec![
            row("qmd://docs/alpha.md", 0.9, "Alpha ledger"),
            shared,
            row("qmd://foreign/other.md", 1.0, "Outside collection"),
        ],
        "beta ledger" => vec![row("qmd://docs/beta.md", 0.9, "Beta ledger"), shared],
        "gamma ledger" => vec![row("qmd://docs/gamma.md", 0.9, "Gamma ledger")],
        _ => panic!("unexpected topic: {topic}"),
    }
}

// Canned responses show how Revu selects, assigns and renders passages. They do
// not measure QMD's real ranking, speed, coverage of real documentation, or review quality.
#[test]
fn qmd_offline_three_mode_evaluation() {
    // Emitted by qmd_evidence at 33570b714468d3a87010fa232af5528ebcbd4d4f with canned stdout.
    let legacy: [QmdEvidence; 2] =
        serde_json::from_str(include_str!("legacy-evaluation.json")).unwrap();
    let scope = QmdScope::new(vec!["docs".into()]).unwrap();
    let rules = Default::default();
    println!("mode      searches  returned  passages  bytes  relevant  irrelevant  coverage");
    for mode in ["disabled", "legacy", "lexical"] {
        let (mut searches, mut returned, mut bytes, mut relevant, mut irrelevant, mut covered) =
            (0, 0, 0, 0, 0, 0);
        let mut shown = BTreeSet::new();
        for (index, files) in [&FILES[..1], &FILES[..]].into_iter().enumerate() {
            let input = ReviewInput {
                repo: "fixture/ledgers".into(),
                cwd: "/fixture".into(),
                mode: ReviewMode::Branch,
                pr: None,
                base_sha: "base".into(),
                head_sha: "head".into(),
                hunks: vec![],
                changed_files: files.iter().map(|file| (*file).into()).collect(),
                author_instructions: None,
                source_snapshot: None,
            };
            let chunks = chunk_review_input(
                &input,
                &rules,
                ChunkLimits {
                    max_files: 1,
                    max_diff_lines: 100,
                },
                Default::default(),
            );
            assert_eq!(chunks.len(), files.len());
            let lexical = if mode == "lexical" {
                let (topics, truncated) = query::build(&input);
                let mut retrieval = QmdRetrieval {
                    report: QmdReport {
                        truncated,
                        ..QmdReport::default()
                    },
                    ..QmdRetrieval::default()
                };
                for topic in topics {
                    searches += 1;
                    let raw = serde_json::to_vec(&response(&topic.text)).unwrap();
                    let hits = topic_hits(topic, &raw, &scope, &mut retrieval.report).unwrap();
                    retrieval.topics.push(hits);
                }
                returned += retrieval.report.returned_hits;
                let selected = retrieval.for_chunks(&chunks);
                assert_eq!(retrieval.report.truncated, index == 1);
                selected
            } else {
                BTreeMap::new()
            };
            if mode == "legacy" {
                searches += 1;
                returned += [3, 5][index];
            }
            for chunk in chunks {
                let context = InputPackContext {
                    chunk: Some(&chunk),
                    qmd: if mode == "legacy" {
                        Some(&legacy[index])
                    } else {
                        lexical.get(&chunk.chunk.wire.id)
                    },
                    ..Default::default()
                };
                let prompt = assemble_input_pack(&input, &rules, &context);
                let included = qmd_inclusion(&context, &prompt);
                let size = included.map_or(0, |(_, size)| size);
                bytes += size;
                let [file] = chunk.chunk.wire.files.as_slice() else {
                    panic!("expected one file");
                };
                let labels = LABELS[FILES.iter().position(|name| *name == file).unwrap()];
                let (mut good, mut bad) = (0, 0);
                if let Some(evidence) = context.qmd {
                    assert!(size > 0);
                    for hit in &evidence.hits {
                        shown.insert(serde_json::to_string(hit).unwrap());
                        if labels.contains(&hit.uri.as_str()) {
                            good += 1;
                        } else {
                            bad += 1;
                        }
                    }
                }
                relevant += good;
                irrelevant += bad;
                covered += usize::from(good > 0);
                if index == 0 && mode != "legacy" {
                    let key = input_pack_cache_parts(&input, &rules, &context);
                    // Recorded from the unchanged lexical implementation at 12af628.
                    let actual = (
                        size,
                        prompt_digest([prompt.as_str()]),
                        key.policy,
                        key.policy_parts["qmd"].clone(),
                    );
                    let expected = if mode == "disabled" {
                        (
                            0,
                            "5c6e77130707a1065c7e37757f2357a7fa2e661a27af1b153b6f1b7e21797a74",
                            "b8d22f858860f68f7d460369f3528fb7a4833c4db67d0e55b25666129d6447e0",
                            "c9eafcf70b3bbbf8e2c7c6e06575833f34640a93a83bc55e3e8f6c07eadee9a1",
                        )
                    } else {
                        (
                            545,
                            "e3fd11ff6e0e3eb19375e2b8096ba3c882cc5ee86a379cd5ea0dbcb7d297ebc9",
                            "0ecf7a1fb92bad275d44be49527c810af1900aad2050fbded8362cd9807d7678",
                            "aa40c78c10860ea988adc501999a6e148a5be2aee0b3ee23fb86b1e81cbb4096",
                        )
                    };
                    assert_eq!(
                        (
                            actual.0,
                            actual.1.as_str(),
                            actual.2.as_str(),
                            actual.3.as_str()
                        ),
                        expected
                    );
                }
            }
        }
        println!(
            "{mode:8} {searches:9} {returned:9} {:9} {bytes:6} {relevant:9} {irrelevant:11} {covered:6}/5",
            shown.len()
        );
        assert_eq!(
            (
                searches,
                returned,
                shown.len(),
                bytes,
                relevant,
                irrelevant,
                covered
            ),
            match mode {
                "disabled" => (0, 0, 0, 0, 0, 0, 0),
                "legacy" => (2, 8, 5, 4335, 7, 16, 4),
                _ => (4, 9, 4, 2055, 7, 0, 4),
            },
            "{mode}"
        );
    }
}
