//! Shared local and PR rendering of measured cost and cache diagnostics.

use std::collections::{BTreeMap, HashSet};

use super::{
    documentation::locale_order,
    summary::{cell, enum_text, escape_text},
};
use revu_core::cost::{AccountingTotals, CostComponents, UsageCostTotals};
use revu_core::output::js_number::fixed;
use revu_core::types::{CacheStatus, CacheSummary, Effort, ReviewerInstanceStats};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CostLabels {
    Inline,
    Note,
}

pub fn billing_money(
    value: f64,
    complete: bool,
    parts: Option<&CostComponents>,
    estimate: Option<f64>,
) -> String {
    let mut total = money(value, complete);
    if let Some(estimate) = estimate.filter(|v| *v > 0.0) {
        total.push_str(&format!(" + ~${} estimated", fixed::<2>(estimate)));
    }
    let Some(parts) = parts else {
        return total;
    };
    let labels: Vec<_> = [
        ("subscription notional", parts.subscription),
        ("API", parts.api),
        ("unclassified", parts.unknown),
    ]
    .into_iter()
    .filter_map(|(label, part)| {
        part.map(|part| format!("{label} {}", money(part.cost_usd, part.cost_complete)))
    })
    .collect();
    if labels.is_empty() {
        total
    } else {
        format!("{total} ({})", labels.join("; "))
    }
}

pub(crate) fn estimated_cost_line(totals: &AccountingTotals) -> Option<String> {
    let cost = totals.cost;
    let estimate = cost.cost_estimated_usd.filter(|v| *v > 0.0)?;
    let amount = billing_money(
        cost.cost_usd,
        cost.cost_complete,
        totals.cost_components.as_ref(),
        Some(estimate),
    );
    Some(format!("Cost: {amount}"))
}

pub fn money(value: f64, complete: bool) -> String {
    format!("{}${}", if complete { "" } else { "≥ " }, fixed::<2>(value))
}

pub fn render_prefix_cache_diagnostic(hits: Option<u64>, measured: Option<u64>) -> Option<String> {
    match (hits, measured) {
        (_, Some(0)) => Some("prefix cache: unavailable".into()),
        (Some(hits), Some(measured)) => Some(format!("prefix cache: {hits}/{measured} tasks hit")),
        _ => None,
    }
}

pub fn render_cache_diagnostic(
    cache: Option<&CacheSummary>,
    tasks_reused: Option<u64>,
    tasks_total: Option<u64>,
) -> Option<String> {
    let cache = cache?;
    let failure = cache.failure.as_ref().map_or_else(String::new, |failure| {
        format!(
            "; failure {}/{}",
            enum_text(failure.phase),
            enum_text(failure.cause)
        )
    });
    let reason = cache.reason.as_deref().unwrap_or("null");
    if cache.status == CacheStatus::Off {
        return Some(format!("local cache: off ({reason}){failure}"));
    }
    let reused = format!("{}/{} tasks reused", tasks_reused?, tasks_total?);
    if cache.status == CacheStatus::WriteSkipped {
        return Some(format!(
            "local cache: {reused}; write skipped ({reason}){failure}"
        ));
    }
    let misses = cache_counts(cache.miss_components.as_ref(), true);
    let misses = if misses.is_empty() {
        String::new()
    } else {
        format!(" (misses: {misses})")
    };
    if cache.written.is_some() || cache.rejected.is_some() {
        let (written, rejected) = (
            cache.written.unwrap_or_default(),
            cache.rejected.unwrap_or_default(),
        );
        let reasons = cache_counts(cache.rejections.as_ref(), false);
        let reasons = if reasons.is_empty() {
            String::new()
        } else {
            format!(" ({reasons})")
        };
        return Some(format!(
            "local cache: {reused}{misses}; written {written}/{}, rejected {rejected}{reasons}{failure}",
            written + rejected
        ));
    }
    let reason = cache
        .reason
        .as_deref()
        .filter(|text| !text.is_empty())
        .map_or_else(String::new, |text| format!(" ({text})"));
    Some(format!("local cache: {reused}{misses}{reason}{failure}"))
}

fn cache_counts(counts: Option<&BTreeMap<String, u64>>, component: bool) -> String {
    let mut entries: Vec<_> = counts.into_iter().flatten().collect();
    entries.sort_by(|(a, _), (b, _)| locale_order(a, b));
    entries
        .into_iter()
        .map(|(name, count)| {
            if component {
                format!("{} {count}", name.replacen("policy_parts.", "", 1))
            } else {
                format!("{name} {count}")
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

pub fn fallback_lines(
    instances: &[ReviewerInstanceStats],
    totals: &UsageCostTotals,
) -> Vec<String> {
    let instance_routes = instances.iter().flat_map(|instance| {
        std::iter::once((
            instance.fallback_from.as_deref(),
            instance.endpoint.as_deref(),
        ))
        .chain(
            instance
                .provenance
                .iter()
                .flat_map(|p| p.attempts.iter().flatten())
                .map(|item| (item.fallback_from.as_deref(), item.endpoint.as_deref())),
        )
    });
    let stages = totals.stage_attempts.iter().flatten().map(|item| {
        (
            item.attempt.fallback_from.as_deref(),
            item.attempt.endpoint.as_deref(),
        )
    });
    let mut seen = HashSet::new();
    instance_routes
        .chain(stages)
        .filter_map(|(from, to)| {
            let (from, to) = (
                from.filter(|text| !text.is_empty())?,
                to.filter(|text| !text.is_empty())?,
            );
            let line = format!(
                "Explicit fallback: {} → {}",
                escape_text(from),
                escape_text(to)
            );
            seen.insert(line.clone()).then_some(line)
        })
        .collect()
}

pub fn cost_cache_rows(accounting: &UsageCostTotals, labels: CostLabels) -> Vec<String> {
    if accounting.reviewers.is_empty() {
        return vec![];
    }
    let mut lines = vec![
        String::new(),
        "| Reviewer | Model | Configured effort | Runs | Fresh in | Cached | Out | $ |".into(),
        "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |".into(),
    ];
    let mut reviewers: Vec<_> = accounting.reviewers.iter().collect();
    reviewers.sort_by(|(a, _), (b, _)| locale_order(a, b));
    for (name, row) in reviewers {
        let variant = match row.variant {
            None => "historical",
            Some(Effort::Low) => "low",
            Some(Effort::Medium) => "medium",
            Some(Effort::High) => "high",
        };
        let prefix = format!(
            "{} | {} | {variant} | {}",
            cell(name),
            cell(&row.model),
            row.runs
        );
        lines.push(cost_row(&prefix, &row.totals, labels, None));
    }
    let totals = &accounting.totals;
    let runs: usize = accounting.reviewers.iter().map(|(_, row)| row.runs).sum();
    lines.push(cost_row(
        &format!("**TOTAL** |  |  | {runs}"),
        totals,
        labels,
        totals.cost.cost_estimated_usd,
    ));
    let (input, read) = (
        totals.measured_cache_input.unwrap_or_default(),
        totals.measured_cache_read.unwrap_or_default(),
    );
    let unavailable = totals.cache_detail_complete == Some(false);
    let rate = if input != 0 || read != 0 {
        percent(read, input)
    } else if unavailable {
        "unavailable".into()
    } else {
        percent(totals.tokens_cache_read, totals.tokens_input)
    };
    let note = if unavailable {
        " (known breakdowns only)"
    } else {
        ""
    };
    lines.push(format!("Cache hit rate: {rate}{note}"));
    if unavailable {
        lines.push("Optional token breakdowns unavailable; configured-price costs conservatively charge unknown cache at full input rate, not exact invoices.".into());
    } else if totals.usage_detail_complete == Some(false) {
        lines.push("Reasoning token breakdown unavailable; output totals and configured-price costs retain measured billable usage.".into());
    }
    if labels == CostLabels::Note
        && let Some(unknown) = totals
            .cost_components
            .as_ref()
            .and_then(|parts| parts.unknown)
    {
        lines.push(format!(
            "Unclassified costs: {} (billing route unavailable)",
            money(unknown.cost_usd, unknown.cost_complete)
        ));
    }
    if !totals.unpriced_models.is_empty() {
        lines.push(format!(
            "Unpriced models: {}",
            totals
                .unpriced_models
                .iter()
                .map(|model| cell(model))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    lines
}

fn cost_row(
    prefix: &str,
    totals: &AccountingTotals,
    labels: CostLabels,
    estimate: Option<f64>,
) -> String {
    let input = |tokens: u64| {
        if totals.cache_detail_complete == Some(false) {
            "unavailable".into()
        } else {
            tokens.to_string()
        }
    };
    let mut parts = totals.cost_components.as_ref();
    if labels == CostLabels::Note
        && parts.is_some_and(|item| item.api.is_none() && item.subscription.is_none())
    {
        parts = None;
    }
    let total = billing_money(
        totals.cost.cost_usd,
        totals.cost.cost_complete,
        parts,
        estimate,
    );
    format!(
        "| {prefix} | {} | {} | {} | {total} |",
        input(totals.tokens_input),
        input(totals.tokens_cache_read),
        totals.tokens_output + totals.tokens_reasoning
    )
}

fn percent(read: u64, input: u64) -> String {
    let total = input as f64 + read as f64;
    let value = if total == 0.0 {
        0.0
    } else {
        (read as f64 / total) * 100.0
    };
    format!("{}%", fixed::<1>(value))
}
