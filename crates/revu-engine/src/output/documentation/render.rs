use std::collections::HashSet;
use std::sync::LazyLock;

use regex::Regex;
use revu_core::types::Finding;

use super::projection::{citation_order, locale_order};
use super::{DocumentationCitation, DocumentationOutput};

pub fn local_citation(documentation: Option<&DocumentationOutput>, finding_id: &str) -> String {
    summary_citation(documentation, finding_id)
        .map_or_else(String::new, |citation| format!(" — {citation}"))
}

pub fn summary_citation(
    documentation: Option<&DocumentationOutput>,
    finding_id: &str,
) -> Option<String> {
    let ids = evidence_ids(documentation?, finding_id);
    (!ids.is_empty()).then(|| {
        ids.into_iter()
            .map(|id| format!("evidence:{id}"))
            .collect::<Vec<_>>()
            .join(", ")
    })
}

fn evidence_ids(documentation: &DocumentationOutput, finding_id: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    documentation
        .citations
        .iter()
        .filter(|item| item.finding_id == finding_id)
        .flat_map(|item| item.claims.iter().map(|claim| doc_text(&claim.evidence_id)))
        .filter(|id| seen.insert(id.clone()))
        .collect()
}

fn heading(lines: &mut Vec<String>, documentation: &DocumentationOutput, title: &str) {
    let status = match (documentation.enabled, documentation.diagnostics.is_some()) {
        (false, _) => "disabled",
        (true, true) => "enabled",
        (true, false) => "unavailable",
    };
    lines.extend([
        String::new(),
        title.into(),
        String::new(),
        format!("Status: {status}"),
    ]);
    if let Some(d) = &documentation.diagnostics {
        lines.extend([
            format!(
                "Candidates: repository-only {}; external {}; unknown {}",
                d.candidates.repository_only, d.candidates.external, d.candidates.unknown
            ),
            format!(
                "Claims: {}; assessments affirmative {}, negative {}, unknown {}, missing {}",
                d.claims,
                d.assessments.affirmative,
                d.assessments.negative,
                d.assessments.unknown,
                d.assessments.missing
            ),
            format!(
                "HTTP: {} attempted, {} deduped, {} failures, {} omitted, {} unusable",
                d.http.attempted, d.http.deduped, d.http.failures, d.http.omitted, d.http.unusable
            ),
        ]);
        if d.suppressed_candidates != 0 {
            lines.push(format!(
                "External-gate suppressed: {}",
                d.suppressed_candidates
            ));
        }
    }
    let omitted = &documentation.omitted;
    if omitted.citations != 0 || omitted.evidence != 0 {
        lines.push(format!(
            "Omitted: {} citations, {} evidence records",
            omitted.citations, omitted.evidence
        ));
    }
}

fn evidence(lines: &mut Vec<String>, documentation: &DocumentationOutput) {
    for item in &documentation.evidence {
        lines.extend([
            format!(
                "Evidence {} · {} {}",
                doc_text(&item.evidence_id),
                doc_text(&item.library_id),
                doc_text(&item.version)
            ),
            format!("Source: {}", doc_text(&item.source_id)),
            format!("Retrieved: {}", doc_text(&item.retrieved_at)),
            format!("Framed digest: {}", doc_text(&item.content_sha256)),
            "External reference data:".into(),
            format!("<pre><code>{}</code></pre>", doc_text(&item.excerpt)),
            String::new(),
        ]);
    }
}

pub fn add_local_documentation(
    lines: &mut Vec<String>,
    documentation: Option<&DocumentationOutput>,
) {
    let Some(documentation) = documentation else {
        return;
    };
    heading(lines, documentation, "## Documentation");
    if !documentation.evidence.is_empty() {
        lines.extend([String::new(), "Evidence".into(), String::new()]);
        evidence(lines, documentation);
    }
}

pub fn add_documentation(
    lines: &mut Vec<String>,
    documentation: Option<&DocumentationOutput>,
    inline: &[Finding],
    summary_omitted: usize,
) {
    let Some(documentation) = documentation else {
        return;
    };
    heading(lines, documentation, "### Documentation");
    if summary_omitted != 0 {
        lines.push(format!(
            "Summary limit: {summary_omitted} evidence bundles omitted."
        ));
    }
    let mappings: Vec<_> = inline
        .iter()
        .filter_map(|finding| {
            let ids = evidence_ids(documentation, &finding.id);
            (!ids.is_empty()).then(|| format!("- {} → {}", doc_text(&finding.id), ids.join(", ")))
        })
        .collect();
    if mappings.is_empty() && documentation.evidence.is_empty() {
        return;
    }
    lines.extend([
        String::new(),
        "<details><summary>Documentation details</summary>".into(),
        String::new(),
    ]);
    if !mappings.is_empty() {
        lines.push("Inline finding → evidence".into());
        lines.extend(mappings);
        lines.push(String::new());
    }
    evidence(lines, documentation);
    lines.push("</details>".into());
}

pub fn select_summary_documentation(
    documentation: &DocumentationOutput,
    mut fits: impl FnMut(&DocumentationOutput, usize) -> bool,
) -> (DocumentationOutput, usize) {
    let mut candidates: Vec<_> = documentation.citations.iter().collect();
    candidates.sort_by(|a, b| citation_order(a, b));
    let total = candidates.len();
    let ids: HashSet<_> = documentation
        .evidence
        .iter()
        .map(|item| item.evidence_id.as_str())
        .collect();
    let mut selected = Vec::new();
    for citation in candidates {
        if citation
            .claims
            .iter()
            .any(|claim| !ids.contains(claim.evidence_id.as_str()))
        {
            continue;
        }
        selected.push(citation.clone());
        if !fits(
            &project_summary(documentation, &selected),
            total - selected.len(),
        ) {
            selected.pop();
        }
    }
    let omitted = total - selected.len();
    (project_summary(documentation, &selected), omitted)
}

fn project_summary(
    documentation: &DocumentationOutput,
    citations: &[DocumentationCitation],
) -> DocumentationOutput {
    let ids: HashSet<_> = citations
        .iter()
        .flat_map(|item| item.claims.iter().map(|claim| claim.evidence_id.as_str()))
        .collect();
    let mut projected = documentation.clone();
    projected.citations = citations.to_vec();
    projected
        .evidence
        .retain(|item| ids.contains(item.evidence_id.as_str()));
    projected
        .evidence
        .sort_by(|a, b| locale_order(&a.evidence_id, &b.evidence_id));
    projected.omitted.citations += documentation.citations.len() - citations.len();
    projected.omitted.evidence += documentation.evidence.len() - projected.evidence.len();
    projected
}

pub fn doc_text(value: &str) -> String {
    static URL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i-u:https?://|www\.)[^\t-\r \u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+").expect("valid URL pattern")
    });
    let mut text = String::new();
    for ch in URL.replace_all(value, "[url omitted]").chars() {
        match ch {
            '@' => text.push_str("@\u{200b}"),
            '\0'..='\u{1f}' | '\u{7f}' => text.push(' '),
            '&' => text.push_str("&amp;"),
            '<' => text.push_str("&lt;"),
            '>' => text.push_str("&gt;"),
            _ => text.push(ch),
        }
    }
    text
}
