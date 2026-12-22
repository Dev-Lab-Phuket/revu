use revu_core::types::{QmdReport, QmdStatus};
use serde_json::{Value, json};

#[derive(Default)]
pub(super) enum Diagnostics {
    #[default]
    Disabled,
    Skipped,
    Retrieved(QmdReport),
}

impl Diagnostics {
    pub(super) fn event(self) -> Option<Value> {
        let (status, report) = match self {
            Self::Disabled => return None,
            Self::Skipped => ("skipped", QmdReport::default()),
            Self::Retrieved(report) => (
                match report.status {
                    QmdStatus::Disabled => return None,
                    QmdStatus::Unmapped => "unmapped",
                    QmdStatus::Unavailable => "unavailable",
                    QmdStatus::Timeout => "timeout",
                    QmdStatus::NoHits => "no_hits",
                    QmdStatus::Success => "success",
                },
                report,
            ),
        };
        Some(json!({
            "type": "stage.completed", "stage": format!("qmd.{status}"),
            "duration_ms": report.elapsed_ms,
            "counts": {
                "queries": report.queries, "returned_hits": report.returned_hits,
                "included_passages": report.included_passages, "included_bytes": report.included_bytes,
                "truncated": u8::from(report.truncated),
            },
        }))
    }
}

/// Render only the known QMD states and numeric metrics from an existing stage event.
pub fn qmd_stage_text(event: &Value) -> Option<String> {
    let status = match event["stage"].as_str()? {
        "qmd.skipped" => "skipped",
        "qmd.unmapped" => "unmapped",
        "qmd.unavailable" => "unavailable",
        "qmd.timeout" => "timeout",
        "qmd.no_hits" => "no hits",
        "qmd.success" => "success",
        _ => return None,
    };
    let count = |key: &str| event["counts"][key].as_u64().unwrap_or(0);
    let truncated = if count("truncated") == 1 {
        ", truncated"
    } else {
        ""
    };
    Some(format!(
        "QMD: {status} — {} returned, {} included ({} B), {} queries, {} ms{truncated}",
        count("returned_hits"),
        count("included_passages"),
        count("included_bytes"),
        count("queries"),
        event["duration_ms"].as_u64().unwrap_or(0),
    ))
}
