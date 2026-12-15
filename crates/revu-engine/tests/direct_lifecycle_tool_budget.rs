use revu_engine::tools::dispatch::{DispatchBudget, MAX_TOOL_OUTPUT_BYTES, serialize_tool_output};
use serde_json::{Value, json};

#[test]
fn direct_lifecycle_tool_budget_validation_and_exhaustion() {
    let offered = ["read_file", "list"];
    let mut budget = DispatchBudget::new(4);
    assert_eq!(
        budget.admit(0, &offered, "list", &Value::Null),
        Err(json!({"ok":false,"error":"invalid input"}))
    );
    assert_eq!(
        budget.admit(
            1,
            &offered,
            "read_file",
            &json!({"path":"x","start_line":1})
        ),
        Err(json!({"ok":false,"error":"invalid input"}))
    );
    assert_eq!(
        budget.admit(2, &offered, "edit_file", &json!({})),
        Err(json!({"ok":false,"error":"unknown tool"}))
    );
    assert_eq!(
        budget.admit(
            3,
            &offered,
            "read_file",
            &json!({"path":"x","start_line":1,"end_line":400})
        ),
        Err(json!({"ok":false,"reason":"budget exhausted"}))
    );
    assert!(budget.exhausted());
    assert_eq!(budget.used(), 3);
    assert_eq!(
        budget.admit(4, &offered, "list", &json!({})),
        Err(json!({"ok":false,"reason":"budget exhausted"}))
    );
    assert_eq!(
        budget.admit(5, &offered, "list", &json!({"path":null})),
        Err(json!({"ok":false,"reason":"budget exhausted","error":"budget exhausted"}))
    );
}

#[test]
fn direct_lifecycle_tool_budget_turn_limit_resets_and_preserves_order() {
    let mut budget = DispatchBudget::new(65);
    let mut executed = Vec::new();
    for turn in 0..2 {
        for index in 0..35 {
            match budget.admit(index, &["list"], "list", &json!({})) {
                Ok(()) => executed.push((turn, index)),
                Err(error) => {
                    assert!(index >= 32);
                    assert_eq!(
                        error,
                        json!({"ok":false,"error":"tool call limit exceeded"})
                    );
                }
            }
        }
    }
    assert_eq!(
        executed,
        (0..2)
            .flat_map(|t| (0..32).map(move |i| (t, i)))
            .collect::<Vec<_>>()
    );
    assert_eq!(budget.used(), 64);
    assert!(
        budget
            .admit(
                0,
                &["read_file"],
                "read_file",
                &json!({"path":"x","start_line":1,"end_line":399})
            )
            .is_ok()
    );
    assert!(budget.exhausted());
}

#[test]
fn direct_lifecycle_tool_budget_serializes_at_reference_byte_boundary() {
    let at = json!("a".repeat(MAX_TOOL_OUTPUT_BYTES - 2));
    assert_eq!(serialize_tool_output(&at, None), at.to_string());
    let over = json!(format!("{}é", "a".repeat(MAX_TOOL_OUTPUT_BYTES - 2)));
    let capped = serialize_tool_output(&over, None);
    assert!(capped.ends_with("�…"));
    assert_eq!(
        &capped.as_bytes()[..MAX_TOOL_OUTPUT_BYTES - 1],
        &over.to_string().as_bytes()[..MAX_TOOL_OUTPUT_BYTES - 1]
    );
}
