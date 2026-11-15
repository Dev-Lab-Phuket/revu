import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type ApprovalResult, formatApproval } from "../stages/approval.ts";
import type { Finding, ReviewInput, Severity, StaticCheckStat } from "../types.ts";
import { renderCustomAgentAttribution } from "./custom-agent-footer.ts";
import type { DocumentationOutput } from "./documentation.ts";
import {
  type FooterOptions,
  type ProfileOptions,
  type WalkthroughRow,
  renderFooter,
  renderProfile,
  renderWalkthroughTable,
} from "./summary.ts";

const rank: Record<Severity, number> = { low: 0, medium: 1, high: 2, critical: 3 };
const tick = String.fromCharCode(96);

export interface ReportResult {
  path: string;
  text: string;
}

export type FindingCacheRuns = ReadonlyMap<string, string>;

export async function writeMarkdownReport(
  repo: string,
  input: ReviewInput,
  findings: Finding[],
  extraMarkdown?: string,
  footer?: FooterOptions,
  nitpicks: Finding[] = [],
  profile?: ProfileOptions,
  cacheRuns: FindingCacheRuns = new Map(),
  documentation?: DocumentationOutput,
  staticChecks?: StaticCheckStat[],
  walkthrough?: readonly WalkthroughRow[],
  approval?: ApprovalResult,
): Promise<ReportResult> {
  const dir = join(repo, ".revu", "reports");
  await mkdir(dir, { recursive: true });
  await ensureReportsIgnored(repo);
  const path = join(dir, `${safeTimestamp(new Date())}.md`);
  const report = renderReport(
    input,
    findings,
    footer,
    nitpicks,
    profile,
    cacheRuns,
    documentation,
    staticChecks,
    walkthrough,
    approval,
  );
  const text = extraMarkdown
    ? `${report}
${extraMarkdown}
`
    : report;
  await writeFile(path, text);
  return { path, text };
}

export function renderReport(
  input: ReviewInput,
  findings: Finding[],
  footer?: FooterOptions,
  nitpicks: Finding[] = [],
  profile?: ProfileOptions,
  cacheRuns: FindingCacheRuns = new Map(),
  documentation?: DocumentationOutput,
  staticChecks?: StaticCheckStat[],
  walkthrough?: readonly WalkthroughRow[],
  approval?: ApprovalResult,
): string {
  const lines = [
    `# revu ${input.mode} report`,
    "",
    `Base: ${escapeMd(input.base_sha)}`,
    `Head: ${escapeMd(input.head_sha)}`,
    "",
  ];
  const approvalLine = formatApproval(approval);
  if (approvalLine) lines.push(approvalLine, "");
  if (walkthrough?.length) lines.push(renderWalkthroughTable(walkthrough), "");
  if (findings.length === 0) lines.push("No findings.");
  const nitpickIds = new Set(nitpicks.map((finding) => finding.id));
  addFindings(
    lines,
    findings.filter((finding) => !nitpickIds.has(finding.id)),
    cacheRuns,
    documentation,
  );
  if (nitpicks.length) {
    lines.push("## Nitpicks", "");
    addFindings(lines, nitpicks, cacheRuns, documentation);
  }
  if (profile?.unverified) lines.push("", "Review findings are unverified because verifier is disabled.");
  const profileLines = renderProfile({ ...profile, unclassifiedCostLabels: "note" });
  if (profileLines.length) lines.push("", ...profileLines);
  addStaticChecks(lines, staticChecks);
  addLocalDocumentation(lines, documentation);
  const footerLine = renderFooter(footer, "markdown");
  if (footerLine) lines.push("---", footerLine);
  return `${lines.join("\n")}\n`;
}

export function renderTerminal(
  findings: Finding[],
  reportPath: string,
  nitpicks: Finding[] = [],
  cacheRuns: FindingCacheRuns = new Map(),
  unverified = false,
  approval?: ApprovalResult,
): string {
  const nitpickIds = new Set(nitpicks.map((finding) => finding.id));
  const lines =
    findings.length === 0
      ? ["No findings."]
      : findingLines(
          findings.filter((f) => !nitpickIds.has(f.id)),
          cacheRuns,
        );
  if (nitpicks.length) lines.push("Nitpicks:", ...findingLines(nitpicks, cacheRuns));
  if (unverified) lines.push("Review findings are unverified because verifier is disabled.");
  const approvalLine = formatApproval(approval);
  if (approvalLine) lines.push(approvalLine);
  lines.push(`Report: ${reportPath}`);
  return lines.join("\n");
}
function addStaticChecks(lines: string[], checks: StaticCheckStat[] | undefined): void {
  if (!checks?.length) return;
  lines.push(
    "",
    "## Static checks",
    "",
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
  );
  for (const check of [...checks].sort((left, right) => left.tool.localeCompare(right.tool)))
    lines.push(
      `| ${safeCell(check.tool)} | ${safeCell(check.status)} | ${check.findings_n} | ${safeCell(check.detail ?? "")} |`,
    );
}

function addFindings(
  lines: string[],
  findings: Finding[],
  cacheRuns: FindingCacheRuns,
  documentation?: DocumentationOutput,
): void {
  for (const finding of findings) {
    lines.push(
      `## ${escapeMd(finding.severity)} — ${escapeMd(oneLine(finding.file))}:${finding.line} — ${escapeMd(oneLine(finding.title))}${localCitation(documentation, finding.id)}`,
    );
    lines.push(
      "",
      cleanBlock(finding.body),
      "",
      `Confidence: ${finding.confidence}${cachedRun(finding, cacheRuns)}`,
    );
    if (finding.verdict === "unsure")
      lines.push(`verifier unsure: ${escapeMd(oneLine(finding.verifier_reason ?? "reason unavailable"))}`);
    if (finding.rule_id) lines.push(`Rule: ${escapeMd(finding.rule_id)}`);
    if (finding.suggestion)
      lines.push(
        "",
        `${tick.repeat(3)}suggestion`,
        finding.suggestion.replaceAll(tick, `\\${tick}`),
        tick.repeat(3),
      );
    const attribution = renderCustomAgentAttribution(finding.custom_agent_name);
    if (attribution) lines.push(attribution);
    lines.push("");
  }
}
function localCitation(documentation: DocumentationOutput | undefined, findingId: string): string {
  const claims = documentation?.citations
    .filter((item) => item.finding_id === findingId)
    .flatMap((citation) => citation.claims.map((claim) => docText(claim.evidence_id)));
  return claims?.length
    ? ` — ${[...new Set(claims)].map((evidenceId) => `evidence:${evidenceId}`).join(", ")}`
    : "";
}
function findingLines(findings: Finding[], cacheRuns: FindingCacheRuns): string[] {
  return findings.map(
    (f) =>
      `${f.severity.padEnd(8)} ${safeCell(f.file)}:${f.line} ${safeCell(f.title)}${renderVerifierUncertainty(f)}${cachedRun(f, cacheRuns)}`,
  );
}

export function renderVerifierUncertainty(finding: Finding): string {
  return finding.verdict === "unsure"
    ? ` — verifier unsure: ${safeCell(finding.verifier_reason ?? "reason unavailable")}`
    : "";
}

function cachedRun(finding: Finding, cacheRuns: FindingCacheRuns): string {
  const runId = cacheRuns.get(finding.id);
  return runId ? ` (cached, run ${runId.slice(0, 8)})` : "";
}
function addLocalDocumentation(lines: string[], documentation: DocumentationOutput | undefined): void {
  if (!documentation) return;
  lines.push(
    "",
    "## Documentation",
    "",
    `Status: ${documentation.enabled ? (documentation.diagnostics ? "enabled" : "unavailable") : "disabled"}`,
  );
  const diagnostics = documentation.diagnostics;
  if (diagnostics) {
    lines.push(
      `Candidates: repository-only ${diagnostics.candidates.repository_only}; external ${diagnostics.candidates.external}; unknown ${diagnostics.candidates.unknown}`,
    );
    lines.push(
      `Claims: ${diagnostics.claims}; assessments affirmative ${diagnostics.assessments.affirmative}, negative ${diagnostics.assessments.negative}, unknown ${diagnostics.assessments.unknown}, missing ${diagnostics.assessments.missing}`,
    );
    const http = diagnostics.http;
    lines.push(
      `HTTP: ${http.attempted} attempted, ${http.deduped} deduped, ${http.failures} failures, ${http.omitted} omitted, ${http.unusable} unusable`,
    );
    if (diagnostics.suppressed_candidates)
      lines.push(`External-gate suppressed: ${diagnostics.suppressed_candidates}`);
  }
  if (documentation.omitted.citations || documentation.omitted.evidence)
    lines.push(
      `Omitted: ${documentation.omitted.citations} citations, ${documentation.omitted.evidence} evidence records`,
    );
  if (!documentation.evidence.length) return;
  lines.push("", "Evidence", "");
  for (const evidence of documentation.evidence) {
    lines.push(
      `Evidence ${docText(evidence.evidence_id)} · ${docText(evidence.library_id)} ${docText(evidence.version)}`,
    );
    lines.push(`Source: ${docText(evidence.source_id)}`);
    lines.push(`Retrieved: ${docText(evidence.retrieved_at)}`);
    lines.push(`Framed digest: ${docText(evidence.content_sha256)}`);
    lines.push("External reference data:", `<pre><code>${docHtml(evidence.excerpt)}</code></pre>`, "");
  }
}
function docText(value: string): string {
  return Array.from(
    value.replace(/https?:\/\/\S+|www\.\S+/gi, "[url omitted]").replaceAll("@", "@\u200b"),
    (char) => (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char),
  )
    .join("")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
function docHtml(value: string): string {
  return docText(value);
}

export function hasAtOrAbove(findings: Finding[], severity: Severity): boolean {
  return findings.some((finding) => rank[finding.severity] >= rank[severity]);
}

function safeTimestamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}
async function ensureReportsIgnored(repo: string): Promise<void> {
  const path = join(repo, ".revu", ".gitignore");
  const existing = await readFile(path, "utf8").catch(() => "");
  const lines = existing.split(/\r?\n/).filter((line) => line.length > 0);
  if (!lines.includes("reports/")) lines.push("reports/");
  await writeFile(path, `${lines.join("\n")}\n`);
}

function safeCell(value: string): string {
  return oneLine(value).replace(/[|\x60<>]/g, "");
}
function escapeMd(value: string): string {
  return value.replace(/[\\\x60*_{}[\]()#+\-.!|<>]/g, "\\$&");
}
function oneLine(value: string): string {
  return cleanBlock(value)
    .replace(/[\r\n\t]+/g, " ")
    .trim();
}
function cleanBlock(value: string): string {
  return [...value]
    .map((char) => {
      const code = char.charCodeAt(0);
      return code === 10 || code === 9 || (code >= 32 && !(code >= 127 && code <= 159)) ? char : " ";
    })
    .join("")
    .trim();
}
