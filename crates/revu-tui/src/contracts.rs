//! Renderer-facing contracts shared by terminal views and binary adapters.

pub use revu_core::output::wire::StoredOutputEvent;

/// A reducer accepts the same event type for live output and persisted replay.
pub trait EventReducer<E> {
    fn event(&mut self, event: E);
}

impl<E, F: FnMut(E)> EventReducer<E> for F {
    fn event(&mut self, event: E) {
        self(event);
    }
}
