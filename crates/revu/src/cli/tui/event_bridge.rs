//! Binary adapter for persisted and live review events.

use std::io::{self, Write};

use revu_engine::output::protocol::OutputEvent;
use revu_tui::contracts::EventReducer;

#[cfg(test)]
use super::viewer::{Position, visit_history};
#[cfg(test)]
use revu_engine::state::StateDb;

#[cfg(test)]
fn replay(
    db: &StateDb,
    run_id: &str,
    reducer: &mut impl EventReducer<OutputEvent>,
) -> Result<u64, super::Error> {
    let position = visit_history(db, run_id, Position::default(), |row| {
        reducer.event(row.event);
        Ok(())
    })?;
    Ok(position.sequence)
}

/// Use the existing stream-json sink as a live event source, without sending it to the screen.
pub(super) struct LiveEvents<'a, R> {
    run_id: &'a str,
    reducer: &'a mut R,
    line: Vec<u8>,
}

impl<'a, R> LiveEvents<'a, R> {
    pub(super) fn new(run_id: &'a str, reducer: &'a mut R) -> Self {
        Self {
            run_id,
            reducer,
            line: Vec::new(),
        }
    }
}

impl<R: EventReducer<OutputEvent>> Write for LiveEvents<'_, R> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        for part in bytes.split_inclusive(|byte| *byte == b'\n') {
            let complete = part.last() == Some(&b'\n');
            let payload = if complete {
                &part[..part.len() - 1]
            } else {
                part
            };
            // Stream-json writes complete lines; only fragmented writes need a buffer.
            // The engine's persistence size limit does not apply to live review events.
            if !complete {
                self.line.extend_from_slice(payload);
                continue;
            }
            let line = if self.line.is_empty() {
                payload
            } else {
                self.line.extend_from_slice(payload);
                &self.line
            };
            let line = std::str::from_utf8(line).map_err(io::Error::other)?;
            let event = OutputEvent::from_json(line).map_err(io::Error::other)?;
            if event.run_id() != self.run_id {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "live event run id mismatch",
                ));
            }
            self.reducer.event(event);
            self.line.clear();
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use revu_core::{output::wire::OutputFormat, test_support::TestContext};
    use revu_engine::cli::local_runtime::{CallbackInput, run_review_callback};
    use serde_json::json;
    use tokio_util::sync::CancellationToken;

    #[tokio::test]
    async fn tui_replay_callback_resources_and_reducer_boundary() {
        let context = TestContext::new().unwrap();
        let mut db = StateDb::open(&context.state).unwrap();
        let id = "viewer-run";
        let cancel = CancellationToken::new();
        let expected_db = std::ptr::from_ref(&db);
        let mut live = Vec::new();
        let warn = |message: &str| panic!("unexpected diagnostic: {message}");
        run_review_callback(CallbackInput { run_id: id, state: Some(&mut db), cancel: &cancel }, "owner/repo", "branch", warn, async |run| {
            assert_eq!(run.id, id);
            assert!(std::ptr::eq(&*run.state().unwrap(), expected_db));
            assert!(std::ptr::eq(run.cancel, &cancel));
            let mut reducer = |event| live.push(event);
            let mut sink = run.event_sink(OutputFormat::StreamJson, || "2026-09-06T00:00:00.000Z".into(), LiveEvents::new(id, &mut reducer), warn);
            sink.emit(&json!({"type":"run.started", "mode":"branch", "repo":"owner/repo", "profile":"standard", "reason":"selected", "plan":{"chunks":1,"reviewers":["correctness"],"samples":{"correctness":1,"guidelines":0,"security":0},"review_runs":1}}))?;
            sink.emit(&json!({"type":"stage.started", "stage":"review"}))?;
            Ok(())
        }).await.unwrap();
        let mut stored = Vec::new();
        assert_eq!(replay(&db, id, &mut |event| stored.push(event)).unwrap(), 2);
        assert_eq!(live, stored);
    }

    #[test]
    fn tui_replay_live_event_larger_than_persistence_limit_reaches_reducer() {
        use revu_engine::output::protocol::MAX_OUTPUT_EVENT_BYTES;

        let id = "large-live";
        let start = OutputEvent::new("2026-09-06T00:00:00.000Z", id, &json!({
            "type":"run.started", "mode":"branch", "repo":"owner/repo", "profile":"standard",
            "reason":"fixture", "plan":{"chunks":1,"reviewers":["correctness"],"samples":{"correctness":1,"guidelines":0,"security":0},"review_runs":1},
            "fixture_padding":"x".repeat(MAX_OUTPUT_EVENT_BYTES),
        })).unwrap();
        let stage = OutputEvent::new(
            "2026-09-06T00:00:00.000Z",
            id,
            &json!({"type":"stage.started", "stage":"review"}),
        )
        .unwrap();
        assert!(start.to_json().len() > MAX_OUTPUT_EVENT_BYTES);
        for fragmented in [false, true] {
            let mut events = Vec::new();
            let mut reducer = |event| events.push(event);
            let mut stream = LiveEvents::new(id, &mut reducer);
            let line = format!("{}\n{}\n", start.to_json(), stage.to_json());
            if fragmented {
                for part in line.as_bytes().chunks(1024) {
                    stream.write_all(part).unwrap();
                }
            } else {
                stream.write_all(line.as_bytes()).unwrap();
            }
            assert_eq!(events, [start.clone(), stage.clone()]);
        }
    }

    #[test]
    fn tui_replay_typescript_gap_is_rejected_at_binary_boundary() {
        let context = TestContext::new().unwrap();
        std::fs::write(
            &context.state,
            include_bytes!("../../../tests/golden/tui/history.db"),
        )
        .unwrap();
        let state = StateDb::open(&context.state).unwrap();
        let id = "fixture-tui-history";
        assert_eq!(
            state
                .connection()
                .execute(
                    "DELETE FROM run_events WHERE run_id = ?1 AND sequence = 2",
                    [id]
                )
                .unwrap(),
            1
        );
        let mut events = Vec::new();
        let error = replay(&state, id, &mut |event| events.push(event)).unwrap_err();
        assert!(error.to_string().contains("non-contiguous event history"));
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn tui_replay_typescript_pages_reach_binary_boundary_in_order() {
        let context = TestContext::new().unwrap();
        std::fs::write(
            &context.state,
            include_bytes!("../../../tests/golden/tui/history.db"),
        )
        .unwrap();
        let state = StateDb::open(&context.state).unwrap();
        let mut recorded = Vec::new();
        let cursor = replay(&state, "fixture-tui-history", &mut |event: OutputEvent| {
            recorded.push(event.to_json())
        })
        .unwrap();
        let expected: Vec<_> = include_str!("../../../tests/golden/tui/events.ndjson")
            .lines()
            .collect();
        assert!(expected.len() > 1_000);
        assert_eq!(recorded, expected);
        assert_eq!(cursor as usize, expected.len());
    }
}
