use super::{LINKED_MAX_REPOS, LinkedCollection, LinkedStatus};
use std::{fmt::Write, path::Path};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LinkedRepoOutcome {
    Searched {
        retained: usize,
    },
    Partial {
        retained: usize,
        reason: LinkedPartialReason,
    },
    Skipped(LinkedSkipReason),
    Unavailable(LinkedUnavailableReason),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LinkedSkipReason {
    TrivialReview,
    EmptyDiff,
    NoTargets,
    NoLinkedRepositories,
    DuplicateCheckout,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LinkedUnavailableReason {
    Checkout,
    SearchTimedOut,
    Search,
    Collection,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum LinkedPartialReason {
    SearchTimedOut,
    Search,
    Limit,
    Dirty,
}

impl LinkedPartialReason {
    fn text(self) -> &'static str {
        match self {
            Self::SearchTimedOut => "one search timed out",
            Self::Search => "one search failed",
            Self::Limit => "some results or targets were omitted",
            Self::Dirty => "checkout has uncommitted changes",
        }
    }
}

impl LinkedSkipReason {
    fn text(self) -> &'static str {
        match self {
            Self::TrivialReview => "trivial review",
            Self::EmptyDiff => "empty diff",
            Self::NoTargets => "no search targets",
            Self::NoLinkedRepositories => "no linked repositories configured",
            Self::DuplicateCheckout => "duplicate checkout",
        }
    }
}

impl LinkedUnavailableReason {
    fn text(self) -> &'static str {
        match self {
            Self::Checkout => "checkout unavailable",
            Self::SearchTimedOut => "search timed out",
            Self::Search => "search failed",
            Self::Collection => "collection unavailable",
        }
    }
}

/// Human-only output in configured path order, with safe basenames only.
/// Pass the same ordered paths used for collection, including on a review cache
/// hit. Use `skip` only for pre-collection skips.
pub(crate) fn render_linked_status(
    configured_paths: &[String],
    collection: Option<&LinkedCollection>,
    skip: Option<LinkedSkipReason>,
) -> String {
    let mut text = String::new();
    if configured_paths.is_empty() {
        let reason = skip.unwrap_or(LinkedSkipReason::NoLinkedRepositories);
        return format!("Linked repositories: skipped ({})", reason.text());
    }
    let fallback = if let Some(reason) = skip {
        LinkedRepoOutcome::Skipped(reason)
    } else if collection.is_some_and(|result| result.evidence.status == LinkedStatus::Skipped) {
        LinkedRepoOutcome::Skipped(LinkedSkipReason::NoTargets)
    } else {
        LinkedRepoOutcome::Unavailable(LinkedUnavailableReason::Collection)
    };
    for (index, path) in configured_paths.iter().take(LINKED_MAX_REPOS).enumerate() {
        let outcome = collection
            .filter(|_| skip.is_none())
            .and_then(|result| result.outcomes.get(index))
            .copied()
            .unwrap_or(fallback);
        let _ = write!(text, "Linked repository #{}", index + 1);
        if let Some(name) = safe_basename(path) {
            let _ = write!(text, " ({name})");
        }
        text.push_str(": ");
        match outcome {
            LinkedRepoOutcome::Searched { retained } => {
                let _ = writeln!(text, "searched ({retained} retained)");
            }
            LinkedRepoOutcome::Partial { retained, reason } => {
                let _ = writeln!(text, "partial ({retained} retained; {})", reason.text());
            }
            LinkedRepoOutcome::Skipped(reason) => {
                let _ = writeln!(text, "skipped ({})", reason.text());
            }
            LinkedRepoOutcome::Unavailable(reason) => {
                let _ = writeln!(text, "unavailable ({})", reason.text());
            }
        }
    }
    let omitted = configured_paths.len().saturating_sub(LINKED_MAX_REPOS);
    if omitted > 0 {
        let _ = writeln!(
            text,
            "Linked repositories: {omitted} omitted (repository cap)"
        );
    }
    text.truncate(text.trim_end().len());
    text
}

fn safe_basename(path: &str) -> Option<&str> {
    let name = Path::new(path).file_name()?.to_str()?;
    (name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)))
    .then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::context::linked::LinkedEvidence;

    #[test]
    fn linked_status_names_only_safe_basenames() {
        let paths = [
            "/private/app",
            "/private/graphql-gateway/",
            "/private/axis",
            "/private/line\nbreak",
            "/private/\x1b[31mred",
            "/private/with space",
            "/private/windows\\path",
            &format!("/private/{}", "x".repeat(65)),
            "/private/omitted",
        ]
        .map(str::to_owned);
        let text = render_linked_status(&paths, None, Some(LinkedSkipReason::EmptyDiff));
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            [
                "Linked repository #1 (app): skipped (empty diff)",
                "Linked repository #2 (graphql-gateway): skipped (empty diff)",
                "Linked repository #3 (axis): skipped (empty diff)",
                "Linked repository #4: skipped (empty diff)",
                "Linked repository #5: skipped (empty diff)",
                "Linked repository #6: skipped (empty diff)",
                "Linked repository #7: skipped (empty diff)",
                "Linked repository #8: skipped (empty diff)",
                "Linked repositories: 1 omitted (repository cap)",
            ]
        );
    }

    #[test]
    fn linked_status_distinguishes_search_failures_and_lower_bound_counts() {
        let paths = [
            "/private/app",
            "/private/graphql-gateway",
            "/private/axis",
            "/private/web",
        ]
        .map(str::to_owned);
        let collection = LinkedCollection {
            evidence: LinkedEvidence::empty(LinkedStatus::Partial),
            outcomes: vec![
                LinkedRepoOutcome::Unavailable(LinkedUnavailableReason::SearchTimedOut),
                LinkedRepoOutcome::Unavailable(LinkedUnavailableReason::Search),
                LinkedRepoOutcome::Partial {
                    retained: 0,
                    reason: LinkedPartialReason::SearchTimedOut,
                },
                LinkedRepoOutcome::Partial {
                    retained: 2,
                    reason: LinkedPartialReason::Limit,
                },
            ],
        };
        assert_eq!(
            render_linked_status(&paths, Some(&collection), None)
                .lines()
                .collect::<Vec<_>>(),
            [
                "Linked repository #1 (app): unavailable (search timed out)",
                "Linked repository #2 (graphql-gateway): unavailable (search failed)",
                "Linked repository #3 (axis): partial (0 retained; one search timed out)",
                "Linked repository #4 (web): partial (2 retained; some results or targets were omitted)",
            ]
        );
    }
}
