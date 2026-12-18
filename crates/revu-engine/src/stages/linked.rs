use crate::context::linked::{LinkedEvidence, LinkedOptions, LinkedStatus, linked_consumers};
use revu_core::types::ReviewInput;
use std::io;

pub fn run_linked_stage(
    input: &ReviewInput,
    linked: &[String],
    options: LinkedOptions<'_>,
) -> io::Result<LinkedEvidence> {
    match linked_consumers(input, linked, options) {
        Ok(evidence) => Ok(evidence),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Err(error),
        Err(_) => {
            let mut evidence = LinkedEvidence::empty(LinkedStatus::Unavailable);
            evidence
                .diagnostics
                .push("linked context unavailable".into());
            Ok(evidence)
        }
    }
}
