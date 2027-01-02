use super::repo_name;
use crate::input::git::kill_process_group;
use revu_core::child_env::{ChildEnv, checkout_command, sanitized_git_env};
use serde_json::{Value, json};
use std::{
    ffi::OsString, future::Future, path::Path, pin::Pin, process::Stdio, sync::Arc, time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWriteExt},
    process::Command,
};
pub use tokio_util::sync::CancellationToken as Cancellation;

const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, thiserror::Error)]
pub enum GhError {
    #[error("invalid {0}")]
    Invalid(&'static str),
    #[error("gh malformed response: {0}")]
    Malformed(&'static str),
    #[error("GitHub write not dispatched: {0}")]
    NotDispatched(Box<GhError>),
    #[error("aborted")]
    Cancelled,
    #[error("gh timed out after {0}ms")]
    Timeout(u128),
    #[error("gh exceeded the output limit")]
    OutputLimit,
    #[error("{0}")]
    Failed(&'static str),
    #[error("gh failed (exit {code}): {detail}")]
    Exit { code: i32, detail: String },
    #[error(
        "partial GitHub mutation: {effect} may already exist and state remains unadvanced: {source}"
    )]
    Partial {
        effect: &'static str,
        source: Box<GhError>,
    },
    #[error(transparent)]
    AppToken(crate::github_app::AppTokenError),
    #[error("GitHub App {method} {path} failed: HTTP {status}")]
    AppHttp {
        method: &'static str,
        path: String,
        status: u16,
    },
}

impl GhError {
    pub(crate) fn is_request_failure(&self) -> bool {
        !matches!(
            self,
            Self::Malformed(_)
                | Self::OutputLimit
                | Self::Invalid(_)
                | Self::NotDispatched(_)
                | Self::Cancelled
        )
    }

    pub fn not_dispatched(&self) -> bool {
        matches!(self, Self::NotDispatched(_))
    }
    /// Whether GitHub refused to resolve a thread. Only a completed `gh` call can
    /// say so: timeouts, rejected credentials, token acquisition and other
    /// pre-dispatch failures must remain retryable.
    pub(crate) fn resolve_denied(&self) -> bool {
        let Self::Exit { detail, .. } = self else {
            return false;
        };
        let text = detail.to_lowercase();
        !["rate limit", "secondary rate", "abuse detection"]
            .iter()
            .any(|term| text.contains(term))
            && [
                "http 403",
                "resource not accessible by",
                "have the correct permissions",
                "have permission",
                "cannot resolve",
                "forbidden",
                "not permitted",
            ]
            .iter()
            .any(|term| text.contains(term))
    }
    pub(super) fn before_dispatch(self, write: bool) -> Self {
        if write {
            Self::NotDispatched(Box::new(self))
        } else {
            self
        }
    }
}

pub type Operation<'a, T> = Pin<Box<dyn Future<Output = Result<T, GhError>> + Send + 'a>>;

pub trait TokenSource: Send + Sync {
    fn token<'a>(&'a self, repo: &'a str) -> Operation<'a, String>;
    fn login(&self) -> Operation<'_, String> {
        Box::pin(async {
            Err(GhError::Failed(
                "GitHub App current user identity is not configured",
            ))
        })
    }
}

#[derive(Clone, Copy, Default)]
pub struct WriteOptions<'a> {
    pub cancellation: Option<&'a Cancellation>,
    pub before_write: Option<&'a (dyn Fn() -> Operation<'a, ()> + Sync)>,
}

pub struct Gh {
    bin: OsString,
    pub(super) env: ChildEnv,
    pub(super) app: Option<Arc<dyn TokenSource>>,
    pub(super) default_repo: Option<String>,
    timeout: Duration,
    user: tokio::sync::OnceCell<String>,
    #[cfg(feature = "test-support")]
    pub(super) test_artifact_zip_limit: Option<usize>,
}

pub(super) struct Request<'a, 'op> {
    pub args: &'a [&'a str],
    pub repo: Option<&'a str>,
    pub cwd: Option<&'a Path>,
    pub input: Option<Vec<u8>>,
    pub write: Option<WriteOptions<'op>>,
    pub cancel: Option<&'op Cancellation>,
    pub output_limit: Option<usize>,
}

impl<'a, 'op> Request<'a, 'op> {
    pub fn new(args: &'a [&'a str], repo: Option<&'a str>) -> Self {
        Self {
            args,
            repo,
            cwd: None,
            input: None,
            write: None,
            cancel: None,
            output_limit: None,
        }
    }
}

impl Gh {
    pub fn new(bin: impl Into<OsString>, env: &ChildEnv) -> Self {
        Self {
            bin: bin.into(),
            env: sanitized_git_env(env),
            app: None,
            default_repo: None,
            timeout: TIMEOUT,
            user: Default::default(),
            #[cfg(feature = "test-support")]
            test_artifact_zip_limit: None,
        }
    }

    pub fn app(
        mut self,
        source: Arc<dyn TokenSource>,
        default_repo: Option<&str>,
    ) -> Result<Self, GhError> {
        self.app = Some(source);
        self.default_repo = default_repo.map(repo_name).transpose()?;
        self.user = Default::default();
        self.env.retain(|key, _| {
            ![
                "GH_HOST",
                "GH_CONFIG_DIR",
                "GH_REPO",
                "GH_TOKEN",
                "GITHUB_TOKEN",
                "GH_ENTERPRISE_TOKEN",
                "GITHUB_ENTERPRISE_TOKEN",
            ]
            .iter()
            .any(|name| key == *name)
        });
        Ok(self)
    }

    pub fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub async fn current_user(&self) -> Result<String, GhError> {
        self.user
            .get_or_try_init(|| async {
                let user = if let Some(app) = &self.app {
                    app.login().await?
                } else {
                    self.exec(Request::new(&["api", "user", "--jq", ".login"], None))
                        .await?
                };
                if user.trim().is_empty() {
                    return Err(GhError::Failed("gh current user login is empty"));
                }
                Ok(user.trim().to_owned())
            })
            .await
            .cloned()
    }

    pub async fn check(&self) -> Result<&'static str, GhError> {
        self.exec(Request::new(&["--version"], None)).await?;
        if self.app.is_some() {
            return Ok("gh transport ok");
        }
        self.exec(Request::new(&["auth", "status"], None)).await?;
        Ok("gh ok")
    }

    pub(crate) async fn graphql<'op>(
        &self,
        repo: &str,
        query: &str,
        variables: Value,
        write: Option<WriteOptions<'op>>,
        cancel: Option<&'op Cancellation>,
    ) -> Result<Value, GhError> {
        let mut request = Request::new(&["api", "graphql", "--input", "-"], Some(repo));
        request.input = Some(
            json!({"query":query,"variables":variables})
                .to_string()
                .into_bytes(),
        );
        request.write = write;
        request.cancel = cancel;
        let raw = self.exec(request).await?;
        let value = super::json(&raw, "GraphQL")?;
        if !value.is_object()
            || value
                .get("errors")
                .is_some_and(|errors| errors.as_array().is_none_or(|errors| !errors.is_empty()))
        {
            return Err(GhError::Failed("gh GraphQL returned errors"));
        }
        Ok(value)
    }

    pub(super) async fn mutation(
        &self,
        repo: &str,
        endpoint: &str,
        method: &str,
        value: Option<Value>,
        options: WriteOptions<'_>,
    ) -> Result<String, GhError> {
        let mut args = vec!["api", endpoint, "--method", method];
        if value.is_some() {
            args.extend(["--input", "-"]);
        }
        let mut request = Request::new(&args, Some(repo));
        request.input = value.map(|value| value.to_string().into_bytes());
        request.write = Some(options);
        self.exec(request).await
    }

    pub(super) fn exec(
        &self,
        request: Request<'_, '_>,
    ) -> impl Future<Output = Result<String, GhError>> {
        self.exec_with(request, |bytes| {
            String::from_utf8(bytes).map_err(|_| GhError::Malformed("non-UTF-8 output"))
        })
    }

    pub(super) fn exec_bytes(
        &self,
        request: Request<'_, '_>,
    ) -> impl Future<Output = Result<Vec<u8>, GhError>> {
        self.exec_with(request, Ok)
    }

    pub(super) async fn app_token(app: &dyn TokenSource, repo: &str) -> Result<String, GhError> {
        let repo = repo_name(repo)?;
        let token = app.token(&repo).await.map_err(|error| match error {
            GhError::AppToken(safe) => safe.into_inner(),
            // Third-party token suppliers may include credentials in errors.
            _ => GhError::Failed("GitHub App token acquisition failed"),
        })?;
        let valid = !token.trim().is_empty() && !revu_core::control::has_ascii_control(&token);
        let invalid = GhError::Failed("GitHub App auth token supplier returned an invalid token");
        valid.then_some(token).ok_or(invalid)
    }

    async fn exec_with<T>(
        &self,
        request: Request<'_, '_>,
        decode: impl FnOnce(Vec<u8>) -> Result<T, GhError>,
    ) -> Result<T, GhError> {
        let write = request.write.is_some();
        let options = request.write.unwrap_or_default();
        let cancel = options.cancellation.or(request.cancel);
        let pre = |error: GhError| error.before_dispatch(write);
        let token = cancellable(cancel, async {
            match (&self.app, request.repo) {
                (Some(app), Some(repo)) => Self::app_token(app.as_ref(), repo).await.map(Some),
                (Some(_), None) if request.args != ["--version"] => Err(GhError::Failed(
                    "GitHub App auth requires a repo for gh transport",
                )),
                _ => Ok(None),
            }
        })
        .await
        .map_err(pre)?;
        let resolve = |cwd: &Path| checkout_command(&self.bin, &self.env, cwd);
        let mut cmd = request
            .cwd
            .map_or_else(|| resolve(&std::env::current_dir().ok()?), resolve)
            .map_or_else(|| Command::new(""), Command::from);
        cmd.process_group(0).kill_on_drop(true);
        if let Some(token) = &token {
            cmd.env("GH_TOKEN", token).env("GITHUB_TOKEN", token);
            // Keep GitHub credentials on github.com even when the checkout or
            // gh's default config has an Enterprise host.
            if request.args.first() == Some(&"api") {
                cmd.args(request.args).args(["--hostname", "github.com"]);
            } else {
                if request.args == ["pr", "view", "--json", "number", "--jq", ".number"]
                    && let Some(repo) = request.repo
                {
                    cmd.env("GH_REPO", format!("github.com/{repo}"));
                }
                let mut next_is_repo = false;
                for arg in request.args {
                    if next_is_repo {
                        cmd.arg(format!("github.com/{arg}"));
                    } else {
                        cmd.arg(arg);
                    }
                    next_is_repo = matches!(*arg, "--repo" | "-R");
                }
            }
        } else {
            cmd.args(request.args);
        }
        cmd.stdin(if request.input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        });
        cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
        if let Some(before_write) = options.before_write {
            cancellable(cancel, async {
                before_write()
                    .await
                    .map_err(|_| GhError::Failed("beforeWrite rejected"))
            })
            .await
            .map_err(pre)?;
        }
        // Final lifecycle fence: no await or user code between this check and spawn.
        if cancel.is_some_and(Cancellation::is_cancelled) {
            return Err(pre(GhError::Cancelled));
        }
        if cmd.as_std().get_program().is_empty() {
            return Err(pre(GhError::Failed("could not launch gh")));
        }
        let mut child = cmd
            .spawn()
            .map_err(|_| pre(GhError::Failed("could not launch gh")))?;
        let mut group = Group(child.id());
        let stdout = child.stdout.take().expect("piped stdout");
        let stderr = child.stderr.take().expect("piped stderr");
        let stdin = child.stdin.take();
        let cap = request.output_limit;
        let result = cancellable(cancel, async {
            tokio::time::timeout(self.timeout, async {
                let write_input = async {
                    if let (Some(mut pipe), Some(input)) = (stdin, request.input) {
                        pipe.write_all(&input)
                            .await
                            .map_err(|_| GhError::Failed("gh stdin failed"))?;
                    }
                    Ok(())
                };
                let (stdout, stderr, status, ()) = tokio::try_join!(
                    collect(stdout, cap),
                    collect(stderr, cap),
                    async {
                        child
                            .wait()
                            .await
                            .map_err(|_| GhError::Failed("could not wait for gh"))
                    },
                    write_input,
                )?;
                if !status.success() {
                    let raw =
                        String::from_utf8_lossy(if stderr.is_empty() { &stdout } else { &stderr });
                    let redacted = if let Some(token) = &token {
                        raw.replace(token, "[redacted]")
                    } else {
                        raw.into_owned()
                    };
                    return Err(GhError::Exit {
                        code: status.code().unwrap_or(-1),
                        detail: redacted.chars().take(8_000).collect(),
                    });
                }
                Ok(stdout)
            })
            .await
            .map_err(|_| GhError::Timeout(self.timeout.as_millis()))?
        })
        .await;
        group.stop();
        let _ = child.start_kill();
        let _ = child.wait().await;
        result.and_then(decode)
    }
}

pub(super) async fn cancellable<T>(
    cancel: Option<&Cancellation>,
    work: impl Future<Output = Result<T, GhError>>,
) -> Result<T, GhError> {
    match cancel {
        None => work.await,
        Some(cancel) => {
            tokio::select! { biased; _ = cancel.cancelled() => Err(GhError::Cancelled), result = work => result }
        }
    }
}

async fn collect(
    mut pipe: impl AsyncRead + Unpin,
    limit: Option<usize>,
) -> Result<Vec<u8>, GhError> {
    let mut data = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let count = pipe
            .read(&mut buf)
            .await
            .map_err(|_| GhError::Failed("could not read gh output"))?;
        if count == 0 {
            return Ok(data);
        }
        if limit.is_some_and(|limit| count > limit.saturating_sub(data.len())) {
            return Err(GhError::OutputLimit);
        }
        data.extend_from_slice(&buf[..count]);
        // A continuously writable child must not starve cancellation or deadlines.
        tokio::task::yield_now().await;
    }
}

struct Group(Option<u32>);
impl Group {
    fn stop(&mut self) {
        if let Some(pid) = self.0.take() {
            kill_process_group(pid);
        }
    }
}
impl Drop for Group {
    fn drop(&mut self) {
        self.stop();
    }
}
