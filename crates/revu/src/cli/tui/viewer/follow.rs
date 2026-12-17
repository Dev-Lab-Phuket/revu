use std::time::{Duration, Instant};

use revu_engine::state::StateDb;
use revu_tui::viewer::ProgressState;

use super::{
    Error,
    history::{Position, visit_history},
    reducer::{Update, reduce},
};

pub(super) const POLL: Duration = Duration::from_millis(500);

pub(super) struct Follow {
    position: Position,
    pub(super) active: bool,
}

impl Follow {
    pub fn open(db: &StateDb, run_id: &str) -> Result<(Self, ProgressState), Error> {
        let row = db.get_run(run_id)?.ok_or("run not found")?;
        let (position, state) = replay(db, run_id)?;
        let active = state.terminal.is_none() && (row.status == "running" || position.sequence > 0);
        Ok((Self { position, active }, state))
    }

    #[cfg(test)]
    pub(super) fn cursor(&self) -> u64 {
        self.position.sequence
    }

    pub fn tick(
        &mut self,
        db: &StateDb,
        run_id: &str,
        state: &mut ProgressState,
    ) -> Result<bool, Error> {
        if !self.active {
            return Ok(false);
        }
        let result = (|| {
            // Prepare only the incoming mutations. An invalid suffix must not
            // change either the displayed state or the committed position.
            let mut updates = Vec::new();
            let next = visit_history(db, run_id, self.position, |row| {
                if let Some(update) = Update::from_event(&row.event)? {
                    updates.push(update);
                }
                Ok(())
            })?;
            let changed = next.sequence != self.position.sequence;
            // The writer finishes the run row before appending the terminal
            // event. Only a no-history run may stop on row status alone.
            let stopped_before_start = next.sequence == 0
                && db
                    .get_run(run_id)?
                    .is_none_or(|row| row.status != "running")
                && !has_events(db, run_id)?;
            for update in updates {
                update.apply(state);
            }
            self.position = next;
            self.active = state.terminal.is_none() && !stopped_before_start;
            Ok(changed)
        })();
        if result.is_err() {
            self.active = false;
        }
        result
    }
}

fn has_events(db: &StateDb, run_id: &str) -> Result<bool, Error> {
    Ok(db.connection().query_row(
        "SELECT EXISTS(SELECT 1 FROM run_events WHERE run_id = ?1)",
        [run_id],
        |row| row.get(0),
    )?)
}

/// Strict initial replay for stored inputs. Sparse handling belongs to Follow.
pub(in crate::cli::tui) fn replay_run(db: &StateDb, run_id: &str) -> Result<ProgressState, Error> {
    let (position, state) = replay(db, run_id)?;
    if position.sequence == 0 {
        return Err(format!("run {run_id} has no stored event history").into());
    }
    Ok(state)
}

fn replay(db: &StateDb, run_id: &str) -> Result<(Position, ProgressState), Error> {
    let mut state = ProgressState::default();
    let position = visit_history(db, run_id, Position::default(), |row| {
        reduce(&mut state, &row.event)
    })
    .map_err(|error| format!("run {run_id} has malformed event history: {error}"))?;
    Ok((position, state))
}

pub(super) struct Interval {
    next: Instant,
    period: Duration,
}

impl Interval {
    pub fn new(now: Instant, period: Duration) -> Self {
        Self {
            next: now + period,
            period,
        }
    }

    pub fn due(&mut self, now: Instant) -> bool {
        if now < self.next {
            return false;
        }
        self.next = now + self.period;
        true
    }
}
