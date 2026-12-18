//! Render the reference CLI's help and errors from the same command tree clap parses.

use std::{ffi::OsString, fmt::Write as _};

use clap::{
    Arg, ArgAction, ArgMatches, Args, Command,
    error::{ContextKind, ErrorKind},
};

use super::Outcome;

const EXTRA: &str = "__extra";
const LOCAL_JSON: [&str; 5] = [
    "propose",
    "apply",
    "propose-miss",
    "apply-miss",
    "list-misses",
];

#[derive(Args)]
pub(super) struct Help {
    #[arg(value_name = "command", num_args = 0.., allow_hyphen_values = true)]
    target: Vec<String>,
}

pub(super) fn configure(cmd: &mut Command) {
    *cmd = std::mem::take(cmd)
        .disable_help_subcommand(true)
        .disable_version_flag(true)
        .version(env!("CARGO_PKG_VERSION"))
        .args_override_self(true)
        .subcommand_precedence_over_arg(true);
    let has_commands = cmd.get_subcommands().any(|child| !child.is_hide_set());
    if implicit_help(cmd) && cmd.get_name() != "revu" {
        *cmd = std::mem::take(cmd).subcommand(Help::augment_args(Command::new("help").hide(true)));
    } else if (!has_commands || cmd.get_name() == "runs")
        && cmd.get_name() != "help"
        && !cmd.get_positionals().any(variadic)
    {
        *cmd = std::mem::take(cmd).arg(
            Arg::new(EXTRA)
                .hide(true)
                .num_args(0..)
                .allow_negative_numbers(true),
        );
    }
    for child in cmd.get_subcommands_mut() {
        configure(child);
    }
}

pub(super) fn matched_path<'a, 'b>(
    root: &'a Command,
    mut matches: &'b ArgMatches,
) -> (Vec<&'a Command>, &'b ArgMatches) {
    let mut command = root;
    let mut path = vec![root];
    while let Some((name, submatches)) = matches.subcommand() {
        command = command
            .find_subcommand(name)
            .expect("clap matched an unknown command");
        path.push(command);
        matches = submatches;
    }
    (path, matches)
}

pub(super) fn check(path: &[&Command], matches: &ArgMatches) -> Option<Outcome> {
    let cmd = path.last()?;
    if cmd.get_name() == "help" {
        let parent = &path[..path.len() - 1];
        let target = matches
            .get_many::<String>("target")
            .and_then(|mut args| args.next());
        let Some(target) = target else {
            return Some(show_help(parent, false));
        };
        if let Some(child) = parent
            .last()?
            .find_subcommand(target)
            .filter(|c| !c.is_hide_set())
        {
            let mut path = parent.to_vec();
            path.push(child);
            return Some(show_help(&path, false));
        }
        return Some(show_help(parent, true));
    }
    if implicit_help(cmd) {
        return Some(show_help(path, true));
    }
    let extras = matches.try_get_many::<String>(EXTRA).ok().flatten();
    if let Some(extras) = extras {
        let positionals: Vec<_> = cmd.get_positionals().filter(|a| !a.is_hide_set()).collect();
        let values: Vec<_> = positionals
            .iter()
            .flat_map(|a| {
                matches
                    .get_many::<String>(a.get_id().as_str())
                    .into_iter()
                    .flatten()
            })
            .chain(extras)
            .cloned()
            .collect();
        let expected = positionals.len();
        let plural = if expected == 1 { "" } else { "s" };
        return Some(wrap_parser_error(
            path,
            super::flag(matches, "json"),
            format!(
                "error: too many arguments for '{}'. Expected {expected} argument{plural} but got {}: {}.",
                cmd.get_name(),
                values.len(),
                values.join(", ")
            ),
        ));
    }
    None
}

// The reference checks help and mandatory options even after encountering an
// unknown flag. Ask the same clap tree for those diagnostics with the unknown
// flags removed, but never admit a command from this diagnostic-only parse.
pub(super) fn preferred_error(
    root: &Command,
    args: &[OsString],
    original: clap::Error,
) -> clap::Error {
    let mut args = args.to_vec();
    if original.kind() == ErrorKind::InvalidSubcommand {
        let invalid = original
            .get(ContextKind::InvalidSubcommand)
            .map(ToString::to_string);
        if let Some(index) = args
            .iter()
            .skip(1)
            .position(|a| a.to_str() == invalid.as_deref())
        {
            args.remove(index + 1);
            if let Err(error) = root.clone().try_get_matches_from(&args)
                && matches!(
                    error.kind(),
                    ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
                )
            {
                return error;
            }
        }
        return original;
    }
    let mut next = None;
    for _ in 0..32 {
        let error = next.as_ref().unwrap_or(&original);
        if error.kind() != ErrorKind::UnknownArgument {
            let (path, _) = error_path(root, &args, error);
            let mandatory = error.kind() == ErrorKind::MissingRequiredArgument
                && missing_option(path.last().unwrap_or(&root), error).is_some();
            let missing_value = error.kind() == ErrorKind::InvalidValue
                && error
                    .get(ContextKind::InvalidValue)
                    .is_some_and(|v| v.to_string().is_empty());
            return if mandatory
                || missing_value
                || matches!(
                    error.kind(),
                    ErrorKind::DisplayHelp | ErrorKind::DisplayVersion
                ) {
                next.unwrap_or(original)
            } else {
                original
            };
        }
        let Some(invalid) = error
            .get(ContextKind::InvalidArg)
            .map(ToString::to_string)
            .filter(|s| s.starts_with('-'))
        else {
            break;
        };
        let Some(index) = args.iter().position(|a| {
            a.to_str()
                .is_some_and(|a| a == invalid || a.starts_with(&format!("{invalid}=")))
        }) else {
            break;
        };
        // Removing an unrecognized option may expose a word that looks like a
        // subcommand. Do not reinterpret the original invocation as that command.
        let original_depth = error_path(root, &args, error).0.len();
        args.remove(index);
        match root.clone().try_get_matches_from(&args) {
            Err(error)
                if error.kind() == ErrorKind::DisplayVersion
                    || error_path(root, &args, &error).0.len() <= original_depth =>
            {
                next = Some(error)
            }
            _ => break,
        }
    }
    original
}

fn missing_option<'a>(cmd: &'a Command, error: &clap::Error) -> Option<&'a Arg> {
    let missing = error.get(ContextKind::InvalidArg)?.to_string();
    cmd.get_arguments().find(|a| {
        a.is_required_set()
            && a.get_long()
                .is_some_and(|long| missing.contains(&format!("--{long} ")))
    })
}

pub(super) fn diagnostic(root: &Command, args: &[OsString], error: &clap::Error) -> Outcome {
    let (mut path, context) = error_path(root, args, error);
    let detail = |kind| error.get(kind).map(ToString::to_string).unwrap_or_default();
    let invalid = detail(ContextKind::InvalidArg);
    let kind = error.kind();
    // Missing value errors lack a usage path. Appending an inert value lets
    // the same command tree identify the owner (and its JSON error policy).
    if missing_value(kind, &invalid, &detail(ContextKind::InvalidValue)) && path.len() == 1 {
        let mut probe = args.to_vec();
        probe.push("revu-diagnostic-value".into());
        path = match root.clone().try_get_matches_from(&probe) {
            Ok(matches) => matched_path(root, &matches).0,
            Err(error) => error_path(root, &probe, &error).0,
        };
    }
    let cmd = path.last().expect("the root is always present");
    let learning_json = args.iter().any(|a| a == "--json") && args.iter().any(|a| a == "learnings");

    let message = match kind {
        ErrorKind::DisplayHelp | ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand => {
            return show_help(&path, kind != ErrorKind::DisplayHelp);
        }
        ErrorKind::DisplayVersion => {
            return Outcome::stdout(format!("{}\n", env!("CARGO_PKG_VERSION")), 0);
        }
        ErrorKind::MissingRequiredArgument => {
            let missing = error
                .get(ContextKind::InvalidArg)
                .map(ToString::to_string)
                .unwrap_or_default();
            if let Some(option) = missing_option(cmd, error) {
                format!(
                    "error: required option '{}' not specified",
                    option_term(option)
                )
            } else if let Some(arg) = cmd
                .get_positionals()
                .find(|a| a.is_required_set() && missing.contains(&format!("<{}", value_name(a))))
            {
                format!("error: missing required argument '{}'", value_name(arg))
            } else {
                return Outcome::error(error.render().to_string().trim_end());
            }
        }
        ErrorKind::InvalidValue | ErrorKind::TooFewValues | ErrorKind::WrongNumberOfValues
            if missing_value(kind, &invalid, &detail(ContextKind::InvalidValue)) =>
        {
            let term = path
                .iter()
                .rev()
                .flat_map(|cmd| cmd.get_arguments())
                .find(|a| {
                    a.get_long().is_some_and(|name| {
                        invalid.starts_with(&format!("--{name} ")) || invalid == format!("--{name}")
                    })
                })
                .map(option_term)
                .unwrap_or_else(|| invalid.replace(">...", "...>"));
            format!("error: option '{term}' argument missing")
        }
        ErrorKind::InvalidSubcommand => {
            unknown_command(cmd, &detail(ContextKind::InvalidSubcommand))
        }
        ErrorKind::UnknownArgument | ErrorKind::NoEquals | ErrorKind::TooManyValues => {
            let invalid = args
                .iter()
                .find_map(|a| {
                    a.to_str().filter(|a| {
                        a.starts_with(&format!("{invalid}="))
                            || (invalid.len() == 2
                                && !invalid.starts_with("--")
                                && a.starts_with(&invalid))
                    })
                })
                .unwrap_or(&invalid);
            if let Some(word) = context.filter(|word| implicit_help(cmd) && !word.starts_with('-'))
            {
                unknown_command(cmd, word)
            } else if invalid.starts_with('-') {
                let suggestion = if invalid.starts_with("--") {
                    suggest(
                        invalid,
                        path.iter()
                            .flat_map(|c| c.get_arguments())
                            .filter_map(|a| a.get_long().map(|name| format!("--{name}")))
                            .chain(["--help".into()]),
                    )
                } else {
                    String::new()
                };
                format!("error: unknown option '{invalid}'{suggestion}")
            } else {
                unknown_command(cmd, invalid)
            }
        }
        _ => return Outcome::error(error.render().to_string().trim_end()),
    };
    wrap_parser_error(&path, learning_json, message)
}

fn missing_value(kind: ErrorKind, invalid: &str, value: &str) -> bool {
    invalid.starts_with('-')
        && value.is_empty()
        && matches!(
            kind,
            ErrorKind::InvalidValue | ErrorKind::TooFewValues | ErrorKind::WrongNumberOfValues
        )
}

fn wrap_parser_error(path: &[&Command], json: bool, message: String) -> Outcome {
    if json
        && path.iter().any(|c| c.get_name() == "learnings")
        && path
            .last()
            .is_some_and(|c| LOCAL_JSON.contains(&c.get_name()))
    {
        json_error(&message)
    } else {
        Outcome::error(message)
    }
}

pub(super) fn json_error(message: &str) -> Outcome {
    let bounded: String = char::decode_utf16(message.encode_utf16().take(2000))
        .map(|c| c.unwrap_or(char::REPLACEMENT_CHARACTER))
        .collect();
    let quoted = serde_json::to_string(&bounded).expect("a string always serializes");
    Outcome::stdout(
        format!("{{\"version\":1,\"status\":\"failed\",\"error\":{quoted},\"exitCode\":1}}\n"),
        1,
    )
}

// Clap provides the failing usage path for ordinary errors. DisplayHelp carries
// only rendered text; its usage line also includes the selected command path.
fn error_path<'a, 'b>(
    root: &'a Command,
    args: &'b [OsString],
    error: &clap::Error,
) -> (Vec<&'a Command>, Option<&'b str>) {
    let rendered = error.render().to_string();
    let usage = error.get(ContextKind::Usage).map(ToString::to_string);
    let mut path = vec![root];
    let selected = usage
        .as_deref()
        .unwrap_or(&rendered)
        .lines()
        .find_map(|line| line.strip_prefix("Usage: revu"));
    if let Some(selected) = selected {
        for name in selected.split_whitespace() {
            let Some(child) = path.last().and_then(|cmd| cmd.find_subcommand(name)) else {
                break;
            };
            path.push(child);
        }
    }
    // The usage does not contain the unknown command itself, which clap may
    // report as an unknown option if one occurs later in the same invocation.
    let mut tokens = args.iter().skip(1).filter_map(|a| a.to_str());
    let mut first_operand = None;
    for cmd in &path {
        first_operand = None;
        while let Some(token) = tokens.next() {
            let key = token.split('=').next().unwrap_or(token);
            if let Some(option) = cmd.get_arguments().find(|a| {
                a.get_long()
                    .is_some_and(|name| key.strip_prefix("--") == Some(name))
            }) {
                if !token.contains('=')
                    && option.get_num_args().is_some_and(|n| n.min_values() > 0)
                    && !matches!(option.get_action(), ArgAction::Version)
                {
                    tokens.next();
                }
            } else if !token.starts_with('-') {
                first_operand = Some(token);
                break;
            }
        }
    }
    (path, first_operand)
}

fn unknown_command(cmd: &Command, name: &str) -> String {
    let options = cmd.get_subcommands().map(|c| c.get_name().to_owned());
    format!("error: unknown command '{name}'{}", suggest(name, options))
}

fn suggest(word: &str, candidates: impl Iterator<Item = String>) -> String {
    let mut best = 3;
    let mut close = Vec::new();
    let word = word.strip_prefix("--").unwrap_or(word);
    for name in candidates {
        let candidate = name.strip_prefix("--").unwrap_or(&name);
        if candidate.len() <= 1 || word.len().abs_diff(candidate.len()) > best {
            continue;
        }
        let distance = distance(word.as_bytes(), candidate.as_bytes());
        let width = word.len().max(candidate.len());
        if distance > best || (width - distance) * 5 <= width * 2 {
            continue;
        }
        if distance < best {
            close.clear();
            best = distance;
        }
        close.push(name);
    }
    close.sort_unstable();
    close.dedup();
    match close.as_slice() {
        [] => String::new(),
        [name] => format!("\n(Did you mean {name}?)"),
        _ => format!("\n(Did you mean one of {}?)", close.join(", ")),
    }
}

fn distance(a: &[u8], b: &[u8]) -> usize {
    let mut d = vec![vec![0; b.len() + 1]; a.len() + 1];
    for (i, row) in d.iter_mut().enumerate() {
        row[0] = i;
    }
    for (j, v) in d[0].iter_mut().enumerate() {
        *v = j;
    }
    for i in 1..=a.len() {
        for j in 1..=b.len() {
            d[i][j] = (d[i - 1][j] + 1)
                .min(d[i][j - 1] + 1)
                .min(d[i - 1][j - 1] + usize::from(a[i - 1] != b[j - 1]));
            if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                d[i][j] = d[i][j].min(d[i - 2][j - 2] + 1);
            }
        }
    }
    d[a.len()][b.len()]
}

fn implicit_help(cmd: &Command) -> bool {
    cmd.get_subcommands().any(|child| !child.is_hide_set())
        && !matches!(cmd.get_name(), "runs" | "rules")
}

fn local_options(cmd: &Command) -> impl Iterator<Item = &Arg> {
    cmd.get_arguments().filter(move |arg| {
        arg.get_long().is_some()
            && (!arg.is_global_set() || cmd.get_name() == "revu")
            && !arg.is_hide_set()
            && !matches!(arg.get_action(), ArgAction::Help)
    })
}

fn value_name(arg: &Arg) -> &str {
    arg.get_value_names()
        .and_then(|names| names.first())
        .map_or_else(|| arg.get_id().as_str(), |n| n.as_str())
}

fn variadic(arg: &Arg) -> bool {
    arg.get_num_args().is_some_and(|n| n.max_values() > 1)
}

fn metavar(arg: &Arg, required: bool) -> String {
    let dots = if variadic(arg) { "..." } else { "" };
    let value = value_name(arg);
    if required {
        format!("<{value}{dots}>")
    } else {
        format!("[{value}{dots}]")
    }
}

fn option_term(arg: &Arg) -> String {
    let long = arg.get_long().expect("only long options are displayed");
    let mut term = match arg.get_short() {
        Some(short) => format!("-{short}, --{long}"),
        None => format!("--{long}"),
    };
    if arg.get_action().takes_values() {
        let required = arg.get_num_args().is_none_or(|n| n.min_values() > 0);
        let _ = write!(term, " {}", metavar(arg, required));
    }
    term
}

fn command_term(cmd: &Command, usage: bool) -> String {
    let mut term = cmd.get_name().to_owned();
    if usage || local_options(cmd).next().is_some() {
        term.push_str(" [options]");
    }
    if usage && cmd.get_subcommands().any(|c| !c.is_hide_set()) {
        term.push_str(" [command]");
    }
    for arg in cmd.get_positionals().filter(|a| !a.is_hide_set()) {
        let _ = write!(term, " {}", metavar(arg, arg.is_required_set()));
    }
    term
}

fn show_help(path: &[&Command], error: bool) -> Outcome {
    let cmd = path.last().expect("the root is always present");
    let mut help = String::from("Usage:");
    for ancestor in &path[..path.len() - 1] {
        let _ = write!(help, " {}", ancestor.get_name());
    }
    let _ = writeln!(help, " {}\n", command_term(cmd, true));
    if let Some(about) = cmd.get_about() {
        let _ = writeln!(help, "{}\n", wrap(&about.to_string(), 80, ""));
    }
    let mut options: Vec<_> = local_options(cmd)
        .map(|arg| {
            let mut description = arg.get_help().map(ToString::to_string).unwrap_or_default();
            if arg.get_action().takes_values()
                && let Some(default) = arg.get_default_values().first()
            {
                let _ = write!(description, " (default: {:?})", default.to_string_lossy());
            }
            (option_term(arg), description)
        })
        .collect();
    options.push(("-h, --help".into(), "display help for command".into()));
    let mut commands: Vec<_> = cmd
        .get_subcommands()
        .filter(|c| !c.is_hide_set())
        .map(|c| {
            (
                command_term(c, false),
                c.get_about().map(ToString::to_string).unwrap_or_default(),
            )
        })
        .collect();
    if implicit_help(cmd) {
        commands.push(("help [command]".into(), "display help for command".into()));
    }
    let width = options
        .iter()
        .chain(&commands)
        .map(|(term, _)| term.len())
        .max()
        .unwrap_or(0);
    section(&mut help, "Options", &options, width);
    if !commands.is_empty() {
        help.push('\n');
        section(&mut help, "Commands", &commands, width);
    }
    if let Some(after) = cmd.get_after_help() {
        let _ = writeln!(help, "\n{after}");
    }
    if error {
        Outcome::stderr(help, 1)
    } else {
        Outcome::stdout(help, 0)
    }
}

fn section(out: &mut String, name: &str, items: &[(String, String)], width: usize) {
    let _ = writeln!(out, "{name}:");
    let pad = " ".repeat(width + 4);
    for (term, description) in items {
        if description.is_empty() {
            let _ = writeln!(out, "  {term}");
        } else {
            let _ = writeln!(
                out,
                "  {term:width$}  {}",
                wrap(description, 80_usize.saturating_sub(pad.len()), &pad)
            );
        }
    }
}

fn wrap(text: &str, width: usize, indent: &str) -> String {
    if width < 40 {
        return text.to_owned();
    }
    let mut out = String::new();
    let mut len = 0;
    for word in text.split_whitespace() {
        if len != 0 && len + 1 + word.len() > width {
            out.push('\n');
            out.push_str(indent);
            len = 0;
        }
        if len != 0 {
            out.push(' ');
            len += 1;
        }
        out.push_str(word);
        len += word.len();
    }
    out
}
