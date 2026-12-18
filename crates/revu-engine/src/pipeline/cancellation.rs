//! Run bounded synchronous context work without blocking the signal listener.

use std::io;

use tokio_util::sync::CancellationToken;

pub(super) fn check(cancel: &CancellationToken) -> io::Result<()> {
    if cancel.is_cancelled() {
        Err(io::Error::new(
            io::ErrorKind::Interrupted,
            "PR context cancelled",
        ))
    } else {
        Ok(())
    }
}

pub(super) async fn context_worker<T: Send + 'static>(
    cancel: &CancellationToken,
    work: impl FnOnce(&CancellationToken) -> io::Result<T> + Send + 'static,
) -> io::Result<T> {
    check(cancel)?;
    let child = cancel.child_token();
    let _cleanup = child.drop_guard_ref();
    let token = child.clone();
    // Await the worker on cancellation as well: it owns the subprocess and must
    // reap it before the caller removes the pinned worktree.
    let result = tokio::task::spawn_blocking(move || work(&token)).await;
    check(cancel)?;
    result.map_err(|_| io::Error::other("PR context worker failed"))?
}
