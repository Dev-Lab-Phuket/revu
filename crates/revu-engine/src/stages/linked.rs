use crate::context::linked::{
    LinkedCollection, LinkedEvidence, LinkedOptions, LinkedStatus, collect_with_outcomes,
};
use revu_core::types::ReviewInput;
use std::io;

pub fn run_linked_stage(
    input: &ReviewInput,
    linked: &[String],
    options: LinkedOptions<'_>,
) -> io::Result<LinkedEvidence> {
    run_linked_stage_with_outcomes(input, linked, options).map(|result| result.evidence)
}

pub(crate) fn run_linked_stage_with_outcomes(
    input: &ReviewInput,
    linked: &[String],
    options: LinkedOptions<'_>,
) -> io::Result<LinkedCollection> {
    match collect_with_outcomes(input, linked, options) {
        Ok(result) => Ok(result),
        Err(error) if error.kind() == io::ErrorKind::Interrupted => Err(error),
        Err(_) => {
            let mut evidence = LinkedEvidence::empty(LinkedStatus::Unavailable);
            evidence
                .diagnostics
                .push("linked context unavailable".into());
            Ok(LinkedCollection::without_outcomes(evidence))
        }
    }
}
