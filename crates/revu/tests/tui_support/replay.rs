//! Cross-runtime terminal replay tests.

use revu_core::test_support::TestContext;
use revu_engine::state::{StateDb, run_inspection::inspect_run};
use serde_json::Value;

#[test]
fn tui_replay_typescript_stored_totals() -> anyhow::Result<()> {
    let expected: Value = serde_json::from_str(include_str!("../golden/tui/expected.json"))?;
    let id = expected["id"].as_str().expect("fixture run id");
    let context = TestContext::new()?;
    std::fs::write(&context.state, include_bytes!("../golden/tui/history.db"))?;
    let state = StateDb::open(&context.state)?;
    let stored = serde_json::to_value(state.get_run(id)?.expect("stored fixture run"))?;
    for (key, value) in expected["run"].as_object().expect("fixture run summary") {
        assert_eq!(&stored[key], value, "{key}");
    }
    let inspection = inspect_run(&state, id, false)?.expect("stored inspection");
    assert_eq!(
        inspection["run"]["completed"],
        expected["reducer"]["review"]["completed"]
    );
    Ok(())
}
