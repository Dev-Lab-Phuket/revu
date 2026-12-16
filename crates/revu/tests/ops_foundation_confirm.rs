use std::{ffi::OsStr, fs};

use revu_core::test_support::{ChildLimits, TestContext};
use serde_json::{Value, json};

#[test]
fn ops_learnings_confirmation_failure_has_one_envelope_or_one_stderr_diagnostic() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../parity/ops/support/proposal-vectors.json"
    ))
    .unwrap();
    let message = "--confirm must equal the exact proposal digest";
    for (command, key) in [("apply", "learning"), ("apply-miss", "miss")] {
        for json_mode in [false, true] {
            let tmp = TestContext::new().unwrap();
            let input = tmp.repo.join("proposal.json");
            let bytes = serde_json::to_vec(&vectors[key]).unwrap();
            fs::write(&input, &bytes).unwrap();
            let mut args = vec![
                "learnings",
                command,
                "proposal.json",
                "--repo",
                ".",
                "--confirm",
                "not-the-digest",
            ];
            if json_mode {
                args.push("--json");
            }
            let args: Vec<_> = args.into_iter().map(OsStr::new).collect();
            let mut child = tmp
                .spawn_in(
                    env!("CARGO_BIN_EXE_revu"),
                    &args,
                    ChildLimits::default(),
                    &tmp.repo,
                )
                .unwrap();
            let root = child.root().to_owned();
            let result = child.wait_output().unwrap();
            assert_eq!(result.status.code(), Some(1));
            if json_mode {
                let expected =
                    json!({"version": 1, "status": "failed", "error": message, "exitCode": 1});
                assert_eq!(
                    serde_json::from_slice::<Value>(&result.stdout).unwrap(),
                    expected
                );
                assert!(result.stderr.is_empty());
            } else {
                assert!(result.stdout.is_empty());
                assert_eq!(result.stderr, format!("{message}\n").as_bytes());
            }
            assert_eq!(fs::read(input).unwrap(), bytes);
            assert_eq!(fs::read_dir(&tmp.repo).unwrap().count(), 1);
            assert!(!root.join("state.db").exists());
        }
    }
}
