use clap::{ArgMatches, Args, Subcommand};

use super::{Outcome, flag, js_number, positive_decimal, value};

#[derive(Args)]
#[command(about = "install or remove bundled CLI-only agent skills")]
pub(super) struct Skills {
    #[command(subcommand)]
    command: Option<SkillsCommand>,
}

#[derive(Subcommand)]
enum SkillsCommand {
    Install {
        #[command(flatten)]
        target: SkillTarget,
        #[arg(long, help = "replace fixed skill files; preserve siblings")]
        force: bool,
    },
    Uninstall(SkillTarget),
}

#[derive(Args)]
struct SkillTarget {
    #[arg(
        long,
        value_name = "target",
        allow_hyphen_values = true,
        help = "claude, opencode, codex, or universal (home-wide)"
    )]
    to: String,
}

#[derive(Args)]
#[command(about = "owner-local OpenAI Codex authentication")]
pub(super) struct Auth {
    #[command(subcommand)]
    command: Option<AuthCommand>,
}

#[derive(Subcommand)]
enum AuthCommand {
    #[command(about = "inspect distinct trusted stores, expiry and masked account; no SDK calls")]
    Status {
        #[arg(value_name = "provider", allow_negative_numbers = true)]
        provider: Option<String>,
        #[arg(
            long,
            value_name = "name",
            allow_hyphen_values = true,
            help = "select a trusted Codex endpoint"
        )]
        endpoint: Option<String>,
    },
    #[command(about = "explicit interactive owner OAuth login outside CI")]
    Login(AuthMutation),
    #[command(about = "delete local credentials under the mutation lock")]
    Logout(AuthMutation),
}

#[derive(Args)]
struct AuthMutation {
    #[arg(value_name = "provider", allow_negative_numbers = true)]
    provider: String,
    #[arg(
        long,
        value_name = "name",
        allow_hyphen_values = true,
        help = "select a trusted Codex endpoint (required for multiple stores)"
    )]
    endpoint: Option<String>,
}

#[derive(Args)]
#[command(about = "create a Direct config template or a repository .revu.yaml")]
#[command(
    after_help = "Documentation is opt-in. Set documentation.enabled = true and packages, then set CONTEXT7_API_KEY in the environment; never store the key in config."
)]
pub(super) struct Init {
    #[arg(long, help = "create a minimal .revu.yaml in cwd")]
    repo: bool,
}

#[derive(Args)]
#[command(about = "open the review dashboard")]
pub(super) struct Tui {
    #[arg(
        long,
        value_name = "id",
        allow_hyphen_values = true,
        help = "replay a stored run"
    )]
    run: Option<String>,
    #[arg(long, value_name = "run", num_args = 0..=1, allow_negative_numbers = true, help = "follow newest running run or attach to run id/prefix")]
    attach: Option<Option<String>>,
    #[arg(
        long,
        value_name = "seconds",
        allow_hyphen_values = true,
        help = "attach wait timeout (1-3600 seconds)"
    )]
    attach_timeout: Option<String>,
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
#[command(about = "GitHub webhooks: receive-only, acknowledgements or guarded execution")]
pub(super) struct Webhook {
    #[command(subcommand)]
    command: Option<WebhookCommand>,
}

#[derive(Subcommand)]
enum WebhookCommand {
    #[command(about = "retry terminal reply, acknowledgement and eyes cleanup only")]
    Retry {
        #[arg(value_name = "repo", allow_negative_numbers = true)]
        repo: String,
        #[arg(value_name = "pr", allow_negative_numbers = true)]
        pr: String,
        #[arg(value_name = "comment-id", allow_negative_numbers = true)]
        comment_id: String,
    },
    #[command(
        about = "receive webhooks only by default; optionally acknowledge or execute commands"
    )]
    Serve {
        #[arg(long, help = "add reactions and replies without model calls")]
        ack_only: bool,
        #[arg(long, help = "run authorized commands under all guards")]
        execute: bool,
    },
    #[command(about = "show local webhook delivery counts and recent metadata")]
    Status {
        #[arg(
            long,
            value_name = "format",
            default_value = "text",
            allow_hyphen_values = true,
            help = "text or json"
        )]
        output_format: String,
    },
}

#[derive(Args)]
#[command(
    about = "check gh auth, Direct runner, providers, optional documentation, and recent token use"
)]
pub(super) struct Doctor {
    #[arg(
        long,
        value_name = "provider/model",
        allow_hyphen_values = true,
        help = "run one isolated correctness probe"
    )]
    model_probe: Option<String>,
    #[arg(long, help = "probe Context7 with a fixed public example")]
    documentation_probe: bool,
    #[arg(
        long,
        help = "load selected ONNX bundle and run a smoke test; explicitly opted-in owner subscription probe"
    )]
    deep: bool,
    #[arg(long, value_name = "names", num_args = 1.., allow_negative_numbers = true, help = "explicit Codex endpoints for --deep; no paid fallback")]
    endpoint: Vec<String>,
}

pub(super) fn validate(path: &[&str], args: &ArgMatches) -> Option<Outcome> {
    match path {
        ["skills", "install" | "uninstall"] => (!matches!(
            value(args, "to"),
            Some("claude" | "opencode" | "codex" | "universal")
        ))
        .then(|| Outcome::error("--to must be claude|opencode|codex|universal")),
        ["auth", "login" | "logout" | "status"] => value(args, "provider")
            .filter(|s| *s != "openai-codex")
            .map(|_| {
                Outcome::stdout(
                    "Unknown auth provider; supported provider: openai-codex\n",
                    1,
                )
            }),
        ["tui"] => {
            let timeout = js_number(value(args, "attach_timeout")?);
            (!(1.0..=3600.0).contains(&timeout) || timeout.fract() != 0.0)
                .then(|| Outcome::error("--attach-timeout must be an integer from 1 to 3600"))
        }
        ["webhook", "serve"] => (flag(args, "ack_only") && flag(args, "execute"))
            .then(|| Outcome::stderr("--ack-only and --execute are mutually exclusive\n", 2)),
        ["webhook", "status"] => (!matches!(value(args, "output_format"), Some("text" | "json")))
            .then(|| Outcome::error("webhook status --output-format must be text or json")),
        ["webhook", "retry"] => {
            let repository = value(args, "repo")?;
            let pr = value(args, "pr")?;
            let comment = value(args, "comment_id")?;
            (!valid_repository(repository)
                || !positive_decimal(pr)
                || js_number(pr) > 9_007_199_254_740_991.0
                || !positive_decimal(comment))
            .then(|| Outcome::error("usage: revu webhook retry <owner/repo> <pr> <comment-id>"))
        }
        _ => None,
    }
}

fn valid_repository(repo: &str) -> bool {
    let Some((owner, name)) = repo.split_once('/') else {
        return false;
    };
    owner.len() <= 39
        && owner
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && owner
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        && (1..=100).contains(&name.len())
        && !matches!(name, "." | "..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}
