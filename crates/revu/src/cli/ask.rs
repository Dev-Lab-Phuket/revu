//! Read-only Ask command entry point.

use std::{env, path::Path};

use clap::ArgMatches;
use revu_core::{
    model_overrides::parse_model_overrides,
    output::{
        js_number::{fixed, json_stringify},
        wire::{AskResult, AskStatus},
    },
};
use revu_engine::{
    ask::service::{AskOptions, AskOutcome, ask, validate_question},
    output::protocol::{JsonEventSink, ProtocolError},
};
use tokio::signal::unix::{SignalKind, signal};
use tokio_util::sync::CancellationToken;

use super::{Outcome, doctor::configured, utc_now, value};

pub(super) fn run(args: &ArgMatches) -> Outcome {
    // The router has checked the decimal syntax before dispatch.
    let Some(number) = value(args, "pr").and_then(|v| v.parse::<u64>().ok()) else {
        return Outcome::error("PR number must be a positive integer");
    };
    let question = value(args, "question").expect("required question");
    let format = value(args, "output_format").unwrap_or("text");
    if let Some(refusal) = validate_question(number, question) {
        return render(format, number, &refusal);
    }
    let settings = match configured(args) {
        Ok(settings) => settings,
        Err(error) => return Outcome::error(error),
    };
    let overrides = match parse_model_overrides(value(args, "model").unwrap_or_default()) {
        Ok(overrides) => overrides,
        Err(error) => return Outcome::error(error),
    };
    let cwd = value(args, "repo")
        .filter(|path| !path.is_empty())
        .map_or(settings.cwd.as_path(), Path::new);
    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    else {
        return render(format, number, &AskOutcome::failed(number));
    };
    let cancel = CancellationToken::new();
    let env = env::vars_os().collect();
    let tmp = env::temp_dir();
    let result = runtime.block_on(async {
        let (Ok(mut interrupt), Ok(mut terminate)) = (
            signal(SignalKind::interrupt()),
            signal(SignalKind::terminate()),
        ) else {
            return AskOutcome::failed(number);
        };
        let signal_cancel = cancel.clone();
        let signals = tokio::spawn(async move {
            tokio::select! {
                _ = interrupt.recv() => signal_cancel.cancel(),
                _ = terminate.recv() => signal_cancel.cancel(),
            }
        });
        let result = ask(AskOptions {
            number,
            question,
            config: &settings.config,
            model_overrides: &overrides,
            cwd,
            home: settings.home.as_deref(),
            tmp: &tmp,
            env: &env,
            cancel: &cancel,
            // Input preparation reports cleanup problems without masking its original failure.
            diagnostic: &|message| eprintln!("{message}"),
        })
        .await;
        signals.abort();
        result
    });
    render(format, number, &result)
}

fn render(format: &str, number: u64, outcome: &AskOutcome) -> Outcome {
    let serialize = |outcome: &AskOutcome| -> Result<String, ProtocolError> {
        let run_id = outcome.run_id.as_deref().unwrap_or("ask");
        match format {
            "text" => Ok(text(&outcome.result)),
            "stream-json" => {
                let mut sink = JsonEventSink::new(run_id, utc_now, Vec::new(), |_| {});
                sink.emit_ask(&outcome.result)?;
                Ok(String::from_utf8(sink.into_writer()).expect("UTF-8 event"))
            }
            _ => {
                let mut object = serde_json::to_value(&outcome.result)?
                    .as_object()
                    .cloned()
                    .expect("Ask object");
                object.shift_insert(1, "run_id".into(), run_id.into());
                Ok(format!("{}\n", json_stringify(&object)))
            }
        }
    };
    match serialize(outcome) {
        Ok(output) => Outcome::stdout(output, outcome.result.exit_code as u8),
        Err(_) => Outcome::stdout(
            serialize(&AskOutcome::failed(number)).unwrap_or_default(),
            1,
        ),
    }
}

fn text(result: &AskResult) -> String {
    let mut lines = match result.status {
        AskStatus::Completed => vec![result.answer.clone()],
        other => {
            let status = match other {
                AskStatus::Completed => unreachable!(),
                AskStatus::Failed => "failed",
                AskStatus::Refused => "refused",
                AskStatus::Aborted => "aborted",
            };
            vec![format!(
                "Ask {status}: {}",
                result
                    .message
                    .as_deref()
                    .or_else(|| result.limitations.first().map(String::as_str))
                    .unwrap_or("unavailable")
            )]
        }
    };
    if !result.citations.is_empty() {
        lines.push("Citations:".into());
        for citation in &result.citations {
            let mut line = format!("- {}:{}", citation.path, citation.line);
            if let Some(end) = citation.end_line.filter(|end| *end != citation.line) {
                use std::fmt::Write;
                let _ = write!(line, "-{end}");
            }
            if let Some(quote) = &citation.quote {
                line.push_str(" — ");
                line.push_str(quote);
            }
            lines.push(line);
        }
    }
    if let Some(head) = &result.head_sha {
        lines.push(format!("Head: {head}"));
    }
    if !result.limitations.is_empty() {
        lines.push(format!("Limitations: {}", result.limitations.join("; ")));
    }
    let usage = &result.usage;
    lines.push(if result.usage_detail_complete == Some(false) {
        format!("Usage: prompt={} completion={} cache_read=unavailable reasoning=unavailable turns={}; configured-price cost conservative, not an exact invoice", usage.input + usage.cache_read, usage.output + usage.reasoning, usage.turns)
    } else {
        format!("Usage: input={} cache_read={} cache_write={} output={} reasoning={} turns={}", usage.input, usage.cache_read, usage.cache_write, usage.output, usage.reasoning, usage.turns)
    });
    let complete = if result.cost_complete {
        "complete"
    } else {
        "incomplete"
    };
    lines.push(format!(
        "Cost: ${} ({complete})",
        fixed::<6>(result.cost_usd)
    ));
    lines.retain(|line| !line.is_empty());
    lines.push(String::new());
    lines.join("\n")
}
