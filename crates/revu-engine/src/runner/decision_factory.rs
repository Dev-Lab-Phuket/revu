//! Construct optional decision clients from resolved, host-trusted configuration.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use revu_core::{config::DEFAULT_DECISION_HTTP_URL, path::expand_path};
use serde_json::Value;

use super::decision::{DecisionClient, DecisionWarning, LayaHttpDecisionClient};
use super::decision_onnx::{LayaOnnxDecisionClient, OnnxOptions, native_loader};
use super::laya_bundle::DEFAULT_MODEL_DIR;

pub fn onnx_options(decisions: &Value, home: Option<&Path>, cwd: &Path) -> OnnxOptions {
    let onnx = &decisions["onnx"];
    let model_dir = onnx["model_dir"].as_str();
    let defaults = OnnxOptions::default();
    OnnxOptions {
        model_dir: model_dir.map(|dir| expand_path(dir, home, cwd)),
        is_default_dir: model_dir == Some(DEFAULT_MODEL_DIR),
        threads: onnx["threads"]
            .as_u64()
            .and_then(|n| usize::try_from(n).ok())
            .unwrap_or(defaults.threads),
        timeout: decision_timeout(decisions),
        load_timeout: onnx["load_timeout_ms"]
            .as_u64()
            .map_or(defaults.load_timeout, Duration::from_millis),
    }
}

fn decision_timeout(decisions: &Value) -> Duration {
    Duration::from_millis(decisions["timeout_ms"].as_u64().unwrap_or(1500))
}

/// Owns reusable ONNX sessions for one command lifetime. HTTP clients are per use.
#[derive(Default)]
pub struct DecisionClients {
    onnx: Mutex<HashMap<OnnxOptions, Arc<LayaOnnxDecisionClient>>>,
}

impl DecisionClients {
    pub fn create(
        &self,
        decisions: &Value,
        home: Option<&Path>,
        cwd: &Path,
        warn: DecisionWarning,
    ) -> Option<Arc<dyn DecisionClient>> {
        match decisions["backend"].as_str()? {
            "laya-http" => Some(Arc::new(LayaHttpDecisionClient::new(
                decisions["url"]
                    .as_str()
                    .unwrap_or(DEFAULT_DECISION_HTTP_URL),
                decision_timeout(decisions),
                warn,
            ))),
            "laya-onnx" => {
                let mut options = onnx_options(decisions, home, cwd);
                if options.model_dir.is_none() {
                    options.model_dir = Some(expand_path(DEFAULT_MODEL_DIR, home, cwd));
                    options.is_default_dir = true;
                }
                // Preserve the selected backend and fail open lazily even in a default build.
                let loader = native_loader()
                    .unwrap_or_else(|error| Arc::new(move |_, _| Err(error.to_owned())));
                let mut clients = self.onnx.lock().unwrap();
                let client = clients.entry(options.clone()).or_insert_with(|| {
                    Arc::new(LayaOnnxDecisionClient::new(options, loader, warn))
                });
                Some(client.clone())
            }
            _ => None,
        }
    }

    pub fn close(&self) -> Result<(), String> {
        let clients = std::mem::take(&mut *self.onnx.lock().unwrap());
        let mut result = Ok(());
        for client in clients.into_values() {
            let closed = client.try_close();
            result = result.and(closed);
        }
        result
    }
}

impl Drop for DecisionClients {
    fn drop(&mut self) {
        let _ = self.close();
    }
}
