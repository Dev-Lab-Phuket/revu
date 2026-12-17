use std::time::{Duration, Instant};

use revu_engine::state::StateDb;
use revu_tui::viewer::{Input, KeyCode, TerminalView, is_cancel_key};

use super::{Error, TICK, cli::js_number, follow::Interval};

const LOOKUP: Duration = Duration::from_secs(1);

pub(super) fn timeout(value: Option<&str>) -> Result<Duration, Error> {
    let value = value.map_or(120., js_number);
    if value.fract() != 0. || !(1. ..=3600.).contains(&value) {
        return Err("--attach-timeout must be an integer from 1 to 3600".into());
    }
    Ok(Duration::from_secs(value as u64))
}

fn select(db: &StateDb, prefix: Option<&str>) -> Result<Option<(String, String)>, Error> {
    let connection = db.connection();
    let mut matches = if let Some(prefix) = prefix.filter(|s| !s.is_empty()) {
        let mut statement = connection.prepare("SELECT id, COALESCE(status, 'completed') FROM runs WHERE instr(id, ?1) = 1 ORDER BY started_at DESC LIMIT 2")?;
        statement
            .query_map([prefix], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?
    } else {
        let mut statement = connection.prepare("SELECT id, status FROM runs WHERE status = 'running' AND mode != 'ask' ORDER BY started_at DESC LIMIT 1")?;
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()?
    };
    if matches.len() > 1 {
        return Err("run prefix is ambiguous".into());
    }
    Ok(matches.pop())
}

pub(super) fn wait(
    db: &StateDb,
    prefix: Option<&str>,
    duration: Duration,
    terminal: &TerminalView,
) -> Result<Option<String>, Error> {
    wait_with(
        prefix,
        duration,
        |prefix| select(db, prefix),
        Instant::now,
        || {
            let input = TerminalView::poll(TICK)?;
            Ok(terminal.interrupted()
                || matches!(input, Some(Input::Key(key)) if is_cancel_key(key) || key.code == KeyCode::Esc))
        },
        |status| eprintln!("attach: {status}"),
    )
}

fn wait_with(
    prefix: Option<&str>,
    duration: Duration,
    mut select: impl FnMut(Option<&str>) -> Result<Option<(String, String)>, Error>,
    now: impl Fn() -> Instant,
    mut cancelled: impl FnMut() -> Result<bool, Error>,
    mut status: impl FnMut(&str),
) -> Result<Option<String>, Error> {
    let mut selected = select(prefix)?;
    if selected.is_none() {
        status("waiting");
        let started = now();
        let mut timer = Interval::new(started, LOOKUP);
        loop {
            if cancelled()? {
                return Ok(None);
            }
            let tick = now();
            if !timer.due(tick) {
                continue;
            }
            selected = select(prefix)?;
            if selected.is_some() {
                break;
            }
            if tick.duration_since(started) >= duration {
                return Err("timed out waiting for a running run".into());
            }
        }
    }
    Ok(selected.map(|(id, run_status)| {
        status(if run_status == "running" {
            "preparing"
        } else {
            &run_status
        });
        id
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};

    #[test]
    fn tui_replay_attach_timeout_cancel_and_lookup_error_stop_waiting() {
        for text in ["no", "1.5", "0", "3601"] {
            assert!(timeout(Some(text)).is_err());
        }
        assert_eq!(timeout(None).unwrap(), Duration::from_secs(120));
        assert_eq!(timeout(Some("3600")).unwrap(), Duration::from_secs(3600));
        for (cancel_at, selection_error, expected_reads, expected_error) in [
            (None, false, 2, Some("timed out waiting for a running run")),
            (Some(500), false, 1, None),
            (None, true, 2, Some("run prefix is ambiguous")),
        ] {
            let time = Cell::new(Instant::now());
            let start = time.get();
            let calls = Cell::new(0);
            let mut statuses = Vec::new();
            let result = wait_with(
                None,
                Duration::from_secs(1),
                |_| {
                    calls.set(calls.get() + 1);
                    if selection_error && calls.get() == 2 {
                        return Err("run prefix is ambiguous".into());
                    }
                    Ok(None)
                },
                || time.get(),
                || {
                    time.set(time.get() + Duration::from_millis(100));
                    Ok(cancel_at
                        .is_some_and(|ms| time.get().duration_since(start).as_millis() >= ms))
                },
                |msg| statuses.push(msg.to_owned()),
            );
            assert_eq!(statuses, ["waiting"]);
            assert_eq!(calls.get(), expected_reads);
            assert_eq!(
                result.err().map(|e| e.to_string()).as_deref(),
                expected_error
            );
        }
    }

    #[test]
    fn tui_replay_attach_prefix_is_literal_and_ambiguous_matches_fail() {
        let ctx = revu_core::test_support::TestContext::new().unwrap();
        let db = StateDb::open(&ctx.state).unwrap();
        for id in ["Case%_one", "Case%_two", "CaseXXone", "case%_other"] {
            db.connection().execute("INSERT INTO runs(id,repo,mode,status,started_at,updated_at) VALUES(?, 'owner/repo','branch','running','2026-09-06','2026-09-06')", [id]).unwrap();
        }
        assert_eq!(
            select(&db, Some("Case%_o")).unwrap().unwrap().0,
            "Case%_one"
        );
        assert_eq!(
            select(&db, Some("case%_")).unwrap().unwrap().0,
            "case%_other"
        );
        assert_eq!(
            select(&db, Some("Case%_")).unwrap_err().to_string(),
            "run prefix is ambiguous"
        );
        assert!(select(&db, Some("caseXX")).unwrap().is_none());
    }

    #[test]
    fn tui_replay_attachment_waits_at_one_second_and_stops_on_match() {
        let time = Cell::new(Instant::now());
        let initial = time.get();
        let reads = RefCell::new(Vec::new());
        let mut log = Vec::new();
        let attached = wait_with(
            Some("fixture"),
            Duration::from_secs(120),
            |prefix| {
                assert_eq!(prefix, Some("fixture"));
                reads
                    .borrow_mut()
                    .push(time.get().duration_since(initial).as_millis());
                Ok((reads.borrow().len() == 3).then(|| ("fixture-id".into(), "running".into())))
            },
            || time.get(),
            || {
                time.set(time.get() + Duration::from_millis(100));
                Ok(false)
            },
            |msg| log.push(msg.to_string()),
        )
        .unwrap();
        assert_eq!(attached.as_deref(), Some("fixture-id"));
        assert_eq!(reads.into_inner(), [0, 1000, 2000]);
        assert_eq!(log, ["waiting", "preparing"]);
    }
}
