//! A scan owns only leases it acquired itself; a handoff stays caller-owned.

use crate::state::{StateDb, db::transactions::TransactionError};

const LEASE_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub struct LeaseHandoff<'a> {
    pub repo: &'a str,
    pub owner: &'a str,
    pub head: &'a str,
}

#[derive(Debug, thiserror::Error)]
pub enum LeaseError {
    #[error("scan already in progress")]
    Contended,
    #[error("scan lease handoff mismatch")]
    Mismatch,
    #[error("scan lease lost; scan state not persisted")]
    Lost,
    #[error(transparent)]
    State(#[from] TransactionError),
}

pub struct ScanLease<'a> {
    state: &'a StateDb,
    repo: &'a str,
    head: &'a str,
    owner: String,
    release: bool,
    diagnostic: &'a dyn Fn(&str),
}

impl<'a> ScanLease<'a> {
    pub fn begin(
        state: &'a StateDb,
        repo: &'a str,
        head: &'a str,
        now: &str,
        handoff: Option<LeaseHandoff<'_>>,
        diagnostic: &'a dyn Fn(&str),
    ) -> Result<Self, LeaseError> {
        let (owner, release) = if let Some(handoff) = handoff {
            if handoff.repo != repo || handoff.head != head {
                return Err(LeaseError::Mismatch);
            }
            if !state.has_scan_lease(repo, handoff.owner, head)? {
                return Err(LeaseError::Lost);
            }
            (handoff.owner.to_owned(), false)
        } else {
            let owner = uuid::Uuid::new_v4().to_string();
            if !state.acquire_scan_lease(repo, &owner, head, now, LEASE_TTL_MS)? {
                return Err(LeaseError::Contended);
            }
            (owner, true)
        };
        Ok(Self {
            state,
            repo,
            head,
            owner,
            release,
            diagnostic,
        })
    }

    pub fn owner(&self) -> &str {
        &self.owner
    }
}

impl Drop for ScanLease<'_> {
    fn drop(&mut self) {
        if self.release
            && let Err(error) = self
                .state
                .release_scan_lease(self.repo, &self.owner, self.head)
        {
            (self.diagnostic)(&format!("Scan lease release failed: {error}"));
        }
    }
}
