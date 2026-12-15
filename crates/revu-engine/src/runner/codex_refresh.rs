//! Per-task acquisition and cross-process single-flight rotation.
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::{
    codex_auth_lock::{CodexAuthMutation, LockError},
    codex_credentials::{CodexCredentialSnapshot, CodexCredentialStore, CredentialError},
    codex_oauth,
    deadline::RequestDeadline,
    http::HttpClient,
};
use crate::state::subscription::unix_ms;

const REFRESH_WINDOW_MS: f64 = 300_000.0;
const MAX_ATTEMPT: Duration = Duration::from_secs(60);

#[derive(Debug, thiserror::Error)]
pub enum RefreshError {
    #[error("ChatGPT login expired; run `revu auth login openai-codex`")]
    Expired,
    #[error("Codex authentication cancelled before refresh")]
    Cancelled,
    #[error(transparent)]
    Lock(#[from] LockError),
    #[error(transparent)]
    Credentials(#[from] CredentialError),
}

pub struct CodexAuthTask {
    store: CodexCredentialStore,
    http: Arc<HttpClient>,
    now: fn() -> i64,
    reactive_used: AtomicBool,
    failed: Arc<AtomicBool>,
}

impl CodexAuthTask {
    pub fn new(store: CodexCredentialStore, http: Arc<HttpClient>) -> Self {
        Self {
            store,
            http,
            now: unix_ms,
            reactive_used: AtomicBool::new(false),
            failed: Arc::new(AtomicBool::new(false)),
        }
    }

    #[cfg(feature = "test-support")]
    pub fn with_clock(mut self, now: fn() -> i64) -> Self {
        self.now = now;
        self
    }

    pub fn reactive_refresh_used(&self) -> bool {
        self.reactive_used.load(Ordering::Acquire)
    }

    pub async fn acquire(
        &self,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<CodexCredentialSnapshot, RefreshError> {
        self.run(None, deadline, cancel).await
    }

    pub async fn rejected(
        &self,
        rejected: &CodexCredentialSnapshot,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<CodexCredentialSnapshot, RefreshError> {
        if self.reactive_used.swap(true, Ordering::AcqRel) {
            self.failed.store(true, Ordering::Release);
            return Err(RefreshError::Expired);
        }
        self.run(Some(rejected), deadline, cancel).await
    }

    async fn run(
        &self,
        rejected: Option<&CodexCredentialSnapshot>,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<CodexCredentialSnapshot, RefreshError> {
        if self.failed.load(Ordering::Acquire) {
            return Err(RefreshError::Expired);
        }
        let cancel = cancel.child_token();
        // Dropping a caller's future also signals the detached drain, without dropping its lock.
        let _cancel_on_drop = cancel.clone().drop_guard();
        let outcome = self
            .acquire_inner(
                rejected,
                deadline.min(Instant::now() + MAX_ATTEMPT),
                &cancel,
            )
            .await;
        if !matches!(
            outcome,
            Ok(_)
                | Err(RefreshError::Cancelled
                    | RefreshError::Lock(LockError::Cancelled | LockError::Busy))
        ) {
            self.failed.store(true, Ordering::Release);
        }
        outcome
    }

    async fn acquire_inner(
        &self,
        rejected: Option<&CodexCredentialSnapshot>,
        deadline: Instant,
        cancel: &CancellationToken,
    ) -> Result<CodexCredentialSnapshot, RefreshError> {
        if cancel.is_cancelled() {
            return Err(RefreshError::Cancelled);
        }
        let observed = if let Some(rejected) = rejected {
            Some(rejected.clone())
        } else {
            self.store.snapshot()?
        };
        if observed.is_none() {
            return Err(RefreshError::Expired);
        }
        let lock = CodexAuthMutation::acquire(&self.store, deadline, cancel).await?;
        let current = match lock.snapshot() {
            Ok(Some(current)) => current,
            Ok(None) => return lock.finish(Err(RefreshError::Expired)).await,
            Err(error) => return lock.finish(Err(error.into())).await,
        };
        if self.failed.load(Ordering::Acquire) {
            return lock.finish(Err(RefreshError::Expired)).await;
        }
        let now = (self.now)() as f64;
        if (observed
            .as_ref()
            .is_some_and(|old| !old.same_generation(&current))
            && current.credentials.expires > now)
            || (rejected.is_none() && current.credentials.expires > now + REFRESH_WINDOW_MS)
        {
            return lock.finish(Ok(current)).await;
        }
        let http = Arc::clone(&self.http);
        let cancel = cancel.clone();
        let failed = Arc::clone(&self.failed);
        let now = self.now;
        tokio::spawn(async move {
            if cancel.is_cancelled() || Instant::now() >= deadline {
                return lock.finish(Err(RefreshError::Cancelled)).await;
            }
            // A dispatched rotation may already have taken effect upstream. Drain the
            // bounded HTTP exchange independently of the caller's cancellation signal.
            let request = RequestDeadline::new(Instant::now(), deadline, MAX_ATTEMPT);
            let reply = codex_oauth::refresh(
                &http,
                &current.credentials,
                request,
                &CancellationToken::new(),
                now,
            )
            .await;
            let outcome = reply.map_err(|_| RefreshError::Expired).and_then(|next| {
                if cancel.is_cancelled()
                    || next.expires <= now() as f64
                    || failed.load(Ordering::Acquire)
                {
                    return Err(RefreshError::Expired);
                }
                lock.write(&next).map_err(|_| RefreshError::Expired)?;
                if cancel.is_cancelled() {
                    return Err(RefreshError::Expired);
                }
                lock.snapshot().ok().flatten().ok_or(RefreshError::Expired)
            });
            // Poison before releasing the lock, including if the waiting future was dropped.
            if outcome.is_err() {
                failed.store(true, Ordering::Release);
            }
            lock.finish(outcome).await
        })
        .await
        .unwrap_or(Err(RefreshError::Expired))
    }
}
