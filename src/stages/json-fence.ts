/** Extract a JSON fence without mistaking backticks in JSON strings for its end. */
export function* fencedJsonPayloads(text: string): Generator<string> {
  const opening = /```json\s*/g;
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const start = opening.lastIndex;
    let inString = false;
    let escaped = false;
    let end = start;
    for (; end < text.length; end++) {
      const char = text[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') inString = true;
      else if (text.startsWith("```", end)) break;
    }
    if (end === text.length) return;
    yield text.slice(start, end).trim();
    opening.lastIndex = end + 3;
  }
}

export function extractFencedJson(text: string, strict = false, firstOnly = false): string | undefined {
  const trimmed = text.trim();
  const opening = /```json\s*/g;
  let payload: string | undefined;
  for (let match = opening.exec(trimmed); match; match = opening.exec(trimmed)) {
    if (payload !== undefined || (strict && match.index !== 0)) return undefined;
    const start = opening.lastIndex;
    let inString = false;
    let escaped = false;
    let end = start;
    for (; end < trimmed.length; end++) {
      const char = trimmed[end];
      if (inString) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (trimmed.startsWith("```", end)) {
        break;
      }
    }
    if (end === trimmed.length || (strict && end + 3 !== trimmed.length)) return undefined;
    payload = trimmed.slice(start, end).trim();
    // Inventory historically consumes the first fence even with trailing prose/fences.
    if (firstOnly && !strict) return payload;
    // Skip the entire payload: JSON string values may themselves contain
    // both opening and closing Markdown fences.
    opening.lastIndex = end + 3;
  }
  return payload;
}

export function extractJson(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  const payload = extractFencedJson(trimmed, true);
  if (payload === undefined) throw new Error("expected raw JSON array or exactly one json fence");
  return payload;
}
