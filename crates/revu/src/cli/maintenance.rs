use clap::{ArgMatches, Args, Subcommand};

use super::{Outcome, flag, js_number, presentation::json_error, review, value};

#[derive(Args)]
#[command(about = "list recent review runs and token costs")]
pub(super) struct Runs {
    #[arg(
        long,
        value_name = "days",
        default_value = "7",
        allow_hyphen_values = true,
        help = "lookback days"
    )]
    days: String,
    #[arg(
        long,
        value_name = "repo",
        allow_hyphen_values = true,
        help = "repository key"
    )]
    repo: Option<String>,
    #[arg(long, help = "emit JSON")]
    json: bool,
    #[command(subcommand)]
    command: Option<RunsCommand>,
}

#[derive(Subcommand)]
enum RunsCommand {
    #[command(about = "inspect recorded metadata; no source or prompts")]
    Inspect {
        #[arg(value_name = "run-id", allow_negative_numbers = true)]
        run_id: String,
        #[arg(
            long,
            help = "include retained redacted/capped final reviewer responses"
        )]
        include_output: bool,
    },
    #[command(about = "find a completed local review by repository and object IDs")]
    Find {
        #[arg(
            long,
            value_name = "branch|commit",
            help = "review mode: branch or commit"
        )]
        mode: String,
        #[arg(long, value_name = "object-id", help = "full base Git object ID")]
        base: String,
        #[arg(long, value_name = "object-id", help = "full head Git object ID")]
        head: String,
        #[arg(
            long,
            value_name = "repo",
            allow_hyphen_values = true,
            help = "repository key (default: current repository)"
        )]
        repo: Option<String>,
    },
    #[command(about = "print a saved local review JSON result")]
    Result {
        #[arg(value_name = "run-id", allow_negative_numbers = true)]
        run_id: String,
    },
}

#[derive(Args)]
#[command(about = "inspect local decision data")]
pub(super) struct Decisions {
    #[command(subcommand)]
    command: Option<DecisionsCommand>,
}

#[derive(Subcommand)]
enum DecisionsCommand {
    #[command(about = "write labeled decision data as JSONL")]
    Export {
        #[arg(
            long,
            value_name = "id",
            allow_hyphen_values = true,
            help = "gate, second_sample, verify_prefilter, or reply"
        )]
        question: String,
        #[arg(
            long,
            value_name = "date",
            allow_hyphen_values = true,
            help = "UTC date or ISO timestamp with explicit offset"
        )]
        since: Option<String>,
    },
    #[command(about = "install a local Laya ONNX typed-decisions bundle")]
    Setup {
        #[arg(
            long,
            value_name = "backend",
            allow_hyphen_values = true,
            help = "must be laya-onnx"
        )]
        backend: String,
        #[arg(
            long,
            value_name = "local-path",
            allow_hyphen_values = true,
            help = "local exported Laya bundle directory"
        )]
        from: String,
        #[arg(
            long,
            value_name = "dir",
            allow_hyphen_values = true,
            help = "destination directory"
        )]
        model_dir: Option<String>,
    },
}

#[derive(Args)]
#[command(about = "record and score inline review-thread benchmarks")]
#[command(after_help = "Uses inline review threads only, not review bodies or issue comments.")]
pub(super) struct Bench {
    #[command(subcommand)]
    command: Option<BenchCommand>,
}

#[derive(Subcommand)]
enum BenchCommand {
    #[command(about = "create a golden from current inline review threads; never overwrites")]
    Record {
        #[arg(value_name = "pr", allow_negative_numbers = true)]
        pr: String,
        #[arg(
            long,
            value_name = "path",
            allow_hyphen_values = true,
            help = "repo path (default: cwd)"
        )]
        repo: Option<String>,
    },
    #[command(about = "score a complete full PR snapshot against the current golden")]
    #[command(after_help = "Uses inline review threads only, not review bodies or issue comments.")]
    Score {
        #[arg(value_name = "pr", allow_negative_numbers = true)]
        pr: String,
        #[arg(
            long,
            value_name = "id",
            allow_hyphen_values = true,
            help = "exact run id"
        )]
        run: Option<String>,
        #[arg(
            long,
            value_name = "path",
            allow_hyphen_values = true,
            help = "repo path (default: cwd)"
        )]
        repo: Option<String>,
        #[arg(long, help = "emit JSON")]
        json: bool,
    },
}

#[derive(Args)]
#[command(about = "classify replies on revu comments, extract learnings, ack and resolve")]
pub(super) struct Feedback {
    #[arg(value_name = "pr", allow_negative_numbers = true)]
    pr: Option<String>,
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: Option<String>,
    #[command(flatten)]
    model: review::Model,
}

#[derive(Args)]
#[command(about = "manage learnings")]
pub(super) struct Learnings {
    #[command(subcommand)]
    command: Option<LearningsCommand>,
}

#[derive(Subcommand)]
enum LearningsCommand {
    #[command(about = "preview a read-only local false-positive learning")]
    Propose {
        #[arg(value_name = "run-id", allow_negative_numbers = true)]
        run_id: String,
        #[arg(value_name = "finding-id", allow_negative_numbers = true)]
        finding_id: String,
        #[command(flatten)]
        local: LearningLocal,
        #[command(flatten)]
        evidence: Evidence,
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        statement: String,
    },
    #[command(about = "save an explicitly confirmed local false-positive learning")]
    Apply(Apply),
    #[command(about = "offline operator-confirmed missed-finding feedback")]
    ProposeMiss {
        #[arg(value_name = "run-id", allow_negative_numbers = true)]
        run_id: String,
        #[command(flatten)]
        local: LearningLocal,
        #[arg(long, value_name = "path", allow_hyphen_values = true)]
        file: String,
        #[arg(long, value_name = "n", allow_hyphen_values = true)]
        line: String,
        #[arg(long, value_name = "n", allow_hyphen_values = true)]
        end_line: Option<String>,
        #[arg(long, value_name = "sha", allow_hyphen_values = true)]
        commit: String,
        #[arg(long, value_name = "source", allow_hyphen_values = true)]
        source: String,
        #[arg(long, value_name = "url-or-id", allow_hyphen_values = true)]
        external_ref: String,
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        title: String,
        #[command(flatten)]
        evidence: Evidence,
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        statement: Option<String>,
        #[arg(long, value_name = "stage", allow_hyphen_values = true)]
        stage: Option<String>,
        #[arg(
            long,
            value_name = "finding-id",
            allow_hyphen_values = true,
            help = "assert overlapping finding is distinct (repeatable) (default: [])"
        )]
        distinct: Vec<String>,
    },
    #[command(about = "offline operator-confirmed missed-finding feedback")]
    ApplyMiss(Apply),
    #[command(about = "offline operator-confirmed missed-finding feedback")]
    ListMisses(LearningLocal),
    List {
        #[command(flatten)]
        store: LearningStore,
        #[arg(long, value_name = "id", allow_hyphen_values = true)]
        rule: Option<String>,
    },
    Rm {
        #[arg(value_name = "id", allow_negative_numbers = true)]
        id: String,
        #[command(flatten)]
        store: LearningStore,
    },
    Edit {
        #[arg(value_name = "id", allow_negative_numbers = true)]
        id: String,
        #[command(flatten)]
        store: LearningStore,
        #[arg(long, value_name = "text", allow_hyphen_values = true)]
        statement: Option<String>,
        #[arg(long, value_name = "scope", allow_hyphen_values = true)]
        scope: Option<String>,
        #[arg(long, value_name = "glob", allow_hyphen_values = true)]
        pattern: Option<String>,
        #[arg(long, value_name = "id", allow_hyphen_values = true)]
        rule: Option<String>,
    },
    Promote {
        #[arg(value_name = "id", allow_negative_numbers = true)]
        id: String,
        #[command(flatten)]
        store: LearningStore,
        #[arg(long, help = "apply after printing the diff")]
        yes: bool,
    },
    Conflicts(LearningStore),
}

#[derive(Args)]
struct LearningLocal {
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: String,
    #[arg(long, help = "emit one versioned JSON envelope")]
    json: bool,
}

#[derive(Args)]
struct Evidence {
    #[arg(long, value_name = "text", allow_hyphen_values = true)]
    reason: String,
    #[arg(long, value_name = "text", allow_hyphen_values = true)]
    evidence: String,
}

#[derive(Args)]
struct Apply {
    #[arg(value_name = "proposal-file", allow_negative_numbers = true)]
    proposal_file: String,
    #[command(flatten)]
    local: LearningLocal,
    #[arg(long, value_name = "digest", allow_hyphen_values = true)]
    confirm: String,
}

#[derive(Args)]
struct LearningStore {
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: Option<String>,
    #[arg(
        long,
        help = "use the scan-owner directory store at --repo (or cwd), not canonical review storage"
    )]
    scan: bool,
}

#[derive(Args)]
#[command(
    about = "show which .revu.yaml rules, with CodeRabbit fallback, match the given files",
    subcommand_negates_reqs = true
)]
pub(super) struct Rules {
    #[arg(long, help = "create a repository .revu.yaml without a prompt")]
    yes: bool,
    #[arg(value_name = "files", required = true, allow_negative_numbers = true)]
    files: Vec<String>,
    #[arg(long, value_name = "path", allow_hyphen_values = true)]
    repo: Option<String>,
    #[command(subcommand)]
    command: Option<RulesCommand>,
}

#[derive(Subcommand)]
enum RulesCommand {
    #[command(about = "migrate CodeRabbit rules into .revu.yaml")]
    Migrate {
        #[arg(
            long,
            value_name = "path",
            allow_hyphen_values = true,
            help = "directory under the repository to migrate"
        )]
        dir: Option<String>,
        #[arg(long, help = "approve the migration without a prompt")]
        yes: bool,
    },
}

#[derive(Args)]
#[command(about = "manage local chunk cache")]
pub(super) struct Cache {
    #[command(subcommand)]
    command: Option<CacheCommand>,
}

#[derive(Subcommand)]
enum CacheCommand {
    #[command(about = "clear cached chunk results")]
    Clear {
        #[arg(
            long,
            value_name = "path",
            allow_hyphen_values = true,
            help = "clear only this repository"
        )]
        repo: Option<String>,
    },
}

#[derive(Args)]
#[command(
    about = "remove empty stale temporary worktree directories; --database opts into artifact maintenance"
)]
pub(super) struct Prune {
    #[arg(long, help = "report removals without changing anything")]
    dry_run: bool,
    #[arg(
        long,
        help = "prune expired database inputs and reviewer outputs (bounded batch)"
    )]
    database: bool,
    #[arg(
        long,
        help = "abort stalled runs whose recorded processes no longer exist"
    )]
    stalled_runs: bool,
    #[arg(long, help = "database-only VACUUM; stop all Revu processes first")]
    compact: bool,
    #[arg(long, help = "confirm idle-only manual database compaction")]
    confirm: bool,
}

pub(super) fn validate(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["runs"] => {
            let days = js_number(value(args, "days")?);
            (days <= 0.0 || days.fract() != 0.0)
                .then(|| Outcome::error("--days must be a positive integer"))
        }
        ["bench", "record" | "score"] => review::pr_validation(value(args, "pr")),
        ["feedback"] => review::model_validation(args)
            .or_else(|| review::pr_validation(value(args, "pr").filter(|p| !p.is_empty()))),
        ["learnings", "edit"] => ["statement", "scope", "pattern"]
            .iter()
            .any(|id| value(args, id).is_none_or(str::is_empty))
            .then(|| Outcome::error("--statement, --scope, and --pattern are required")),
        ["learnings", "propose-miss"] => location_error(args).map(|message| {
            if flag(args, "json") {
                json_error(&message)
            } else {
                Outcome::error(message)
            }
        }),
        ["prune"] => {
            let (db, compact, confirm) = (
                flag(args, "database"),
                flag(args, "compact"),
                flag(args, "confirm"),
            );
            let message = if flag(args, "stalled_runs") && (db || compact || confirm) {
                "--stalled-runs cannot be combined with --database, --compact or --confirm"
            } else if !db && (compact || confirm) {
                "--compact/--confirm require --database"
            } else if confirm && !compact {
                "--confirm requires --compact"
            } else if compact && flag(args, "dry_run") {
                "--compact cannot be combined with --dry-run"
            } else if compact && !confirm {
                "--compact requires --confirm; stop all Revu processes first"
            } else {
                return None;
            };
            Some(Outcome::error(message))
        }
        _ => None,
    }
}

pub(super) fn dispatch(path: &[&str], args: &ArgMatches, root: &ArgMatches) -> Option<Outcome> {
    match path {
        ["runs"] => Some(super::runs::run(args)),
        ["runs", "inspect"] => Some(super::runs_inspect::run(args)),
        ["runs", "find"] => {
            let repo = value(args, "repo").or_else(|| {
                root.subcommand_matches("runs")
                    .and_then(|runs| value(runs, "repo"))
            });
            Some(super::runs_result::find(args, repo))
        }
        ["runs", "result"] => Some(super::runs_result::result(args)),
        ["cache", "clear"] => Some(super::cache_clear::run(args)),
        ["prune"] => Some(super::prune::run(args)),
        ["rules"] => super::rules::dispatch(path, args),
        ["rules", "migrate"] => super::rules_migrate::dispatch(path, args),
        ["learnings", ..] => super::learnings::dispatch(path, args),
        _ => None,
    }
}

pub(super) fn since_error(text: &str) -> Option<&'static str> {
    const FORMAT: &str = "--since must be an ISO date or timestamp with Z or an explicit offset";
    const CALENDAR: &str = "--since must contain a valid calendar date";
    const INVALID: &str = "--since must be a valid ISO date or timestamp";
    fn number(bytes: &[u8]) -> Option<u32> {
        bytes.iter().try_fold(0, |n, b| {
            b.is_ascii_digit().then(|| n * 10 + u32::from(b - b'0'))
        })
    }
    let parse = || {
        let b = text.as_bytes();
        if b.get(4) != Some(&b'-') || b.get(7) != Some(&b'-') {
            return None;
        }
        let (year, month, day) = (
            number(b.get(..4)?)?,
            number(b.get(5..7)?)?,
            number(b.get(8..10)?)?,
        );
        let mut invalid_time = false;
        if b.len() != 10 {
            if b.get(10) != Some(&b'T') || b.get(13) != Some(&b':') || b.get(16) != Some(&b':') {
                return None;
            }
            let (hour, min, sec) = (
                number(b.get(11..13)?)?,
                number(b.get(14..16)?)?,
                number(b.get(17..19)?)?,
            );
            let mut rest = b.get(19..)?;
            let mut fraction = false;
            if let Some(digits) = rest.strip_prefix(b".") {
                let len = digits.iter().take_while(|b| b.is_ascii_digit()).count();
                if len == 0 {
                    return None;
                }
                fraction = digits[..len.min(3)].iter().any(|d| *d != b'0');
                rest = &digits[len..];
            }
            let invalid_offset = match rest {
                b"Z" => false,
                [b'+' | b'-', a, b, b':', c, d] => {
                    number(&[*a, *b])? > 23 || number(&[*c, *d])? > 59
                }
                _ => return None,
            };
            invalid_time = hour > 24
                || min > 59
                || sec > 59
                || invalid_offset
                || (hour == 24 && (min != 0 || sec != 0 || fraction));
        }
        let days = match month {
            4 | 6 | 9 | 11 => 30,
            2 => 28 + u32::from(year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)),
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            _ => 0,
        };
        Some(if year < 100 || day == 0 || day > days {
            Some(CALENDAR)
        } else if invalid_time {
            Some(INVALID)
        } else {
            None
        })
    };
    parse().unwrap_or(Some(FORMAT))
}

fn location_error(args: &ArgMatches) -> Option<String> {
    // Preserve the reference's structured validation text (including key order).
    let mut issues = Vec::new();
    let file = value(args, "file")?;
    let length = file.encode_utf16().count();
    if length == 0 {
        issues.push(r#"{"origin":"string","code":"too_small","minimum":1,"inclusive":true,"path":["file"],"message":"Too small: expected string to have >=1 characters"}"#.to_owned());
    } else if length > 200 {
        issues.push(r#"{"origin":"string","code":"too_big","maximum":200,"inclusive":true,"path":["file"],"message":"Too big: expected string to have <=200 characters"}"#.to_owned());
    }
    if revu_core::control::has_ascii_control(file) {
        issues.push(
            r#"{"code":"custom","path":["file"],"message":"unsafe literal identity"}"#.to_owned(),
        );
    }
    for (id, path) in [("line", "line"), ("end_line", "end_line")] {
        let Some(raw) = value(args, id) else { continue };
        let n = js_number(raw);
        if !n.is_finite() {
            let received = if n.is_nan() {
                "NaN"
            } else if n.is_sign_negative() {
                "-Infinity"
            } else {
                "Infinity"
            };
            issues.push(format!(r#"{{"expected":"number","code":"invalid_type","received":"{received}","path":["{path}"],"message":"Invalid input: expected number, received {received}"}}"#));
        } else if n.fract() != 0.0 {
            issues.push(format!(r#"{{"expected":"int","format":"safeint","code":"invalid_type","path":["{path}"],"message":"Invalid input: expected int, received number"}}"#));
        } else {
            if n < -9_007_199_254_740_991.0 {
                issues.push(format!(r#"{{"code":"too_small","minimum":-9007199254740991,"note":"Integers must be within the safe integer range.","origin":"int","inclusive":true,"path":["{path}"],"message":"Too small: expected int to be >=-9007199254740991"}}"#));
            }
            if n <= 0.0 {
                issues.push(format!(r#"{{"origin":"number","code":"too_small","minimum":0,"inclusive":false,"path":["{path}"],"message":"Too small: expected number to be >0"}}"#));
            }
            if n > 9_007_199_254_740_991.0 {
                issues.push(format!(r#"{{"code":"too_big","maximum":9007199254740991,"note":"Integers must be within the safe integer range.","origin":"int","inclusive":true,"path":["{path}"],"message":"Too big: expected int to be <=9007199254740991"}}"#));
                issues.push(format!(r#"{{"origin":"number","code":"too_big","maximum":9007199254740991,"inclusive":true,"path":["{path}"],"message":"Too big: expected number to be <=9007199254740991"}}"#));
            }
        }
    }
    if issues.is_empty() {
        return None;
    }
    // Raw issues above are flat apart from one-element path arrays. Format each
    // issue in field order before embedding the resulting string in the envelope.
    let mut formatted = Vec::new();
    for issue in issues {
        let mut fields = Vec::new();
        // None of the fixed values contain commas.
        for field in issue[1..issue.len() - 1].split(',') {
            let (key, val) = field
                .split_once(':')
                .expect("each issue field is a JSON entry");
            if let Some(item) = val.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
                fields.push(format!("    {key}: [\n      {item}\n    ]"));
            } else {
                fields.push(format!("    {key}: {val}"));
            }
        }
        formatted.push(format!("  {{\n{}\n  }}", fields.join(",\n")));
    }
    Some(format!("[\n{}\n]", formatted.join(",\n")))
}
