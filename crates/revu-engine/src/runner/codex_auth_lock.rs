//! Durable, adjacent SQLite mutation lock shared with TypeScript (`auth_file.lock`).
use std::time::Duration;

use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use super::codex_credentials::{
    CodexCredentialSnapshot, CodexCredentialStore, CodexCredentials, CredentialError,
};
use crate::state::codex_lock::{Lock, LockFailure};

#[derive(Debug, thiserror::Error)]
pub enum LockError {
    #[error(
        "Timed out waiting for Codex auth mutation lock; retry after the other auth operation finishes"
    )]
    Busy,
    #[error("Codex authentication cancelled")]
    Cancelled,
    #[error(
        "Invalid or corrupt Codex auth lock database; choose a dedicated private auth path (do not delete an active lock)"
    )]
    Storage,
    #[error("Cannot release Codex auth lock durably; retry with private storage")]
    Release,
    #[error(transparent)]
    Credentials(#[from] CredentialError),
}

const POLL: Duration = Duration::from_millis(25);

impl From<LockFailure> for LockError {
    fn from(error: LockFailure) -> Self {
        match error {
            LockFailure::Busy => Self::Busy,
            LockFailure::Storage => Self::Storage,
        }
    }
}

pub struct CodexAuthMutation {
    lock: Lock,
    store: CodexCredentialStore,
}
impl CodexAuthMutation {
    pub async fn acquire(
        store: &CodexCredentialStore,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<Self, LockError> {
        loop {
            if cancel.is_cancelled() {
                return Err(LockError::Cancelled);
            }
            if Instant::now() >= deadline {
                return Err(LockError::Busy);
            }
            match Self::attempt(store) {
                Ok(lock) => {
                    if cancel.is_cancelled() || Instant::now() >= deadline {
                        return Err(if cancel.is_cancelled() {
                            LockError::Cancelled
                        } else {
                            LockError::Busy
                        });
                    }
                    if let Err(error) = store.recover_locked() {
                        return lock
                            .finish(Err::<Self, _>(LockError::Credentials(error)))
                            .await;
                    }
                    return Ok(lock);
                }
                Err(LockError::Busy) => (),
                Err(error) => return Err(error),
            }
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err(LockError::Cancelled),
                () = sleep_until(deadline.min(Instant::now() + POLL)) => (),
            }
        }
    }

    fn attempt(store: &CodexCredentialStore) -> Result<Self, LockError> {
        // Refuse unsafe credential metadata before creating anything alongside it.
        store.identity()?;
        store.prepare(true)?;
        let lock = Lock::open(&store.lock_path(), store.uid(), true)?;
        Ok(Self {
            lock,
            store: store.clone(),
        })
    }

    pub fn snapshot(&self) -> Result<Option<CodexCredentialSnapshot>, CredentialError> {
        self.store.snapshot()
    }
    pub fn write(&self, value: &CodexCredentials) -> Result<(), CredentialError> {
        self.store.write_locked(value)
    }
    pub fn logout(&self) -> Result<(), CredentialError> {
        self.store.logout_locked()
    }

    /// Release after a mutation and its durability/cleanup outcome are known. Dropping
    /// without finish rolls the SQLite transaction back, also releasing ownership.
    pub async fn finish<T, E: From<LockError>>(self, outcome: Result<T, E>) -> Result<T, E> {
        let deadline = Instant::now() + Duration::from_secs(60);
        let release = loop {
            match self
                .lock
                .db
                .execute_batch("COMMIT")
                .map_err(LockFailure::from)
            {
                Ok(()) => break Ok(()),
                Err(LockFailure::Busy) if Instant::now() < deadline => {
                    sleep_until(deadline.min(Instant::now() + POLL)).await
                }
                Err(_) => break Err(E::from(LockError::Release)),
            }
        };
        outcome.and_then(|value| release.map(|()| value))
    }
}
