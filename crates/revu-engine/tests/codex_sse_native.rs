use revu_engine::runner::{
    codex_response::{ResponseError, ResponseReader},
    codex_secrets::CodexSecrets,
    codex_sse::StreamError,
    codex_usage::NativeUsage,
};
use serde_json::{Value, json};

fn frame(event: Value) -> String {
    format!("data: {event}\n\n")
}

fn call(item_id: &str, call_id: &str, args: &str) -> Value {
    json!({"type":"function_call","id":item_id,"call_id":call_id,"name":"read_file","arguments":args})
}

fn tool_response(args: &str, terminal_args: &str) -> String {
    let mut wire =
        frame(json!({"type":"response.output_item.added","item":call("item1","call2","")}));
    wire += &frame(
        json!({"type":"response.function_call_arguments.delta","item_id":"item1","delta":args}),
    );
    wire += &frame(json!({"type":"response.output_item.done","item":call("item1","call2",args)}));
    wire += &frame(
        json!({"type":"response.done","response":{"status":"completed","usage":{
        "input_tokens":31,"input_tokens_details":{"cached_tokens":4,"cache_write_tokens":2},
        "output_tokens":11,"output_tokens_details":{"reasoning_tokens":3}},
        "output":[call("item1","call2",terminal_args)]}}),
    );
    wire
}

#[test]
fn codex_sse_chunked_multiline_done_and_distinct_tool_ids() {
    let mut reader = ResponseReader::new(&["read_file"], 0);
    let mut wire = ": heartbeat\r\n\r\nevent: keepalive\r\ndata: {\"type\":\"keepalive\",\r\ndata: \"sequence_number\":1}\r\n\r\n".to_owned();
    wire += &tool_response(r#"{"path":"á.txt"}"#, r#"{ "path":"á.txt" }"#);
    wire += "data: [DONE]\n\n";
    for byte in wire.as_bytes() {
        reader.push(&[*byte], None).unwrap();
    }
    let result = reader.finish(&CodexSecrets::default()).unwrap();
    assert_eq!(result.calls.len(), 1);
    assert_eq!(result.calls[0].id, "call2");
    assert_eq!(result.calls[0].input, json!({"path":"á.txt"}));
    assert_eq!(result.history[0]["id"], "item1");
    assert!(result.usage_complete);
    assert_eq!(
        (
            result.usage.input,
            result.usage.cache_read,
            result.usage.cache_write,
            result.usage.output,
            result.usage.reasoning
        ),
        (25, 4, 2, 8, 3)
    );
}

#[test]
fn codex_sse_rejected_sequences_never_release_calls() {
    let wire = tool_response("{}", "{}");
    for bad in [
        format!("data: [DONE]\n\n{wire}"),
        format!("{wire}data: {{}}\n\n"),
        format!("{wire}data: [DONE]"),
        wire.trim_end().to_owned(),
        tool_response("{}", r#"{"other":true}"#),
        "event: wrong\ndata: {\"type\":\"response.done\",\"response\":{}}\n\n".to_owned(),
        "data: {\"type\":\"response.done\"}\n\n".to_owned(),
    ] {
        let mut reader = ResponseReader::new(&["read_file"], 0);
        let result = reader
            .push(bad.as_bytes(), None)
            .and_then(|()| reader.finish(&CodexSecrets::default()));
        assert!(result.is_err());
    }
}

#[test]
fn codex_sse_event_types_are_closed_and_frames_are_bounded() {
    for (event, label) in [
        (
            json!("response.custom_tool_call_input.delta"),
            "response.custom_tool_call_input.delta",
        ),
        (
            json!("response.custom_tool_call_input.done"),
            "response.custom_tool_call_input.done",
        ),
        (
            json!("responsesapi.websocket_timing"),
            "responsesapi.websocket_timing",
        ),
        (json!("response.private-canary.delta"), "response.*.delta"),
        (json!("response.private-canary"), "response.*"),
        (json!("codex.private-canary"), "codex.*"),
        (json!("private-canary"), "other"),
        (Value::Null, "missing"),
    ] {
        let mut reader = ResponseReader::new(&[], 0);
        let error = reader
            .push(
                frame(json!({"type":event,"raw":"payload-canary"})).as_bytes(),
                None,
            )
            .unwrap_err();
        assert_eq!(error, ResponseError::Stream(StreamError::Event(label)));
        assert!(!format!("{error:?}").contains("canary"));
    }
    let mut reader = ResponseReader::new(&[], 0);
    let wire = frame(json!({"type":"keepalive","sequence_number":1})).repeat(16_385);
    assert_eq!(
        reader.push(wire.as_bytes(), None),
        Err(ResponseError::Stream(StreamError::Size))
    );
    let mut reader = ResponseReader::new(&[], 0);
    let wire = vec![b':'; revu_engine::runner::http::MAX_RESPONSE_BYTES + 1];
    assert_eq!(
        reader.push(&wire, None),
        Err(ResponseError::Stream(StreamError::Size))
    );
}

#[test]
fn codex_sse_incomplete_and_secret_echo_retain_only_measurements() {
    let mut reader = ResponseReader::new(&[], 0);
    reader.push(frame(json!({"type":"response.incomplete","response":{"status":"incomplete","usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":4}}}})).as_bytes(), None).unwrap();
    let (usage, complete) = reader.measured();
    assert_eq!((usage.input, usage.cache_read, complete), (0, 4, false));
    assert!(matches!(
        reader.finish(&CodexSecrets::default()),
        Err(ResponseError::Incomplete)
    ));
    let mut secrets = CodexSecrets::default();
    secrets.observe("token/old", "refresh-old", Some("account-old"));
    secrets.observe("token-new", "refresh-new", Some("account-new"));
    for echo in ["token/old", "token%2Fold"] {
        let args = json!({"path":echo}).to_string();
        let mut reader = ResponseReader::new(&["read_file"], 0);
        reader
            .push(tool_response(&args, &args).as_bytes(), None)
            .unwrap();
        assert_eq!(reader.measured().0.input, 25);
        assert!(matches!(
            reader.finish(&secrets),
            Err(ResponseError::CredentialEcho)
        ));
    }
}

#[test]
fn codex_sse_native_usage_rejects_invalid_present_counters_atomically() {
    let mut usage = NativeUsage::default();
    usage
        .record(&json!({"input_tokens":15,"input_tokens_details":{"cached_tokens":4}}))
        .unwrap();
    for invalid in [
        json!(null),
        json!(-1),
        json!(9_007_199_254_740_992_u64),
        json!(3),
    ] {
        assert!(usage.record(&json!({"input_tokens":invalid})).is_err());
        assert_eq!(usage.measured().0.cache_read, 4);
    }
    usage
        .record(&json!({"input_tokens_details":{"cache_write_tokens":2}}))
        .unwrap();
    assert_eq!(usage.measured().0.input, 9);
}
