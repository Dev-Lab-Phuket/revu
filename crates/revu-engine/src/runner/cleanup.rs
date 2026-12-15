//! Release host-owned resources without replacing the execution outcome.

/// A synchronous release hook for an already acquired run resource.
/// Explicit `finish` reports cleanup errors; dropping an interrupted future still releases it.
#[must_use]
pub struct RunResource<F: FnOnce() -> Result<(), CleanupError>> {
    release: Option<F>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("execution resource cleanup failed")]
pub struct CleanupError;

impl<F: FnOnce() -> Result<(), CleanupError>> RunResource<F> {
    pub fn new(release: F) -> Self {
        Self {
            release: Some(release),
        }
    }

    fn release(&mut self) -> Result<(), CleanupError> {
        self.release.take().map_or(Ok(()), |release| release())
    }

    pub fn finish<T, E>(mut self, result: Result<T, E>) -> (Result<T, E>, Option<CleanupError>) {
        (result, self.release().err())
    }
}

impl<F: FnOnce() -> Result<(), CleanupError>> Drop for RunResource<F> {
    fn drop(&mut self) {
        let _ = self.release();
    }
}
