#[allow(dead_code)]
#[path = "support/direct_http.rs"]
mod direct_http;

use revu_core::{provenance::MAX_PROVENANCE_TOOL_EVIDENCE, runner::ToolStatus};
use revu_engine::tools::evidence::{EvidenceDetail, EvidenceRecorder, digest_input};
use serde_json::json;

#[test]
fn direct_lifecycle_evidence_retains_digests_safe_details_and_order_only() {
    let credential = "SYNTH_CREDENTIAL_MARKER";
    let prompt = "prompt SYNTH_PROMPT_MARKER 🦉";
    let output = "SYNTH_RAW_TOOL_OUTPUT_MARKER";
    let assistant = "SYNTH_ASSISTANT_OUTPUT_MARKER";
    let mut recorder = EvidenceRecorder::default();
    recorder.record(
        "edit_file",
        &json!({"z":[{"b":1e-7,"a":-0.0}],"path":"src/safe.rs","patch":"SYNTH_INPUT_MARKER"}),
        ToolStatus::Completed,
        EvidenceDetail::default(),
        Some(credential),
    );
    recorder.record(
        "grep",
        &json!({"path":"/tmp/SYNTH_EPHEMERAL_TARGET", "pattern": credential, "invalid": output}),
        ToolStatus::Error,
        EvidenceDetail::default(),
        Some(credential),
    );
    let digest = digest_input(prompt);
    assert_eq!(digest.bytes, 31);
    assert_eq!(
        digest.sha256,
        "2053269c9095dcd85e7cf070b75314cc444a178d825ec24c0de3d358693ca80d"
    );
    let entries = recorder.entries();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0].name, "edit");
    assert_eq!(entries[0].status, ToolStatus::Completed);
    assert_eq!(entries[0].input_bytes, 74);
    assert_eq!(
        entries[0].input_sha256,
        "a122adec231ac6da8c25e704561c51d8457cd5f17c26597e2d45401648a4f644"
    );
    assert_eq!(entries[0].input.as_ref().unwrap()["path"], "src/safe.rs");
    assert_eq!(entries[0].input_omitted, Some(true));
    assert_eq!(entries[1].name, "grep");
    assert_eq!(entries[1].status, ToolStatus::Error);
    assert_eq!(entries[1].input_omitted, Some(true));
    assert!(entries[1].input.is_none());
    let canonical_failure = format!(
        r#"{{"invalid":"{output}","path":"/tmp/SYNTH_EPHEMERAL_TARGET","pattern":"{credential}"}}"#
    );
    let expected_failure = digest_input(&canonical_failure);
    assert_eq!(entries[1].input_bytes, expected_failure.bytes);
    assert_eq!(entries[1].input_sha256, expected_failure.sha256);
    assert_eq!(
        recorder.tool_targets()[1].symbol.as_deref(),
        Some(credential)
    );
    assert!(!recorder.truncated());
    let persistable = json!({"application_prompt":digest,"tool_evidence":entries}).to_string();
    for marker in [
        credential,
        "SYNTH_PROMPT_MARKER",
        "SYNTH_INPUT_MARKER",
        "SYNTH_EPHEMERAL_TARGET",
        assistant,
        output,
        "tool_targets",
    ] {
        assert!(
            !persistable.contains(marker),
            "unexpected persistable marker {marker}"
        );
    }
}

#[test]
fn direct_lifecycle_evidence_caps_detail_entries_and_ephemeral_targets_independently() {
    let mut recorder = EvidenceRecorder::default();
    let first = json!({"path":"x".repeat(1024)});
    for _ in 0..4 {
        recorder.record(
            "read_file",
            &first,
            ToolStatus::Completed,
            EvidenceDetail::default(),
            None,
        );
    }
    assert!(recorder.truncated());
    let next = json!({"path":"src/later.rs"});
    for _ in 4..513 {
        recorder.record(
            "read_file",
            &next,
            ToolStatus::Error,
            EvidenceDetail::default(),
            None,
        );
    }
    assert_eq!(recorder.entries().len(), MAX_PROVENANCE_TOOL_EVIDENCE);
    assert_eq!(
        recorder.entries()[3].input.as_ref().unwrap()["path"].len(),
        1024
    );
    assert!(recorder.entries()[4].input.is_none());
    assert_eq!(recorder.entries()[4].input_omitted, Some(true));
    assert_eq!(recorder.tool_targets().len(), 512);
    assert_eq!(
        recorder.tool_targets()[4].path.as_deref(),
        Some("src/later.rs")
    );
    assert!(recorder.tool_targets_truncated());
}

#[tokio::test]
async fn direct_lifecycle_evidence_redacts_credential_from_openai_continuation() {
    use direct_http::{Fixture, reply};
    use revu_core::{config::parse_config, test_support::TestContext};
    use revu_engine::{
        runner::{
            contracts::{RunOptions, Runner},
            direct::create_runner,
        },
        tools::policy::{ToolPolicy, Worktree},
    };
    use serde_json::Value;
    use std::time::Duration;
    use tokio_util::sync::CancellationToken;

    const SECRET: &str = "SYNTH_REPLAY_CREDENTIAL_MARKER";
    let fixture = Fixture::bind().await;
    let root = TestContext::new().unwrap();
    std::fs::write(root.repo.join(SECRET), format!("sandbox output {SECRET}")).unwrap();
    let config = parse_config(
        &format!(
            r#"
[engine.direct]
models = {{ "provider/model" = "gateway" }}
[engine.direct.endpoints.gateway]
transport = "openai-compatible"
base_url = "{}/v1"
api_key_env = "REVU_OFFLINE_KEY"
"#,
            fixture.url()
        ),
        Some(&root.home),
        &root.repo,
    )
    .unwrap();
    let mut runner = create_runner(
        &config,
        Worktree::bind(&root.repo).unwrap(),
        ToolPolicy::new(&[], None),
        None,
        Box::new(|name| (name == "REVU_OFFLINE_KEY").then(|| SECRET.into())),
    )
    .unwrap();
    runner.freeze_routes(&["provider/model"]).unwrap();
    let served = async {
        let (mut socket, initial) = fixture.accept().await;
        assert_eq!(initial.path, "/v1/chat/completions");
        assert_eq!(initial.headers["authorization"], format!("Bearer {SECRET}"));
        let arguments = json!({"path":SECRET}).to_string();
        let turn = json!({"choices":[{"message":{"role":"assistant","content":null,"tool_calls":[{"id":"call","type":"function","function":{"name":"read_file","arguments":arguments}}]},"finish_reason":"tool_calls"}]});
        reply(&mut socket, "200 OK", "", turn.to_string().as_bytes())
            .await
            .unwrap();
        let (mut socket, continuation) = fixture.accept().await;
        let body: Value = serde_json::from_slice(&continuation.body).unwrap();
        assert_eq!(
            body["messages"][2]["tool_calls"][0]["function"]["arguments"],
            r#"{"path":"[REDACTED]"}"#
        );
        let output: Value =
            serde_json::from_str(body["messages"][3]["content"].as_str().unwrap()).unwrap();
        assert_eq!(output["ok"], true);
        assert_eq!(output["content"], "sandbox output [REDACTED]");
        assert!(
            !String::from_utf8(continuation.body)
                .unwrap()
                .contains(SECRET)
        );
        let turn = br#"{"choices":[{"message":{"content":"answer"},"finish_reason":"stop"}]}"#;
        reply(&mut socket, "200 OK", "", turn).await.unwrap();
    };
    let cancel = CancellationToken::new();
    let wait = Duration::from_secs(3);
    let options = RunOptions {
        model: "provider/model",
        agent: "reviewer",
        prompt: "synthetic",
        max_turns: Some(2),
        tool_budget: None,
        transport_retries: true,
        telemetry: None,
        timeout: wait,
        finalize_on_limit: false,
        write_scope: None,
        cache_key: None,
        variant: None,
        cancel: &cancel,
    };
    let (result, ()) =
        tokio::time::timeout(wait, async { tokio::join!(runner.run(options), served) })
            .await
            .unwrap();
    let output = result.unwrap();
    assert_eq!(output.text, "answer");
    let prompt = output.meta.application_prompt.as_ref().unwrap();
    assert_eq!(prompt.bytes, 9);
    assert_eq!(
        prompt.sha256,
        "c785f0b7b6bbf1ef888ccdc2f5f11ce75db98185705e2f4b22575bf624262944"
    );
    let entries = output.meta.evidence.entries();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].name, "read");
    assert_eq!(entries[0].status, ToolStatus::Completed);
    assert!(entries[0].input.is_none());
    assert_eq!(
        entries[0].input_sha256,
        digest_input(&json!({"path":SECRET}).to_string()).sha256
    );
    assert!(!format!("{output:?}").contains(SECRET));
}
