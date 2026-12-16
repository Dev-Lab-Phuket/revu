use std::{fs, os::unix::fs::symlink};

use revu_core::test_support::TestContext;
use revu_engine::memory::learning_proposal::{
    MAX_PROPOSAL_BYTES, MissArchiveEntry, ProposalError, build_learning_proposal,
    build_miss_proposal, exact_learning_pattern, learning_digest, miss_digest,
    parse_learning_proposal, parse_miss_archive_entry, parse_miss_proposal, read_proposal_json,
};
use serde_json::{Value, json};

fn vectors() -> Value {
    serde_json::from_str(include_str!(
        "../../../parity/ops/support/proposal-vectors.json"
    ))
    .unwrap()
}

#[test]
fn ops_learnings_reference_formats_and_exact_confirmation() {
    let vectors = vectors();
    let mut input = vectors["learning"].clone();
    input["reason"] = json!(" \u{feff}Existing guard \n");
    let learning = parse_learning_proposal(input).unwrap();
    assert_eq!(learning.as_json(), &vectors["learning"]);
    assert_eq!(learning.as_json()["findingId"], "saved-finding");
    assert_eq!(learning.as_json()["expectedRevision"], 3);
    learning.confirm(learning.digest()).unwrap();
    for incorrect in [
        String::new(),
        learning.digest().to_uppercase(),
        format!("{}\n", learning.digest()),
    ] {
        assert!(matches!(
            learning.confirm(&incorrect),
            Err(ProposalError::Confirmation)
        ));
    }
    let miss = parse_miss_proposal(vectors["miss"].clone()).unwrap();
    assert_eq!(miss.as_json()["distinct_from"][0]["id"], "saved-finding");
    miss.confirm(miss.digest()).unwrap();
    for (case, expected) in [("learning", learning.digest()), ("miss", miss.digest())] {
        let mut content = vectors[case].clone();
        content.as_object_mut().unwrap().shift_remove("digest");
        content["candidate"]["statement"] = json!(" Respect\t the existing  guard 🔒 ");
        let actual = if case == "learning" {
            build_learning_proposal(content)
                .unwrap()
                .digest()
                .to_owned()
        } else {
            build_miss_proposal(content).unwrap().digest().to_owned()
        };
        assert_eq!(actual, expected);
    }
    assert!(miss.confirm(learning.digest()).is_err());
    assert_eq!(
        miss.record(Some("L-0123"), "2000-01-01T00:00:00.000Z")
            .unwrap(),
        vectors["record"]
    );
    assert_eq!(
        miss.reservation("2000-01-01T00:00:00.000Z").unwrap(),
        vectors["reservation"]
    );
    let mut saved: Value = serde_json::from_str(vectors["record"].as_str().unwrap()).unwrap();
    assert!(
        matches!(parse_miss_archive_entry(saved.clone()), Ok(MissArchiveEntry::Record { learning_id: Some(id), .. }) if id == "L-0123")
    );
    saved["learning_id"] = Value::Null;
    assert!(matches!(
        parse_miss_archive_entry(saved),
        Err(ProposalError::RecordLearning)
    ));
    let pending = serde_json::from_str(vectors["reservation"].as_str().unwrap()).unwrap();
    assert!(matches!(
        parse_miss_archive_entry(pending),
        Ok(MissArchiveEntry::Pending { .. })
    ));
}

fn rehash(value: &mut Value, compute: impl FnOnce(&Value) -> String) {
    value.as_object_mut().unwrap().shift_remove("digest");
    value["digest"] = json!(compute(value));
}

#[test]
fn ops_learnings_rejects_invalid_content_even_with_a_matching_digest() {
    let vectors = vectors();
    let mut input = vectors["learning"].clone();
    input["reason"] = json!("different reason");
    assert!(matches!(
        parse_learning_proposal(input.clone()),
        Err(ProposalError::DigestMismatch)
    ));
    input["version"] = json!(2);
    rehash(&mut input, learning_digest);
    assert!(matches!(
        parse_learning_proposal(input),
        Err(ProposalError::Invalid("version"))
    ));
    let mut input = vectors["learning"].clone();
    input["candidate"]["statement"] = json!("🔒".repeat(151));
    rehash(&mut input, learning_digest);
    assert!(matches!(
        parse_learning_proposal(input),
        Err(ProposalError::Invalid("statement"))
    ));
    let mut input = vectors["miss"].clone();
    input["location"]["end_line"] = json!(1);
    rehash(&mut input, miss_digest);
    assert!(matches!(
        parse_miss_proposal(input),
        Err(ProposalError::LineRange)
    ));
    let mut input = vectors["miss"].clone();
    input["candidate"]["pattern"] = json!("src/b.ts");
    rehash(&mut input, miss_digest);
    assert!(matches!(
        parse_miss_proposal(input),
        Err(ProposalError::CandidatePath)
    ));
    for path in ["../a", "C:a", "~a", "/a", "src/*.rs", "src//a"] {
        assert!(exact_learning_pattern(path).is_err(), "{path}");
    }
    assert_eq!(exact_learning_pattern("src/a rs").unwrap(), "src/a rs");
}

#[test]
fn ops_learnings_bounded_regular_json_only() {
    let tmp = TestContext::new().unwrap();
    let file = tmp.repo.join("proposal.json");
    fs::write(&file, format!("null{}", " ".repeat(MAX_PROPOSAL_BYTES - 4))).unwrap();
    assert_eq!(read_proposal_json(&file).unwrap(), Value::Null);
    fs::write(&file, vec![b' '; MAX_PROPOSAL_BYTES + 1]).unwrap();
    assert!(matches!(
        read_proposal_json(&file),
        Err(ProposalError::NotRegular)
    ));
    let link = tmp.repo.join("link.json");
    symlink(&file, &link).unwrap();
    assert!(matches!(
        read_proposal_json(&link),
        Err(ProposalError::Io(_))
    ));
    assert!(matches!(
        read_proposal_json(&tmp.repo),
        Err(ProposalError::NotRegular)
    ));
}
