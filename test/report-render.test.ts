import { expect, test } from "bun:test";
import { renderReport, renderTerminal } from "../src/output/report.ts";
import { renderPrSummary } from "../src/output/summary.ts";
import type { ApprovalResult } from "../src/stages/approval.ts";
import type { Finding } from "../src/types.ts";

const finding = (id = "f", severity: Finding["severity"] = "high"): Finding => ({
  id,
  source: "correctness",
  kind: "bug",
  severity,
  file: "src/a.ts",
  line: 2,
  title: "External claim",
  body: "body",
  confidence: 1,
  verdict: "real",
});
const documentation = (enabled = true, multiple = false) =>
  ({
    schema_version: 1,
    enabled,
    diagnostics: enabled
      ? {
          inventory_complete: true,
          task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
          candidates: { repository_only: 0, external: 1, unknown: 0 },
          claims: 1,
          assessments: { affirmative: 1, negative: 0, unknown: 0, missing: 0 },
          http: { attempted: 1, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
          qualified_findings: 1,
          suppressed_candidates: 2,
          suppression_reasons: Object.fromEntries(
            [
              "incomplete",
              "unknown",
              "missing_assessment",
              "missing_evidence",
              "duplicate",
              "overflow",
              "disabled",
              "unresolved",
              "capped",
              "failed",
              "aborted",
              "other",
            ].map((key) => [key, 0]),
          ),
        }
      : undefined,
    citations: [
      {
        finding_id: "f",
        candidate_id: "c",
        group_id: "g",
        digest: "d",
        receipt_digest: "r",
        claims: [{ claim_id: "claim", evidence_id: "e1" }],
      },
      ...(multiple
        ? [
            {
              finding_id: "f",
              candidate_id: "c2",
              group_id: "g2",
              digest: "d2",
              receipt_digest: "r2",
              claims: [
                { claim_id: "claim2", evidence_id: "e2" },
                { claim_id: "duplicate", evidence_id: "e1" },
              ],
            },
          ]
        : []),
    ],
    evidence: [
      {
        evidence_id: "e1",
        source_id: "context7-docs",
        library_id: "zod",
        version: "3.0.0",
        excerpt: "<script>alert(1)</script> @owner https://secret.example/x",
        content_sha256: "framed",
        retrieved_at: "2026-01-01T00:00:00.000Z",
      },
      ...(multiple
        ? [
            {
              evidence_id: "e2",
              source_id: "context7-docs",
              library_id: "zod",
              version: "3.0.0",
              excerpt: "second",
              content_sha256: "framed2",
              retrieved_at: "2026-01-01T00:00:00.000Z",
            },
          ]
        : []),
    ],
    omitted: { citations: 1, evidence: 1 },
  }) as never;

test("documentation is absent by default and repository-only stays uncited", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  expect(renderReport(input, [finding()])).not.toContain("Documentation");
  expect(renderPrSummary({ findings: [finding()], inline: [finding()] })).not.toContain("Documentation");
});

test("local report renders static checks only when present", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  expect(renderReport(input, [], undefined, [], undefined, new Map(), undefined, [])).not.toContain(
    "Static checks",
  );
  const report = renderReport(input, [], undefined, [], undefined, new Map(), undefined, [
    { tool: "z", status: "failed", detail: "<bad>|detail", findings_n: 2 },
    { tool: "a", status: "ok", findings_n: 0 },
  ]);
  expect(report).toContain("## Static checks");
  expect(report).toContain("| a | ok | 0 |  |");
  expect(report).toContain("| z | failed | 2 | baddetail |");
  expect(report.indexOf("| a | ok")).toBeLessThan(report.indexOf("| z | failed"));
});

test("local and PR renderers cite safely and keep footer last", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  const report = renderReport(input, [finding()], undefined, [], undefined, new Map(), documentation());
  expect(report).toContain("evidence:e1");
  expect(report).toContain("External reference data:");
  expect(report).toContain("&lt;script&gt;");
  expect(report).not.toContain("<script>");
  const summary = renderPrSummary({
    findings: [finding(), finding("n", "low")],
    inline: [finding()],
    nitpicks: [finding("n", "low")],
    documentation: documentation(),
    footer: { enabled: true, url: "", label: "revu", runId: "12345678" },
  });
  expect(summary).toContain("f → e1");
  expect(summary).toContain("Inline finding → evidence");
  expect(summary).toContain("External-gate suppressed: 2");
  expect(summary).toContain("Omitted: 1 citations, 1 evidence records");
  expect(summary).toEndWith("<sub>Reviewed by revu · revu 0.1.0 · run 12345678</sub>\n");
});

test("local and PR renderers aggregate citation bundles in order", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  const documentationOutput = documentation(true, true);
  const report = renderReport(input, [finding()], undefined, [], undefined, new Map(), documentationOutput);
  const summary = renderPrSummary({
    findings: [finding()],
    inline: [finding()],
    documentation: documentationOutput,
  });
  expect(report).toContain("evidence:e1, evidence:e2");
  expect(summary).toContain("f → e1, e2");
  expect(summary.indexOf("e1")).toBeLessThan(summary.indexOf("e2"));
  expect(report.match(/evidence:e1/g)).toHaveLength(1);
  expect(summary.match(/f → e1, e2/g)).toHaveLength(1);
});

test("documentation status distinguishes disabled and unavailable", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  expect(renderReport(input, [], undefined, [], undefined, new Map(), documentation(false))).toContain(
    "Status: disabled",
  );
  expect(
    renderReport(input, [], undefined, [], undefined, new Map(), {
      enabled: true,
      citations: [],
      evidence: [],
      omitted: { citations: 0, evidence: 0 },
    } as never),
  ).toContain("Status: unavailable");
});

test("local reports render escaped custom-agent attribution after suggestions", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  const ordinary = renderReport(input, [finding()]);
  expect(renderReport(input, [{ ...finding(), custom_agent_name: "" }])).toBe(ordinary);
  const report = renderReport(input, [
    { ...finding(), suggestion: "fix", custom_agent_name: "agent <bad> &\"'" },
  ]);
  expect(report.indexOf("```suggestion")).toBeLessThan(report.indexOf("<sub>Custom agent:"));
  expect(report).toContain("<sub>Custom agent: agent &lt;bad&gt; &amp;&quot;&#39;</sub>");
  expect(report).not.toContain("revu:custom-agent");
});

test("report and terminal render approval outcomes exactly once", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  const approvals: Array<[ApprovalResult, string]> = [
    [
      { mode: "shadow", decision: "would_approve", reason: "no_blocking_findings", blocking: 0 },
      "Approval (shadow): would approve — no blocking findings",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "blocking_findings", blocking: 1 },
      "Approval (shadow): not eligible — 1 blocking finding",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "blocking_findings", blocking: 2 },
      "Approval (shadow): not eligible — 2 blocking findings",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "run_partial", blocking: 0 },
      "Approval (shadow): not eligible — run partial",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "run_refused", blocking: 0 },
      "Approval (shadow): not eligible — run refused",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "run_aborted", blocking: 0 },
      "Approval (shadow): not eligible — run aborted",
    ],
    [
      { mode: "shadow", decision: "not_eligible", reason: "run_failed", blocking: 0 },
      "Approval (shadow): not eligible — run failed",
    ],
    [
      { mode: "live", decision: "live_blocked", reason: "live_unsupported", blocking: 0 },
      "Approval (live): blocked — live approval is not supported in v1",
    ],
  ];
  for (const [approval, line] of approvals) {
    const outputs = [
      renderReport(input, [], undefined, [], undefined, new Map(), undefined, undefined, undefined, approval),
      renderTerminal([], "report.md", [], new Map(), false, approval),
    ];
    for (const output of outputs)
      expect(output.split("\n").filter((outputLine) => outputLine === line)).toHaveLength(1);
  }
});

for (const reused of [false, true]) {
  test(`local unsure nitpicks show escaped uncertainty (reused=${reused})`, () => {
    const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
    const unsure: Finding = {
      ...finding("unsure", "low"),
      verdict: "unsure",
      verifier_reason: "Read limit\n<script>*unknown*\u001b[31m",
    };
    const cacheRuns = new Map(reused ? [[unsure.id, "12345678-cache"]] : []);
    const report = renderReport(input, [unsure], undefined, [unsure], undefined, cacheRuns);
    const terminal = renderTerminal([unsure], "report.md", [unsure], cacheRuns);
    expect(report).toContain("verifier unsure: Read limit \\<script\\>\\*unknown\\* \\[31m");
    expect(terminal).toContain("verifier unsure: Read limit script*unknown* [31m");
    for (const text of [report, terminal]) {
      expect(text).not.toContain("<script>");
      expect(text).not.toContain("\u001b");
      expect(text.includes("cached, run 12345678")).toBe(reused);
    }
    const confirmed = { ...unsure, verdict: "real" as const };
    expect(renderTerminal([confirmed], "report.md", [confirmed])).not.toContain("verifier unsure");
    expect(renderReport(input, [confirmed], undefined, [confirmed])).not.toContain("verifier unsure");
  });
}

test("absent approval preserves established report and terminal output", () => {
  const input = { mode: "branch", base_sha: "a", head_sha: "b" } as never;
  expect(renderReport(input, [])).toBe("# revu branch report\n\nBase: a\nHead: b\n\nNo findings.\n");
  expect(renderTerminal([], "report.md")).toBe("No findings.\nReport: report.md");
});
