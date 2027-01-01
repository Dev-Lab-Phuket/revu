//! Render accounting from persisted runs without recomputing historical prices or routes.

use std::{collections::BTreeMap, fmt::Write as _};

use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use clap::ArgMatches;
use revu_core::{cost::CostComponents, output::js_number::fixed, types::ReviewerInstanceStats};
use revu_engine::{
    output::cost_cache::{billing_money, render_prefix_cache_diagnostic},
    state::{StateDb, db::admin_runs::StoredAdminRun},
};
use serde_json::{Value, json};

use super::{Outcome, database_maintenance::open_state, flag, js_number, value};

const HEADER: &str = "date\trepo\tpr/mode\tprofile\tplanned/completed/successful/failed\tskipped\treused\tcache tasks\tprefix cache\tfindings\tfresh in\tcached\tout\t$\trecall\tprecision\tcoverage\tbench\tstatus\n";
const COST_NOTE: &str = "Conservative configured-price cost; unknown cache charged at full input rate, not an exact invoice";
const TARGETS: [&str; 5] = ["caller", "other_changed", "chunk", "unrelated", "unknown"];

pub(super) fn window_start(now: DateTime<Utc>, days: i64) -> Option<String> {
    now.checked_sub_signed(TimeDelta::try_days(days)?)
        .map(|date| date.to_rfc3339_opts(SecondsFormat::Millis, true))
}

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let days = value(args, "days").map_or(7.0, js_number);
    if !days.is_finite() || days <= 0.0 || days.fract() != 0.0 {
        return Outcome::error("--days must be a positive integer");
    }
    let Some(window) = window_start(std::time::SystemTime::now().into(), days as i64) else {
        return Outcome::error("Invalid time value");
    };
    let state = match open_state() {
        Ok(state) => state,
        Err(err) => return Outcome::error(err),
    };
    list(&state, &window, value(args, "repo"), flag(args, "json")).unwrap_or_else(Outcome::error)
}

fn list(
    state: &StateDb,
    window: &str,
    repo: Option<&str>,
    json_output: bool,
) -> Result<Outcome, String> {
    let rows = state
        .admin_runs(window, repo)
        .map_err(|err| err.to_string())?;
    let questions = state
        .decision_accounting(repo, Some(window))
        .map_err(|err| err.to_string())?;
    let mut outcome = Outcome::default();
    if !json_output {
        outcome.stdout.push_str(HEADER);
    }
    let mut runs = Vec::new();
    for row in rows {
        let (run, reviewers) = project(row);
        let metrics = reviewers
            .iter()
            .map(ReviewerMetric::diagnostic)
            .collect::<Vec<_>>()
            .join("; ");
        let metrics = if metrics.is_empty() { "none" } else { &metrics };
        let _ = writeln!(
            outcome.stderr,
            "Reviewer metrics {}: {metrics}",
            display(&run["id"], "")
        );
        if json_output {
            runs.push(run);
        } else {
            let _ = writeln!(outcome.stdout, "{}", table_row(&run));
        }
    }
    if json_output {
        let _ = writeln!(
            outcome.stdout,
            "{}",
            json!({"runs": runs, "decisions": {"window_start": window, "questions": questions}})
        );
    } else {
        let _ = writeln!(
            outcome.stderr,
            "Decision accounting (window start: {window})\nquestion\tcalls\tused\tused_fraction\tmedian_latency_ms"
        );
        for question in questions {
            let _ = writeln!(
                outcome.stderr,
                "{}\t{}\t{}\t{}\t{}",
                question.question.as_str(),
                question.calls,
                question.used,
                scalar(question.used_fraction),
                scalar(question.median_latency_ms)
            );
        }
    }
    Ok(outcome)
}

fn project(row: StoredAdminRun) -> (Value, Vec<ReviewerMetric>) {
    let mut run = row.summary;
    if run["cost_complete"] == false
        && let Some(estimate) = run
            .get("cost_components")
            .cloned()
            .and_then(|parts| serde_json::from_value::<CostComponents>(parts).ok())
            .and_then(|parts| parts.cost_estimated_usd())
            .filter(|v| *v > 0.0)
    {
        run["cost_estimated_usd"] = json!(estimate);
    }
    run["skipped"] = json!(
        row.skipped
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(_, v)| v.as_u64())
            .fold(0u64, u64::saturating_add)
    );
    let stage_unknown = row
        .stages
        .iter()
        .any(|stage| stage["usage_detail_complete"] == false);
    if stage_unknown
        || row
            .instances
            .iter()
            .any(|instance| instance.usage_detail_complete == Some(false))
    {
        run["usage_detail_complete"] = json!(false);
    }
    if stage_unknown
        || row.instances.iter().any(|instance| {
            instance.cache_read_complete == Some(false)
                || (instance.cache_read_complete.is_none()
                    && instance.usage_detail_complete == Some(false)
                    && instance.cached_input_tokens.is_none())
        })
    {
        run["tokens_input"] = Value::Null;
        run["tokens_cache_read"] = Value::Null;
        run["cost_note"] = json!(COST_NOTE);
    }
    let mut groups = BTreeMap::<String, Vec<&ReviewerInstanceStats>>::new();
    let mut fallbacks = Vec::<(&str, &str)>::new();
    // Match the reference's first-seen order, including each recorded attempt.
    fn append<'a>(
        routes: &mut Vec<(&'a str, &'a str)>,
        from: Option<&'a str>,
        endpoint: Option<&'a str>,
    ) {
        if let (Some(from), Some(endpoint)) = (
            from.filter(|s| !s.is_empty()),
            endpoint.filter(|s| !s.is_empty()),
        ) && !routes.contains(&(from, endpoint))
        {
            routes.push((from, endpoint));
        }
    }
    for instance in &row.instances {
        groups
            .entry(display(&json!(instance.reviewer), ""))
            .or_default()
            .push(instance);
        append(
            &mut fallbacks,
            instance.fallback_from.as_deref(),
            instance.endpoint.as_deref(),
        );
        for attempt in instance
            .provenance
            .iter()
            .flat_map(|provenance| provenance.attempts.iter().flatten())
        {
            append(
                &mut fallbacks,
                attempt.fallback_from.as_deref(),
                attempt.endpoint.as_deref(),
            );
        }
    }
    for attempt in &row.stages {
        append(
            &mut fallbacks,
            attempt["fallback_from"].as_str(),
            attempt["endpoint"].as_str(),
        );
    }
    if !fallbacks.is_empty() {
        run["fallbacks"] = json!(
            fallbacks
                .into_iter()
                .map(|(from, endpoint)| json!({"from": from, "endpoint": endpoint}))
                .collect::<Vec<_>>()
        );
    }
    let reviewers: Vec<_> = groups
        .into_iter()
        .map(|(source, group)| ReviewerMetric::measure(source, &group))
        .collect();
    run["reviewers"] = json!(
        reviewers
            .iter()
            .map(ReviewerMetric::as_json)
            .collect::<Vec<_>>()
    );
    (run, reviewers)
}

struct ReviewerMetric {
    source: String,
    tasks: usize,
    turns_mean: Option<f64>,
    turns_n: usize,
    tool_reads_mean: Option<f64>,
    tool_reads_n: usize,
    redundant_searches: Option<u64>,
    read_targets: Option<BTreeMap<&'static str, u64>>,
    read_target_shares: Option<BTreeMap<&'static str, f64>>,
    read_target_samples: usize,
    read_target_incomplete_samples: usize,
}

impl ReviewerMetric {
    fn measure(source: String, group: &[&ReviewerInstanceStats]) -> Self {
        let (mut turns, mut turns_n, mut reads, mut reads_n) = (0.0, 0, 0, 0);
        let mut redundant = None::<u64>;
        let mut targets = BTreeMap::from(TARGETS.map(|target| (target, 0u64)));
        let (mut complete, mut incomplete) = (0, 0);
        for instance in group {
            if instance.usage_complete == Some(true) {
                turns += instance
                    .usage
                    .as_ref()
                    .map_or(0.0, |usage| usage.turns as f64);
                turns_n += 1;
            }
            if let Some(attempts) = instance
                .provenance
                .as_ref()
                .and_then(|item| item.attempts.as_ref())
                && !attempts.is_empty()
                && attempts
                    .iter()
                    .all(|item| item.tool_evidence_truncated != Some(true))
            {
                reads += attempts
                    .iter()
                    .map(|item| item.tool_evidence.as_ref().map_or(0, Vec::len))
                    .sum::<usize>();
                reads_n += 1;
            }
            if let Some(count) = instance.redundant_searches {
                redundant = Some(redundant.unwrap_or_default().saturating_add(count));
            }
            if let Some(values) = &instance.read_targets {
                if instance.read_targets_incomplete == Some(true) {
                    incomplete += 1;
                    continue;
                }
                complete += 1;
                for (key, count) in values {
                    if let Some(key) = json!(key).as_str()
                        && let Some(total) = targets.get_mut(key)
                    {
                        *total = total.saturating_add(*count);
                    }
                }
            }
        }
        let target_total = targets.values().map(|&n| n as f64).sum::<f64>();
        let shares = (target_total > 0.0).then(|| {
            targets
                .iter()
                .map(|(&key, &count)| (key, count as f64 / target_total))
                .collect()
        });
        Self {
            source,
            tasks: group.len(),
            turns_mean: (turns_n != 0).then(|| turns / turns_n as f64),
            turns_n,
            tool_reads_mean: (reads_n != 0).then(|| reads as f64 / reads_n as f64),
            tool_reads_n: reads_n,
            redundant_searches: redundant,
            read_targets: (complete != 0).then_some(targets),
            read_target_shares: shares,
            read_target_samples: complete,
            read_target_incomplete_samples: incomplete,
        }
    }

    fn as_json(&self) -> Value {
        json!({"source": self.source, "tasks": self.tasks, "turns_mean": self.turns_mean,
            "turns_n": self.turns_n, "tool_reads_mean": self.tool_reads_mean, "tool_reads_n": self.tool_reads_n,
            "redundant_searches": self.redundant_searches, "read_targets": self.read_targets,
            "read_target_shares": self.read_target_shares, "read_target_samples": self.read_target_samples,
            "read_target_incomplete_samples": self.read_target_incomplete_samples})
    }

    fn diagnostic(&self) -> String {
        let targets = self.read_targets.as_ref().map_or_else(
            || "null".into(),
            |counts| {
                TARGETS
                    .iter()
                    .map(|key| {
                        let share = self
                            .read_target_shares
                            .as_ref()
                            .map_or_else(|| "null".into(), |shares| fixed::<3>(shares[key]));
                        format!("{key}:{}/{share}", counts[key])
                    })
                    .collect::<Vec<_>>()
                    .join(",")
            },
        );
        format!(
            "{} tasks={} turns={}/{} tool_reads={}/{} redundant={} read_targets={targets}/{}+{} incomplete",
            self.source,
            self.tasks,
            scalar(self.turns_mean),
            self.turns_n,
            scalar(self.tool_reads_mean),
            self.tool_reads_n,
            self.redundant_searches
                .map_or_else(|| "null".into(), |n| n.to_string()),
            self.read_target_samples,
            self.read_target_incomplete_samples
        )
    }
}

fn scalar(value: Option<f64>) -> String {
    value.map_or_else(|| "null".into(), |number| number.to_string())
}

fn display(value: &Value, missing: &str) -> String {
    match value {
        Value::Null => missing.to_owned(),
        Value::String(text) => text.clone(),
        _ => value.to_string(),
    }
}

fn table_row(run: &Value) -> String {
    let field = |key| display(&run[key], "-");
    let mut mode = field("mode");
    if !run["pr"].is_null() {
        mode = format!("#{}/{mode}", run["pr"]);
    }
    let counts = ["planned", "completed", "successful", "failed"]
        .map(field)
        .join("/");
    let mut cache = "unknown".to_owned();
    if let Some(data) = run["cache"].as_object() {
        cache = format!(
            "{}:{}/{}; {}/{}",
            data["status"].as_str().unwrap_or_default(),
            data["reused"],
            data["total"],
            field("tasks_reused"),
            field("tasks_total")
        );
        if let Some(failure) = data.get("failure") {
            let _ = write!(
                cache,
                "; failure {}/{}",
                display(&failure["phase"], ""),
                display(&failure["cause"], "")
            );
        }
    }
    let prefix = render_prefix_cache_diagnostic(
        run["prefix_cache_hits"].as_u64(),
        run["prefix_cache_measured"].as_u64(),
    )
    .unwrap_or_else(|| "-".into());
    let mut cost = run["cost_usd"].as_f64().map_or_else(
        || "-".into(),
        |value| {
            let components: Option<CostComponents> =
                serde_json::from_value(run["cost_components"].clone()).ok();
            billing_money(
                value,
                run["cost_complete"] == true,
                components.as_ref(),
                run["cost_estimated_usd"].as_f64(),
            )
        },
    );
    for route in run["fallbacks"].as_array().into_iter().flatten() {
        let _ = write!(
            cost,
            "; Explicit fallback: {} → {}",
            display(&route["from"], ""),
            display(&route["endpoint"], "")
        );
    }
    let bench = |key: &str| run[key].as_f64().map_or_else(|| "—".into(), fixed::<3>);
    [
        field("started_at"),
        field("repo"),
        mode,
        field("profile"),
        counts,
        field("skipped"),
        field("chunks_reused"),
        cache,
        prefix,
        field("findings_n"),
        display(&run["tokens_input"], "unavailable"),
        display(&run["tokens_cache_read"], "unavailable"),
        field("tokens_output"),
        cost,
        bench("bench_recall"),
        bench("bench_precision"),
        bench("bench_coverage"),
        display(&run["bench_status"], "—"),
        field("status"),
    ]
    .join("\t")
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::test_support::TestContext;

    #[test]
    fn runs_show_estimate_separately_in_table_and_json() {
        let context = TestContext::new().unwrap();
        let state = StateDb::open(&context.state).unwrap();
        for estimate in [0.02, 0.0] {
            let parts = json!({"api":{"cost_usd":0.53,"cost_complete":false,"cost_estimated_usd":estimate}});
            state.connection().execute(
                "INSERT OR REPLACE INTO runs (id, repo, mode, status, started_at, cost_usd, cost_complete, cost_components_json)
                 VALUES ('test', 'owner/repo', 'local', 'completed', '2026-01-02', 0.53, 0, ?1)",
                [parts.to_string()],
            ).unwrap();
            let output = list(&state, "2026-01-01", None, false).unwrap();
            let cost = output
                .stdout
                .lines()
                .nth(1)
                .unwrap()
                .split('\t')
                .nth(13)
                .unwrap();
            let output = list(&state, "2026-01-01", None, true).unwrap();
            let data: Value = serde_json::from_str(&output.stdout).unwrap();
            let run = &data["runs"][0];
            assert_eq!(run["cost_usd"], 0.53);
            assert_eq!(run["cost_complete"], false);
            if estimate > 0.0 {
                assert_eq!(cost, "≥ $0.53 + ~$0.02 estimated (API ≥ $0.53)");
                assert_eq!(run["cost_estimated_usd"], estimate);
            } else {
                assert_eq!(cost, "≥ $0.53 (API ≥ $0.53)");
                assert!(run.get("cost_estimated_usd").is_none());
            }
        }
    }
}
