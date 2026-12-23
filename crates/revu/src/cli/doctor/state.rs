use std::{fmt::Write as _, path::Path};

use revu_engine::{
    input::worktree_prune::worktree_candidates,
    output::cost_cache::money,
    state::{StateDb, db::admin_runs::AdminAccounting},
};

use super::{CheckOutput, database_maintenance::configured_state_path, runs::window_start};

pub(super) fn run(
    output: &mut CheckOutput,
    home: Option<&Path>,
    override_path: Option<&Path>,
    temporary: &Path,
) {
    let path = match override_path
        .map_or_else(|| configured_state_path(home), |path| Ok(path.to_owned()))
    {
        Ok(path) => path,
        Err(error) => {
            output.check("fail", "state", error);
            return;
        }
    };
    if let Some(accounting) = accounting(output, &path, temporary) {
        let _ = writeln!(
            output.outcome.stdout,
            "runs 7d: {} (completed {}), cost {}, findings {}, verifier reused {}",
            accounting.count,
            accounting.completed,
            money(accounting.cost, accounting.cost_complete),
            accounting.findings,
            accounting.verifier_reused
        );
    }
    let _ = writeln!(output.outcome.stdout, "state: {}", path.display());
}

fn accounting(output: &mut CheckOutput, path: &Path, temporary: &Path) -> Option<AdminAccounting> {
    let mut result = || -> Result<AdminAccounting, Box<dyn std::error::Error>> {
        let now = std::time::SystemTime::now().into();
        let since = window_start(now, 7).expect("seven-day accounting window");
        let state = StateDb::open(path)?;
        let report = state.admin_accounting(&since)?;
        let pruned = state.prune_chunk_results_before(&since)?;
        output.check(
            "pass",
            "chunk-cache",
            format_args!(
                "pruned {pruned} expired result{}",
                if pruned == 1 { "" } else { "s" }
            ),
        );
        output.check(
            "pass",
            "accounting",
            format_args!(
                "7d runs: {}, completed: {}, cost: {}, verifier reused: {}",
                report.count,
                report.completed,
                money(report.cost, report.cost_complete),
                report.verifier_reused
            ),
        );
        let mut stalled = 0;
        for run in state.admin_in_flight(now)? {
            stalled += usize::from(run.stalled);
            let progress = if run.planned > 0 {
                format!("{}/{}", run.completed, run.planned)
            } else {
                run.completed.to_string()
            };
            output.check(
                if run.stalled { "warn" } else { "pass" },
                format_args!("in-flight:{}", run.id),
                format_args!(
                    "{} {} progress {progress}, age {}, updated {}{}",
                    run.repo,
                    run.mode,
                    duration(run.age),
                    duration(run.updated),
                    if run.stalled { "; stalled" } else { "" }
                ),
            );
        }
        if stalled > 0 {
            output.check(
                "warn",
                "stalled-runs",
                format_args!(
                    "{stalled} stalled; run revu prune --stalled-runs --dry-run, then revu prune --stalled-runs"
                ),
            );
        }
        match worktree_candidates(temporary) {
            Ok(paths) if !paths.is_empty() => output.check(
                "warn",
                "orphan-worktrees",
                format_args!(
                    "candidates: {}; run revu prune --dry-run, then revu prune",
                    paths
                        .iter()
                        .map(|path| path.to_string_lossy())
                        .collect::<Vec<_>>()
                        .join(", ")
                ),
            ),
            Ok(_) => (),
            Err(error) => output.check(
                "warn",
                "orphan-worktrees",
                format_args!("candidate discovery failed: {error}"),
            ),
        }
        Ok(report)
    };
    match result() {
        Ok(report) => Some(report),
        Err(error) => {
            output.check("warn", "accounting", error);
            None
        }
    }
}

pub(in crate::cli) fn duration(ms: Option<i64>) -> String {
    let Some(ms) = ms else {
        return "NaNh".into();
    };
    let seconds = (ms + 500) / 1000;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = (seconds + 30) / 60;
    if minutes < 60 {
        return format!("{minutes}m");
    }
    format!("{}h", (minutes + 30) / 60)
}
