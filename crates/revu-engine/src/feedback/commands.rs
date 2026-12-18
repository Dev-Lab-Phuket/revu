//! Shared PR comment grammar and byte identity.

use revu_core::control::js_whitespace;
use sha2::{Digest, Sha256};

pub const COMMAND_BODY_LIMIT: usize = 8_192;
pub const COMMAND_QUESTION_MAX: usize = 2_000;
pub const COMMAND_QUESTION_BYTE_LIMIT: usize = 8_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RevuCommand {
    Review,
    Ultrareview,
    Ignore,
    Fix,
    Question,
}

impl RevuCommand {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Review => "review",
            Self::Ultrareview => "ultrareview",
            Self::Ignore => "ignore",
            Self::Fix => "fix",
            Self::Question => "question",
        }
    }

    pub const fn competes_for_review(self) -> bool {
        matches!(self, Self::Review | Self::Ultrareview)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QuestionError {
    Empty,
    TooLong,
}

impl QuestionError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Empty => "empty",
            Self::TooLong => "too-long",
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub struct ParsedCommand<'a> {
    pub command: RevuCommand,
    pub digest: String,
    pub question: Option<Result<&'a str, QuestionError>>,
}

fn first_line(body: &str) -> Option<&str> {
    body.split_inclusive('\n')
        .map(|line| match line.strip_suffix('\n') {
            Some(line) => line.strip_suffix('\r').unwrap_or(line),
            None => line,
        })
        .find(|line| !line.trim_matches(js_whitespace).is_empty())
}

fn addressed(line: &str) -> Option<&str> {
    line.get(..5)
        .filter(|prefix| prefix.eq_ignore_ascii_case("@revu"))?;
    line.get(5..)
}

fn control(word: &str) -> Option<RevuCommand> {
    [
        RevuCommand::Review,
        RevuCommand::Ultrareview,
        RevuCommand::Ignore,
        RevuCommand::Fix,
    ]
    .into_iter()
    .find(|cmd| word.eq_ignore_ascii_case(cmd.as_str()))
}

pub fn is_command_reply(body: &str) -> bool {
    let Some(rest) =
        first_line(body).and_then(|line| addressed(line.trim_start_matches(js_whitespace)))
    else {
        return false;
    };
    if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
        return false;
    }
    let trimmed = rest.trim_start_matches(js_whitespace);
    trimmed.len() == rest.len()
        || !trimmed.split_once(':').is_some_and(|(directive, _)| {
            let directive = directive.trim_end_matches(js_whitespace);
            ["ignore", "learn", "scope"]
                .iter()
                .any(|name| directive.eq_ignore_ascii_case(name))
        })
}

pub fn parse_command(body: &str) -> Option<ParsedCommand<'_>> {
    let line = first_line(body)?;
    let tail = addressed(line)?;
    if !tail.starts_with([' ', '\t']) {
        return None;
    }
    if let Some(command) = control(tail.trim_matches([' ', '\t'])) {
        return (body.len() <= COMMAND_BODY_LIMIT).then(|| ParsedCommand {
            command,
            digest: command_digest(body),
            question: None,
        });
    }
    if tail.trim_matches(js_whitespace).is_empty() || tail.contains(['\r', '\u{2028}', '\u{2029}'])
    {
        return None;
    }
    let remainder = body[body.find(line)? + 5..].trim_matches(js_whitespace);
    let mut words = remainder
        .split(js_whitespace)
        .filter(|word| !word.is_empty());
    let word = words.next()?;
    if control(word).is_some() {
        return None;
    }
    let question = if word.eq_ignore_ascii_case("ask") {
        remainder[3..].trim_matches(js_whitespace)
    } else {
        words.next()?;
        remainder
    };
    let question =
        if body.len() > COMMAND_BODY_LIMIT || question.chars().count() > COMMAND_QUESTION_MAX {
            Err(QuestionError::TooLong)
        } else if question.is_empty() {
            Err(QuestionError::Empty)
        } else {
            Ok(question)
        };
    Some(ParsedCommand {
        command: RevuCommand::Question,
        digest: command_digest(body),
        question: Some(question),
    })
}

pub fn command_digest(body: &str) -> String {
    revu_core::digest::lower_hex(&Sha256::digest(body.as_bytes()))
}

pub const fn question_refusal(error: Option<QuestionError>) -> &'static str {
    match error {
        Some(QuestionError::Empty) => "Usage: @revu ask <question>.",
        Some(QuestionError::TooLong) => {
            "Question must be at most 2,000 Unicode code points (8,192 comment bytes)."
        }
        None => "Question text unavailable; use @revu ask <question> in a new comment.",
    }
}
