use clap::{ArgMatches, Args};

use super::{Outcome, flag, js_number, js_trim, positive_decimal, value};

#[derive(Args)]
pub(super) struct Output {
    #[arg(long, help = "alias for --output-format json")]
    json: bool,
    #[arg(
        long,
        value_name = "format",
        allow_hyphen_values = true,
        help = "text, json, or stream-json"
    )]
    output_format: Option<String>,
}

#[derive(Args)]
pub(super) struct Model {
    #[arg(
        long,
        value_name = "overrides",
        allow_hyphen_values = true,
        help = "stage=model overrides"
    )]
    model: Option<String>,
}

#[derive(Args)]
struct TuiOptions {
    #[arg(long, help = "show live TUI when stdout is a TTY")]
    tui: bool,
    #[arg(
        long,
        value_name = "name",
        allow_hyphen_values = true,
        help = "TUI theme"
    )]
    theme: Option<String>,
    #[arg(long, help = "reject theme contrast repairs")]
    strict_theme: bool,
}

#[derive(Args)]
struct Profile {
    #[arg(
        long,
        value_name = "name",
        allow_hyphen_values = true,
        help = "review profile"
    )]
    profile: Option<String>,
    #[arg(
        long,
        help = "allow plans over review.max_planned_runs and bypass trivial skip"
    )]
    force: bool,
    #[arg(long, help = "skip cached chunk results")]
    fresh: bool,
    #[arg(long, help = "disable chunk cache reads and writes")]
    no_cache: bool,
    #[arg(long, help = "suppress progress output")]
    quiet: bool,
    #[command(flatten)]
    output: Output,
}

#[derive(Args)]
struct Instructions {
    #[arg(
        long,
        value_name = "text",
        allow_hyphen_values = true,
        help = "one-run author instructions"
    )]
    prompt: Option<String>,
    #[command(flatten)]
    model: Model,
}

#[derive(Args)]
#[command(about = "answer one read-only question about a pull request")]
#[command(
    after_help = "GitHub PR conversation comments also accept @revu ask <question> or @revu <multiword question> from trusted humans. Questions are one-shot, read-only, limited to 2,000 Unicode code points, and do not load linked repositories."
)]
pub(super) struct Ask {
    #[arg(value_name = "pr", allow_negative_numbers = true)]
    pr: String,
    #[arg(value_name = "question", allow_negative_numbers = true)]
    question: String,
    #[arg(
        long,
        value_name = "path",
        allow_hyphen_values = true,
        help = "repo path (default: cwd)"
    )]
    repo: Option<String>,
    #[command(flatten)]
    model: Model,
    #[arg(
        long,
        value_name = "format",
        allow_hyphen_values = true,
        help = "text, json, or stream-json"
    )]
    output_format: Option<String>,
}

#[derive(Args)]
#[command(about = "review a pull request (dry-run unless --post or repo.post=true)")]
pub(super) struct Pr {
    #[arg(value_name = "number", allow_negative_numbers = true)]
    number: String,
    #[arg(
        long,
        value_name = "path",
        allow_hyphen_values = true,
        help = "repo path (default: cwd)"
    )]
    repo: Option<String>,
    #[arg(long, help = "ignore last_reviewed_sha, review whole diff")]
    full: bool,
    #[arg(long, help = "print findings, post nothing")]
    dry_run: bool,
    #[arg(
        long,
        help = "capture sensitive private application prompts locally (opt-in)"
    )]
    debug_artifacts: bool,
    #[arg(long, help = "post review to GitHub")]
    post: bool,
    #[command(flatten)]
    profile: Profile,
    #[arg(long, help = "append fix prompt (dry-run only for PR)")]
    fix_prompt: bool,
    #[command(flatten)]
    instructions: Instructions,
    #[command(flatten)]
    tui: TuiOptions,
}

#[derive(Args)]
#[command(about = "scan committed HEAD locally; persistence is opt-in with --persist")]
pub(super) struct Scan {
    #[arg(
        long,
        value_name = "path",
        allow_hyphen_values = true,
        help = "repo path (default: cwd)"
    )]
    repo: Option<String>,
    #[arg(
        long,
        value_name = "name",
        allow_hyphen_values = true,
        help = "review profile"
    )]
    profile: Option<String>,
    #[arg(
        long,
        help = "persist scan findings and optionally reconcile configured GitHub issues"
    )]
    persist: bool,
    #[arg(long, help = "allow plans over review.max_planned_runs")]
    force: bool,
    #[arg(long, help = "accepted for local-review consistency")]
    fresh: bool,
    #[arg(long, help = "suppress progress output")]
    quiet: bool,
    #[command(flatten)]
    output: Output,
    #[command(flatten)]
    instructions: Instructions,
}

#[derive(Args)]
struct LocalTail {
    #[command(flatten)]
    profile: Profile,
    #[arg(long, help = "append fix prompt")]
    fix_prompt: bool,
    #[command(flatten)]
    instructions: Instructions,
}

#[derive(Args)]
struct Local {
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: Option<String>,
    #[arg(long, value_name = "severity", allow_hyphen_values = true)]
    fail_on: Option<String>,
    #[command(flatten)]
    tail: LocalTail,
}

#[derive(Args)]
#[command(about = "review current branch against base, local report only")]
pub(super) struct Branch {
    #[arg(value_name = "ref", allow_negative_numbers = true)]
    reference: Option<String>,
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: Option<String>,
    #[arg(
        long,
        value_name = "severity",
        allow_hyphen_values = true,
        help = "exit non-zero at or above this severity"
    )]
    fail_on: Option<String>,
    #[command(flatten)]
    tail: LocalTail,
    #[command(flatten)]
    tui: TuiOptions,
}

#[derive(Args)]
#[command(about = "review staged changes, local report only")]
pub(super) struct Staged {
    #[command(flatten)]
    local: Local,
    #[arg(long, help = "review all tracked uncommitted changes")]
    all: bool,
    #[command(flatten)]
    tui: TuiOptions,
}

#[derive(Args)]
#[command(about = "review a single commit, local report only")]
pub(super) struct Commit {
    #[arg(value_name = "ref", allow_negative_numbers = true)]
    reference: String,
    #[command(flatten)]
    local: Local,
    #[command(flatten)]
    tui: TuiOptions,
}

#[derive(Args)]
#[command(about = "review all tracked uncommitted changes, local report only")]
pub(super) struct Changes {
    #[command(flatten)]
    local: Local,
}

#[derive(Args)]
#[command(
    about = "review open PRs with new commits for every repo with poll=true, then sync feedback"
)]
pub(super) struct Poll {
    #[arg(long, help = "single pass (launchd mode)")]
    once: bool,
    #[arg(long, help = "install launchd poller")]
    install: bool,
    #[arg(long, help = "uninstall launchd poller")]
    uninstall: bool,
    #[command(flatten)]
    model: Model,
}

pub(super) fn validate(
    path: &[&str],
    args: &ArgMatches,
    tty: bool,
    warnings: &mut String,
) -> Option<Outcome> {
    match path {
        ["ask"] => pr_validation(value(args, "pr"))
            .or_else(|| model_validation(args))
            .or_else(|| output_validation(args))
            .or_else(|| ask_validation(args)),
        ["scan"] => profile_validation(args)
            .or_else(|| output_validation(args))
            .or_else(|| model_validation(args)),
        ["poll"] => model_validation(args).or_else(|| {
            (["once", "install", "uninstall"]
                .iter()
                .filter(|id| flag(args, id))
                .count()
                > 1)
            .then(|| Outcome::error("choose only one poll mode"))
        }),
        ["pr" | "branch" | "staged" | "commit" | "changes"] => {
            if let Some(error) = output_validation(args) {
                return Some(error);
            }
            let tui = flag(args, "tui");
            if tui && !tty {
                warnings.push_str("warning: --tui ignored because stdout is not a TTY\n");
            }
            if let Some(error) = model_validation(args) {
                return Some(error);
            }
            if path == ["pr"] {
                if !flag(args, "dry_run") && (flag(args, "fix_prompt") || (tui && tty)) {
                    return Some(Outcome::error(if tui && tty {
                        "pr --tui requires --dry-run"
                    } else {
                        "pr --fix-prompt requires --dry-run"
                    }));
                }
                if let Some(error) = pr_validation(value(args, "number")) {
                    return Some(error);
                }
            }
            profile_validation(args).or_else(|| {
                value(args, "fail_on")
                    .filter(|s| !matches!(*s, "" | "critical" | "high" | "medium" | "low"))
                    .map(|s| Outcome::error(format!("invalid severity: {s}")))
            })
        }
        _ => None,
    }
}

fn ask_validation(args: &ArgMatches) -> Option<Outcome> {
    let pr = js_number(value(args, "pr")?);
    let question = value(args, "question")?;
    let (message, complete) = if !pr.is_finite() {
        ("ask needs a PR", false)
    } else if js_trim(question).is_empty() || question.chars().take(2001).count() > 2000 {
        ("question must be 1-2000 Unicode code points", true)
    } else {
        return None;
    };
    let format = value(args, "output_format").unwrap_or("text");
    if format == "text" {
        let cost = if complete { "complete" } else { "incomplete" };
        return Some(Outcome::stdout(
            format!(
                "Ask refused: {message}\nLimitations: {message}\nUsage: input=0 cache_read=0 cache_write=0 output=0 reasoning=0 turns=0\nCost: $0.000000 ({cost})\n"
            ),
            2,
        ));
    }
    let pr = if pr.is_finite() {
        let mut number = serde_json::to_string(&pr).expect("a finite number serializes");
        if number.ends_with(".0") {
            number.truncate(number.len() - 2);
        }
        format!(",\"pr\":{number}")
    } else {
        String::new()
    };
    let mut json = format!(
        r#"{{"status":"refused","run_id":"ask"{pr},"answer":"","citations":[],"dropped_citations":0,"uncited":true,"answer_truncated":false,"limitations":["{message}"],"usage":{{"input":0,"cache_read":0,"cache_write":0,"output":0,"reasoning":0,"turns":0}},"cost_usd":0,"cost_complete":{complete},"message":"{message}","exit_code":2"#
    );
    if format == "stream-json" {
        use std::fmt::Write as _;
        let _ = write!(
            json,
            ",\"type\":\"ask.completed\",\"ts\":\"{}\"",
            super::utc_now()
        );
    }
    json.push_str("}\n");
    Some(Outcome::stdout(json, 2))
}

pub(super) fn pr_validation(number: Option<&str>) -> Option<Outcome> {
    number
        .filter(|s| !positive_decimal(s))
        .map(|_| Outcome::error("PR number must be a positive integer"))
}

fn profile_validation(args: &ArgMatches) -> Option<Outcome> {
    value(args, "profile")
        .filter(|s| {
            s.is_empty()
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        })
        .map(|_| Outcome::error("profile name must match [A-Za-z0-9_-]+"))
}

fn output_validation(args: &ArgMatches) -> Option<Outcome> {
    let format = value(args, "output_format")?;
    if !matches!(format, "text" | "json" | "stream-json") {
        return Some(Outcome::error(format!("invalid output format: {format}")));
    }
    (flag(args, "json") && format != "json")
        .then(|| Outcome::error("--json conflicts with --output-format"))
}

pub(super) fn model_validation(args: &ArgMatches) -> Option<Outcome> {
    let mut seen = std::collections::HashSet::new();
    for item in value(args, "model")?
        .split(',')
        .map(js_trim)
        .filter(|s| !s.is_empty())
    {
        let Some((stage, model)) = item.split_once('=').filter(|(stage, _)| !stage.is_empty())
        else {
            return Some(Outcome::error(format!("invalid model override: {item}")));
        };
        let (stage, model) = (js_trim(stage), js_trim(model));
        if !seen.insert(stage) {
            return Some(Outcome::error(format!("duplicate model stage: {stage}")));
        }
        if !matches!(
            stage,
            "correctness"
                | "correctness_tests"
                | "guidelines"
                | "security"
                | "maintainability"
                | "verifier"
                | "classifier"
                | "gate"
                | "ask"
        ) {
            return Some(Outcome::error(format!("unknown model stage: {stage}")));
        }
        if !valid_model(model) {
            return Some(Outcome::error(format!("invalid model: {model}")));
        }
    }
    None
}

pub(super) fn valid_model(model: &str) -> bool {
    model.encode_utf16().count() <= 120
        && model.contains('/')
        && !model.bytes().any(|b| b.is_ascii_control())
        && model
            .split('/')
            .all(|part| !part.is_empty() && !part.starts_with('-'))
}
