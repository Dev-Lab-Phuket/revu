//! Attribution for findings produced by a custom agent.
use revu_core::control::js_whitespace;

const PREFIX: &str = "<sub>Custom agent: ";
const MARKER: &str = "<!-- revu:custom-agent:v1 -->";

pub fn render_custom_agent_attribution(name: Option<&str>) -> String {
    let name: String = name
        .unwrap_or_default()
        .split(js_whitespace)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(64)
        .collect();
    if name.is_empty() {
        return name;
    }
    let escaped = name
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;");
    format!("{PREFIX}{escaped}</sub>")
}

pub fn render_custom_agent_footer(name: Option<&str>) -> String {
    let attribution = render_custom_agent_attribution(name);
    if attribution.is_empty() {
        attribution
    } else {
        format!("\n\n{attribution}{MARKER}")
    }
}

pub fn strip_custom_agent_footer(body: &str) -> &str {
    let Some((before, rest)) = body.rsplit_once("\n\n<sub>Custom agent: ") else {
        return body;
    };
    let Some(mut name) = rest.strip_suffix("</sub><!-- revu:custom-agent:v1 -->") else {
        return body;
    };
    if name.is_empty() {
        return body;
    }
    while let Some(c) = name.chars().next() {
        match c {
            '&' => {
                let Some(entity) = ["&amp;", "&lt;", "&gt;", "&quot;", "&#39;"]
                    .into_iter()
                    .find(|e| name.starts_with(e))
                else {
                    return body;
                };
                name = &name[entity.len()..];
            }
            '<' | '>' | '"' | '\'' | '\r' | '\n' => return body,
            _ => name = &name[c.len_utf8()..],
        }
    }
    before
}
