use revu_core::output::wire::{AskResult, AskStatus};

/// Present only the accounting and content provided by the service.
pub fn ask_lines(result: &AskResult) -> Vec<String> {
    let status = match result.status {
        AskStatus::Completed => "completed",
        AskStatus::Refused => "refused",
        AskStatus::Aborted => "aborted",
        AskStatus::Failed => "failed",
    };
    let mut lines = vec![format!("Ask: {status}")];
    if let Some(message) = &result.message {
        lines.push(message.clone());
    }
    if matches!(result.status, AskStatus::Completed) {
        if !result.answer.is_empty() {
            lines.extend(result.answer.lines().map(str::to_owned));
        }
        lines.extend(result.citations.iter().map(|citation| {
            let range = citation.end_line.map_or_else(
                || citation.line.to_string(),
                |end| format!("{}-{end}", citation.line),
            );
            let quote = citation
                .quote
                .as_ref()
                .map_or_else(String::new, |quote| format!(" — {quote}"));
            format!("{}:{range}{quote}", citation.path)
        }));
        if result.uncited {
            lines.push("No verified citations".into());
        }
        if result.answer_truncated {
            lines.push("Answer truncated".into());
        }
        if result.dropped_citations > 0 {
            lines.push(format!("Dropped citations: {}", result.dropped_citations));
        }
    }
    lines.extend(
        result
            .limitations
            .iter()
            .map(|limitation| format!("Limitation: {limitation}")),
    );
    if !result.cost_complete {
        lines.push("Cost accounting incomplete".into());
    }
    if result.usage_detail_complete == Some(false) {
        lines.push("Usage detail incomplete".into());
    }
    lines
}
