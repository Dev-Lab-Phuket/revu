//! Shared PR comment execution boundary.

use super::commands::{ParsedCommand, RevuCommand, question_refusal};

#[derive(Debug, Eq, PartialEq)]
pub enum AdmittedCommand<'a> {
    Review,
    Ultrareview,
    Ignore,
    Fix,
    Question(&'a str),
}

/// For an already authorized, owned receipt. Admission precedes parser refusals
/// so closing the budget never exposes question content or calls Ask.
pub fn command_intent<'a>(
    parsed: &ParsedCommand<'a>,
    budget_open: bool,
    fixer_enabled: bool,
) -> Result<AdmittedCommand<'a>, &'static str> {
    if !budget_open
        && (parsed.command.competes_for_review()
            || parsed.command == RevuCommand::Question
            || (parsed.command == RevuCommand::Fix && fixer_enabled))
    {
        return Err("Review budget is unavailable.");
    }
    Ok(match parsed.command {
        RevuCommand::Review => AdmittedCommand::Review,
        RevuCommand::Ultrareview => AdmittedCommand::Ultrareview,
        RevuCommand::Ignore => AdmittedCommand::Ignore,
        RevuCommand::Fix => AdmittedCommand::Fix,
        RevuCommand::Question => match parsed.question {
            Some(Ok(question)) => AdmittedCommand::Question(question),
            Some(Err(error)) => return Err(question_refusal(Some(error))),
            None => return Err(question_refusal(None)),
        },
    })
}
