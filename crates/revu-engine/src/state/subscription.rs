//! Shared SQLite coordinator for one trusted credential store; never opens run state.

mod barrier;
mod storage;

use std::{
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use chrono::{DateTime, SecondsFormat, Utc};
use tokio::time::{Instant, sleep_until};
use tokio_util::sync::CancellationToken;

use storage::{Lock, acquire, private_file, set_cooldown, state, suffix};

const SLOT_COUNT: u8 = 32;
const POLL: Duration = Duration::from_millis(25);
const DEFAULT_RESET_MS: i64 = 30 * 60_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Classification {
    Known,
    Uncertain,
}

impl Classification {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Known => "known",
            Self::Uncertain => "uncertain",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Cooldown {
    pub classification: Classification,
    pub resets_at: i64,
}

impl std::fmt::Display for Cooldown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "subscription limit reached; resets at ")?;
        if let Some(reset) = DateTime::<Utc>::from_timestamp_millis(self.resets_at) {
            f.write_str(&reset.to_rfc3339_opts(SecondsFormat::Millis, true))
        } else {
            write!(f, "{} ms since the epoch", self.resets_at)
        }
    }
}

#[derive(Debug, Eq, PartialEq, thiserror::Error)]
pub enum Error {
    #[error(
        "Invalid or corrupt subscription coordinator; use stable private auth storage (do not delete active locks)"
    )]
    Storage,
    #[error("Timed out waiting for subscription request slot")]
    Busy,
    #[error("Subscription admission aborted")]
    Aborted,
    #[error("Subscription max_concurrency must be an integer from 1 to 32")]
    Capacity,
    #[error("Subscription max_concurrency change requires quiescence; active requests hold slots")]
    ActiveCapacity,
    #[error("Invalid subscription observation or reset timestamp")]
    Timestamp,
    #[error("{0}")]
    Deferred(Cooldown),
}

pub(super) fn timestamp(value: i64) -> bool {
    (0..=8_640_000_000_000_000).contains(&value)
}

pub fn unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|duration| duration.as_millis().try_into().ok())
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct SubscriptionCoordinator {
    auth_file: PathBuf,
    capacity: u8,
    uid: u32,
}

impl SubscriptionCoordinator {
    /// `auth_file` must be the host-trusted path validated by the owner-local credential store.
    /// The private directory must already exist (including when credentials are missing).
    pub fn new(auth_file: &Path, capacity: u8) -> Result<Self, Error> {
        if !(1..=SLOT_COUNT).contains(&capacity) {
            return Err(Error::Capacity);
        }
        let dir = auth_file
            .parent()
            .ok_or(Error::Storage)?
            .canonicalize()
            .map_err(|_| Error::Storage)?;
        let meta = fs::symlink_metadata(&dir).map_err(|_| Error::Storage)?;
        let uid = rustix::process::getuid().as_raw();
        if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o7777 != 0o700 {
            return Err(Error::Storage);
        }
        let auth_file = dir.join(auth_file.file_name().ok_or(Error::Storage)?);
        private_file(&auth_file, uid)?;
        Ok(Self {
            auth_file,
            capacity,
            uid,
        })
    }

    pub fn gate_path(&self) -> PathBuf {
        suffix(&self.auth_file, ".subscription.lock")
    }

    pub fn slot_path(&self, slot: u8) -> Option<PathBuf> {
        (slot < SLOT_COUNT).then(|| self.slot_file(slot))
    }

    fn slot_file(&self, slot: u8) -> PathBuf {
        suffix(&self.auth_file, &format!(".subscription-slot-{slot}.lock"))
    }

    fn marker_path(&self, slot: u8) -> PathBuf {
        suffix(
            &self.auth_file,
            &format!(".subscription-slot-{slot}-exhaustion.lock"),
        )
    }

    fn barrier_path(&self, slot: u8) -> PathBuf {
        suffix(
            &self.auth_file,
            &format!(".subscription-slot-{slot}-barrier.lock"),
        )
    }

    fn exhaustion_path(&self) -> PathBuf {
        suffix(&self.auth_file, ".subscription-exhaustion.lock")
    }

    fn lock(&self, path: &Path) -> Result<Lock, Error> {
        let dir = self.auth_file.parent().ok_or(Error::Storage)?;
        let meta = fs::symlink_metadata(dir).map_err(|_| Error::Storage)?;
        if !meta.is_dir() || meta.uid() != self.uid || meta.mode() & 0o7777 != 0o700 {
            return Err(Error::Storage);
        }
        acquire(path, self.uid, self.capacity)
    }

    fn pending(&self) -> Result<Option<Cooldown>, Error> {
        let exhaustion = self.lock(&self.exhaustion_path())?;
        let mut pending = state(&exhaustion, self.capacity, false)?.cooldown;
        exhaustion.commit()?;
        for slot in 0..SLOT_COUNT {
            let snapshot = barrier::read(&self.barrier_path(slot), self.uid)?;
            let marker_path = self.marker_path(slot);
            let marker = if private_file(&marker_path, self.uid)?.is_some() {
                let marker = self.lock(&marker_path)?;
                let reset = state(&marker, self.capacity, false)?
                    .cooldown
                    .map(|c| c.resets_at);
                marker.commit()?;
                reset
            } else {
                None
            };
            if let Some(reset) = snapshot.max(marker)
                && pending.is_none_or(|c| reset >= c.resets_at)
            {
                pending = Some(uncertain(reset));
            }
        }
        Ok(pending)
    }

    fn slot(&self, number: u8, now: i64) -> Result<Slot, Error> {
        let lock = self.lock(&self.slot_file(number))?;
        if let Some(cooldown) = state(&lock, self.capacity, true)?
            .cooldown
            .filter(|c| c.resets_at > now)
        {
            return Err(Error::Deferred(cooldown));
        }
        if let Some(reset) =
            barrier::read(&self.barrier_path(number), self.uid)?.filter(|r| *r > now)
        {
            return Err(Error::Deferred(uncertain(reset)));
        }
        let marker = self.lock(&self.marker_path(number))?;
        let pending = state(&marker, self.capacity, false)?.cooldown;
        marker.commit()?;
        if let Some(cooldown) = pending.filter(|c| c.resets_at > now) {
            return Err(Error::Deferred(cooldown));
        }
        Ok(Slot { number, lock })
    }

    pub(crate) fn probe_cooldown(&self, now: i64) -> Result<Option<Cooldown>, Error> {
        if !timestamp(now) {
            return Err(Error::Timestamp);
        }
        let gate = self.lock(&self.gate_path())?;
        let gate_state = state(&gate, self.capacity, false)?;
        let mut slot_pending = None;
        for number in 0..gate_state.capacity {
            match self.slot(number, now) {
                Ok(slot) => slot.lock.commit()?,
                Err(Error::Busy) => (),
                Err(Error::Deferred(c)) => slot_pending = slot_pending.max(Some(c.resets_at)),
                Err(error) => return Err(error),
            }
        }
        let result = combine(
            combine(gate_state.cooldown, self.pending()?, now),
            slot_pending.map(uncertain),
            now,
        );
        gate.commit()?;
        Ok(result)
    }

    pub async fn cooldown(
        &self,
        now: i64,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Option<Cooldown>, Error> {
        let coordinator = self.clone();
        wait(timeout, cancel, move || coordinator.probe_cooldown(now)).await
    }

    fn try_slot(&self, now: i64) -> Result<Slot, Error> {
        let gate = self.lock(&self.gate_path())?;
        let gate_state = state(&gate, self.capacity, false)?;
        if let Some(cooldown) = combine(gate_state.cooldown, self.pending()?, now) {
            return Err(Error::Deferred(cooldown));
        }
        if gate_state.capacity != self.capacity {
            let slots = (0..gate_state.capacity)
                .map(|i| self.slot(i, now))
                .collect::<Result<Vec<_>, _>>()
                .map_err(|err| match err {
                    Error::Busy => Error::ActiveCapacity,
                    Error::Deferred(c) => Error::Deferred(uncertain(c.resets_at)),
                    other => other,
                })?;
            gate.db()
                .execute(
                    "UPDATE subscription_state SET capacity=? WHERE id=1",
                    [self.capacity],
                )
                .map_err(storage::sql)?;
            for slot in slots {
                slot.lock.commit()?;
            }
        }
        let mut candidate = None;
        let mut pending_reset = None;
        for i in 0..self.capacity {
            match self.slot(i, now) {
                Ok(slot) if candidate.is_none() => candidate = Some(slot),
                Ok(slot) => slot.lock.commit()?,
                Err(Error::Busy) => (),
                Err(Error::Deferred(c)) => pending_reset = pending_reset.max(Some(c.resets_at)),
                Err(error) => return Err(error),
            }
        }
        if let Some(reset) = pending_reset {
            return Err(Error::Deferred(uncertain(reset)));
        }
        gate.commit()?;
        let candidate = candidate.ok_or(Error::Busy)?;
        if let Some(cooldown) = self.probe_cooldown(now)? {
            return Err(Error::Deferred(cooldown));
        }
        Ok(candidate)
    }

    /// Cancellation or expiry drops a candidate before it is returned to the caller.
    pub async fn admit(
        &self,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<SubscriptionLease<'_>, Error> {
        self.admit_with_clock(timeout, cancel, unix_ms).await
    }

    pub async fn admit_with_clock(
        &self,
        timeout: Duration,
        cancel: &CancellationToken,
        now: impl Fn() -> i64 + Send + Sync + 'static,
    ) -> Result<SubscriptionLease<'_>, Error> {
        let coordinator = self.clone();
        let slot = wait(timeout, cancel, move || {
            let current = now();
            if !timestamp(current) {
                return Err(Error::Timestamp);
            }
            coordinator.try_slot(current)
        })
        .await?;
        Ok(SubscriptionLease {
            coordinator: self,
            slot,
        })
    }
}

struct Slot {
    number: u8,
    lock: Lock,
}

pub struct SubscriptionLease<'a> {
    coordinator: &'a SubscriptionCoordinator,
    slot: Slot,
}

impl SubscriptionLease<'_> {
    pub fn release(self) -> Result<(), Error> {
        self.slot.lock.commit()
    }

    /// Publish a crash-safe refusal first, then commit gate state before retiring markers.
    /// Do not release the lease until this operation has returned.
    pub async fn observe_exhaustion(
        &mut self,
        classification: Classification,
        reset: Option<i64>,
        now: i64,
        timeout: Duration,
        cancel: &CancellationToken,
    ) -> Result<Cooldown, Error> {
        let reset = normalize_reset(reset, now)?;
        let c = self.coordinator;
        let path = c.barrier_path(self.slot.number);
        let marker_path = c.marker_path(self.slot.number);
        let previous = state(&self.slot.lock, c.capacity, false)?.cooldown;
        let slot_reset = previous.map_or(reset, |value| value.resets_at.max(reset));
        let barrier_reset =
            barrier::read(&path, c.uid)?.map_or(slot_reset, |value| value.max(slot_reset));
        barrier::write(&path, c.uid, Some(barrier_reset))?;
        let slot_written = set_cooldown(&self.slot.lock, Some(uncertain(slot_reset))).is_ok();
        let deadline = Instant::now().checked_add(timeout).ok_or(Error::Busy)?;
        let remaining = || deadline.saturating_duration_since(Instant::now());
        let coordinator = c.clone();
        let marker_file = marker_path.clone();
        let mark = wait(remaining(), cancel, move || {
            let marker = coordinator.lock(&marker_file)?;
            let previous = state(&marker, coordinator.capacity, false)?.cooldown;
            set_cooldown(
                &marker,
                Some(uncertain(
                    previous.map_or(reset, |p| p.resets_at.max(reset)),
                )),
            )?;
            marker.commit()
        })
        .await
        .is_ok();
        let exhaustion_path = c.exhaustion_path();
        let observation = Cooldown {
            classification,
            resets_at: reset,
        };
        let publish = |path: PathBuf| {
            let coordinator = c.clone();
            move || {
                let lock = coordinator.lock(&path)?;
                let previous = state(&lock, coordinator.capacity, false)?.cooldown;
                let next = merge_observation(previous, observation, now);
                set_cooldown(&lock, Some(next))?;
                lock.commit()?;
                Ok(next)
            }
        };
        wait(remaining(), cancel, publish(exhaustion_path.clone())).await?;
        let published = wait(remaining(), cancel, publish(c.gate_path())).await?;
        let coordinator = c.clone();
        wait(remaining(), cancel, move || {
            let lock = coordinator.lock(&exhaustion_path)?;
            if state(&lock, coordinator.capacity, false)?
                .cooldown
                .is_some_and(|pending| {
                    pending.resets_at <= published.resets_at
                        && (pending.classification == Classification::Known
                            || published.classification == Classification::Uncertain)
                })
            {
                set_cooldown(&lock, None)?;
            }
            lock.commit()
        })
        .await?;
        if barrier_reset <= published.resets_at {
            barrier::write(&path, c.uid, None)?;
        }
        if slot_written && slot_reset <= published.resets_at {
            set_cooldown(&self.slot.lock, None)?;
        }
        if mark {
            let coordinator = c.clone();
            wait(remaining(), cancel, move || {
                let marker = coordinator.lock(&marker_path)?;
                if state(&marker, coordinator.capacity, false)?
                    .cooldown
                    .is_some_and(|p| p.resets_at <= published.resets_at)
                {
                    set_cooldown(&marker, None)?;
                }
                marker.commit()
            })
            .await?;
        }
        Ok(published)
    }
}

pub fn normalize_reset(reset: Option<i64>, now: i64) -> Result<i64, Error> {
    if !timestamp(now) {
        return Err(Error::Timestamp);
    }
    let reset = reset
        .filter(|r| timestamp(*r) && *r > now)
        .unwrap_or(now + DEFAULT_RESET_MS);
    timestamp(reset).then_some(reset).ok_or(Error::Timestamp)
}

fn uncertain(resets_at: i64) -> Cooldown {
    Cooldown {
        classification: Classification::Uncertain,
        resets_at,
    }
}

fn combine(persisted: Option<Cooldown>, pending: Option<Cooldown>, now: i64) -> Option<Cooldown> {
    if let Some(pending) = pending.filter(|p| p.resets_at > now)
        && (pending.classification == Classification::Uncertain
            || persisted.is_none_or(|p| p.resets_at < pending.resets_at))
    {
        return Some(uncertain(
            persisted.map_or(pending.resets_at, |p| p.resets_at.max(pending.resets_at)),
        ));
    }
    persisted.filter(|p| p.resets_at > now)
}

fn merge_observation(previous: Option<Cooldown>, mut update: Cooldown, now: i64) -> Cooldown {
    if let Some(previous) = previous {
        if previous.classification == Classification::Uncertain && previous.resets_at > now {
            update.classification = Classification::Uncertain;
        }
        update.resets_at = update.resets_at.max(previous.resets_at);
    }
    update
}

async fn wait<T: Send + 'static>(
    timeout: Duration,
    cancel: &CancellationToken,
    attempt: impl Fn() -> Result<T, Error> + Send + Sync + 'static,
) -> Result<T, Error> {
    let deadline = Instant::now().checked_add(timeout).ok_or(Error::Busy)?;
    let attempt = Arc::new(attempt);
    loop {
        if cancel.is_cancelled() {
            return Err(Error::Aborted);
        }
        if !timeout.is_zero() && Instant::now() >= deadline {
            return Err(Error::Busy);
        }
        let work = Arc::clone(&attempt);
        // Drain the attempt before checking interruption so a candidate lock is
        // dropped here, not returned after cancellation or expiry.
        let result = tokio::task::spawn_blocking(move || work())
            .await
            .map_err(|_| Error::Storage)?;
        match result {
            Err(Error::Busy) if Instant::now() < deadline => (),
            result => {
                if cancel.is_cancelled() {
                    return Err(Error::Aborted);
                }
                if !timeout.is_zero() && Instant::now() >= deadline {
                    return Err(Error::Busy);
                }
                return result;
            }
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(Error::Aborted),
            () = sleep_until(deadline.min(Instant::now() + POLL)) => (),
        }
    }
}
