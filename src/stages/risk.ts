import type { ContextProvider } from "../context/provider.ts";
import type { FileClassification } from "../input/selection.ts";
import type { Finding, ReviewInput, RiskEntry, RiskReport } from "../types.ts";

export interface RiskStageResult {
  report: RiskReport;
  findings: Finding[];
}

export interface RiskStageOptions {
  classifications?: Record<string, FileClassification>;
}

export async function runRiskStage(
  input: ReviewInput,
  provider: ContextProvider,
  options: RiskStageOptions = {},
): Promise<RiskStageResult> {
  try {
    const report = await provider.riskReport(input);
    return { report, findings: await testGapFindings(input, provider, report.entries, options) };
  } catch (error) {
    return {
      report: { status: "unavailable", entries: [], summary: "Risk unavailable", notes: [message(error)] },
      findings: [],
    };
  }
}

async function testGapFindings(
  input: ReviewInput,
  provider: ContextProvider,
  entries: RiskEntry[],
  options: RiskStageOptions,
): Promise<Finding[]> {
  const classifications = options.classifications;
  const hasSelectedTest = classifications
    ? Object.values(classifications).some((classification) => classification === "test")
    : input.changed_files.some((file) =>
        /(^|\/)(test|tests|spec|__tests__)(\/|$)|[._-](test|spec)\.[^.]+$|_test\.[^.]+$/.test(file),
      );
  const out: Finding[] = [];
  for (const entry of entries) {
    if (entry.has_test !== "no") continue;
    if (!entry.symbol.trim()) continue;
    if (hasSelectedTest) continue;
    const line = firstAddedLine(input, entry.file);
    if (!line) continue;
    try {
      await provider.excerpt(input.cwd, entry.file, line, 0);
    } catch {
      continue;
    }
    out.push({
      id: crypto.randomUUID(),
      source: "risk",
      kind: "test-gap",
      severity: "medium",
      file: entry.file,
      line,
      rule_id: "risk:test-gap",
      title: `Missing test coverage for ${entry.symbol}`,
      body: `GitNexus reports changed symbol ${entry.symbol} has no test coverage.`,
      confidence: 1,
      verdict: "real",
    });
  }
  return out;
}
function firstAddedLine(input: ReviewInput, file: string): number | undefined {
  return input.hunks.find((hunk) => hunk.file === file)?.added_lines[0];
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
