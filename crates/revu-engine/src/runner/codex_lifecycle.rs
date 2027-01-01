//! Task-scoped credentials and affinity; per-attempt subscription lease.

use std::{sync::Arc, time::Duration};

use serde_json::Value;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::{
    codex_adapter::{Attempt, AttemptError},
    codex_admission::{
        AdmissionError, ProviderFailure, SubscriptionCoordinator, SubscriptionLease,
    },
    codex_credentials::{CodexCredentialSnapshot, CodexCredentialStore},
    codex_refresh::{CodexAuthTask, RefreshError},
    codex_response::{NativeResponse, ResponseError},
    codex_route::CodexHost,
    codex_secrets::CodexSecrets,
    codex_sse::StreamError,
    contracts::{RunError, RunLimit},
    deadline::{RequestDeadline, retry_wait},
    http::{HttpClient, TransportError},
    retry::{RetryDecision, RetryPolicy, RetryReason},
    routing::Route,
    usage::UsageAccumulator,
};
use crate::state::subscription::unix_ms;

pub struct CodexTask {
    http: Arc<HttpClient>,
    store: CodexCredentialStore,
    auth: CodexAuthTask,
    coordinator: SubscriptionCoordinator,
    secrets: CodexSecrets,
    session: String,
}

impl CodexTask {
    pub fn new(host: &CodexHost, route: &Route, http: Arc<HttpClient>) -> Result<Self, RunError> {
        let store = host.store(route.endpoint()).map_err(|_| auth_failure())?;
        let coordinator = host
            .coordinator(route.endpoint(), &store)
            .map_err(|error| {
                if !store.prepare(false).unwrap_or(true) {
                    auth_failure()
                } else {
                    error.into()
                }
            })?;
        let mut session = [0u8; 16];
        getrandom::fill(&mut session)
            .map_err(|_| TransportError::Protocol("Codex session unavailable"))?;
        Ok(Self {
            auth: CodexAuthTask::new(store.clone(), Arc::clone(&http)),
            store,
            coordinator,
            http,
            secrets: CodexSecrets::default(),
            session: session.iter().map(|b| format!("{b:02x}")).collect(),
        })
    }

    pub fn session(&self) -> &str {
        &self.session
    }

    fn remember(secrets: &mut CodexSecrets, snapshot: &CodexCredentialSnapshot) {
        let c = &snapshot.credentials;
        secrets.observe(&c.access, &c.refresh, c.account_id.as_deref());
    }

    fn remember_current(&mut self) -> Result<(), RunError> {
        if let Some(snapshot) = self.store.snapshot().map_err(|_| auth_failure())? {
            Self::remember(&mut self.secrets, &snapshot);
        }
        Ok(())
    }

    pub async fn complete(
        &mut self,
        turn: CodexTurn<'_>,
        usage: &mut UsageAccumulator,
    ) -> Result<NativeResponse, RunError> {
        let CodexTurn {
            route,
            body,
            deadline,
            reserved_deadline,
            cancel,
            retries: allow_retries,
            on_retry,
            on_protocol,
        } = turn;
        // Credentials are task-scoped, including the reserved final answer. A
        // refresh started during exploration must not poison that answer just
        // because the earlier exploration deadline passes during rotation.
        let auth_deadline = reserved_deadline.unwrap_or(deadline);
        let mut retries = 0;
        check(deadline, cancel)?;
        self.remember_current()?;
        let current = self
            .auth
            .acquire(auth_deadline, cancel)
            .await
            .map_err(|error| auth_or_interrupt(error, auth_deadline, cancel))?;
        Self::remember(&mut self.secrets, &current);
        loop {
            let (mut lease, mut current) =
                admit_with_credentials(&self.coordinator, &self.store, deadline, cancel).await?;
            let mut now_ms = self.http.codex_retry_now_ms();
            if current.credentials.expires <= now_ms as f64 {
                lease.release()?;
                Self::remember(&mut self.secrets, &current);
                let refreshed = self
                    .auth
                    .acquire(auth_deadline, cancel)
                    .await
                    .map_err(|error| auth_or_interrupt(error, auth_deadline, cancel))?;
                Self::remember(&mut self.secrets, &refreshed);
                (lease, current) =
                    admit_with_credentials(&self.coordinator, &self.store, deadline, cancel)
                        .await
                        .map_err(|error| match error {
                            RunError::SubscriptionAdmission(_) => {
                                check(deadline, cancel).err().unwrap_or_else(auth_failure)
                            }
                            error => error,
                        })?;
                now_ms = self.http.codex_retry_now_ms();
                if current.credentials.expires <= now_ms as f64 {
                    return Err(auth_failure());
                }
            }
            Self::remember(&mut self.secrets, &current);
            let request_timeout = Duration::from_millis(
                route.endpoint()["request_timeout_ms"]
                    .as_u64()
                    .unwrap_or(300_000),
            );
            let result = Attempt {
                body,
                credentials: &current.credentials,
                secrets: &self.secrets,
                now_ms,
                deadline: RequestDeadline::new(Instant::now(), deadline, request_timeout),
                cancel,
            }
            .send(&self.http)
            .await;
            let result = match result {
                Ok(response) => {
                    let interruption = check(deadline, cancel).err();
                    if let Some(error) = interruption {
                        usage.add_partial_native(&response.usage);
                        return Err(error);
                    }
                    if let Err(error) = lease.release() {
                        usage.add_partial_native(&response.usage);
                        return Err(error.into());
                    }
                    return Ok(response);
                }
                Err(failure) => failure,
            };
            if let AttemptError::Response(ResponseError::Stream(error)) = &result.error
                && let Some(report) = on_protocol
            {
                report(*error);
            }
            if result.measured {
                usage.add_partial_native(&result.usage);
            } else {
                usage.mark_uncertain();
            }
            if let AttemptError::Response(ResponseError::Provider(ProviderFailure::Exhausted {
                classification,
                reset,
            })) = &result.error
            {
                // Publication is bounded and must drain before releasing the request lease.
                lease
                    .observe_exhaustion(
                        *classification,
                        *reset,
                        unix_ms(),
                        Duration::from_secs(1),
                        &CancellationToken::new(),
                    )
                    .await?;
            }
            // Release before another inference can contend; cleanup cannot replace the attempt error.
            let _ = lease.release();
            let failure = match &result.error {
                AttemptError::Response(ResponseError::Provider(failure)) => Some(*failure),
                _ => None,
            };
            if allow_retries && failure == Some(ProviderFailure::Auth) {
                if self.auth.reactive_refresh_used() {
                    let _ = self.auth.rejected(&current, auth_deadline, cancel).await;
                    return Err(auth_failure());
                }
                check(deadline, cancel)?;
                self.remember_current()?;
                let refreshed = self
                    .auth
                    .rejected(&current, auth_deadline, cancel)
                    .await
                    .map_err(|error| auth_or_interrupt(error, auth_deadline, cancel))?;
                Self::remember(&mut self.secrets, &refreshed);
                if let Some(report) = on_retry {
                    report(RetryReason::AuthenticationRefresh);
                }
                continue;
            }
            let error = run_error(result.error);
            let RunError::Transport(ref transport_error) = error else {
                return Err(error);
            };
            if cancel.is_cancelled() {
                return Err(RunError::Aborted);
            }
            let now = Instant::now();
            let (decision, reason) = RetryPolicy::decide_codex(
                allow_retries,
                transport_error,
                failure,
                retries,
                deadline.saturating_duration_since(now),
                result.retry_after,
                fastrand::f64,
            );
            if let (Some(report), Some(reason)) = (on_retry, reason) {
                report(reason);
            }
            match decision
                .for_deadline(now, reserved_deadline, cancel)
                .await?
            {
                RetryDecision::ReturnError | RetryDecision::RetryAfterExceedsDeadline(_) => {
                    return Err(error);
                }
                RetryDecision::Deadline => return Err(RunError::Limit(RunLimit::Timeout)),
                RetryDecision::Wait(delay) => {
                    retry_wait(delay, cancel)
                        .await
                        .map_err(|_| RunError::Aborted)?;
                    // Do not begin another exploration retry after its cutoff,
                    // even though credential acquisition has a later deadline.
                    if reserved_deadline.is_some() {
                        check(deadline, cancel)?;
                    }
                    retries += 1;
                    self.remember_current()?;
                    let refreshed = self
                        .auth
                        .acquire(auth_deadline, cancel)
                        .await
                        .map_err(|error| auth_or_interrupt(error, auth_deadline, cancel))?;
                    Self::remember(&mut self.secrets, &refreshed);
                }
            }
        }
    }
}

pub struct CodexTurn<'a> {
    pub route: &'a Route,
    pub body: &'a Value,
    pub deadline: Instant,
    pub reserved_deadline: Option<Instant>,
    pub cancel: &'a CancellationToken,
    pub retries: bool,
    pub on_retry: Option<&'a (dyn Fn(RetryReason) + Sync)>,
    pub on_protocol: Option<&'a (dyn Fn(StreamError) + Sync)>,
}

fn check(deadline: Instant, cancel: &CancellationToken) -> Result<(), RunError> {
    if cancel.is_cancelled() {
        Err(RunError::Aborted)
    } else if Instant::now() >= deadline {
        Err(RunError::Limit(RunLimit::Timeout))
    } else {
        Ok(())
    }
}

async fn admit_with_credentials<'a>(
    coordinator: &'a SubscriptionCoordinator,
    store: &CodexCredentialStore,
    deadline: Instant,
    cancel: &CancellationToken,
) -> Result<(SubscriptionLease<'a>, CodexCredentialSnapshot), RunError> {
    check(deadline, cancel)?;
    let lease = coordinator
        .admit(deadline.saturating_duration_since(Instant::now()), cancel)
        .await
        .map_err(|error| match error {
            AdmissionError::Aborted => RunError::Aborted,
            AdmissionError::Busy if Instant::now() >= deadline => {
                RunError::Limit(RunLimit::Timeout)
            }
            error => error.into(),
        })?;
    check(deadline, cancel)?;
    let current = store
        .snapshot()
        .map_err(|_| auth_failure())?
        .ok_or_else(auth_failure)?;
    Ok((lease, current))
}

fn auth_or_interrupt(
    error: RefreshError,
    deadline: Instant,
    cancel: &CancellationToken,
) -> RunError {
    check(deadline, cancel).err().unwrap_or(match error {
        RefreshError::SaveRotation => RunError::CodexRotationSave,
        _ => auth_failure(),
    })
}

fn auth_failure() -> RunError {
    RunError::CodexAuth
}

fn run_error(error: AttemptError) -> RunError {
    match error {
        AttemptError::Http(TransportError::Aborted)
        | AttemptError::Response(ResponseError::Stream(StreamError::Aborted)) => RunError::Aborted,
        AttemptError::Http(error) => error.into(),
        AttemptError::Response(ResponseError::Provider(ProviderFailure::Auth)) => auth_failure(),
        AttemptError::Response(ResponseError::Provider(ProviderFailure::Exhausted {
            classification,
            ..
        })) => RunError::CodexExhausted(classification),
        AttemptError::Response(ResponseError::Provider(ProviderFailure::RateLimited(_))) => {
            TransportError::Protocol("Codex request rate_limit").into()
        }
        AttemptError::Response(ResponseError::Provider(ProviderFailure::Transient)) => {
            TransportError::Protocol("Codex request provider_transient").into()
        }
        AttemptError::Response(ResponseError::Provider(ProviderFailure::Http(status))) => {
            TransportError::Http {
                status,
                retry_after: None,
            }
            .into()
        }
        AttemptError::Response(ResponseError::Stream(StreamError::Size)) => {
            TransportError::Protocol("Codex request size").into()
        }
        AttemptError::Response(
            ResponseError::Stream(StreamError::Policy) | ResponseError::CredentialEcho,
        ) => TransportError::Protocol("Codex request policy").into(),
        AttemptError::Response(ResponseError::Incomplete) => {
            TransportError::Protocol("Codex response incomplete").into()
        }
        AttemptError::Response(_) => TransportError::Protocol("Codex request protocol").into(),
    }
}
