mod golden_harness;
mod wire_fixtures;

use revu_core::output::wire::StoredOutputEvent;
use serde_json::Value;
use wire_fixtures::{compare, fixture};

#[test]
fn cli_surface() {
    golden_harness::run_group("cli_surface").unwrap_or_else(|e| panic!("{e:#}"));
}

#[test]
fn wire_protocol_fixture_replay_matches_ndjson() -> anyhow::Result<()> {
    let replay: Vec<StoredOutputEvent<Value>> =
        serde_json::from_slice(&fixture("protocol/replay.json"))?;
    let ndjson = fixture("protocol/events.ndjson");
    let lines: Vec<_> = std::str::from_utf8(&ndjson)?.lines().collect();
    let kinds = [
        "run.started",
        "stage.started",
        "stage.completed",
        "run.completed",
    ];
    assert_eq!(replay.len(), kinds.len());
    assert_eq!(lines.len(), replay.len());
    for (i, ((entry, line), kind)) in replay.iter().zip(&lines).zip(kinds).enumerate() {
        assert_eq!(entry.sequence, i as u64 + 1);
        assert_eq!(entry.event, serde_json::from_str::<Value>(line)?);
        assert_eq!(entry.event["type"], kind);
        assert_eq!(entry.event["ts"], "2025-02-03T04:05:06.789Z");
    }
    assert!(lines[2].contains(r#""counts":{"2":3,"10":2,"z":1,"a":4}"#));
    let final_json: Value = serde_json::from_slice(&fixture("protocol/final.json"))?;
    assert_eq!(final_json["run"]["id"], replay[0].event["run_id"]);
    assert_eq!(final_json["stats"], replay[3].event["stats"]);
    Ok(())
}

#[test]
fn wire_comments_fixture_covers_distinct_unicode_lengths() -> anyhow::Result<()> {
    let lengths: Value = serde_json::from_slice(&fixture("comments/lengths.json"))?;
    assert_eq!(
        lengths["question"],
        revu_engine::output::question::question_text("é🦊x <&@>", 2)
    );
    // Match the no-marker input in parity/capture/wire/capture.ts.
    let input = format!("{}é", "🦊".repeat(15_000));
    let truncated = revu_engine::output::github::truncate_github_comment_body(&input, "…");
    assert_eq!(lengths["comment_bytes"], truncated.len());
    assert_eq!(
        lengths["comment_code_units"],
        truncated.encode_utf16().count()
    );
    assert_eq!(lengths["comment_code_points"], truncated.chars().count());
    let tail = lengths["comment_tail"]
        .as_str()
        .filter(|tail| !tail.is_empty())
        .ok_or_else(|| anyhow::anyhow!("missing comment_tail in lengths fixture"))?;
    assert!(truncated.ends_with(tail), "expected comment tail {tail:?}");
    Ok(())
}

#[test]
fn wire_comments_fixture_failures_name_the_path_and_byte_offset() {
    let panic_text = |panic: Box<dyn std::any::Any + Send>| *panic.downcast::<String>().unwrap();
    let missing = std::panic::catch_unwind(|| fixture("comments/nonexistent-fixture.md"));
    let missing = panic_text(missing.unwrap_err());
    assert!(missing.contains("cannot read wire fixture"));
    assert!(missing.contains("tests/fixtures/wire/comments/nonexistent-fixture.md"));

    let mismatch =
        std::panic::catch_unwind(|| compare("comments/report-ignore.txt", b"reportX/\n"));
    let mismatch = panic_text(mismatch.unwrap_err());
    assert!(mismatch.contains("comments/report-ignore.txt differs at byte 6"));
}

#[test]
fn wire_diagnostics_fixture_receipt_links_evidence() -> anyhow::Result<()> {
    let fixture: Value = serde_json::from_slice(&fixture("diagnostics/receipt.json"))?;
    let output = &fixture["output"];
    let citation = &output["citations"][0];
    let evidence = &output["evidence"][0];
    assert_eq!(citation["finding_id"], "finding-1");
    assert_eq!(citation["receipt_digest"].as_str().map(str::len), Some(64));
    assert_eq!(citation["claims"][0]["evidence_id"], "evidence-1");
    assert_eq!(
        citation["claims"][0]["evidence_id"],
        evidence["evidence_id"]
    );
    assert_eq!(evidence["excerpt"], "Café 🦊");
    Ok(())
}
