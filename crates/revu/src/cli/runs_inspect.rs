use clap::ArgMatches;
use revu_engine::state::run_inspection::inspect_run;
use serde_json::json;

use super::{Outcome, database_maintenance::open_state, flag, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let id = value(args, "run_id").unwrap_or_default();
    let state = match open_state() {
        Ok(state) => state,
        Err(err) => return Outcome::error(err),
    };
    match inspect_run(&state, id, flag(args, "include_output")) {
        Ok(Some(result)) => Outcome::stdout(
            format!(
                "{}\n",
                serde_json::to_string_pretty(&result).expect("JSON value")
            ),
            0,
        ),
        Ok(None) => Outcome::stdout(
            format!(
                "{}\n",
                json!({"run_id": id, "unavailable": "run-not-found"})
            ),
            1,
        ),
        Err(_) => Outcome::stdout(
            "{\"unavailable\":\"run-record-corrupt-or-unavailable\"}\n",
            1,
        ),
    }
}
