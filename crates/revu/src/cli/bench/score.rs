use std::fmt::Write;

use revu_core::output::js_number::fixed;
use revu_engine::{
    bench::{
        BenchResult, MAX_MATCH_WORK, ScoreStatus, golden::read_golden, record::Target, score_golden,
    },
    state::db::benchmark::select_snapshot,
};

use super::{Configured, Outcome, open_state};

pub(super) fn run(
    settings: &Configured,
    target: &Target,
    exact: Option<&str>,
    json: bool,
) -> Outcome {
    let current = match read_golden(
        &target.root,
        &target.reference.repo,
        target.reference.number,
    ) {
        Ok(golden) => golden,
        Err(error) => return unavailable(&format!("golden unavailable: {error}"), None, json),
    };
    let state = match open_state(settings) {
        Ok(state) => state,
        Err(error) => return Outcome::error(error),
    };
    let mut stored = match select_snapshot(&state, &current.golden, exact) {
        Ok(Ok(stored)) => stored,
        Ok(Err(reason)) => return unavailable(reason, Some(current.digest), json),
        Err(error) => return Outcome::error(error),
    };
    stored.snapshot.golden_bytes = None;
    stored.snapshot.golden_digest = None;
    let score = score_golden(&current.golden, &stored.snapshot, MAX_MATCH_WORK);
    emit(
        BenchResult::scored(
            score,
            stored.snapshot.run_id,
            stored.digest,
            current.digest,
            current.golden.head_sha.clone(),
        ),
        json,
    )
}

pub(super) fn unavailable(reason: &str, digest: Option<String>, json: bool) -> Outcome {
    emit(BenchResult::unavailable(reason.into(), digest), json)
}

fn emit(result: BenchResult<'_>, json: bool) -> Outcome {
    let ok = result.status == ScoreStatus::Ok;
    if json {
        return Outcome::stdout(
            format!("{}\n", serde_json::to_string(&result).expect("score JSON")),
            u8::from(!ok),
        );
    }
    if !ok {
        return Outcome::stdout(
            format!(
                "Benchmark score unavailable: {}\n",
                result.reason.as_deref().unwrap_or_default()
            ),
            1,
        );
    }
    let show = |v: Option<f64>| v.map_or_else(|| "—".into(), fixed::<3>);
    let mut text = format!(
        "Recall {} Precision {} Coverage {}\nrun {} {} head {} golden {}\n",
        show(result.metrics.recall),
        show(result.metrics.precision),
        show(result.metrics.coverage),
        result.run_id.as_deref().unwrap_or("-"),
        result.run_digest.as_deref().unwrap_or("-"),
        result.head_sha.as_deref().unwrap_or("-"),
        result.golden_digest.as_deref().unwrap_or("-")
    );
    for entry in result.unmatched_golden {
        let verdict = match entry.verdict {
            revu_engine::bench::BenchVerdict::Real => "real",
            revu_engine::bench::BenchVerdict::False => "false",
            revu_engine::bench::BenchVerdict::Unknown => "unknown",
        };
        writeln!(
            text,
            "unmatched {} {}:{} {} {verdict}",
            entry.thread_id,
            entry.file.as_deref().unwrap_or("-"),
            entry.line.map_or_else(|| "-".into(), |v| v.to_string()),
            entry.title
        )
        .expect("write to String");
    }
    for item in result.exclusions {
        writeln!(text, "excluded {}: {}", item.entry.thread_id, item.reason)
            .expect("write to String");
    }
    writeln!(
        text,
        "ambiguous: {}; unjudged: {}",
        result.ambiguous,
        result.unjudged.unwrap_or(0)
    )
    .expect("write to String");
    Outcome::stdout(text, 0)
}
