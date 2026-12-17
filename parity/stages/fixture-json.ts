// Preserve the compact layout of the checked-in stage vectors without changing wire payloads.
export function fixtureJson(value: unknown, compact: readonly string[] = [], tight: readonly string[] = []): string {
  const render = (item: unknown, path: string, depth: number): string => {
    if (compact.includes(path) || tight.includes(path)) return JSON.stringify(item);
    const pad = "  ".repeat(depth);
    if (Array.isArray(item)) {
      return item.length ? `[\n${item.map(row => `${pad}  ${render(row, `${path}/*`, depth + 1)}`).join(",\n")}\n${pad}]` : "[]";
    }
    if (item !== null && typeof item === "object") {
      const rows = Object.entries(item).map(([key, row]) => {
        const next = `${path}/${key}`;
        return `${pad}  ${JSON.stringify(key)}:${tight.includes(next) ? "" : " "}${render(row, next, depth + 1)}`;
      });
      return rows.length ? `{\n${rows.join(",\n")}\n${pad}}` : "{}";
    }
    return JSON.stringify(item);
  };
  return render(value, "", 0);
}
