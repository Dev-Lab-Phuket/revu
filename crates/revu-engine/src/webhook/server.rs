use std::{io, sync::Mutex, time::Duration};

use tokio::{
    io::{AsyncRead, AsyncReadExt},
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::state::StateDb;

use super::{
    RepositoryIdentity, WebhookMode, WebhookRequest, WebhookResponse, WebhookSecret,
    intake::{self, Admission, Decision, StoreOptions},
    verify_signature,
};

const HANDLING_DEADLINE: Duration = Duration::from_secs(5);
const AUTH_LOG_INTERVAL: Duration = Duration::from_secs(60);

pub struct WebhookOptions {
    pub path: String,
    pub max_body_bytes: usize,
    pub max_queue: u32,
    pub max_queue_per_pr: u32,
    pub mode: WebhookMode,
}

impl Default for WebhookOptions {
    fn default() -> Self {
        Self {
            path: "/github/webhooks".into(),
            max_body_bytes: 1_048_576,
            max_queue: 100,
            max_queue_per_pr: 10,
            mode: WebhookMode::ReceiveOnly,
        }
    }
}

pub struct WebhookHandler {
    options: WebhookOptions,
    secret: WebhookSecret,
    repositories: Vec<RepositoryIdentity>,
    repos_json: String,
    draining: CancellationToken,
    abort: CancellationToken,
    next_auth_log: Mutex<Option<Instant>>,
    log: fn(&str),
    accepted: tokio::sync::Notify,
    owner: Option<String>,
}

impl WebhookHandler {
    pub fn new(
        options: WebhookOptions,
        secret: WebhookSecret,
        repositories: Vec<RepositoryIdentity>,
    ) -> io::Result<Self> {
        if options.max_body_bytes == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid webhook body cap",
            ));
        }
        if options.max_queue == 0 || options.max_queue_per_pr == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid webhook queue cap",
            ));
        }
        let repos_json = serde_json::to_string(
            &repositories
                .iter()
                .map(|r| r.repo.to_ascii_lowercase())
                .collect::<Vec<_>>(),
        )?;
        Ok(Self {
            options,
            secret,
            repositories,
            repos_json,
            draining: CancellationToken::new(),
            abort: CancellationToken::new(),
            next_auth_log: Mutex::new(None),
            log: |_| {},
            accepted: tokio::sync::Notify::new(),
            owner: None,
        })
    }

    pub fn with_log(mut self, log: fn(&str)) -> Self {
        self.log = log;
        self
    }

    pub fn with_owner(mut self, owner: String) -> Self {
        self.owner = Some(owner);
        self
    }

    pub(super) fn body_cap(&self) -> usize {
        self.options.max_body_bytes
    }

    pub fn drain(&self) {
        self.draining.cancel();
    }

    pub fn abort_pending(&self) {
        self.drain();
        self.abort.cancel();
    }

    pub fn route_refusal(&self, req: WebhookRequest<'_>) -> Option<WebhookResponse> {
        let path = req.path.split_once('?').map_or(req.path, |(path, _)| path);
        let answer = WebhookResponse::new;
        if path != self.options.path {
            Some(answer(404, "not found"))
        } else if req.method != "POST" {
            Some(answer(405, "method not allowed"))
        } else if self.draining.is_cancelled() {
            Some(answer(503, "draining"))
        } else {
            None
        }
    }

    pub async fn notified(&self) {
        self.accepted.notified().await;
    }

    pub async fn handle(
        &self,
        state: &Mutex<StateDb>,
        req: WebhookRequest<'_>,
        mut body: impl AsyncRead + Unpin,
    ) -> WebhookResponse {
        self.handle_read(
            state,
            req,
            read_body(&mut body, self.options.max_body_bytes),
        )
        .await
    }

    pub(super) async fn handle_read(
        &self,
        state: &Mutex<StateDb>,
        req: WebhookRequest<'_>,
        read: impl Future<Output = io::Result<Option<Vec<u8>>>>,
    ) -> WebhookResponse {
        let started = Instant::now();
        let answer = WebhookResponse::new;
        if let Some(refusal) = self.route_refusal(req) {
            return refusal;
        }
        let deadline = started + HANDLING_DEADLINE;
        let bytes = tokio::select! {
            biased;
            () = self.abort.cancelled() => return answer(503, "draining"),
            () = tokio::time::sleep_until(deadline) => return self.interrupted(408),
            body = read => match body {
                Ok(Some(bytes)) => bytes,
                Ok(None) => return answer(413, "body too large"),
                Err(_) => return self.interrupted(400),
            },
        };
        if Instant::now() >= deadline {
            return self.interrupted(408);
        }
        if self.draining.is_cancelled() {
            return answer(503, "draining");
        }
        if !req.content_type.is_some_and(is_json) {
            return answer(415, "JSON required");
        }
        if !verify_signature(&bytes, req.signature, &self.secret) {
            let now = Instant::now();
            if let Ok(mut next) = self.next_auth_log.lock()
                && next.is_none_or(|at| at <= now)
            {
                *next = Some(now + AUTH_LOG_INTERVAL);
                drop(next);
                (self.log)("webhook authentication failed");
            }
            return answer(401, "unauthorized");
        }
        let nonempty = |value: &str| {
            !value
                .trim_matches(revu_core::control::js_whitespace)
                .is_empty()
        };
        let (Some(event), Some(id)) = (
            req.event.filter(|v| nonempty(v)),
            req.delivery_id.filter(|v| nonempty(v)),
        ) else {
            return answer(400, "missing envelope");
        };
        let Ok(payload) =
            serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))
        else {
            return answer(400, "invalid JSON");
        };
        let at = crate::cli::poll::now();
        let response = match intake::decide(event, &payload, &self.repositories) {
            Decision::Ping => return answer(200, "ping"),
            Decision::Ignore => return answer(200, "ignored"),
            decision => state.lock().ok().and_then(|mut state| {
                if self.draining.is_cancelled() {
                    return Some(answer(503, "draining"));
                }
                let lost = || {
                    self.drain();
                    answer(503, "draining")
                };
                match decision {
                    Decision::Cancel(key) => intake::cancel(&mut state, &key, &at, self.owner.as_deref())
                        .ok()
                        .map(|changed| match changed {
                            Some(true) => answer(200, "cancelled"),
                            Some(false) => answer(200, "ignored"),
                            None => lost(),
                        }),
                    Decision::Accept(observed) => intake::admit(
                        &mut state,
                        id,
                        &observed,
                        &at,
                        StoreOptions {
                            repositories: &self.repos_json,
                            owner: self.owner.as_deref(),
                            mode: self.options.mode,
                            max_queue: self.options.max_queue,
                            max_queue_per_pr: self.options.max_queue_per_pr,
                        },
                    )
                    .ok()
                    .map(|result| match result {
                        Admission::Duplicate => answer(200, "duplicate"),
                        Admission::Full => answer(503, "queue full"),
                        Admission::Lost => lost(),
                        Admission::Inserted => {
                            if self.options.mode == WebhookMode::ReceiveOnly {
                                let wording = match observed.command.as_str() {
                                    "review" => "run review",
                                    "ultrareview" => "run ultrareview",
                                    "ignore" => "ignore PR",
                                    "fix" => "run fix",
                                    _ => "answer question",
                                };
                                let repo = observed.key.repo.chars().filter(|c| c.is_ascii_alphanumeric() || "_./-".contains(*c)).take(201).collect::<String>().to_ascii_lowercase();
                                let comment: String = observed.key.comment_id.chars().take(32).collect();
                                (self.log)(&format!("would react eyes and {wording} for {repo}#{} comment {comment} (receive-only)", observed.key.pr));
                            }
                            answer(202, "observed")
                        },
                    }),
                    _ => unreachable!(),
                }
            }),
        };
        match response {
            Some(response) => {
                if response.status == 202 && self.options.mode != WebhookMode::ReceiveOnly {
                    self.accepted.notify_one();
                }
                response
            }
            None => {
                (self.log)("webhook database operation failed");
                answer(500, "database failure")
            }
        }
    }

    fn interrupted(&self, status: u16) -> WebhookResponse {
        if self.draining.is_cancelled() {
            WebhookResponse::new(503, "draining")
        } else {
            WebhookResponse::new(status, "incomplete body")
        }
    }
}

pub(super) async fn read_body(
    body: &mut (impl AsyncRead + Unpin),
    cap: usize,
) -> io::Result<Option<Vec<u8>>> {
    let mut bytes = Vec::new();
    let mut buffer = [0u8; 8192];
    loop {
        let available = cap
            .saturating_sub(bytes.len())
            .saturating_add(1)
            .min(buffer.len());
        let count = body.read(&mut buffer[..available]).await?;
        if count == 0 {
            return Ok(Some(bytes));
        }
        if count > cap - bytes.len() {
            return Ok(None);
        }
        bytes.extend_from_slice(&buffer[..count]);
        // Even a perpetually ready reader must not starve the deadline branch.
        tokio::task::consume_budget().await;
    }
}

fn is_json(content_type: &str) -> bool {
    content_type.split(';').next().is_some_and(|value| {
        value
            .trim_end_matches(revu_core::control::js_whitespace)
            .eq_ignore_ascii_case("application/json")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        pin::Pin,
        task::{Context, Poll},
    };

    struct Pending<'a>(&'a std::sync::atomic::AtomicBool);

    impl AsyncRead for Pending<'_> {
        fn poll_read(
            self: Pin<&mut Self>,
            _: &mut Context<'_>,
            _: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<io::Result<()>> {
            Poll::Pending
        }
    }

    impl Drop for Pending<'_> {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }

    #[tokio::test(start_paused = true)]
    async fn service_webhook_body_deadline_drops_pending_read() {
        let state = Mutex::new(StateDb::open(":memory:").unwrap());
        let handler = WebhookHandler::new(
            WebhookOptions::default(),
            WebhookSecret::from_bytes(b"fixture").unwrap(),
            vec![],
        )
        .unwrap();
        let req = WebhookRequest {
            method: "POST",
            path: "/github/webhooks",
            ..Default::default()
        };
        let dropped = std::sync::atomic::AtomicBool::new(false);
        let started = Instant::now();
        let response = handler.handle(&state, req, Pending(&dropped)).await;
        assert_eq!(started.elapsed(), HANDLING_DEADLINE);
        assert!(dropped.load(std::sync::atomic::Ordering::Relaxed));
        assert_eq!(response, WebhookResponse::new(408, "incomplete body"));
        assert_eq!(response.json(), r#"{"outcome":"incomplete body"}"#);
    }
}
