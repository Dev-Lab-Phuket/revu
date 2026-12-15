//! Verified lazy loading and single-slot inference for local typed decisions.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};
use tokio::sync::{Semaphore, watch};

use super::decision::{
    DecisionCancellation, DecisionClient, DecisionFuture, DecisionResult, DecisionWarning,
};
use super::laya_bundle::{BundleStatus, VerifiedBundle, inspect_bundle};
use super::laya_protocol::{DecisionQuestion, DecisionQuestions, normalize_native_answers};

pub const COMPILED_ONNX_UNSUPPORTED: &str =
    "ONNX decisions are unsupported in compiled revu binaries; run the source/npm CLI instead.";
pub const UNAVAILABLE: &str =
    "decision ONNX backend unavailable; verify ONNX bundle setup and SDK import";
const INFERENCE_TIMEOUT: &str = "decision ONNX inference timed out";

pub fn onnx_available() -> Result<(), &'static str> {
    if cfg!(feature = "onnx") {
        Ok(())
    } else {
        Err(COMPILED_ONNX_UNSUPPORTED)
    }
}

pub struct NativeOutput {
    pub body: Value,
    pub input_tokens: Option<usize>,
}

pub trait NativeSession: Send {
    fn infer(
        &mut self,
        state: &Map<String, Value>,
        questions: &DecisionQuestions,
    ) -> Result<NativeOutput, String>;

    fn close(&mut self) -> Result<(), String> {
        Ok(())
    }
}

type NativeLoad = fn(&VerifiedBundle, usize) -> Result<Box<dyn NativeSession>, String>;

pub type SessionLoader =
    Arc<dyn Fn(&VerifiedBundle, usize) -> Result<Box<dyn NativeSession>, String> + Send + Sync>;

pub fn onnx_runtime_available() -> Result<(), &'static str> {
    onnx_available()?;
    #[cfg(feature = "onnx")]
    if !super::decision_onnx_native::runtime_available() {
        return Err("local ONNX Runtime library unavailable");
    }
    Ok(())
}

pub fn native_loader() -> Result<SessionLoader, &'static str> {
    // Keep just the native adapter conditional; the client and diagnostics are always built.
    let adapters: &[NativeLoad] = &[
        #[cfg(feature = "onnx")]
        super::decision_onnx_native::load,
    ];
    adapters
        .first()
        .map(|&load| Arc::new(load) as SessionLoader)
        .ok_or(COMPILED_ONNX_UNSUPPORTED)
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct OnnxOptions {
    pub model_dir: Option<PathBuf>,
    pub is_default_dir: bool,
    pub threads: usize,
    pub timeout: Duration,
    pub load_timeout: Duration,
}

impl Default for OnnxOptions {
    fn default() -> Self {
        Self {
            model_dir: None,
            is_default_dir: true,
            threads: 4,
            timeout: Duration::from_millis(1500),
            load_timeout: Duration::from_secs(60),
        }
    }
}

struct OwnedSession(Option<Box<dyn NativeSession>>);

impl OwnedSession {
    fn close(&mut self) -> Result<(), String> {
        self.0.take().map_or(Ok(()), |mut session| session.close())
    }
}

impl Drop for OwnedSession {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[derive(Default)]
struct State {
    started: bool,
    stopped: bool,
    session: Option<OwnedSession>,
    last_timeout: Option<Instant>,
}

struct Shared {
    options: OnnxOptions,
    loader: SessionLoader,
    warn: DecisionWarning,
    state: Mutex<State>,
    model: OnceLock<(String, usize)>,
    loaded: watch::Sender<bool>,
    stopped: DecisionCancellation,
    slot: Arc<Semaphore>,
}

impl Shared {
    fn stop(&self, diagnostic: Option<&str>) -> Result<(), String> {
        let session = {
            let mut state = self.state.lock().expect("ONNX state lock");
            if state.stopped {
                return Ok(());
            }
            state.stopped = true;
            state.session.take()
        };
        if let Some(message) = diagnostic {
            (self.warn)(message);
        }
        self.stopped.cancel();
        self.slot.close();
        session.map_or(Ok(()), |mut session| session.close())
    }

    fn unavailable(&self) {
        let _ = self.stop(Some(UNAVAILABLE));
    }

    fn warn_timeout(&self) {
        let mut state = self.state.lock().expect("ONNX state lock");
        if state.stopped
            || state
                .last_timeout
                .is_some_and(|at| at.elapsed() < Duration::from_secs(60))
        {
            return;
        }
        state.last_timeout = Some(Instant::now());
        drop(state);
        (self.warn)(INFERENCE_TIMEOUT);
    }

    async fn load(self: Arc<Self>) {
        let started = tokio::time::Instant::now();
        let worker = Arc::clone(&self);
        let work = tokio::task::spawn_blocking(move || {
            let BundleStatus::Valid(bundle) = inspect_bundle(
                worker.options.model_dir.as_deref(),
                worker.options.is_default_dir,
            ) else {
                return None;
            };
            if worker.stopped.is_cancelled() {
                return None;
            }
            let session = (worker.loader)(&bundle, worker.options.threads).ok()?;
            Some((OwnedSession(Some(session)), bundle))
        });
        let Ok(Ok(Some((session, bundle)))) =
            tokio::time::timeout_at(started + self.options.load_timeout, work).await
        else {
            // Dropping the handle does not abort native work. Its output owns the
            // session and closes it even if it arrives after the deadline.
            self.unavailable();
            return;
        };
        let mut state = self.state.lock().expect("ONNX state lock");
        if state.stopped {
            return;
        }
        if started.elapsed() >= self.options.load_timeout {
            drop(state);
            self.unavailable();
            return;
        }
        let manifest = bundle.manifest();
        let _ = self
            .model
            .set((manifest.model_id.clone(), manifest.max_len));
        state.session = Some(session);
        self.loaded.send_replace(true);
    }

    async fn wait_loaded(self: &Arc<Self>) -> Option<&(String, usize)> {
        let mut ready = self.loaded.subscribe();
        {
            let mut state = self.state.lock().expect("ONNX state lock");
            if state.stopped {
                return None;
            }
            if !state.started {
                state.started = true;
                tokio::spawn(Arc::clone(self).load());
            }
        }
        ready.wait_for(|ready| *ready).await.ok()?;
        self.model.get()
    }
}

pub struct LayaOnnxDecisionClient(Arc<Shared>);

impl LayaOnnxDecisionClient {
    pub fn new(options: OnnxOptions, loader: SessionLoader, warn: DecisionWarning) -> Self {
        Self(Arc::new(Shared {
            options,
            loader,
            warn,
            state: Mutex::default(),
            model: OnceLock::new(),
            loaded: watch::channel(false).0,
            stopped: DecisionCancellation::default(),
            slot: Arc::new(Semaphore::new(1)),
        }))
    }

    pub fn try_close(&self) -> Result<(), String> {
        self.0.stop(None)
    }

    async fn request(
        &self,
        state: &Map<String, Value>,
        questions: &DecisionQuestions,
        cancellation: &DecisionCancellation,
    ) -> Option<DecisionResult> {
        let shared = &self.0;
        let (model, max_len) = shared.wait_loaded().await?;
        let started = tokio::time::Instant::now();
        let deadline = started + shared.options.timeout;
        let permit = tokio::time::timeout_at(deadline, Arc::clone(&shared.slot).acquire_owned())
            .await
            .ok()?
            .ok()?;
        if cancellation.is_cancelled()
            || shared.stopped.is_cancelled()
            || tokio::time::Instant::now() >= deadline
        {
            return None;
        }
        let mut session = shared
            .state
            .lock()
            .expect("ONNX state lock")
            .session
            .take()?;
        let state = state.clone();
        let questions = questions.clone();
        let worker = Arc::clone(shared);
        let cancellation = cancellation.clone();
        let work = tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let answers = if !worker.stopped.is_cancelled()
                && !cancellation.is_cancelled()
                && tokio::time::Instant::now() < deadline
            {
                let raw = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    session
                        .0
                        .as_mut()
                        .expect("loaded session")
                        .infer(&state, &questions)
                }))
                .ok()
                .and_then(Result::ok);
                let answers = raw.and_then(|raw| {
                    Some((
                        normalize_native_answers(&raw.body, &questions)?,
                        raw.input_tokens,
                    ))
                });
                if cancellation.is_cancelled()
                    || worker.stopped.is_cancelled()
                    || tokio::time::Instant::now() >= deadline
                {
                    // This request already fell back. Keep the session for the
                    // next caller, even if this native result was invalid.
                    None
                } else {
                    if answers.is_none() {
                        worker.unavailable();
                        let _ = session.close();
                    }
                    answers
                }
            } else {
                None
            };
            // Make both failure and ownership visible before the next waiter.
            let mut state = worker.state.lock().expect("ONNX state lock");
            if !state.stopped {
                state.session = Some(session);
            }
            answers
        });
        let (answers, input_tokens) = match tokio::time::timeout_at(deadline, work).await {
            Ok(Ok(Some(result))) if tokio::time::Instant::now() < deadline => result,
            result if result.is_err() || tokio::time::Instant::now() >= deadline => {
                shared.warn_timeout();
                return None;
            }
            _ => return None,
        };
        Some(DecisionResult {
            answers,
            latency_ms: started.elapsed().as_secs_f64() * 1000.0,
            model: Some(model.clone()),
            input_tokens: input_tokens.map(|n| n as f64),
            truncated: input_tokens.map(|n| n >= max_len.saturating_sub(8)),
        })
    }
}

impl DecisionClient for LayaOnnxDecisionClient {
    fn model(&self) -> &str {
        self.0
            .model
            .get()
            .map_or("laya-onnx", |(model, _)| model.as_str())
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
                () = self.0.stopped.cancelled() => None,
                result = self.request(state, questions, cancellation) => {
                    if cancellation.is_cancelled() || self.0.stopped.is_cancelled() { None } else { result }
                },
            }
        })
    }

    fn close(&self) {
        let _ = self.try_close();
    }
}

impl Drop for LayaOnnxDecisionClient {
    fn drop(&mut self) {
        self.close();
    }
}

/// Shared fixed smoke payload for setup and deep doctor. Runtime shutdown must
/// not wait on late native work.
pub fn smoke_bundle(options: OnnxOptions, loader: SessionLoader) -> Result<Option<f64>, String> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .map_err(|error| error.to_string())?;
    let client = LayaOnnxDecisionClient::new(options, loader, Arc::new(|_| {}));
    let state = Map::from_iter([("files".into(), json!([]))]);
    let questions = DecisionQuestions::from_iter([(
        "smoke".into(),
        DecisionQuestion::Noul {
            instructions: "Return whether this fixed empty decision payload needs review.".into(),
        },
    )]);
    let result =
        runtime.block_on(client.decide(&state, &questions, &DecisionCancellation::default()));
    let closed = client.try_close();
    runtime.shutdown_background();
    closed?;
    Ok(result.map(|result| result.latency_ms))
}
