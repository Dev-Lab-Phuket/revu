#![cfg(not(feature = "onnx"))]

use std::ffi::OsStr;
use std::fs;
use std::process::Output;

use revu_core::test_support::{ChildLimits, TestContext};
use revu_engine::runner::decision_onnx::COMPILED_ONNX_UNSUPPORTED;

fn run(fixture: &TestContext, args: &[&str]) -> Output {
    let args: Vec<_> = args.iter().map(OsStr::new).collect();
    let mut child = fixture
        .spawn(env!("CARGO_BIN_EXE_revu"), &args, ChildLimits::default())
        .unwrap();
    child.wait_output().unwrap()
}

#[test]
fn decisions_bundle_setup_refuses_default_build_before_installing() {
    let fixture = TestContext::new().unwrap();
    let dest = fixture.root().join("uncreated/destination");
    let output = run(
        &fixture,
        &[
            "decisions",
            "setup",
            "--backend",
            "laya-onnx",
            "--from",
            "source",
            "--model-dir",
            dest.to_str().unwrap(),
        ],
    );
    assert_eq!(output.status.code(), Some(1));
    assert_eq!(
        output.stderr,
        format!("{COMPILED_ONNX_UNSUPPORTED}\n").as_bytes()
    );
    assert!(output.stdout.is_empty());
    assert!(!dest.parent().unwrap().exists());
}

#[test]
fn decisions_bundle_default_doctor_reports_unavailable_and_skips_deep() {
    let fixture = TestContext::new().unwrap();
    let cfg = fixture.root().join("onnx.toml");
    fs::write(
        &cfg,
        "[decisions]\nbackend = 'laya-onnx'\n[decisions.onnx]\nmodel_dir = './absent'\n",
    )
    .unwrap();
    let output = run(
        &fixture,
        &["--config", cfg.to_str().unwrap(), "doctor", "--deep"],
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8(output.stdout).unwrap();
    assert!(stdout.contains("[fail] runner: no direct models configured"));
    assert!(stdout.contains("[warn] decisions-onnx: backend=laya-onnx"));
    assert!(stdout.contains("bundle=missing; sdk=unavailable"));
    assert!(stdout.contains(COMPILED_ONNX_UNSUPPORTED));
    assert!(!stdout.contains("decisions-onnx-deep"));
}
