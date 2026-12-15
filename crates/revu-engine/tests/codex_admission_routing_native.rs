use revu_core::{config::Config, types::Billing};
use revu_engine::runner::{
    codex_admission::{Classification, Cooldown},
    codex_capabilities::{CODEX_COMPATIBILITY_REVISION, resolve_model},
    routing::{RouteError, TrustedRoutes},
};
use serde_json::json;

#[test]
fn codex_admission_exact_catalog_overlay_and_reasoning() {
    let cfg = json!({"model_map":{"review/alias":"gpt-5.1-codex-mini", "review/overlay":"gpt-6.1-sol", "review/bad":"gpt-5.1-codex-max-more"}});
    let mini = resolve_model(&cfg, "review/alias").unwrap();
    assert_eq!(mini.id(), "gpt-5.1-codex-mini");
    assert_eq!(mini.effort(true, Some("low")), (Some("medium"), false));
    assert_eq!(mini.effort(false, Some("low")), (None, true));
    assert_eq!(mini.effort(true, Some("minimal")), (None, true));
    assert_eq!(mini.effort(true, None), (None, false));
    assert_eq!(
        resolve_model(&cfg, "review/gpt-5.1").unwrap().id(),
        "gpt-5.1"
    );
    for invalid in [
        "review/bad",
        "review/gpt-6.1-sol",
        "review/extra/gpt-5.1",
        "review/gpt-5.1-codex-max-extra",
    ] {
        assert!(resolve_model(&cfg, invalid).is_err(), "{invalid}");
    }
    let overlay = resolve_model(&cfg, "review/overlay").unwrap();
    let capabilities = overlay.signature_capabilities(false);
    assert_eq!(capabilities["sdk"], CODEX_COMPATIBILITY_REVISION);
    assert_eq!(capabilities["model_policy"]["version"], 1);
    assert_ne!(capabilities, mini.signature_capabilities(false));
    assert_ne!(capabilities, overlay.signature_capabilities(true));
    let reference = concat!(
        r#"{"model_policy":{"version":1,"provenance":"authenticated-catalog-http200-compatibility-v1","input":"text-only","limits":"unknown-inert-sdk-zero-sentinels-full-stream-only"},"sdk":"0.73.1","policy":{"instructions":{"version":1,"source":"registry-exact","backendAcceptance":"unverified"},"#,
        r#""schemas":{"version":1,"adaptation":"unchanged-json-schema"},"reasoning":{"version":1,"variants":["low","medium","high"]},"tools":{"version":1,"functions":"offered-only","finalizer":"stable-tools-execution-disabled"},"#,
        r#""cache":{"version":1,"affinity":"sessionId"},"usage":{"version":2,"inputPartition":"native-disjoint-cache-read-write","cacheWriteSource":"input_tokens_details.cache_write_tokens","incompleteInput":"unallocated-residual-zero-lower-bound","outputIncludesReasoning":true}},"#,
        r#""reasoning_effort":false,"supported_efforts":["low","medium","high"],"effort_map":{"low":"low","medium":"medium","high":"high"}}"#,
    );
    assert_eq!(
        capabilities
            .to_string()
            .replace(CODEX_COMPATIBILITY_REVISION, "0.73.1"),
        reference
    );
}

fn config() -> Config {
    revu_core::config::parse_config(
        r#"
[engine.direct.models]
"review/alias" = "native"
[engine.direct.endpoints.native]
transport = "openai-codex"
auth_file = "~/.config/revu/auth-owner/model.json"
[engine.direct.endpoints.native.model_map]
"review/alias" = "gpt-6.1-sol"
[engine.direct.endpoints.metered]
transport = "openai-compatible"
base_url = "https://fixture.invalid/v1"
api_key_env = "FIXTURE_ENV"
[engine.direct.endpoints.metered.model_map]
"review/alias" = "actual-model"
[engine.direct.fallback]
native = "metered"
"#,
        None,
        std::path::Path::new("/fixture"),
    )
    .unwrap()
}

#[test]
fn codex_admission_fallback_only_for_persisted_known_exhaustion() {
    let routes = TrustedRoutes::from_config(&config());
    let native = routes
        .freeze_with_cooldown(&["review/alias"], |_| Ok(None))
        .unwrap();
    assert_eq!(native["review/alias"].billing(), Billing::Subscription);
    assert_eq!(native["review/alias"].fallback_from(), None);
    let uncertain = Cooldown {
        classification: Classification::Uncertain,
        resets_at: 60_000,
    };
    assert_eq!(
        routes
            .freeze_with_cooldown(&["review/alias"], |_| Ok(Some(uncertain)))
            .unwrap_err(),
        RouteError::Deferred(uncertain)
    );
    let known = Cooldown {
        classification: Classification::Known,
        ..uncertain
    };
    let fallback = routes
        .freeze_with_cooldown(&["review/alias"], |_| Ok(Some(known)))
        .unwrap();
    let route = &fallback["review/alias"];
    assert_eq!(route.alias(), "metered");
    assert_eq!(route.model(), "actual-model");
    assert_eq!(route.fallback_from(), Some("native"));
    assert_eq!(route.billing(), Billing::Api);
    assert!(route.codex().is_none());
}
