//! Manual database administration and opt-in lifecycle for later review/poll wiring.

use std::{
    env,
    path::{Path, PathBuf},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread::{self, JoinHandle},
    time::Duration,
};

use clap::ArgMatches;
use revu_engine::state::{
    StateDb, StateError,
    retention::{PruneOptions, RetentionPolicy, RetentionStatus},
    state_path,
};
use serde_json::json;

use super::{Outcome, doctor, flag, runs::window_start};

const NOTE: &str = "Payload bytes are logical text bytes, not reclaimed disk bytes. Each apply is bounded; repeat to drain deferred rows. Oversized rows above 16 MiB require operator inspection and remain retained. The first removed response row expires the whole logical artifact; tombstoned_remaining counts inaccessible physical remnants, including protected remnants, awaiting reclamation. Pending workflow dependencies are protected. Events, benchmarks, summaries, costs and durable records are retained. Cache keeps its seven-day TTL; dry-run does not prune cache.";
const UNAVAILABLE: &str = "warning: database maintenance unavailable; review continues";

pub(super) fn configured_state_path(home: Option<&Path>) -> Result<PathBuf, StateError> {
    state_path(
        home.unwrap_or_else(|| Path::new("/")),
        env::var_os("REVU_STATE_PATH").as_deref(),
    )
}

pub(super) fn open_state() -> Result<StateDb, StateError> {
    let home = env::var_os("HOME");
    StateDb::open(configured_state_path(home.as_deref().map(Path::new))?)
}

fn policy(config: &doctor::Configured) -> Result<RetentionPolicy, serde_json::Error> {
    serde_json::from_value(config.config["retention"].clone())
}

pub(super) fn run(args: &ArgMatches) -> Outcome {
    let result = || -> Result<String, Box<dyn std::error::Error>> {
        let loaded = doctor::configured(args)?;
        let path = configured_state_path(loaded.home.as_deref())?;
        if flag(args, "compact") {
            StateDb::open(path)?.compact_database(flag(args, "confirm"))?;
            return Ok("database compacted\n".into());
        }
        let dry_run = flag(args, "dry_run");
        let options = PruneOptions {
            policy: policy(&loaded)?,
            dry_run,
            ..PruneOptions::default()
        };
        let (report, pruned) = if dry_run {
            let snapshot = StateDb::open_read_only(path)?;
            (snapshot.preview_retention(options)?, None)
        } else {
            let mut state = StateDb::open(path)?;
            let report = state.prune_artifacts(options)?;
            let cutoff = window_start(std::time::SystemTime::now().into(), 7)
                .expect("seven-day retention window");
            (report, Some(state.prune_chunk_results_before(&cutoff)?))
        };
        let mut output = serde_json::to_value(report)?;
        if let Some(pruned) = pruned {
            output["cache_pruned"] = json!(pruned);
        }
        output["note"] = json!(NOTE);
        Ok(format!("{}\n", serde_json::to_string_pretty(&output)?))
    };
    match result() {
        Ok(output) => Outcome::stdout(output, 0),
        Err(error) => Outcome::error(error),
    }
}

/// Cancel the schedule and close the owned connection when the caller's command ends.
#[must_use]
pub(super) struct DatabaseMaintenance(Option<(Sender<()>, JoinHandle<()>)>);

impl Drop for DatabaseMaintenance {
    fn drop(&mut self) {
        if let Some((stop, thread)) = self.0.take() {
            let _ = stop.send(());
            let _ = thread.join();
        }
    }
}

/// Available for review/poll; inspection intentionally does not call this helper.
#[allow(dead_code)]
pub(super) fn start_database_maintenance(args: &ArgMatches) -> DatabaseMaintenance {
    let input = doctor::configured(args).and_then(|loaded| {
        let policy = policy(&loaded).map_err(|err| err.to_string())?;
        Ok((loaded.home, policy))
    });
    let (home, policy) = match input {
        Ok(input) => input,
        Err(_) => {
            warn(UNAVAILABLE);
            return DatabaseMaintenance(None);
        }
    };
    start_with(
        policy,
        Duration::from_secs(3600),
        || StateDb::open(configured_state_path(home.as_deref())?),
        warn,
    )
}

fn warn(message: &str) {
    use std::io::Write as _;
    let _ = writeln!(std::io::stderr().lock(), "{message}");
}

fn start_with(
    policy: RetentionPolicy,
    interval: Duration,
    open: impl FnOnce() -> Result<StateDb, StateError>,
    warn: impl Fn(&str) + Send + Sync + 'static,
) -> DatabaseMaintenance {
    if !policy.enabled {
        return DatabaseMaintenance(None);
    }
    let Ok(mut db) = open() else {
        warn(UNAVAILABLE);
        return DatabaseMaintenance(None);
    };
    let (stop, rx) = mpsc::channel();
    let warn = std::sync::Arc::new(warn);
    let worker_warn = warn.clone();
    let upkeep = move |db: &mut StateDb| match db.prune_artifacts(PruneOptions {
        policy: RetentionPolicy {
            days: policy.days,
            enabled: policy.enabled,
        },
        automatic: true,
        ..PruneOptions::default()
    }) {
        Ok(r)
            if r.status == RetentionStatus::Pruned && (r.deleted.rows != 0 || r.remaining != 0) =>
        {
            worker_warn(&format!(
                "database retention: pruned {} artifact rows; sampled {} rows (not whole-backlog totals), {} sampled eligible rows remain ({} oversized require operator inspection, {} deferred); {} sampled logically expired physical remnants; {} sampled runs protected",
                r.deleted.rows,
                r.scanned_rows.unwrap_or_default(),
                r.remaining,
                r.oversized.rows,
                r.deferred_rows,
                r.tombstoned_remaining.rows,
                r.protected_runs
            ))
        }
        Ok(_) => (),
        Err(_) => worker_warn(UNAVAILABLE),
    };
    upkeep(&mut db);
    match thread::Builder::new()
        .name("revu-database-maintenance".into())
        .spawn(move || {
            upkeep_until_stop(interval, |wait| rx.recv_timeout(wait), || upkeep(&mut db));
        }) {
        Ok(worker) => DatabaseMaintenance(Some((stop, worker))),
        Err(_) => {
            warn(UNAVAILABLE);
            DatabaseMaintenance(None)
        }
    }
}

fn upkeep_until_stop(
    interval: Duration,
    mut wait: impl FnMut(Duration) -> Result<(), RecvTimeoutError>,
    mut upkeep: impl FnMut(),
) {
    while let Err(RecvTimeoutError::Timeout) = wait(interval) {
        upkeep();
    }
}

#[cfg(test)]
mod tests {
    use std::{
        cell::Cell,
        sync::{Arc, Mutex},
    };

    use super::*;
    use revu_core::test_support::TestContext;

    #[test]
    fn admin_state_maintenance_disabled_never_opens_and_hourly_schedule_cancels() {
        let disabled = RetentionPolicy {
            days: 30,
            enabled: false,
        };
        let handle = start_with(
            disabled,
            Duration::ZERO,
            || panic!("disabled opened state"),
            |_| panic!("disabled emitted a warning"),
        );
        assert!(handle.0.is_none());
        let waits = Cell::new(0);
        let work = Cell::new(0);
        upkeep_until_stop(
            Duration::from_secs(3600),
            |duration| {
                assert_eq!(duration.as_secs(), 3600);
                waits.set(waits.get() + 1);
                if waits.get() < 3 {
                    Err(RecvTimeoutError::Timeout)
                } else {
                    Ok(())
                }
            },
            || work.set(work.get() + 1),
        );
        assert_eq!(waits.get(), 3);
        assert_eq!(work.get(), 2);
    }

    #[test]
    fn admin_state_maintenance_runs_immediately_closes_and_warns_nonfatally() {
        let ctx = TestContext::new().unwrap();
        let warnings = Arc::new(Mutex::new(Vec::new()));
        let sink = || {
            let warnings = warnings.clone();
            move |text: &str| warnings.lock().unwrap().push(text.to_owned())
        };
        let handle = start_with(
            RetentionPolicy::default(),
            Duration::from_secs(3600),
            || StateDb::open(&ctx.state),
            sink(),
        );
        let query = |sql| {
            StateDb::open(&ctx.state)
                .unwrap()
                .connection()
                .query_row(sql, [], |row| row.get::<_, usize>(0))
                .unwrap()
        };
        assert_eq!(
            query("SELECT COUNT(*) FROM artifact_maintenance WHERE name = 'daily'"),
            1
        );
        drop(handle);
        assert!(!ctx.state.with_extension("db-wal").exists());
        assert!(warnings.lock().unwrap().is_empty());
        let refused = start_with(
            RetentionPolicy::default(),
            Duration::from_secs(3600),
            || Err(StateError::InvalidOverride),
            sink(),
        );
        assert!(refused.0.is_none());
        let failed_upkeep = start_with(
            RetentionPolicy {
                days: 0,
                enabled: true,
            },
            Duration::from_secs(3600),
            || StateDb::open(&ctx.state),
            sink(),
        );
        assert!(failed_upkeep.0.is_some());
        drop(failed_upkeep);
        assert_eq!(*warnings.lock().unwrap(), [UNAVAILABLE, UNAVAILABLE]);
    }
}
