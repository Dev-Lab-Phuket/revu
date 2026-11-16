import packageJson from "../../package.json" with { type: "json" };
import { type CostComponents, type Prices, type UsageCostTotals, aggregateRunCosts } from "../cost.ts";
import type { RecallResult } from "../memory/hindsight.ts";
import type { RunResult } from "../runner/runner.ts";
import { type ApprovalResult, formatApproval } from "../stages/approval.ts";
import type {
  CacheSummary,
  EffectiveProfile,
  Finding,
  ModelStats,
  ReviewerInstanceStats,
  ReviewerSkippedStats,
  RiskReport,
  Severity,
  StaticCheckStat,
} from "../types.ts";
import { GITHUB_COMMENT_BODY_LIMIT } from "../vcs/provider.ts";
import { renderCustomAgentAttribution } from "./custom-agent-footer.ts";
import type { DocumentationOutput } from "./documentation.ts";

export const SUMMARY_MARKER = "<!-- revu:summary -->";
const severities: Severity[] = ["critical", "high", "medium", "low"];
const priorities = new Map([
  ["high", 0],
  ["medium", 1],
  ["low", 2],
]);
const MAX_ROWS = 10;
const MAX_TEXT = 240;
const COMMAND_HELP = [
  "<details>",
  "<summary>Interact with revu</summary>",
  "",
  "Post a PR conversation comment (not a review-thread reply), with a command alone on its first nonempty line:",
  "",
  "- `@revu review` — Run a full standard review and resume automatic reviews.",
  "- `@revu ultrareview` — Run a full deeper review with high effort and 3 correctness samples, and resume automatic reviews.",
  "- `@revu ignore` — Pause automatic reviews until `@revu review` or `@revu ultrareview`.",
  "- `@revu fix` — Run the fixer when enabled; otherwise return a fix prompt for open findings.",
  "- `@revu ask <question>` or `@revu <multiword question>` — Answer one bounded read-only PR question with pinned-head sources (no linked repositories).",
  "",
  "Commands require a running poller with posting enabled for this repository. Review commands require owner, member, collaborator, or write access; ignore and fix allow the PR author, configured teachers, or users with write access. Configured budgets and run limits still apply.",
  "",
  "</details>",
].join("\n");

interface StaticContext {
  tool: string;
  status: "ok" | "skipped" | "pending" | "failed";
  detail?: string;
  findings: Finding[];
}
interface StageFailure {
  stage: string;
  message: string;
}

export interface FooterOptions {
  enabled: boolean;
  url: string;
  label: string;
  runId: string;
  app?: { external_url?: string | undefined; html_url?: string | undefined; name?: string | undefined };
}

export interface WalkthroughRow {
  path: string;
  change: string;
  reason: string;
}
export function renderWalkthroughTable(rows: readonly WalkthroughRow[]): string {
  if (!rows.length) return "";
  return [
    "### Walkthrough",
    "",
    "| File | Change | Reason |",
    "| --- | --- | --- |",
    ...[...rows]
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((row) => `| ${cell(row.path)} | ${cell(row.change)} | ${cell(row.reason)} |`),
  ].join("\n");
}

export function renderPrSummary(input: {
  findings: Finding[];
  inline: Finding[];
  nitpicks?: Finding[];
  outsideDiff?: Finding[];
  inlineOverflow?: Finding[];
  unverified?: Finding[];
  /** @deprecated use inlineOverflow. */
  overflow?: Finding[];
  static?: StaticContext[];
  static_checks?: StaticCheckStat[];
  risk?: RiskReport;
  failures?: StageFailure[];
  diagnostics?: string[];
  recall?: RecallResult;
  outcomeSuppressed?: number;
  profile?: EffectiveProfile;
  chunks?: number;
  chunksReused?: number;
  scope?: {
    kind: "full" | "incremental";
    reason?: string | undefined;
    scopedFiles: number;
    totalFiles: number;
  };
  samples?: number;
  instances?: ReviewerInstanceStats[];
  tokens?: number;
  skipped?: ReviewerSkippedStats;
  gate?: ProfileOptions["gate"];
  models?: ModelStats;
  cache?: CacheSummary | null;
  tasksReused?: number;
  tasksTotal?: number;
  prices?: Prices;
  accounting?: UsageCostTotals;
  stageUsage?: Array<{ name: string; model: string; usage: RunResult["usage"]; attempts: number }>;
  prefixCacheHits?: number | undefined;
  prefixCacheMeasured?: number | undefined;
  sinceLastReview?: {
    fixed: number;
    still_open: number;
    unsure: number;
    new: number;
    needsALook?: { file: string; fingerprint: string }[];
  };
  footer?: FooterOptions;
  documentation?: DocumentationOutput;
  walkthrough?: readonly WalkthroughRow[];
  approval?: ApprovalResult;
}): string {
  const render = (
    documentation?: DocumentationOutput,
    summaryOmitted = 0,
    includeWalkthrough = true,
  ): string => {
    const counts = new Map<Severity, number>(severities.map((severity) => [severity, 0]));
    for (const finding of input.findings)
      counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
    const lines = [SUMMARY_MARKER, "", "## revu review", "", "| Severity | Count |", "| --- | ---: |"];
    for (const severity of severities) lines.push(`| ${severity} | ${counts.get(severity) ?? 0} |`);
    if (includeWalkthrough && input.walkthrough?.length)
      lines.push("", renderWalkthroughTable(input.walkthrough));
    lines.push("", `Inline comments: ${input.inline.length}`);
    if (input.sinceLastReview)
      lines.push(
        "",
        "### Since last review",
        "",
        `${input.sinceLastReview.fixed} fixed, ${input.sinceLastReview.still_open} still open, ${input.sinceLastReview.unsure} unsure, ${input.sinceLastReview.new} new`,
      );
    if (input.sinceLastReview?.needsALook?.length) {
      lines.push("", "Needs a look:");
      for (const item of input.sinceLastReview.needsALook)
        lines.push(`- ${escapeText(item.file)} (${escapeText(item.fingerprint)})`);
    }
    addCollapsedFindings(lines, "Nitpicks", input.nitpicks ?? [], documentation);
    addCollapsedFindings(lines, "Outside the diff", input.outsideDiff ?? [], documentation);
    addCollapsedFindings(lines, "Unverified findings", input.unverified ?? [], documentation);
    addProfile(
      lines,
      input.profile,
      input.chunks,
      input.chunksReused,
      input.scope,
      input.samples,
      input.instances,
      input.skipped,
      input.gate,
      input.models,
      input.prices,
      input.stageUsage,
      input.cache,
      input.tasksReused,
      input.tasksTotal,
      input.accounting,
      input.prefixCacheHits,
      input.prefixCacheMeasured,
    );
    if (input.outcomeSuppressed) lines.push(`Outcome-suppressed: ${input.outcomeSuppressed}`);
    addStatic(lines, input.static);
    addStaticChecks(lines, input.static_checks);
    addRisk(lines, input.risk);
    addRecall(lines, input.recall);
    addFailures(lines, input.failures);
    if (input.diagnostics?.length)
      lines.push("", ...input.diagnostics.map((diagnostic) => `Diagnostic: ${escapeText(diagnostic)}`));
    addCollapsedFindings(
      lines,
      "Findings kept in summary",
      input.inlineOverflow ?? input.overflow ?? [],
      documentation,
    );
    addDocumentation(lines, documentation, input.inline, summaryOmitted);
    const approval = formatApproval(input.approval);
    if (approval) lines.push("", approval);
    lines.push("", COMMAND_HELP);
    const footer = renderFooter(input.footer, "html");
    if (footer) lines.push("", "---", footer);
    return `${lines.join("\n")}\n`;
  };
  const full = render(input.documentation);
  if (Buffer.byteLength(full, "utf8") <= GITHUB_COMMENT_BODY_LIMIT) return full;
  const withoutWalkthrough = render(input.documentation, 0, false);
  if (Buffer.byteLength(withoutWalkthrough, "utf8") <= GITHUB_COMMENT_BODY_LIMIT) return withoutWalkthrough;
  if (!input.documentation) return boundSummary(input);
  const selected = selectSummaryDocumentation(
    input.documentation,
    (documentation, omitted) =>
      Buffer.byteLength(render(documentation, omitted, false), "utf8") <= GITHUB_COMMENT_BODY_LIMIT,
  );
  const summary = render(selected.documentation, selected.omitted, false);
  return Buffer.byteLength(summary, "utf8") <= GITHUB_COMMENT_BODY_LIMIT ? summary : boundSummary(input);
}

function boundSummary(input: Parameters<typeof renderPrSummary>[0]): string {
  // Rebuild complete blocks from structured data instead of clipping Markdown.
  const lines = [
    SUMMARY_MARKER,
    "",
    "## revu review",
    "",
    "Summary truncated to GitHub comment limit.",
    "Summary details omitted; compact findings follow. Long locations/titles may be shortened.",
    "",
    "| Severity | Count |",
    "| --- | ---: |",
  ];
  for (const severity of severities) {
    const count = input.findings.filter((finding) => finding.severity === severity).length;
    lines.push(["|", severity, "|", count, "|"].join(" "));
  }
  lines.push("", ["Inline comments:", input.inline.length].join(" "));
  if (input.failures?.length)
    lines.push(
      "",
      [
        "Review incomplete: ",
        input.failures.length,
        " stage failure(s). Findings do not represent a complete review.",
      ].join(""),
    );
  const categories = [
    ["Outside the diff", input.outsideDiff ?? []],
    ["Findings kept in summary", input.inlineOverflow ?? input.overflow ?? []],
    ["Unverified findings", input.unverified ?? []],
    ["Nitpicks", input.nitpicks ?? []],
  ] as const;
  const footer = renderFooter(input.footer, "html");
  let tail = ["", "", COMMAND_HELP, ...(footer ? ["", "---", footer] : []), ""].join("\n");
  // Reserve complete headings and worst-case omission disclosures before row admission.
  const categoryReserve = categories.length * 200;
  if (Buffer.byteLength(lines.join("\n") + tail, "utf8") + categoryReserve > GITHUB_COMMENT_BODY_LIMIT)
    tail = ["", "", COMMAND_HELP, "", "Footer omitted to fit GitHub comment limit.", ""].join("\n");
  let bytes = Buffer.byteLength(lines.join("\n") + tail, "utf8") + categoryReserve;
  for (const [title, findings] of categories) {
    if (!findings.length) continue;
    lines.push("", ["### ", title, " (", findings.length, ")"].join(""), "");
    let included = 0;
    const sorted = [...findings].sort(
      (a, b) =>
        severities.indexOf(a.severity) - severities.indexOf(b.severity) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line ||
        a.title.localeCompare(b.title),
    );
    for (const finding of sorted) {
      const literal = (value: string) =>
        escapeText(value).replace(/[\\\x60*_[\]~.:@()/]/g, (char) =>
          ["&#", char.charCodeAt(0), ";"].join(""),
        );
      const row = [
        "- <code>",
        literal(finding.file),
        ":",
        finding.line,
        "</code> — <code>",
        literal(finding.title),
        "</code>",
        ...(finding.verdict === "unsure"
          ? [
              " — verifier unsure: <code>",
              literal(finding.verifier_reason ?? "reason unavailable"),
              "</code>",
            ]
          : []),
      ].join("");
      const rowBytes = Buffer.byteLength(row, "utf8") + 1;
      if (bytes + rowBytes > GITHUB_COMMENT_BODY_LIMIT) break;
      lines.push(row);
      bytes += rowBytes;
      included++;
    }
    lines.push(
      "",
      [
        "Included ",
        included,
        "; omitted ",
        findings.length - included,
        " of ",
        findings.length,
        " findings.",
      ].join(""),
    );
  }
  return lines.join("\n") + tail;
}

export function renderFooter(
  footer: FooterOptions | undefined,
  format: "html" | "markdown",
): string | undefined {
  if (!footer?.enabled) return undefined;
  const label = footer.label || footer.app?.name || "revu";
  const url = footer.url || footer.app?.external_url || footer.app?.html_url;
  const reviewedBy = url
    ? format === "html"
      ? `<a href="${escapeAttribute(url)}">${escapeText(label)}</a>`
      : `[${label}](${escapeMarkdownUrl(url)})`
    : escapeText(label);
  const install =
    format === "html" && footer.app?.html_url
      ? ` · <a href="${escapeAttribute(footer.app.html_url)}">install</a>`
      : "";
  const line = `Reviewed by ${reviewedBy} · revu ${packageJson.version} · run ${footer.runId.slice(0, 8)}${install}`;
  return format === "html" ? `<sub>${line}</sub>` : line;
}

function escapeAttribute(value: string): string {
  return escapeText(value).replaceAll('"', "&quot;");
}

function escapeMarkdownUrl(value: string): string {
  return value.replace(/[\\()]/g, (char) => encodeURIComponent(char));
}

export function replaceStaticSection(summary: string, results: StaticContext[]): string {
  const lines = summary.trimEnd().split("\n");
  const start = lines.indexOf("### Static tools");
  const section: string[] = [];
  addStatic(section, results);
  if (start < 0) return `${lines.join("\n") + section.join("\n")}\n`;
  const rowsStart = start + 4;
  const rowsEnd = lines.findIndex((line, index) => index >= rowsStart && !isStaticRow(line));
  const end = rowsEnd < 0 ? lines.length : rowsEnd;
  const replacements = new Map(results.map((result) => [cell(result.tool), staticRow(result)]));
  const keptRows = lines.slice(rowsStart, end).map((line) => replacements.get(firstCell(line)) ?? line);
  for (const result of [...results].sort((a, b) => a.tool.localeCompare(b.tool))) {
    if (!keptRows.some((line) => firstCell(line) === cell(result.tool))) keptRows.push(staticRow(result));
  }
  const merged = [
    "",
    "### Static tools",
    "",
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
    ...keptRows,
  ];
  const spliceStart = start > 0 && lines[start - 1] === "" ? start - 1 : start;
  lines.splice(spliceStart, end - spliceStart, ...merged);
  return `${lines.join("\n")}\n`;
}

export function replaceStaticChecksSection(summary: string, checks: StaticCheckStat[]): string {
  if (!checks.length) return summary;
  const lines = summary.trimEnd().split("\n");
  const start = lines.indexOf("### Static checks");
  const section: string[] = [];
  addStaticChecks(section, checks);
  if (start < 0) return `${lines.join("\n") + section.join("\n")}\n`;
  const rowsStart = start + 4;
  const rowsEnd = lines.findIndex((line, index) => index >= rowsStart && !isStaticRow(line));
  const end = rowsEnd < 0 ? lines.length : rowsEnd;
  const replacements = new Map(
    checks.map((check) => [
      cell(check.tool),
      `| ${cell(check.tool)} | ${cell(check.status)} | ${check.findings_n} | ${cell(check.detail ?? "")} |`,
    ]),
  );
  const keptRows = lines.slice(rowsStart, end).map((line) => replacements.get(firstCell(line)) ?? line);
  for (const check of [...checks].sort((a, b) => a.tool.localeCompare(b.tool))) {
    if (!keptRows.some((line) => firstCell(line) === cell(check.tool)))
      keptRows.push(replacements.get(cell(check.tool)) as string);
  }
  const merged = [
    "",
    "### Static checks",
    "",
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
    ...keptRows,
  ];
  const spliceStart = start > 0 && lines[start - 1] === "" ? start - 1 : start;
  lines.splice(spliceStart, end - spliceStart, ...merged);
  return `${lines.join("\n")}\n`;
}
function addCollapsedFindings(
  lines: string[],
  title: string,
  findings: Finding[],
  documentation?: DocumentationOutput,
): void {
  if (!findings.length) return;
  lines.push("", `<details><summary>${title} (${findings.length})</summary>`, "");
  for (const finding of [...findings].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    lines.push(
      `- \`${escapeText(finding.file)}:${finding.line}\` — ${escapeText(finding.title)}${documentationCitation(documentation, finding.id) ? ` — ${documentationCitation(documentation, finding.id)}` : ""}`,
    );
    // Encode punctuation too: inline HTML alone does not disable every Markdown parser.
    if (finding.verdict === "unsure")
      lines[lines.length - 1] +=
        ` — verifier unsure: <code>${escapeText(finding.verifier_reason ?? "reason unavailable").replace(/[\\`*_[\]~.:@()/]/g, (char) => `&#${char.charCodeAt(0)};`)}</code>`;
    if (finding.suggestion)
      lines.push("", "```suggestion", finding.suggestion.replaceAll("```", "\\`\\`\\`"), "```");
    const attribution = renderCustomAgentAttribution(finding.custom_agent_name);
    if (attribution) lines.push(attribution);
  }
  lines.push("", "</details>");
}
function documentationCitation(
  documentation: DocumentationOutput | undefined,
  findingId: string,
): string | undefined {
  const claims = documentation?.citations
    .filter((item) => item.finding_id === findingId)
    .flatMap((citation) => citation.claims.map((claim) => docText(claim.evidence_id)));
  return claims?.length
    ? [...new Set(claims)].map((evidenceId) => `evidence:${evidenceId}`).join(", ")
    : undefined;
}
function addDocumentation(
  lines: string[],
  documentation: DocumentationOutput | undefined,
  inline: Finding[],
  summaryOmitted = 0,
): void {
  if (!documentation) return;
  const status = documentation.enabled ? (documentation.diagnostics ? "enabled" : "unavailable") : "disabled";
  lines.push("", "### Documentation", "", `Status: ${status}`);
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
  if (summaryOmitted) lines.push(`Summary limit: ${summaryOmitted} evidence bundles omitted.`);
  const mappings = inline.flatMap((finding) => {
    const evidenceIds = documentation.citations
      .filter((item) => item.finding_id === finding.id)
      .flatMap((citation) => citation.claims.map((claim) => docText(claim.evidence_id)));
    return evidenceIds.length ? [`${docText(finding.id)} → ${[...new Set(evidenceIds)].join(", ")}`] : [];
  });
  if (!mappings.length && !documentation.evidence.length) return;
  lines.push("", "<details><summary>Documentation details</summary>", "");
  if (mappings.length) {
    lines.push("Inline finding → evidence", ...mappings.map((item) => `- ${item}`), "");
  }
  for (const evidence of documentation.evidence) {
    lines.push(
      `Evidence ${docText(evidence.evidence_id)} · ${docText(evidence.library_id)} ${docText(evidence.version)}`,
    );
    lines.push(`Source: ${docText(evidence.source_id)}`);
    lines.push(`Retrieved: ${docText(evidence.retrieved_at)}`);
    lines.push(`Framed digest: ${docText(evidence.content_sha256)}`);
    lines.push("External reference data:", `<pre><code>${docHtml(evidence.excerpt)}</code></pre>`, "");
  }
  lines.push("</details>");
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

function selectSummaryDocumentation(
  documentation: DocumentationOutput,
  fits: (documentation: DocumentationOutput, omitted: number) => boolean,
): { documentation: DocumentationOutput; omitted: number } {
  const citations = [...documentation.citations].sort((left, right) =>
    `${left.finding_id}\0${left.candidate_id}`.localeCompare(`${right.finding_id}\0${right.candidate_id}`),
  );
  const evidence = new Map(documentation.evidence.map((item) => [item.evidence_id, item]));
  const selected: typeof citations = [];
  for (const citation of citations) {
    if (citation.claims.some((claim) => !evidence.has(claim.evidence_id))) continue;
    const next = projectSummaryDocumentation(documentation, [...selected, citation]);
    if (fits(next, citations.length - selected.length - 1)) selected.push(citation);
  }
  return {
    documentation: projectSummaryDocumentation(documentation, selected),
    omitted: citations.length - selected.length,
  };
}

function projectSummaryDocumentation(
  documentation: DocumentationOutput,
  citations: DocumentationOutput["citations"],
): DocumentationOutput {
  const evidence = new Map(documentation.evidence.map((item) => [item.evidence_id, item]));
  const selectedEvidence = new Set(
    citations.flatMap((citation) => citation.claims.map((claim) => claim.evidence_id)),
  );
  return {
    ...documentation,
    citations,
    evidence: [...selectedEvidence]
      .map((id) => evidence.get(id))
      .filter((item): item is DocumentationOutput["evidence"][number] => item !== undefined)
      .sort((left, right) => left.evidence_id.localeCompare(right.evidence_id)),
    omitted: {
      citations: documentation.omitted.citations + documentation.citations.length - citations.length,
      evidence:
        documentation.omitted.evidence +
        documentation.evidence.filter((item) => !selectedEvidence.has(item.evidence_id)).length,
    },
  };
}
export interface ProfileOptions {
  /** Local reports preserve legacy amount-only cells and explain unknown billing below. */
  unclassifiedCostLabels?: "inline" | "note";
  profile?: EffectiveProfile | undefined;
  chunks?: number | undefined;
  chunksReused?: number | undefined;
  scope?:
    | { kind: "full" | "incremental"; reason?: string | undefined; scopedFiles: number; totalFiles: number }
    | undefined;
  samples?: number | undefined;
  instances?: ReviewerInstanceStats[] | undefined;
  skipped?: ReviewerSkippedStats | undefined;
  models?: ModelStats | undefined;
  prices?: Prices | undefined;
  stageUsage?: Parameters<typeof aggregateRunCosts>[3] | undefined;
  accounting?: UsageCostTotals | undefined;
  cache?: CacheSummary | null | undefined;
  tasksReused?: number | undefined;
  tasksTotal?: number | undefined;
  prefixCacheHits?: number | undefined;
  prefixCacheMeasured?: number | undefined;
  unverified?: boolean | undefined;
  gate?: { skipped: number; light: number; memoHits: number } | undefined;
}

export function renderProfile(options: ProfileOptions): string[] {
  if (!options.profile) return [];
  const instances = options.instances ?? [];
  const totals =
    options.accounting ??
    aggregateRunCosts(instances, options.models ?? {}, options.prices ?? {}, options.stageUsage ?? []);
  const lines = [
    "### Profile",
    "",
    `Profile: ${escapeText(options.profile.name)} (${escapeText(options.profile.reason)})`,
    ...(options.scope
      ? [
          `scope ${options.scope.kind} (${escapeText(options.scope.reason ?? "unknown")}): ${options.scope.scopedFiles} of ${options.scope.totalFiles} files`,
        ]
      : []),
    `Chunks: ${options.chunks ?? 1}${options.chunksReused === undefined ? "" : ` (${options.chunksReused} cached)`}; reviewer instances: ${options.instances?.length ?? options.samples ?? 1}`,
  ];
  const fallbackLabels = new Set<string>();
  for (const instance of instances) {
    for (const route of [instance, ...(instance.provenance?.attempts ?? [])]) {
      if (route.fallback_from && route.endpoint)
        fallbackLabels.add(
          `Explicit fallback: ${escapeText(route.fallback_from)} → ${escapeText(route.endpoint)}`,
        );
    }
  }
  for (const route of totals.stage_attempts ?? []) {
    if (route.fallback_from && route.endpoint)
      fallbackLabels.add(
        `Explicit fallback: ${escapeText(route.fallback_from)} → ${escapeText(route.endpoint)}`,
      );
  }
  for (const label of fallbackLabels) lines.push(label);
  const cacheLine = renderCacheDiagnostic(options.cache, options.tasksReused, options.tasksTotal);
  if (cacheLine) lines.push(cacheLine);
  const prefixCacheLine = renderPrefixCacheDiagnostic(options.prefixCacheHits, options.prefixCacheMeasured);
  if (prefixCacheLine) lines.push(prefixCacheLine);
  if (options.skipped?.guidelines) lines.push(`Skipped guideline tasks: ${options.skipped.guidelines}`);
  if (options.gate && (options.gate.skipped || options.gate.light || options.gate.memoHits))
    lines.push(
      `Gate: ${options.gate.skipped} skipped; ${options.gate.light} light; ${options.gate.memoHits} cached`,
    );
  const timedOut = instances.filter((instance) => instance.timed_out === true).length;
  const finalizedAfterCap = instances.filter((instance) => instance.finalized_after_cap === true).length;
  if (timedOut || finalizedAfterCap)
    lines.push(`Cap outcomes: ${timedOut} timed out; ${finalizedAfterCap} finalized after cap`);
  if (!totals.reviewers.size) return lines;
  lines.push(
    "",
    "| Reviewer | Model | Configured effort | Runs | Fresh in | Cached | Out | $ |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |",
  );
  // Local reports keep route-less cells stable without implying API/subscription billing.
  const profileMoney = (value: number, complete: boolean, components: CostComponents | undefined) =>
    options.unclassifiedCostLabels === "note" && !components?.api && !components?.subscription
      ? money(value, complete)
      : billingMoney(value, complete, components);
  for (const [reviewer, stats] of [...totals.reviewers].sort(([a], [b]) => a.localeCompare(b)))
    lines.push(
      `| ${cell(reviewer)} | ${cell(stats.model)} | ${stats.variant ?? "historical"} | ${stats.runs} | ${stats.cache_detail_complete === false ? "unavailable" : stats.tokens_input} | ${stats.cache_detail_complete === false ? "unavailable" : stats.tokens_cache_read} | ${stats.tokens_output + stats.tokens_reasoning} | ${profileMoney(stats.cost_usd, stats.cost_complete, stats.cost_components)} |`,
    );
  lines.push(
    `| **TOTAL** |  |  | ${[...totals.reviewers.values()].reduce((sum, row) => sum + row.runs, 0)} | ${totals.cache_detail_complete === false ? "unavailable" : totals.tokens_input} | ${totals.cache_detail_complete === false ? "unavailable" : totals.tokens_cache_read} | ${totals.tokens_output + totals.tokens_reasoning} | ${profileMoney(totals.cost_usd, totals.cost_complete, totals.cost_components)} |`,
    `Cache hit rate: ${(totals.measured_cache_input ?? 0) + (totals.measured_cache_read ?? 0) > 0 ? percent(totals.measured_cache_read ?? 0, (totals.measured_cache_input ?? 0) + (totals.measured_cache_read ?? 0)) : totals.cache_detail_complete === false ? "unavailable" : percent(totals.tokens_cache_read, totals.tokens_input + totals.tokens_cache_read)}${totals.cache_detail_complete === false ? " (known breakdowns only)" : ""}`,
  );
  if (totals.cache_detail_complete === false)
    lines.push(
      "Optional token breakdowns unavailable; configured-price costs conservatively charge unknown cache at full input rate, not exact invoices.",
    );
  if (totals.cache_detail_complete !== false && totals.usage_detail_complete === false)
    lines.push(
      "Reasoning token breakdown unavailable; output totals and configured-price costs retain measured billable usage.",
    );
  if (options.unclassifiedCostLabels === "note" && totals.cost_components?.unknown)
    lines.push(
      `Unclassified costs: ${money(totals.cost_components.unknown.cost_usd, totals.cost_components.unknown.cost_complete)} (billing route unavailable)`,
    );
  if (totals.unpriced_models.length)
    lines.push(`Unpriced models: ${totals.unpriced_models.map(cell).join(", ")}`);
  return lines;
}

export function renderCacheDiagnostic(
  cache: CacheSummary | null | undefined,
  tasksReused: number | undefined,
  tasksTotal: number | undefined,
): string | undefined {
  if (!cache) return undefined;
  const failure = cache.failure ? `; failure ${cache.failure.phase}/${cache.failure.cause}` : "";
  if (cache.status === "off") return `local cache: off (${cache.reason})${failure}`;
  if (tasksReused === undefined || tasksTotal === undefined) return undefined;
  const reused = `${tasksReused}/${tasksTotal} tasks reused`;
  const misses = Object.entries(cache.miss_components ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name.replace("policy_parts.", "")} ${count}`)
    .join(", ");
  const rejected = Object.entries(cache.rejections ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
  if (cache.status === "write_skipped")
    return `local cache: ${reused}; write skipped (${cache.reason})${failure}`;
  if (cache.written !== undefined || cache.rejected !== undefined)
    return `local cache: ${reused}${misses ? ` (misses: ${misses})` : ""}; written ${cache.written ?? 0}/${(cache.written ?? 0) + (cache.rejected ?? 0)}, rejected ${cache.rejected ?? 0}${rejected ? ` (${rejected})` : ""}${failure}`;
  return `local cache: ${reused}${misses ? ` (misses: ${misses})` : ""}${cache.reason ? ` (${cache.reason})` : ""}${failure}`;
}

export function renderPrefixCacheDiagnostic(
  hits: number | null | undefined,
  measured: number | null | undefined,
): string | undefined {
  return measured && measured > 0 && hits !== null && hits !== undefined
    ? `prefix cache: ${hits}/${measured} tasks hit`
    : measured === 0
      ? "prefix cache: unavailable"
      : undefined;
}

function addProfile(
  lines: string[],
  profile: EffectiveProfile | undefined,
  chunks: number | undefined,
  chunksReused: number | undefined,
  scope: ProfileOptions["scope"],
  samples: number | undefined,
  instances: ReviewerInstanceStats[] | undefined,
  skipped: ReviewerSkippedStats | undefined,
  gate: ProfileOptions["gate"],
  models: ModelStats | undefined,
  prices: Prices | undefined,
  stageUsage: ProfileOptions["stageUsage"],
  cache: ProfileOptions["cache"],
  tasksReused: ProfileOptions["tasksReused"],
  tasksTotal: ProfileOptions["tasksTotal"],
  accounting: ProfileOptions["accounting"],
  prefixCacheHits: ProfileOptions["prefixCacheHits"],
  prefixCacheMeasured: ProfileOptions["prefixCacheMeasured"],
): void {
  if (!profile) return;
  lines.push(
    "",
    ...renderProfile({
      profile,
      chunks,
      chunksReused,
      scope,
      samples,
      instances,
      skipped,
      gate,
      models,
      prices,
      stageUsage,
      cache,
      tasksReused,
      tasksTotal,
      accounting,
      prefixCacheHits,
      prefixCacheMeasured,
    }),
  );
}

export function billingMoney(
  value: number,
  complete: boolean,
  components: CostComponents | undefined,
): string {
  const labels: string[] = [];
  if (components?.subscription)
    labels.push(
      `subscription notional ${money(components.subscription.cost_usd, components.subscription.cost_complete)}`,
    );
  if (components?.api) labels.push(`API ${money(components.api.cost_usd, components.api.cost_complete)}`);
  if (components?.unknown)
    labels.push(`unclassified ${money(components.unknown.cost_usd, components.unknown.cost_complete)}`);
  return money(value, complete) + (labels.length ? ` (${labels.join("; ")})` : "");
}

function money(value: number, complete: boolean): string {
  return `${complete ? "" : "≥ "}$${value.toFixed(2)}`;
}

function percent(part: number, total: number): string {
  return total ? `${((part / total) * 100).toFixed(1)}%` : "0.0%";
}

function addFailures(lines: string[], failures: StageFailure[] | undefined): void {
  if (!failures?.length) return;
  lines.push("", "### Stage failures");
  for (const failure of failures.slice(0, MAX_ROWS))
    lines.push(`- ${escapeText(failure.stage)}: ${escapeText(failure.message)}`);
  if (failures.length > MAX_ROWS) lines.push(`${failures.length - MAX_ROWS} more stage failures omitted.`);
}
function addStatic(lines: string[], results: StaticContext[] | undefined): void {
  if (!results) return;
  lines.push(
    "",
    "### Static tools",
    "",
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
  );
  for (const result of [...results].sort((a, b) => a.tool.localeCompare(b.tool)))
    lines.push(staticRow(result));
}

function staticRow(result: StaticContext): string {
  return `| ${cell(result.tool)} | ${cell(result.status)} | ${result.findings.filter((finding) => finding.source === "static").length} | ${cell(result.detail ?? "")} |`;
}
function addStaticChecks(lines: string[], checks: StaticCheckStat[] | undefined): void {
  if (!checks?.length) return;
  lines.push(
    "",
    "### Static checks",
    "",
    "| Tool | Status | Findings | Detail |",
    "| --- | --- | ---: | --- |",
  );
  for (const check of [...checks].sort((left, right) => left.tool.localeCompare(right.tool)))
    lines.push(
      `| ${cell(check.tool)} | ${cell(check.status)} | ${check.findings_n} | ${cell(check.detail ?? "")} |`,
    );
}

function isStaticRow(row: string): boolean {
  return firstCell(row) !== "";
}

function firstCell(row: string): string {
  if (!row.startsWith("| ")) return "";
  const end = row.indexOf(" |", 2);
  return end < 0 ? "" : row.slice(2, end);
}

function addRecall(lines: string[], recall: RecallResult | undefined): void {
  if (!recall) return;
  lines.push("", "### Memory", "", `Status: ${escapeText(recall.status)}`);
  lines.push(`Hits: ${recall.hits.length}`);
  for (const note of recall.notes.slice(0, 5)) lines.push(`- ${escapeText(note)}`);
  if (recall.notes.length > 5) lines.push(`- ${recall.notes.length - 5} more memory notes omitted.`);
  if (recall.status !== "ok")
    lines.push("- Memory context may be incomplete; this is not a suppression or zero-history signal.");
}

function addRisk(lines: string[], report: RiskReport | undefined): void {
  if (!report) return;
  lines.push("", "### Risk", "", `Status: ${escapeText(report.status)}`);
  const notes = report.notes ?? [];
  for (const note of notes.slice(0, 5)) lines.push(`- ${escapeText(note)}`);
  if (notes.length > 5) lines.push(`- ${notes.length - 5} more risk notes omitted.`);
  if (report.status !== "ok") lines.push("- Partial/unavailable risk data is not a zero-risk signal.");
  const entries = report.entries
    .filter((entry) => !isNonSourceFile(entry.file))
    .sort(
      (a, b) =>
        (priorities.get(a.priority) ?? 9) - (priorities.get(b.priority) ?? 9) ||
        a.file.localeCompare(b.file) ||
        a.symbol.localeCompare(b.symbol),
    );
  if (!entries.length) {
    lines.push("", "No source-file risk entries.");
    return;
  }
  lines.push(
    "",
    "| Priority | File | Symbol | Fan-in | Has test | Flows |",
    "| --- | --- | --- | ---: | --- | --- |",
  );
  for (const entry of entries.slice(0, MAX_ROWS)) {
    lines.push(
      `| ${cell(entry.priority)} | ${cell(entry.file)} | ${cell(entry.symbol)} | ${entry.fan_in < 0 ? "unknown" : entry.fan_in} | ${cell(entry.has_test)} | ${cell(entry.flows.join(", "))} |`,
    );
  }
  if (entries.length > MAX_ROWS) lines.push(`\n${entries.length - MAX_ROWS} more risk rows omitted.`);
}

function isNonSourceFile(file: string): boolean {
  const basename = file.split("/").at(-1) ?? "";
  return (
    basename.startsWith(".") ||
    /\.(?:md|json|yaml|yml|toml|lock)$/i.test(file) ||
    file.startsWith("docs/") ||
    file.startsWith("agents/")
  );
}

function cell(value: string): string {
  return escapeText(value).replaceAll("|", "\\|");
}

function escapeText(value: string): string {
  return Array.from(bound(value), (char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127 ? " " : char;
  })
    .join("")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function bound(value: string): string {
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
}
