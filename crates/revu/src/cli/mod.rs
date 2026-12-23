//! CLI parsing and deterministic validation. Deferred operations never open config or state.

mod ask;
mod auth;
mod bench;
mod cache_clear;
mod config_file;
mod database_maintenance;
mod decisions;
mod doctor;
mod doctor_codex;
mod feedback;
mod init;
mod launchd;
mod learning_proposal;
mod learnings;
mod local;
mod maintenance;
mod missed_finding;
mod poll;
mod pr;
mod presentation;
mod prune;
mod qmd;
mod review;
mod rules;
mod rules_migrate;
mod runs;
mod runs_inspect;
mod runs_result;
mod scan;
mod setup;
mod skills;
mod tui;
mod webhook;
mod webhook_options;
mod webhook_retry;

use std::{ffi::OsString, io::IsTerminal, process::ExitCode};

use clap::{ArgAction, ArgMatches, CommandFactory, Parser, Subcommand};
use maintenance::*;
use review::*;
use revu_core::control::js_whitespace;
use revu_engine::cli::poll::now as utc_now;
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
    Qmd(qmd::Qmd),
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
    let outcome = evaluate(
        std::env::args_os(),
        std::io::stdout().is_terminal(),
        std::io::stderr().is_terminal(),
    );
    print!("{}", outcome.stdout);
    eprint!("{}", outcome.stderr);
    ExitCode::from(outcome.code)
}

pub(super) fn evaluate(
    args: impl IntoIterator<Item = OsString>,
    tty: bool,
    doctor_progress: bool,
) -> Outcome {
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
        .or_else(|| init::dispatch(&names, leaf))
        .or_else(|| qmd::dispatch(&names, leaf))
        .or_else(|| skills::dispatch(&names, leaf))
        .or_else(|| maintenance::dispatch(&names, leaf, &matches))
        .or_else(|| auth::evaluate(&names, leaf, tty))
        .or_else(|| decisions::dispatch(&names, leaf))
        .or_else(|| bench::dispatch(&names, leaf))
        .or_else(|| tui::dispatch(&names, leaf, tty))
        .or_else(|| dispatch_local(&names, leaf))
        .or_else(|| (names == ["pr"]).then(|| pr::run(leaf)))
        .or_else(|| (names == ["ask"]).then(|| ask::run(leaf)))
        .or_else(|| {
            (names == ["doctor"]).then(|| {
                if doctor_progress {
                    doctor::run_interactive(leaf)
                } else {
                    doctor::run(leaf)
                }
            })
        })
        .or_else(|| (names == ["feedback"]).then(|| feedback::run(leaf)))
        .or_else(|| (names == ["poll"]).then(|| poll::run(leaf)))
        .or_else(|| webhook::dispatch(&names, leaf))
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

fn dispatch_local(names: &[&str], args: &ArgMatches) -> Option<Outcome> {
    use revu_engine::cli::local_review::Mode;
    Some(match names {
        ["branch"] => local::dispatch(args, Mode::Branch(value(args, "reference"))),
        ["staged"] => local::dispatch(
            args,
            if flag(args, "all") {
                Mode::Changes
            } else {
                Mode::Staged
            },
        ),
        ["commit"] => local::dispatch(
            args,
            Mode::Commit(value(args, "reference").expect("validated commit ref")),
        ),
        ["changes"] => local::dispatch(args, Mode::Changes),
        ["scan"] => scan::dispatch(args),
        _ => return None,
    })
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

// Number() accepts decimal/exponent and unsigned hexadecimal, binary and octal forms.
fn js_number(text: &str) -> f64 {
    let text = text.trim_matches(js_whitespace);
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
