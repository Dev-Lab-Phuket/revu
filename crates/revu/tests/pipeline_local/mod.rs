use serde_json::Value;

/// Call after stream normalization, without dropping documentation payload fields.
pub(super) fn assert_documentation_and_walkthrough(actual: &[Value], expected: &[Value]) {
    fn projection(events: &[Value]) -> Vec<(Value, Value, Value)> {
        events
            .iter()
            .filter_map(|event| match event["type"].as_str()? {
                "documentation.updated" => Some((
                    event["type"].clone(),
                    Value::Null,
                    event["documentation"].clone(),
                )),
                "stage.started" | "stage.completed" => Some((
                    event["type"].clone(),
                    event["stage"].clone(),
                    if event["stage"] == "walkthrough" {
                        event["counts"].clone()
                    } else {
                        Value::Null
                    },
                )),
                "run.completed" | "run.aborted" => Some((
                    event["type"].clone(),
                    Value::Null,
                    event["exit_code"].clone(),
                )),
                _ => None,
            })
            .collect()
    }

    assert_eq!(projection(actual), projection(expected));
    let last = actual.last().expect("expected terminal event");
    assert!(matches!(
        last["type"].as_str(),
        Some("run.completed" | "run.aborted")
    ));
}
