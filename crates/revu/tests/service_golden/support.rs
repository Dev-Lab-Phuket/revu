use std::ffi::OsStr;

use revu_core::test_support::{ChildLimits, TestContext};
use serde::Deserialize;

#[derive(Deserialize)]
pub(super) struct CliGolden {
    pub args: Vec<String>,
    pub status: i32,
    pub stdout: String,
    pub stderr: String,
}

pub(super) fn assert_cli(spec: &CliGolden, args: &[String]) {
    let case = TestContext::new().unwrap();
    let args: Vec<_> = args.iter().map(OsStr::new).collect();
    let mut child = case
        .spawn(env!("CARGO_BIN_EXE_revu"), &args, ChildLimits::default())
        .unwrap();
    let result = child.wait_output().unwrap();
    assert_eq!(result.status.code(), Some(spec.status));
    assert_eq!(result.stdout, spec.stdout.as_bytes());
    assert_eq!(result.stderr, spec.stderr.as_bytes());
}
