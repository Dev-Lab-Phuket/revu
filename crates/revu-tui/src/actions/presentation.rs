use crate::viewer::StyledLine;
use revu_core::output::wire::{AskResult, AskStatus};

#[cfg(test)]
#[test]
fn tui_render_ask_status_warnings_and_accounting_styles() {
    use crate::theme::{Capability, Resolver};
    use ratatui::{Terminal, backend::TestBackend, style::Modifier, widgets::Paragraph};
    use revu_core::output::wire::AskCitation;
    let theme = Resolver {
        capability: Capability::Truecolor,
        ..Default::default()
    }
    .load("catppuccin")
    .unwrap();
    let mut terminal = Terminal::new(TestBackend::new(160, 30)).unwrap();
    for (status, token) in [
        (AskStatus::Completed, "success"),
        (AskStatus::Refused, "warning"),
        (AskStatus::Aborted, "warning"),
        (AskStatus::Failed, "error"),
    ] {
        let result = AskResult {
            status,
            repo: None,
            pr: None,
            model: Some("fixture".into()),
            base_sha: None,
            head_sha: None,
            answer: "answer".into(),
            citations: vec![AskCitation {
                path: "a.rs".into(),
                line: 1,
                end_line: None,
                quote: Some("quoted".into()),
            }],
            dropped_citations: 1,
            uncited: true,
            answer_truncated: true,
            limitations: vec!["fixture limit".into()],
            usage: Default::default(),
            usage_detail_complete: Some(false),
            cost_usd: 0.,
            cost_complete: false,
            message: Some("message".into()),
            exit_code: 0,
        };
        let rows = ask_lines(&result);
        let lines = rows
            .iter()
            .map(|line| line.render(Some(&theme), 160))
            .collect::<Vec<_>>();
        let buffer = terminal
            .draw(|frame| frame.render_widget(Paragraph::new(lines), frame.area()))
            .unwrap()
            .buffer;
        assert_eq!(buffer[(0, 0)].fg, theme.terminal(token));
        assert!(buffer[(0, 0)].modifier.contains(Modifier::BOLD));
        assert_eq!(buffer[(0, 1)].fg, theme.terminal(token));
        for (needle, token) in [
            ("usage:", "muted"),
            ("cost:", "muted"),
            ("Limitation:", "muted"),
        ] {
            let y = rows
                .iter()
                .position(|line| line.text.starts_with(needle))
                .unwrap() as u16;
            assert_eq!(buffer[(0, y)].fg, theme.terminal(token));
        }
        if matches!(status, AskStatus::Completed) {
            for (needle, token) in [
                ("quoted", "muted"),
                ("No verified citations", "warning"),
                ("Answer truncated", "warning"),
                ("Dropped citations", "warning"),
            ] {
                let y = rows
                    .iter()
                    .position(|line| line.text.starts_with(needle))
                    .unwrap() as u16;
                assert_eq!(buffer[(0, y)].fg, theme.terminal(token));
            }
        }
    }
}

/// Present only the accounting and content provided by the service.
pub fn ask_lines(result: &AskResult) -> Vec<StyledLine> {
    let status = match result.status {
        AskStatus::Completed => "completed",
        AskStatus::Refused => "refused",
        AskStatus::Aborted => "aborted",
        AskStatus::Failed => "failed",
    };
    let token = match result.status {
        AskStatus::Completed => "success",
        AskStatus::Failed => "error",
        AskStatus::Refused | AskStatus::Aborted => "warning",
    };
    let mut lines = vec![
        StyledLine::from(format!("Ask: {status}"))
            .fg(token)
            .bold(true),
    ];
    if let Some(message) = &result.message {
        lines.push(StyledLine::from(message.clone()).fg(token));
    }
    if matches!(result.status, AskStatus::Completed) {
        if !result.answer.is_empty() {
            lines.push(StyledLine::from("Answer").bold(true));
            lines.extend(result.answer.lines().map(StyledLine::from));
        }
        if !result.citations.is_empty() {
            lines.push(StyledLine::from("Citations").bold(true));
        }
        for citation in &result.citations {
            let range = citation.end_line.map_or_else(
                || citation.line.to_string(),
                |end| format!("{}-{end}", citation.line),
            );
            lines.push(format!("{}:{range}", citation.path).into());
            if let Some(quote) = &citation.quote {
                lines.push(StyledLine::from(quote.clone()).fg("muted"));
            }
        }
        if result.uncited {
            lines.push(StyledLine::from("No verified citations").fg("warning"));
        }
        if result.answer_truncated {
            lines.push(StyledLine::from("Answer truncated").fg("warning"));
        }
        if result.dropped_citations > 0 {
            lines.push(
                StyledLine::from(format!("Dropped citations: {}", result.dropped_citations))
                    .fg("warning"),
            );
        }
    }
    lines.extend(
        result
            .limitations
            .iter()
            .map(|limitation| StyledLine::from(format!("Limitation: {limitation}")).fg("muted")),
    );
    for (label, value) in [
        ("head", &result.head_sha),
        ("base", &result.base_sha),
        ("model", &result.model),
    ] {
        if let Some(value) = value {
            lines.push(StyledLine::from(format!("{label}: {value}")).fg("muted"));
        }
    }
    let usage = &result.usage;
    let usage = if result.usage_detail_complete == Some(false) {
        format!(
            "usage: prompt {} completion {}; cache/reasoning unavailable; cost conservative, not an exact invoice",
            usage.input.saturating_add(usage.cache_read),
            usage.output.saturating_add(usage.reasoning)
        )
    } else {
        format!(
            "usage: in {} cache {}/{} out {} reasoning {} turns {}",
            usage.input,
            usage.cache_read,
            usage.cache_write,
            usage.output,
            usage.reasoning,
            usage.turns
        )
    };
    lines.push(StyledLine::from(usage).fg("muted"));
    lines.push(
        StyledLine::from(format!(
            "cost: ${:.6}{}",
            result.cost_usd,
            if result.cost_complete {
                ""
            } else {
                " (incomplete)"
            }
        ))
        .fg("muted"),
    );
    if !result.cost_complete {
        lines.push(StyledLine::from("Cost accounting incomplete").fg("muted"));
    }
    if result.usage_detail_complete == Some(false) {
        lines.push(StyledLine::from("Usage detail incomplete").fg("muted"));
    }
    lines
}
