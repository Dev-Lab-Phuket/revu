//! Bounded, loopback-only HTTP transport for typed decisions.

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::Duration;

use reqwest::{Client, Response, Url};
use revu_core::config::parse_decision_http_url;
use serde::Serialize;
use serde_json::{Map, Value};
use tokio::sync::{Semaphore, watch};
use tokio::time::{Instant, timeout};

use super::laya_protocol::normalize_laya_answers;
pub use super::laya_protocol::{DecisionAnswers, DecisionQuestion, DecisionQuestions};

pub type DecisionWarning = Arc<dyn Fn(&str) + Send + Sync>;
pub type DecisionFuture<'a> = Pin<Box<dyn Future<Output = Option<DecisionResult>> + Send + 'a>>;

#[derive(Clone, Debug)]
pub struct DecisionResult {
    pub answers: DecisionAnswers,
    pub latency_ms: f64,
    pub model: Option<String>,
    pub input_tokens: Option<f64>,
    pub truncated: Option<bool>,
}

/// Clones observe the same one-way cancellation signal.
#[derive(Clone)]
pub struct DecisionCancellation(watch::Sender<bool>);

impl Default for DecisionCancellation {
    fn default() -> Self {
        Self(watch::channel(false).0)
    }
}

impl DecisionCancellation {
    pub fn cancel(&self) {
        self.0.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.0.borrow()
    }

    pub async fn cancelled(&self) {
        let _ = self.0.subscribe().wait_for(|cancelled| *cancelled).await;
    }
}

pub trait DecisionClient: Send + Sync {
    fn model(&self) -> &str;
    fn decide<'a>(
        &'a self,
        state: &'a Map<String, Value>,
        questions: &'a DecisionQuestions,
        cancellation: &'a DecisionCancellation,
    ) -> DecisionFuture<'a>;
    fn close(&self) {}
}

pub const HTTP_IN_FLIGHT_LIMIT: usize = 4;

const UNAVAILABLE: &str = "decision backend unavailable";
const TIMED_OUT: &str = "decision backend timed out";

pub struct LayaHttpDecisionClient {
    http: Option<(Client, Url)>,
    deadline: Duration,
    warn: DecisionWarning,
    last_warning: Arc<StdMutex<Option<Instant>>>,
    model: Arc<OnceLock<String>>,
    health: OnceLock<watch::Receiver<bool>>,
    slots: Arc<Semaphore>,
    stopped: DecisionCancellation,
}

impl LayaHttpDecisionClient {
    pub fn new(url: &str, deadline: Duration, warn: DecisionWarning) -> Self {
        let http = parse_decision_http_url(url).and_then(|url| {
            Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .build()
                .ok()
                .map(|client| (client, url))
        });
        Self {
            http,
            deadline,
            warn,
            last_warning: Arc::new(StdMutex::new(None)),
            model: Arc::new(OnceLock::new()),
            health: OnceLock::new(),
            slots: Arc::new(Semaphore::new(HTTP_IN_FLIGHT_LIMIT)),
            stopped: DecisionCancellation::default(),
        }
    }

    async fn health(&self, http: &Client, url: &Url) -> Option<&str> {
        let mut receiver = self
            .health
            .get_or_init(|| {
                let (sender, receiver) = watch::channel(false);
                let model = self.model.clone();
                let request = http.get(url.join("/health").expect("loopback URL"));
                let (deadline, stopped) = (self.deadline, self.stopped.clone());
                let (slots, warn, last_warning) = (
                    self.slots.clone(),
                    self.warn.clone(),
                    self.last_warning.clone(),
                );
                // This shared probe is not owned by any caller's cancellation signal.
                tokio::spawn(async move {
                    let result = tokio::select! {
                        biased;
                        () = stopped.cancelled() => return,
                        result = timeout(deadline, async {
                            let response = request.send().await.ok()?;
                            if !response.status().is_success() {
                                return None;
                            }
                            let body = response.json::<Value>().await.ok()?;
                            if body.get("ok") == Some(&Value::Bool(false)) {
                                return None;
                            }
                            let model = body.get("model")?.as_str()?.trim_matches(revu_core::control::js_whitespace);
                            (!model.is_empty()).then(|| model.to_owned())
                        }) => result,
                    };
                    match result {
                        Ok(Some(name)) => { let _ = model.set(name); }
                        failure => {
                            break_circuit(&slots, &warn, &last_warning, if failure.is_err() { TIMED_OUT } else { UNAVAILABLE });
                        }
                    }
                    sender.send_replace(true);
                });
                receiver
            })
            .clone();
        receiver.wait_for(|done| *done).await.ok()?;
        self.model.get().map(String::as_str)
    }

    async fn request(
        &self,
        state: &Map<String, Value>,
        questions: &DecisionQuestions,
        cancellation: &DecisionCancellation,
    ) -> Option<DecisionResult> {
        let (http, url) = self.http.as_ref()?;
        let _slot = self.slots.acquire().await.ok()?;
        let started = Instant::now();
        let model = self.health(http, url).await?;
        if self.stopped.is_cancelled() || cancellation.is_cancelled() {
            return None;
        }
        #[derive(Serialize)]
        struct Route<'a> {
            state: &'a Map<String, Value>,
            questions: &'a DecisionQuestions,
        }
        let route = http
            .post(url.join("/route").ok()?)
            .json(&Route { state, questions });
        let deadline = Instant::now() + self.deadline;
        let response = tokio::time::timeout_at(deadline, route.send()).await;
        let diagnostic = match response {
            Ok(Ok(response)) if !is_redirect(&response) => {
                if !response.status().is_success() {
                    return None;
                }
                // TypeScript applies the same timer to body reading, but treats body
                // decoding errors (including timeout) as an invalid answer, not a circuit break.
                let body = tokio::time::timeout_at(deadline, response.json::<Value>())
                    .await
                    .ok()?
                    .ok()?;
                return Some(DecisionResult {
                    answers: normalize_laya_answers(&body, questions)?,
                    latency_ms: started.elapsed().as_secs_f64() * 1000.0,
                    model: Some(model.to_owned()),
                    input_tokens: None,
                    truncated: None,
                });
            }
            Ok(_) => UNAVAILABLE,
            Err(_) => TIMED_OUT,
        };
        if !self.stopped.is_cancelled() && !cancellation.is_cancelled() {
            break_circuit(&self.slots, &self.warn, &self.last_warning, diagnostic);
        }
        None
    }
}

fn break_circuit(
    slots: &Semaphore,
    warn: &DecisionWarning,
    last_warning: &StdMutex<Option<Instant>>,
    message: &str,
) {
    // Drain admission without cancelling independent routes already in flight.
    slots.close();
    let mut last = last_warning.lock().unwrap();
    let now = Instant::now();
    if last.is_none_or(|time| now.duration_since(time) >= Duration::from_secs(60)) {
        *last = Some(now);
        drop(last);
        warn(message);
    }
}

fn is_redirect(response: &Response) -> bool {
    matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308)
}

impl Drop for LayaHttpDecisionClient {
    fn drop(&mut self) {
        self.close();
    }
}

impl DecisionClient for LayaHttpDecisionClient {
    fn model(&self) -> &str {
        self.model.get().map_or("laya-http", String::as_str)
    }

    fn decide<'a>(
        &'a self,
        state: &'a Map<String, Value>,
        questions: &'a DecisionQuestions,
        cancellation: &'a DecisionCancellation,
    ) -> DecisionFuture<'a> {
        Box::pin(async move {
            tokio::select! {
                biased;
                () = cancellation.cancelled() => None,
                () = self.stopped.cancelled() => None,
                result = self.request(state, questions, cancellation) => {
                    if cancellation.is_cancelled() || self.stopped.is_cancelled() { None } else { result }
                },
            }
        })
    }

    fn close(&self) {
        self.stopped.cancel();
        self.slots.close();
    }
}
