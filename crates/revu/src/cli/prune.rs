//! CLI dispatch for independent worktree and database maintenance modes.

use std::{env, fmt::Write as _, time::SystemTime};

use clap::ArgMatches;
use revu_engine::input::worktree_prune::prune_worktrees;

use super::{Outcome, database_maintenance, flag};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let (database, compact, confirm, dry_run) = (
        flag(args, "database"),
        flag(args, "compact"),
        flag(args, "confirm"),
        flag(args, "dry_run"),
    );
    if !database && (compact || confirm) {
        return Outcome::error("--compact/--confirm require --database");
    }
    if confirm && !compact {
        return Outcome::error("--confirm requires --compact");
    }
    if compact && dry_run {
        return Outcome::error("--compact cannot be combined with --dry-run");
    }
    if compact && !confirm {
        return Outcome::error("--compact requires --confirm; stop all Revu processes first");
    }
    if database {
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
