//! Eligibility after comparison selection.

use crate::input::selection::TrivialReason;

pub(crate) fn trivial_skip(reason: Option<TrivialReason>, force: bool) -> Option<&'static str> {
    reason.filter(|_| !force).map(|reason| match reason {
        TrivialReason::WhitespaceOnly => "whitespace-only",
        TrivialReason::DependencyVersionOnly => "dependency-version-only",
    })
}
