use std::{env, path::Path};

use clap::ArgMatches;
use revu_engine::state::{StateDb, db::decisions::DecisionQuestionId, state_path};

use super::super::{Outcome, maintenance::since_error, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let question: DecisionQuestionId = match value(args, "question").unwrap_or_default().parse() {
        Ok(question) => question,
        Err(error) => return Outcome::error(error),
    };
    let since = value(args, "since").filter(|value| !value.is_empty());
    if let Some(error) = since.and_then(since_error) {
        return Outcome::error(error);
    }
    // ECMAScript accepts end-of-day 24:00:00 while RFC 3339 does not.
    let since = since.map(normalize_end_of_day);
    let home = env::var_os("HOME");
    let home = home.as_deref().map(Path::new).unwrap_or(Path::new("/"));
    let path = match state_path(home, env::var_os("REVU_STATE_PATH").as_deref()) {
        Ok(path) => path,
        Err(error) => return Outcome::error(error),
    };
    let state = match StateDb::open(path) {
        Ok(state) => state,
        Err(error) => return Outcome::error(error),
    };
    let rows = match state.list_resolved_decision_export(Some(question), since.as_deref()) {
        Ok(rows) => rows,
        Err(error) => return Outcome::error(error),
    };
    let mut stdout = String::new();
    for row in rows {
        // State is a JSON string field, not a parsed JSON value. Preserve its original bytes.
        let state = serde_json::to_string(&row.state).expect("JSON string");
        let label = serde_json::to_string(&row.label).expect("JSON string");
        let source = row.label_source.as_str();
        use std::fmt::Write as _;
        writeln!(
            stdout,
            "{{\"state\":{state},\"label\":{label},\"label_source\":\"{source}\"}}"
        )
        .expect("write to String");
    }
    Outcome::stdout(stdout, 0)
}

fn normalize_end_of_day(text: &str) -> std::borrow::Cow<'_, str> {
    if text.get(10..19) != Some("T24:00:00") {
        return text.into();
    }
    let date = chrono::NaiveDate::parse_from_str(&text[..10], "%Y-%m-%d")
        .expect("validated date")
        .succ_opt()
        .expect("four-digit year");
    format!("{date}T00:00:00{}", &text[19..]).into()
}
