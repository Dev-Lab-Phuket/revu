//! CLI parsing and deterministic validation. Deferred operations never open config or state.

mod maintenance;
mod presentation;
mod review;
mod setup;

use std::{ffi::OsString, io::IsTerminal, process::ExitCode};

use clap::{ArgAction, ArgMatches, CommandFactory, Parser, Subcommand};
use maintenance::*;
use review::*;
use setup::*;

#[derive(Parser)]
#[command(
    name = "revu",
    version,
    disable_version_flag = true,
    disable_help_subcommand = true
)]
#[command(
    about = "Local PR reviewer. Honours .revu.yaml, with CodeRabbit read-only fallback, learns from feedback."
)]
struct Cli {
    #[arg(short = 'V', long, global = true, action = ArgAction::Version, help = "output the version number")]
    version: Option<bool>,
    #[arg(
        long,
        value_name = "path",
        global = true,
        allow_hyphen_values = true,
        help = "config.toml path"
    )]
    config: Option<OsString>,
    #[command(subcommand)]
    command: Option<Command>,
}

// Declaration order is the public help order.
#[derive(Subcommand)]
#[command(disable_help_subcommand = true)]
enum Command {
    Skills(Skills),
    Auth(Auth),
    Init(Init),
    Tui(Tui),
    Ask(Ask),
    Pr(Pr),
    Scan(Scan),
    Branch(Branch),
    Staged(Staged),
    Commit(Commit),
    Changes(Changes),
    Poll(Poll),
    Webhook(Webhook),
    Runs(Runs),
    Decisions(Decisions),
    Bench(Bench),
    Feedback(Feedback),
    Learnings(Learnings),
    Rules(Rules),
    Cache(Cache),
    Prune(Prune),
    Doctor(Doctor),
    #[command(hide = true)]
    Help(presentation::Help),
}

#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Outcome {
    pub(super) stdout: String,
    pub(super) stderr: String,
    pub(super) code: u8,
}

impl Outcome {
    fn stdout(text: impl Into<String>, code: u8) -> Self {
        Self {
            stdout: text.into(),
            code,
            ..Self::default()
        }
    }

    fn stderr(text: impl Into<String>, code: u8) -> Self {
        Self {
            stderr: text.into(),
            code,
            ..Self::default()
        }
    }

    fn error(text: impl std::fmt::Display) -> Self {
        Self::stderr(format!("{text}\n"), 1)
    }
}

pub(super) fn run() -> ExitCode {
    let outcome = evaluate(std::env::args_os(), std::io::stdout().is_terminal());
    print!("{}", outcome.stdout);
    eprint!("{}", outcome.stderr);
    ExitCode::from(outcome.code)
}

pub(super) fn evaluate(args: impl IntoIterator<Item = OsString>, tty: bool) -> Outcome {
    let args: Vec<_> = args.into_iter().collect();
    let mut command = Cli::command();
    presentation::configure(&mut command);
    let matches = match command.try_get_matches_from_mut(&args) {
        Ok(matches) => matches,
        Err(error) => {
            let error = presentation::preferred_error(&command, &args, error);
            return presentation::diagnostic(&command, &args, &error);
        }
    };
    let (path, leaf) = presentation::matched_path(&command, &matches);
    if let Some(outcome) = presentation::check(&path, leaf) {
        return outcome;
    }
    let names: Vec<_> = path.iter().skip(1).map(|cmd| cmd.get_name()).collect();
    let mut warnings = String::new();
    let mut outcome = review::validate(&names, leaf, tty, &mut warnings)
        .or_else(|| setup::validate(&names, leaf))
        .or_else(|| maintenance::validate(&names, leaf))
        .unwrap_or_else(|| {
            Outcome::error(format!(
                "revu {}: not yet implemented in the Rust port",
                names.join(" ")
            ))
        });
    if !warnings.is_empty() {
        outcome.stderr.insert_str(0, &warnings);
    }
    outcome
}

fn value<'a>(matches: &'a ArgMatches, id: &str) -> Option<&'a str> {
    matches
        .try_get_one::<String>(id)
        .ok()
        .flatten()
        .map(String::as_str)
}

fn flag(matches: &ArgMatches, id: &str) -> bool {
    matches
        .try_get_one::<bool>(id)
        .ok()
        .flatten()
        .copied()
        .unwrap_or(false)
}

fn positive_decimal(text: &str) -> bool {
    matches!(text.as_bytes().first(), Some(b'1'..=b'9')) && text.bytes().all(|b| b.is_ascii_digit())
}

fn js_trim(text: &str) -> &str {
    text.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

// Number() accepts decimal/exponent and unsigned hexadecimal, binary and octal forms.
fn js_number(text: &str) -> f64 {
    let text = js_trim(text);
    if text.is_empty() {
        return 0.0;
    }
    if let Some((radix, digits)) = [(16, "0x", "0X"), (2, "0b", "0B"), (8, "0o", "0O")]
        .into_iter()
        .find_map(|(radix, low, high)| {
            text.strip_prefix(low)
                .or_else(|| text.strip_prefix(high))
                .map(|digits| (radix, digits))
        })
    {
        if digits.is_empty() {
            return f64::NAN;
        }
        return digits
            .chars()
            .try_fold(0.0, |n, c| {
                c.to_digit(radix)
                    .map(|d| n * f64::from(radix) + f64::from(d))
            })
            .unwrap_or(f64::NAN);
    }
    if text
        .bytes()
        .any(|b| !matches!(b, b'0'..=b'9' | b'+' | b'-' | b'.' | b'e' | b'E'))
    {
        return match text {
            "Infinity" | "+Infinity" => f64::INFINITY,
            "-Infinity" => f64::NEG_INFINITY,
            _ => f64::NAN,
        };
    }
    text.parse().unwrap_or(f64::NAN)
}

fn utc_now() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let seconds = now.as_secs();
    // Convert Unix days through the 400-year Gregorian cycle, with March as
    // the first month so February's leap day is the last day of a year.
    let day = seconds / 86_400 + 719_468;
    let cycle = day / 146_097;
    let within = day % 146_097;
    let year_in_cycle = (within - within / 1_460 + within / 36_524 - within / 146_096) / 365;
    let day_in_year = within - (365 * year_in_cycle + year_in_cycle / 4 - year_in_cycle / 100);
    let month_in_year = (5 * day_in_year + 2) / 153;
    let date = day_in_year - (153 * month_in_year + 2) / 5 + 1;
    let month = (month_in_year + 2) % 12 + 1;
    let year = year_in_cycle + cycle * 400 + u64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{date:02}T{:02}:{:02}:{:02}.{:03}Z",
        seconds / 3_600 % 24,
        seconds / 60 % 60,
        seconds % 60,
        now.subsec_millis()
    )
}
