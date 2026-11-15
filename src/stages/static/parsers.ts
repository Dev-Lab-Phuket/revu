import { relative, resolve, sep } from "node:path";
import type { Finding, Severity } from "../../types.ts";
import type { CheckRunAnnotation } from "../../vcs/provider.ts";

export function parseStaticOutput(
  tool: string,
  format: string | undefined,
  text: string,
  cwd: string,
): Finding[] {
  if (!format) throw new Error("missing static format");
  if (!["sarif", "eslint-json", "rubocop-json", "biome-json"].includes(format))
    throw new Error(`unknown static format: ${format}`);
  if (!text.trim()) return [];
  const parsed = JSON.parse(text);
  if (format === "sarif") return parseSarif(tool, parsed, cwd);
  if (format === "rubocop-json") return parseRubocop(tool, parsed, cwd);
  if (format === "biome-json") return parseBiome(tool, parsed, cwd);
  return parseEslint(tool, parsed, cwd);
}

export function parseCheckRunAnnotations(
  tool: string,
  annotations: CheckRunAnnotation[],
  cwd: string,
): Finding[] {
  return annotations.flatMap((item, index) => {
    const file = normalizePath(item.path, cwd);
    if (!file) return [];
    const code = item.annotation_level ?? "annotation";
    return finding(
      tool,
      index,
      file,
      item.start_line ?? item.end_line ?? 1,
      item.end_line,
      code,
      item.message ?? "Static analysis annotation",
      mapSeverity(code),
    );
  });
}

function parseEslint(tool: string, payload: unknown, cwd: string): Finding[] {
  return asArray(payload).flatMap((fileResult, fileIndex) => {
    const file = normalizePath(stringValue(asRecord(fileResult).filePath), cwd);
    if (!file) return [];
    return asArray(asRecord(fileResult).messages).map((message, index) => {
      const item = asRecord(message);
      return finding(
        tool,
        fileIndex + index,
        file,
        numberValue(item.line) ?? 1,
        numberValue(item.endLine),
        stringValue(item.ruleId) ?? "eslint",
        stringValue(item.message) ?? "ESLint finding",
        numberValue(item.severity) === 2 ? "high" : "medium",
      );
    });
  });
}

function parseBiome(tool: string, payload: unknown, cwd: string): Finding[] {
  return asArray(asRecord(payload).diagnostics).flatMap((diag, index) => {
    const item = asRecord(diag);
    const location = asRecord(item.location);
    const file = normalizePath(stringValue(location.path), cwd);
    if (!file) return [];
    const span = asRecord(location.span);
    return [
      finding(
        tool,
        index,
        file,
        numberValue(span.startLine) ?? 1,
        numberValue(span.endLine),
        stringValue(item.category) ?? "biome",
        stringValue(item.description) ?? "Biome diagnostic",
        mapSeverity(stringValue(item.severity)),
      ),
    ];
  });
}

function parseRubocop(tool: string, payload: unknown, cwd: string): Finding[] {
  return asArray(asRecord(payload).files).flatMap((fileResult, fileIndex) => {
    const file = normalizePath(stringValue(asRecord(fileResult).path), cwd);
    if (!file) return [];
    return asArray(asRecord(fileResult).offenses).map((offense, index) => {
      const item = asRecord(offense);
      const location = asRecord(item.location);
      return finding(
        tool,
        fileIndex + index,
        file,
        numberValue(location.line) ?? 1,
        numberValue(location.last_line),
        stringValue(item.cop_name) ?? "rubocop",
        stringValue(item.message) ?? "RuboCop offense",
        mapSeverity(stringValue(item.severity)),
      );
    });
  });
}

function parseSarif(tool: string, payload: unknown, cwd: string): Finding[] {
  return asArray(asRecord(payload).runs).flatMap((run, runIndex) =>
    asArray(asRecord(run).results).flatMap((result, index) => {
      const item = asRecord(result);
      const physical = asRecord(asRecord(asArray(item.locations)[0]).physicalLocation);
      const region = asRecord(physical.region);
      const file = normalizePath(stringValue(asRecord(physical.artifactLocation).uri), cwd);
      if (!file) return [];
      return [
        finding(
          tool,
          runIndex + index,
          file,
          numberValue(region.startLine) ?? 1,
          numberValue(region.endLine),
          stringValue(item.ruleId) ?? "sarif",
          stringValue(asRecord(item.message).text) ?? "SARIF result",
          mapSeverity(stringValue(item.level)),
        ),
      ];
    }),
  );
}

function normalizePath(value: string | undefined, cwd: string): string | undefined {
  if (!value || Array.from(value).some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
    return undefined;
  const decoded = value.startsWith("file://") ? decodeURIComponent(new URL(value).pathname) : value;
  const root = resolve(cwd);
  const full = resolve(root, decoded);
  const rel = relative(root, full);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) return undefined;
  return rel.split(sep).join("/");
}

function finding(
  tool: string,
  index: number,
  file: string,
  line: number,
  endLine: number | undefined,
  code: string,
  message: string,
  severity: Severity,
): Finding {
  return {
    id: `${tool}:${index}:${file}:${line}:${code}`,
    source: "static",
    kind: "lint",
    severity,
    file,
    line,
    ...(endLine ? { end_line: endLine } : {}),
    rule_id: `static:${tool}:${code}`,
    title: message,
    body: message,
    confidence: 1,
    verdict: "n/a",
  };
}
function mapSeverity(value: string | undefined): Severity {
  if (value === "failure" || value === "error" || value === "fatal") return "high";
  if (value === "warning" || value === "warn" || value === "notice") return "medium";
  return "low";
}
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
