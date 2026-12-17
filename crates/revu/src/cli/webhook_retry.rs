use revu_engine::webhook::{RetryCoordinates, RetryResult, retry_delivery};

use super::{Outcome, database_maintenance::open_state};

pub(super) fn run(repo: &str, pr: &str, comment: &str) -> Outcome {
    let Some(key) = RetryCoordinates::parse(repo, pr, comment) else {
        return Outcome::error("usage: revu webhook retry <owner/repo> <pr> <comment-id>");
    };
    let mut state = match open_state() {
        Ok(state) => state,
        Err(error) => return Outcome::error(error),
    };
    match retry_delivery(&mut state, key) {
        Ok(RetryResult::Rearmed) => {
            Outcome::stdout("Receipt delivery re-armed; command will not rerun.\n", 0)
        }
        Ok(RetryResult::InProgress) => Outcome::error("receipt is in progress"),
        Ok(RetryResult::NotFound) => Outcome::error("terminal receipt not found"),
        Err(error) => Outcome::error(error),
    }
}
