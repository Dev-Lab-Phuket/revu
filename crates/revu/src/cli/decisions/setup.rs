use std::path::Path;

use clap::ArgMatches;
use revu_core::path::expand_path;
use revu_engine::runner::{
    decision_factory::onnx_options,
    decision_onnx::{OnnxOptions, SessionLoader, smoke_bundle},
    laya_bundle::{DEFAULT_MODEL_DIR, StagedBundle, stage_bundle},
};

use super::super::{Outcome, doctor, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    if value(args, "backend") != Some("laya-onnx") {
        return Outcome::error("--backend must be laya-onnx");
    }
    let loader = match doctor::loader() {
        Ok(loader) => loader,
        Err(error) => return Outcome::error(error),
    };
    let Some(source) = value(args, "from").filter(|source| !source.is_empty()) else {
        return Outcome::error("--from is required");
    };
    let doctor::Configured {
        config, home, cwd, ..
    } = match doctor::configured(args) {
        Ok(value) => value,
        Err(error) => return Outcome::error(error),
    };
    let options = onnx_options(&config["decisions"], home.as_deref(), &cwd);
    let destination = value(args, "model_dir")
        .map(|dir| expand_path(dir, home.as_deref(), &cwd))
        .or_else(|| options.model_dir.clone())
        .unwrap_or_else(|| expand_path(DEFAULT_MODEL_DIR, home.as_deref(), &cwd));
    install(&cwd.join(source), &destination, loader)
}

fn install(source: &Path, destination: &Path, loader: SessionLoader) -> Outcome {
    let staging = match stage_bundle(source, destination) {
        Ok(staging) => staging,
        Err(error) => return Outcome::error(format!("Laya bundle setup failed: {error}")),
    };
    finish(staging, |staging| {
        let options = OnnxOptions {
            model_dir: Some(staging.bundle().dir().to_owned()),
            is_default_dir: false,
            ..OnnxOptions::default()
        };
        smoke_bundle(options, loader)
    })
}

fn finish(
    staging: StagedBundle,
    smoke: impl FnOnce(&StagedBundle) -> Result<Option<f64>, String>,
) -> Outcome {
    let smoke = smoke(&staging).and_then(|result| {
        result.ok_or_else(|| "Laya smoke test returned no valid answer".to_owned())
    });
    let latency = match smoke {
        Ok(latency) => latency,
        Err(error) => {
            return Outcome::error(staging.discard().err().map_or(error, |e| e.to_string()));
        }
    };
    match staging.publish() {
        Ok(bundle) => {
            let manifest = bundle.manifest();
            let source = &manifest.source;
            Outcome::stdout(
                format!(
                    "source={}; exporter_commit={}; revision={}\nverified=yes; model={}; max_len={}; smoke_latency_ms={}\n",
                    source.source_dir.as_deref().unwrap_or_default(),
                    source.exporter_commit,
                    source.revision,
                    manifest.model_id,
                    manifest.max_len,
                    latency.round(),
                ),
                0,
            )
        }
        Err(error) => Outcome::error(format!("Laya bundle publication failed: {error}")),
    }
}
