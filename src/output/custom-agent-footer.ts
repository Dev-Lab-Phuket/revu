const FOOTER_PREFIX = "\n\n";
const ATTRIBUTION_PREFIX = "<sub>Custom agent: ";
const FOOTER_SUFFIX = "<!-- revu:custom-agent:v1 -->";
const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function renderCustomAgentAttribution(value: unknown): string {
  const name = normalizeCustomAgentName(value);
  return name
    ? `${ATTRIBUTION_PREFIX}${name.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? char)}</sub>`
    : "";
}

export function renderCustomAgentFooter(value: unknown): string {
  const attribution = renderCustomAgentAttribution(value);
  return attribution ? `${FOOTER_PREFIX}${attribution}${FOOTER_SUFFIX}` : "";
}

export function stripCustomAgentFooter(body: string): string {
  const prefix = `${FOOTER_PREFIX}${ATTRIBUTION_PREFIX}`;
  const suffix = `</sub>${FOOTER_SUFFIX}`;
  const start = body.lastIndexOf(prefix);
  if (start < 0 || !body.endsWith(suffix)) return body;
  const name = body.slice(start + prefix.length, -suffix.length);
  return /^(?:[^&<>"'\r\n]|&(amp|lt|gt|quot|#39);)+$/.test(name) ? body.slice(0, start) : body;
}

function normalizeCustomAgentName(value: unknown): string {
  if (typeof value !== "string") return "";
  return [...value.replace(/\s+/gu, " ").trim()].slice(0, 64).join("");
}
