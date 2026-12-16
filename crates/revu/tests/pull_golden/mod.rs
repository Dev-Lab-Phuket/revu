//! Offline parity tests for pull request commands.

mod ask_offline;
mod pr_fixcheck;
mod pr_review;

// Each replay drives Git, a CLI child, and fixture servers. Do not let those
// subprocesses compete with another pull replay's deliberate timeout/signal.
static REPLAY: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn fixture_slot() -> std::sync::MutexGuard<'static, ()> {
    REPLAY
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}
