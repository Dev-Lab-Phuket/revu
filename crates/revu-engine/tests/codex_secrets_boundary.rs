use revu_engine::runner::codex_secrets::CodexSecrets;
use serde_json::json;

#[test]
fn codex_sse_guard_refuses_joined_and_prior_generation_echoes() {
    let mut guard = CodexSecrets::default();
    guard.observe("prior+access", "prior\"refresh", Some("prior-account"));
    guard.observe("fresh-access", "fresh-refresh", Some("fresh-account"));
    guard.observe("prior+access", "prior\"refresh", Some("prior-account"));
    for (joined, native) in [
        ("prior%2Baccess".into(), json!([])),
        (r#"prior\"refresh"#.into(), json!([])),
        (["prior%2", "baccess"].concat(), json!([])),
        (
            "safe".into(),
            json!({"arguments": r#"{"\u0070rior\u002daccount":1}"#}),
        ),
        (
            r#"intro " odd ```json {"x":"prior\u0022refresh"} ```"#.into(),
            json!([]),
        ),
        ("safe".into(), json!({"opaque": ["fresh-account"]})),
    ] {
        let error = guard.inspect(&joined, &native).unwrap_err();
        assert_eq!(
            error.to_string(),
            "Codex response failed credential isolation"
        );
    }
    assert!(
        guard
            .inspect(
                "ordinary prose with a quote \"",
                &json!({"arguments":"{\"ok\":true}"})
            )
            .is_ok()
    );
}
