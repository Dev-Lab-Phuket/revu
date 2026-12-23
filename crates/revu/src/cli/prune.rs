//! CLI dispatch for worktree, stalled-run, and database maintenance modes.

use std::{
    env,
    fmt::Write as _,
    path::Path,
    time::{Duration, SystemTime},
};

use clap::ArgMatches;
use revu_engine::{input::worktree_prune::prune_worktrees, state::StateDb};

use super::{Outcome, database_maintenance, flag};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let dry_run = flag(args, "dry_run");
    if flag(args, "stalled_runs") {
        return match stalled_runs(dry_run) {
            Ok(output) => Outcome::stdout(output, 0),
            Err(error) => Outcome::error(error),
        };
    }
    if flag(args, "database") {
        return database_maintenance::run(args);
    }

    let parent = env::temp_dir();
    let result = match prune_worktrees(&parent, SystemTime::now(), dry_run) {
        Ok(result) => result,
        Err(err) => {
            return Outcome::error(format!(
                "could not list temporary worktrees in {}: {err}",
                parent.display()
            ));
        }
    };
    let mut output = String::new();
    for path in result.preview {
        let _ = writeln!(output, "would remove {}", path.display());
    }
    for path in result.removed {
        let _ = writeln!(output, "removed {}", path.display());
    }
    for (path, reason) in result.skipped {
        let _ = writeln!(output, "skipped {}: {reason}", path.display());
    }
    let failed = !result.failed.is_empty();
    for (path, _, reason) in result.failed {
        let _ = writeln!(output, "failed {}: {reason}", path.display());
    }
    if output.is_empty() {
        output.push_str("no stale worktrees\n");
    }
    Outcome::stdout(output, u8::from(failed))
}

fn stalled_runs(dry_run: bool) -> Result<String, Box<dyn std::error::Error>> {
    let home = env::var_os("HOME");
    let path = database_maintenance::configured_state_path(home.as_deref().map(Path::new))?;
    let now = SystemTime::now().into();
    let runs = if dry_run {
        StateDb::open_read_only(path)?
            .state()
            .admin_in_flight(now)?
    } else {
        StateDb::open(path)?.recover_stalled_runs(now, Duration::ZERO)?
    };
    let verb = if dry_run { "would abort" } else { "aborted" };
    let mut output = String::new();
    for run in runs.into_iter().filter(|run| run.stalled) {
        let age = run
            .age
            .map_or_else(|| "unknown".into(), |ms| format!("{}s", ms / 1000));
        let _ = writeln!(
            output,
            "{verb} {} {} {}, age {age}",
            run.id, run.repo, run.mode
        );
    }
    if output.is_empty() {
        output.push_str("no stalled runs\n");
    }
    Ok(output)
}
