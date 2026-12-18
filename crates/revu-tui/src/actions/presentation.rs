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
            usage: revu_core::runner::RunUsage {
                input: 100,
                cache_write: 1000,
                ..Default::default()
            },
            usage_detail_complete: Some(false),
            cost_usd: 0.123456,
            cost_complete: matches!(status, AskStatus::Completed),
            message: Some("message".into()),
            exit_code: 0,
        };
        let rows = crate::viewer::styled_rows(&ask_lines(&result, true), 160);
        let usage = rows
            .iter()
            .find(|row| row.text.starts_with("usage:"))
            .unwrap();
        assert_eq!(
            usage.text,
            "usage: prompt 1100 completion 0; cache/reasoning unavailable"
        );
        let cost = rows
            .iter()
            .find(|row| row.text.starts_with("cost:"))
            .unwrap();
        assert_eq!(
            cost.text,
            if result.cost_complete {
                "cost: $0.123456"
            } else {
                "cost: $0.123456 (incomplete)"
            }
        );
        assert!(!rows.iter().any(|row| row.text.contains("conservative")));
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
                ("> quoted", "muted"),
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

#[cfg(test)]
#[test]
fn tui_render_ask_usage_unavailable_vs_measured_zero() {
    use revu_core::runner::RunUsage;
    let mut result = AskResult {
        status: AskStatus::Failed,
        repo: None,
        pr: None,
        model: None,
        base_sha: None,
        head_sha: None,
        answer: String::new(),
        citations: vec![],
        dropped_citations: 0,
        uncited: true,
        answer_truncated: false,
        limitations: vec![],
        usage: RunUsage::default(),
        usage_detail_complete: Some(false),
        cost_usd: 0.,
        cost_complete: false,
        message: None,
        exit_code: 1,
    };
    let usage_line = |result: &AskResult, complete| {
        ask_lines(result, complete)
            .into_iter()
            .find(|row| row.text.starts_with("usage:"))
            .unwrap()
            .text
    };
    assert_eq!(usage_line(&result, false), "usage: unavailable");
    result.usage = RunUsage {
        input: 100,
        cache_read: 20,
        cache_write: 30,
        output: 40,
        reasoning: 5,
        ..Default::default()
    };
    assert_eq!(
        usage_line(&result, false),
        "usage: unavailable; partial measured subtotals: prompt 150 completion 45"
    );
    assert_eq!(
        usage_line(&result, true),
        "usage: prompt 150 completion 45; cache/reasoning unavailable"
    );
    result.status = AskStatus::Refused;
    result.usage = RunUsage::default();
    result.usage_detail_complete = None;
    result.cost_complete = true;
    assert_eq!(
        usage_line(&result, true),
        "usage: in 0 cache 0/0 out 0 reasoning 0 turns 0"
    );
}

/// Present only the accounting and content provided by the service.
pub fn ask_lines(result: &AskResult, usage_complete: bool) -> Vec<StyledLine> {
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
            lines.push(StyledLine::from(result.answer.clone()).preserve_whitespace());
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
                lines.push(StyledLine::from(quote.clone()).quoted().fg("muted"));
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
    let prompt = usage
        .input
        .saturating_add(usage.cache_read)
        .saturating_add(usage.cache_write);
    let completion = usage.output.saturating_add(usage.reasoning);
    let usage = if !usage_complete {
        let mut text = "usage: unavailable".to_owned();
        if prompt != 0 || completion != 0 {
            text.push_str(&format!(
                "; partial measured subtotals: prompt {prompt} completion {completion}"
            ));
        }
        text
    } else if result.usage_detail_complete == Some(false) {
        format!("usage: prompt {prompt} completion {completion}; cache/reasoning unavailable")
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
