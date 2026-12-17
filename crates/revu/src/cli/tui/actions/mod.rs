//! Terminal action adapters: checked stored selections and guarded engine services.
pub(crate) mod admin;
pub(crate) mod paid;
pub(crate) mod system;

use revu_core::types::Finding;
use revu_engine::{output::protocol::EventKind, state::StateDb};
use revu_tui::actions::FindingRef;
use serde_json::Value;

use super::{
    Error,
    viewer::{Position, visit_history},
};

pub(super) fn selection(state: &StateDb, target: &FindingRef) -> Result<(Finding, Value), Error> {
    let mut found = None;
    visit_history(state, &target.run_id, Position::default(), |row| {
        if row.event.kind() == EventKind::FindingAdded {
            let event = serde_json::to_value(row.event)?;
            if event["finding"]["id"] == target.finding_id
                || event["finding"]["fingerprint"] == target.finding_id
            {
                if found.is_some() {
                    return Err("finding not found for run".into());
                }
                found = Some((serde_json::from_value(event["finding"].clone())?, event));
            }
        }
        Ok(())
    })?;
    found.ok_or_else(|| "finding not found for run".into())
}
