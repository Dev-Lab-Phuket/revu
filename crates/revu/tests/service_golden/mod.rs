mod feedback;
mod fix;
mod poll;
mod pr_retention;
mod support;
mod webhook;

#[test]
fn service_webhook_status_empty() {
    let spec: support::CliGolden = serde_json::from_str(include_str!(
        "../../../../parity/service/shared/expected/service_webhook_status_empty.json"
    ))
    .unwrap();
    support::assert_cli(&spec, &spec.args);
    let mut alias = spec.args.clone();
    alias[2] = "--format".into();
    support::assert_cli(&spec, &alias);
}
