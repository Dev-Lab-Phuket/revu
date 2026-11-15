import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RecallResult } from "../src/memory/hindsight.ts";
import { renderReport, renderTerminal, writeMarkdownReport } from "../src/output/report.ts";
import {
  SUMMARY_MARKER,
  renderPrSummary,
  renderProfile,
  replaceStaticSection,
} from "../src/output/summary.ts";
import type { ApprovalResult } from "../src/stages/approval.ts";
import type { Finding, RiskReport } from "../src/types.ts";

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    id: "id",
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 2,
    title: "Bug",
    body: "body",
    confidence: 1,
    verdict: "real",
    ...overrides,
  };
}

function riskEntry(
  file: string,
  overrides: Partial<RiskReport["entries"][number]> = {},
): RiskReport["entries"][number] {
  return { file, symbol: "", fan_in: -1, flows: [], has_test: "unknown", priority: "high", ...overrides };
}

test("shared profile distinguishes notional subscription, API and explicit fallback", () => {
  const usage = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 };
  const instances = [
    {
      reviewer: "correctness" as const,
      chunk: 1,
      sample: 1,
      tokens_est: 0,
      model: "model",
      usage,
      usage_complete: true,
      billing: "subscription" as const,
    },
    {
      reviewer: "correctness" as const,
      chunk: 1,
      sample: 2,
      tokens_est: 0,
      model: "model",
      usage,
      usage_complete: true,
      billing: "api" as const,
      fallback_from: "sub",
      endpoint: "paid",
    },
  ];
  const options = {
    profile: { name: "standard", reason: "default" } as never,
    instances,
    prices: { model: { input: 2, output: 4 } },
  };
  const profile = renderProfile(options).join("\n");
  expect(profile).toContain("subscription notional $2.00");
  expect(profile).toContain("API $2.00");
  expect(profile).toContain("Explicit fallback: sub → paid");
  const summary = renderPrSummary({ findings: [], inline: [], ...options });
  expect(summary).toContain("subscription notional $2.00");
  const report = renderReport(
    { mode: "branch", base_sha: "base", head_sha: "head" } as never,
    [],
    undefined,
    [],
    options,
  );
  expect(report).toContain("subscription notional $2.00");
  expect(report).toContain("Explicit fallback: sub → paid");
});

test("renderPrSummary preserves existing findings before command help", () => {
  expect(renderPrSummary({ findings: [finding()], inline: [finding()], overflow: [] })).toStartWith(
    `${SUMMARY_MARKER}

## revu review

| Severity | Count |
| --- | ---: |
| critical | 0 |
| high | 1 |
| medium | 0 |
| low | 0 |

Inline comments: 1
`,
  );
});

for (const findings of [[], [finding()]]) {
  test(`PR summary command help with ${findings.length} findings`, () => {
    const output = renderPrSummary({
      findings,
      inline: findings,
      footer: { enabled: true, url: "", label: "revu", runId: "12345678" },
    });
    expect(output.match(/<summary>Interact with revu<\/summary>/g)).toHaveLength(1);
    expect([...output.matchAll(/^- `@revu (\w+)`/gm)].map((match) => match[1])).toEqual([
      "review",
      "ultrareview",
      "ignore",
      "fix",
    ]);
    expect(output).toContain("command alone on its first nonempty line");
    expect(output).toContain("PR conversation comment (not a review-thread reply)");
    expect(output).toContain("full standard review and resume automatic reviews");
    expect(output).toContain("high effort and 3 correctness samples");
    expect(output).toContain("until `@revu review` or `@revu ultrareview`");
    expect(output).toContain("fixer when enabled; otherwise return a fix prompt for open findings");
    expect(output).toContain("running poller with posting enabled");
    expect(output).toContain("owner, member, collaborator, or write access");
    expect(output).toContain("PR author, configured teachers, or users with write access");
    expect(output).toContain("Configured budgets and run limits still apply");
    expect(output.startsWith(SUMMARY_MARKER)).toBe(true);
    expect(output.indexOf("</details>")).toBeLessThan(output.indexOf("<sub>Reviewed by"));
    expect(output).toEndWith("<sub>Reviewed by revu · revu 0.1.0 · run 12345678</sub>\n");
  });
}

test("oversized PR summary retains command help and footer", () => {
  const output = renderPrSummary({
    findings: [],
    inline: [],
    diagnostics: Array.from({ length: 300 }, () => "x".repeat(240)),
    footer: { enabled: true, url: "", label: "revu", runId: "12345678" },
  });
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
  expect(output.match(/<summary>Interact with revu<\/summary>/g)).toHaveLength(1);
  expect(output).toContain("Summary truncated");
  expect(output).toEndWith("<sub>Reviewed by revu · revu 0.1.0 · run 12345678</sub>\n");
});

test("oversized footer fields remain bounded with command help", () => {
  for (const footer of [
    {
      enabled: true,
      url: "https://example.com/".concat("😀".repeat(30_000)),
      label: "revu",
      runId: "12345678",
    },
    { enabled: true, url: "", label: "revu", runId: "12345678", app: { html_url: "x".repeat(70_000) } },
  ]) {
    const output = renderPrSummary({
      findings: [],
      inline: [],
      diagnostics: Array.from({ length: 300 }, () => "x".repeat(240)),
      footer,
    });
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
    expect(output).toStartWith(SUMMARY_MARKER);
    expect(output.match(/<summary>Interact with revu<\/summary>/g)).toHaveLength(1);
    expect(output).toContain("Summary truncated to GitHub comment limit.");
    expect(output).toContain("<sub>Reviewed by");
    expect(output).toEndWith("</sub>\n");
  }
});

test("oversized collapsed findings cannot leave command help inside details or code", () => {
  for (const suggestion of [undefined, "~~~\n".concat("😀".repeat(30_000))]) {
    const findings = suggestion
      ? [finding({ suggestion })]
      : Array.from({ length: 500 }, () => finding({ title: "x".repeat(240) }));
    const output = renderPrSummary({ findings, inline: [], nitpicks: findings });
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
    expect(output).toContain("Summary details omitted");
    expect(output).toContain("### Nitpicks (");
    const html = Bun.markdown.html(output);
    expect(html).toContain("<summary>Interact with revu</summary>");
    expect(html.match(/<details>/g)).toHaveLength(1);
    expect(html.match(/<\/details>/g)).toHaveLength(1);
    expect(html).not.toContain("<pre>");
  }
});

test("compact fallback preserves totals, category counts and priority with explicit omissions", () => {
  const outside = finding({
    file: "outside.ts",
    title: "Outside issue",
    severity: "high",
    suggestion: "secret patch",
  });
  const overflow = finding({ file: "overflow.ts", title: "Overflow issue", severity: "medium" });
  const nits = Array.from({ length: 1000 }, (_, index) =>
    finding({
      file: "nit.ts",
      line: index + 1,
      severity: "low",
      title: "😀".repeat(120),
      verifier_reason: "omitted reason",
    }),
  );
  const input = {
    findings: [outside, overflow, ...nits],
    inline: [],
    outsideDiff: [outside],
    inlineOverflow: [overflow],
    nitpicks: nits,
  };
  const output = renderPrSummary(input);
  expect(output).toBe(renderPrSummary(input));
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
  expect(output).toContain("| high | 1 |");
  expect(output).toContain("| medium | 1 |");
  expect(output).toContain("| low | 1000 |");
  expect(output).toContain("### Outside the diff (1)");
  expect(output).toContain("### Findings kept in summary (1)");
  expect(output).toContain("### Nitpicks (1000)");
  expect(output).toContain("Outside issue");
  expect(output).toContain("Overflow issue");
  expect(output).not.toContain("secret patch");
  expect(output).not.toContain("omitted reason");
  const counts = [...output.matchAll(/Included (\d+); omitted (\d+) of (\d+) findings\./g)];
  expect(counts).toHaveLength(3);
  for (const count of counts) expect(Number(count[1]) + Number(count[2])).toBe(Number(count[3]));
  expect(Number(counts[2]?.[2])).toBeGreaterThan(0);
  expect(output.indexOf("Outside issue")).toBeLessThan(output.indexOf("### Nitpicks"));
});

test("compact fallback preserves literal uncertainty for every summary-only category", async () => {
  const reason = '</code><a href="https://evil.example">link</a> *bold*\n# heading';
  const outside = finding({ file: "outside.ts", verdict: "unsure", verifier_reason: reason });
  const overflow = finding({ file: "overflow.ts", verdict: "unsure" });
  const nitpick = finding({ file: "nit.ts", severity: "low", verdict: "unsure", verifier_reason: reason });
  const output = renderPrSummary({
    findings: [outside, overflow, nitpick],
    inline: [],
    outsideDiff: [outside],
    inlineOverflow: [overflow],
    nitpicks: [nitpick],
    diagnostics: Array.from({ length: 300 }, () => "x".repeat(240)),
  });
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
  expect(output.match(/verifier unsure: <code>/g)).toHaveLength(3);
  expect(output).toContain("verifier unsure: <code>reason unavailable</code>");
  const compact = output.split("<details>")[0] ?? "";
  const html = Bun.markdown.html(compact, { autolinks: true });
  expect(html).not.toMatch(/<a\b|<strong>|<em>|<h1>/);
  let text = "";
  await new HTMLRewriter()
    .on("li > code", {
      text(chunk) {
        text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  expect(text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')).toContain(
    reason.replaceAll("\n", " "),
  );
});

test("compact fallback preserves incomplete-review warning without raw failure text", () => {
  const findings = Array.from({ length: 1000 }, () => finding({ title: "😀".repeat(120) }));
  const output = renderPrSummary({
    findings,
    inline: [],
    outsideDiff: findings,
    failures: [
      { stage: "</details>\n# injected", message: "<script>raw failure</script>".repeat(30_000) },
      { stage: "verify", message: "unavailable" },
    ],
  });
  expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
  expect(output).toContain("Review incomplete: 2 stage failure(s).");
  expect(output).toContain("Findings do not represent a complete review.");
  expect(output.indexOf("Review incomplete:")).toBeLessThan(output.indexOf("### Outside the diff"));
  expect(output).not.toContain("injected");
  expect(output).not.toContain("raw failure");
  expect(output).not.toContain("<script>");
  expect(output).toContain("<summary>Interact with revu</summary>");
});

test("compact fallback normalizes hostile location and title markup", () => {
  const item = finding({
    file: "bad\n# injected </code>.ts",
    title: "bad\n# injected </code><details>".concat("x".repeat(500)),
  });
  const output = renderPrSummary({
    findings: [item],
    inline: [],
    outsideDiff: [item],
    diagnostics: Array.from({ length: 300 }, () => "x".repeat(240)),
  });
  expect(output).not.toContain("\n# injected");
  expect(output).toContain("may be shortened");
  expect(output).toContain("…</code>");
  const html = Bun.markdown.html(output);
  expect(html.match(/<details>/g)).toHaveLength(1);
  expect(html).not.toContain("<h1>");
  expect(html).not.toContain("<pre>");
});

test("compact fallback omits a footer whole if its reserved tail cannot fit", () => {
  const byteLength = Buffer.byteLength;
  Buffer.byteLength = ((value: Parameters<typeof Buffer.byteLength>[0], encoding?: BufferEncoding) => {
    const actual = byteLength(value, encoding);
    return typeof value === "string" && value.includes("<sub>Reviewed by") ? actual + 60_000 : actual;
  }) as typeof Buffer.byteLength;
  let output: string;
  try {
    output = renderPrSummary({
      findings: [],
      inline: [],
      footer: { enabled: true, url: "", label: "revu", runId: "12345678" },
    });
  } finally {
    Buffer.byteLength = byteLength;
  }
  expect(byteLength(output, "utf8")).toBeLessThanOrEqual(60_000);
  expect(output).toContain("Footer omitted to fit GitHub comment limit.");
  expect(output).not.toContain("<sub>");
  expect(output).toContain("<summary>Interact with revu</summary>");
});

test("local reports do not advertise PR conversation commands", () => {
  const output = renderReport(
    { mode: "branch", base_sha: "base", head_sha: "head" } as never,
    [],
    undefined,
    [],
  );
  expect(output).not.toContain("Interact with revu");
  expect(output).not.toContain("@revu review");
});

test("renderPrSummary renders each approval outcome once before its footer", () => {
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
    const output = renderPrSummary({ findings: [], inline: [], approval });
    expect(output.split("\n").filter((outputLine) => outputLine === line)).toHaveLength(1);
  }
  const [approval, line] = approvals[0] as [ApprovalResult, string];
  const output = renderPrSummary({
    findings: [],
    inline: [],
    approval,
    footer: { enabled: true, url: "", label: "revu", runId: "12345678" },
  });
  expect(output.startsWith(SUMMARY_MARKER)).toBe(true);
  expect(output.indexOf(line)).toBeLessThan(output.indexOf("\n\n---\n"));
  expect(output).toEndWith("<sub>Reviewed by revu · revu 0.1.0 · run 12345678</sub>\n");
});

test("collapsed summary findings render escaped custom-agent attribution after suggestions", () => {
  const ordinary = finding({ suggestion: "fix" });
  const baseline = renderPrSummary({ findings: [ordinary], inline: [], nitpicks: [ordinary] });
  expect(
    renderPrSummary({ findings: [{ ...ordinary, custom_agent_name: "" }], inline: [], nitpicks: [ordinary] }),
  ).toBe(baseline);
  const custom = { ...ordinary, custom_agent_name: "agent <bad> &\"'" };
  const summary = renderPrSummary({ findings: [custom], inline: [], nitpicks: [custom] });
  expect(summary.indexOf("```suggestion")).toBeLessThan(summary.indexOf("<sub>Custom agent:"));
  expect(summary).toContain("<sub>Custom agent: agent &lt;bad&gt; &amp;&quot;&#39;</sub>");
  expect(summary).not.toContain("revu:custom-agent");
});

test("renders unverified PR findings in one summary-only block", () => {
  const unverified = finding({ id: "unverified", verdict: "n/a" });
  const out = renderPrSummary({ findings: [unverified], inline: [], unverified: [unverified] });
  expect(out).toContain("Unverified findings (1)");
  expect(out).toContain("src/a.ts:2");
});

test("labels unverified local output", () => {
  expect(
    renderReport(
      { mode: "branch", base_sha: "a", head_sha: "b" } as never,
      [finding({ verdict: "n/a" })],
      undefined,
      [],
      { unverified: true },
    ),
  ).toContain("unverified because verifier is disabled");
  expect(renderTerminal([finding({ verdict: "n/a" })], "report.md", [], new Map(), true)).toContain(
    "unverified because verifier is disabled",
  );
});

test("renderPrSummary renders fix-check unsure findings under needs a look", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    sinceLastReview: {
      fixed: 0,
      still_open: 0,
      unsure: 1,
      new: 0,
      needsALook: [{ file: "src/a.ts", fingerprint: "a".repeat(40) }],
    },
  });
  expect(out).toContain("Needs a look:");
  expect(out).toContain(`- src/a.ts (${"a".repeat(40)})`);
});

test("renderPrSummary shows all static statuses and static finding counts", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    static: [
      { tool: "z", status: "failed", detail: "bad", findings: [finding({ source: "static" })] },
      { tool: "a", status: "pending", detail: "waiting", findings: [] },
      { tool: "b", status: "skipped", detail: "missing", findings: [] },
      { tool: "c", status: "ok", findings: [finding({ source: "static" }), finding()] },
    ],
  });
  expect(out).toContain("### Static tools");
  expect(out).toContain("| a | pending | 0 | waiting |");
  expect(out).toContain("| b | skipped | 0 | missing |");
  expect(out).toContain("| c | ok | 1 |  |");
  expect(out).toContain("| z | failed | 1 | bad |");
  expect(out.indexOf("| a | pending")).toBeLessThan(out.indexOf("| z | failed"));
});

test("renderPrSummary renders projected static checks only when present", () => {
  expect(renderPrSummary({ findings: [], inline: [], static_checks: [] })).not.toContain("Static checks");
  const out = renderPrSummary({
    findings: [],
    inline: [],
    static_checks: [
      { tool: "z", status: "failed", detail: "<bad>|detail", findings_n: 2 },
      { tool: "a", status: "ok", findings_n: 0 },
    ],
  });
  expect(out).toContain("### Static checks");
  expect(out).toContain("| a | ok | 0 |  |");
  expect(out).toContain("| z | failed | 2 | &lt;bad&gt;\\|detail |");
  expect(out.indexOf("| a | ok")).toBeLessThan(out.indexOf("| z | failed"));
});

test("replaceStaticSection updates matching CI rows and preserves non-CI rows", () => {
  const summary = `${SUMMARY_MARKER}

## revu review

### Static tools

| Tool | Status | Findings | Detail |
| --- | --- | ---: | --- |
| ci | pending | 0 | waiting |
| host | ok | 2 | keep me |
| mise | failed | 1 | also keep |

### Risk

Status: ok
`;
  const out = replaceStaticSection(summary, [{ tool: "ci", status: "ok", findings: [], detail: "done" }]);
  expect(out).toContain("| ci | ok | 0 | done |");
  expect(out).toContain("| host | ok | 2 | keep me |");
  expect(out).toContain("| mise | failed | 1 | also keep |");
  expect(out).toContain("### Risk");
  expect(out).not.toContain("waiting");
});

test("replaceStaticSection matches rendered arbitrary tool names idempotently", () => {
  const summary = `${SUMMARY_MARKER}

## revu review

### Static tools

| Tool | Status | Findings | Detail |
| --- | --- | ---: | --- |
| lint &amp; types | pending | 0 | old |
| lint\\|ctrl x | ok | 0 | keep |
2 skipped static tools omitted.
`;
  const once = replaceStaticSection(summary, [
    { tool: "lint & types", status: "ok", findings: [], detail: "new" },
  ]);
  const twice = replaceStaticSection(once, [
    { tool: "lint & types", status: "ok", findings: [], detail: "new" },
  ]);
  expect(twice).toBe(once);
  expect(once.match(/lint &amp; types/g)).toHaveLength(1);
  expect(once).toContain("| lint &amp; types | ok | 0 | new |");
  expect(once).toContain("| lint\\|ctrl x | ok | 0 | keep |");
  expect(once).toContain("2 skipped static tools omitted.");
});

test("replaceStaticSection appends pipe and control tool once", () => {
  const summary = `${SUMMARY_MARKER}

## revu review

### Static tools

| Tool | Status | Findings | Detail |
| --- | --- | ---: | --- |
`;
  const once = replaceStaticSection(summary, [{ tool: "lint|ctrl\u0001x", status: "ok", findings: [] }]);
  const twice = replaceStaticSection(once, [{ tool: "lint|ctrl\u0001x", status: "ok", findings: [] }]);
  expect(twice).toBe(once);
  expect(once.match(/lint\\\|ctrl x/g)).toHaveLength(1);
});

test("renderPrSummary shows risk statuses without implying safety", () => {
  for (const status of ["ok", "partial", "unavailable"] as const) {
    const out = renderPrSummary({
      findings: [],
      inline: [],
      overflow: [],
      risk: { status, summary: "", notes: ["note"], entries: [] },
    });
    expect(out).toContain(`Status: ${status}`);
    if (status === "ok") expect(out).not.toContain("not a zero-risk signal");
    else expect(out).toContain("Partial/unavailable risk data is not a zero-risk signal.");
  }
});

test("renderPrSummary escapes and bounds markdown details", () => {
  const detail = `<script>|${"x".repeat(300)}\nnext`;
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [finding({ file: "a|b.ts", title: "<bad>\nrow" })],
    static: [{ tool: "lint|one", status: "failed", detail, findings: [] }],
    risk: {
      status: "partial",
      summary: "",
      notes: [detail],
      entries: [
        {
          file: "x|y.ts",
          symbol: "<sym>",
          fan_in: -1,
          flows: ["a|b", "c\nd"],
          has_test: "unknown",
          priority: "high",
        },
      ],
    },
  });
  expect(out).toContain("lint\\|one");
  expect(out).toContain("&lt;script&gt;\\|");
  expect(out).toContain("`a|b.ts:2` — &lt;bad&gt; row");
  expect(out).toContain("| high | x\\|y.ts | &lt;sym&gt; | unknown | unknown | a\\|b, c d |");
  expect(out).not.toContain("<script>");
  expect(out).not.toContain("next");
});

test("renderPrSummary keeps severity counts aligned with routed blocks", () => {
  const inline = [finding({ severity: "critical" }), finding({ severity: "high" })];
  const nitpicks = [finding({ id: "low", severity: "low", file: "src/z.ts", line: 4, suggestion: "fix()" })];
  const outsideDiff = [finding({ id: "outside", severity: "medium", file: "src/b.ts", line: 3 })];
  const out = renderPrSummary({
    findings: [...inline, ...nitpicks, ...outsideDiff],
    inline,
    nitpicks,
    outsideDiff,
  });
  expect(out).toContain("| critical | 1 |");
  expect(out).toContain("| high | 1 |");
  expect(out).toContain("| medium | 1 |");
  expect(out).toContain("| low | 1 |");
  expect(out).toContain("<summary>Nitpicks (1)</summary>");
  expect(out).toContain("<summary>Outside the diff (1)</summary>");
  expect(out).toContain("- `src/z.ts:4` — Bug");
  expect(out).toContain("```suggestion\nfix()\n```");
});

test("renderPrSummary preserves all-source risk ordering and caps", () => {
  const entries: RiskReport["entries"] = Array.from({ length: 12 }, (_, index) => ({
    file: `src/${String.fromCharCode(122 - index)}.ts`,
    symbol: `s${index}`,
    fan_in: index,
    flows: [],
    has_test: index % 2 === 0 ? "yes" : "no",
    priority: index === 11 ? "high" : "medium",
  }));
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    risk: { status: "ok", summary: "", entries },
  });
  expect(out.indexOf("| high | src/o.ts | s11 |")).toBeLessThan(out.indexOf("| medium | src/p.ts | s10 |"));
  expect(out).toContain("2 more risk rows omitted.");
  expect(out).not.toContain("src/z.ts");
});

test("renderPrSummary renders unknown risk fields", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    risk: {
      status: "ok",
      summary: "",
      entries: [
        { file: "src/a.ts", symbol: "fn", fan_in: -1, flows: [], has_test: "unknown", priority: "low" },
      ],
    },
  });
  expect(out).toContain("| low | src/a.ts | fn | unknown | unknown |  |");
});

test("renderPrSummary filters non-source risk rows", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    risk: {
      status: "ok",
      summary: "",
      entries: [
        riskEntry(".gitignore"),
        riskEntry("AGENTS.md"),
        riskEntry("docs/x.md"),
        riskEntry("agents/reviewer/prompt.md"),
        riskEntry("src/real.ts", {
          symbol: "fn",
          fan_in: 2,
          flows: ["review"],
          has_test: "yes",
          priority: "medium",
        }),
      ],
    },
  });
  expect(out).toContain("| medium | src/real.ts | fn | 2 | yes | review |");
  for (const file of [".gitignore", "AGENTS.md", "docs/x.md", "agents/reviewer/prompt.md"])
    expect(out).not.toContain(file);
});

test("renderPrSummary notes when no source-file risk rows remain", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    risk: {
      status: "ok",
      summary: "",
      entries: [
        { file: ".gitignore", symbol: "", fan_in: -1, flows: [], has_test: "unknown", priority: "high" },
        { file: "docs/x.md", symbol: "", fan_in: -1, flows: [], has_test: "unknown", priority: "high" },
      ],
    },
  });
  expect(out).toContain("No source-file risk entries.");
  expect(out).not.toContain("| Priority | File | Symbol | Fan-in | Has test | Flows |");
});

test("renderPrSummary caps risk notes with omitted count", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    risk: { status: "ok", summary: "", notes: ["a", "b", "c", "d", "e", "f", "g"], entries: [] },
  });
  expect(out).toContain("- a");
  expect(out).toContain("2 more risk notes omitted.");
  expect(out).not.toContain("- f");
});

test("renderPrSummary renders memory status without hit text", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    recall: recall({ hits: [hit({ text: "raw secret" })] }),
  });
  expect(out).toContain("### Memory");
  expect(out).toContain("Status: ok");
  expect(out).toContain("Hits: 1");
  expect(out).not.toContain("raw secret");
});

test("renderPrSummary escapes and bounds memory notes with omitted count", () => {
  const note = `<script>|${"x".repeat(300)}\nnext`;
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    recall: recall({ status: "partial", notes: [note, "b", "c", "d", "e", "f"] }),
  });
  expect(out).toContain("&lt;script&gt;|");
  expect(out).not.toContain("<script>");
  expect(out).not.toContain("next");
  expect(out).toContain("1 more memory notes omitted.");
  expect(out).toContain("not a suppression or zero-history signal");
});

test("renderPrSummary reports profile accounting and no noisy seen_in", () => {
  const out = renderPrSummary({
    findings: [finding({ seen_in: { count: 1, total: 1 } })],
    inline: [finding({ seen_in: { count: 1, total: 1 } })],
    overflow: [],
    profile: {
      name: "deep",
      source: "risk",
      reason: "escalated by risk: 1 high priority entries",
      reviewers: ["correctness"],
      samples: { correctness: 2, guidelines: 1, security: 1 },
      chunk_max_files: 6,
      chunk_max_lines: 400,
      max_tool_reads: 50,
      verifier_effort: "medium",
      correctness_model: "correctness",
      verify: true,
      max_parallel: 2,
    },
    chunks: 2,
    chunksReused: 1,
    scope: { kind: "incremental", reason: "tree diff, history rewritten", scopedFiles: 2, totalFiles: 4 },
    samples: 4,
    instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 7 }],
    tokens: 9,
  });
  expect(out).toContain("Profile: deep (escalated by risk");
  expect(out).toContain("scope incremental (tree diff, history rewritten): 2 of 4 files");
  expect(out).toContain("Chunks: 2 (1 cached); reviewer instances: 1");
  expect(out).toContain("| Reviewer | Model | Configured effort | Runs | Fresh in | Cached | Out | $ |");
  expect(out).toContain(
    "| correctness | correctness | historical | 1 | 0 | 0 | 0 | ≥ $0.00 (unclassified ≥ $0.00) |",
  );
  expect(out).not.toContain("1/1");
});

test("renderPrSummary aggregates reviewer instance tokens", () => {
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    profile: {
      name: "deep",
      source: "risk",
      reason: "test",
      reviewers: ["correctness", "guidelines"],
      samples: { correctness: 1, guidelines: 1, security: 1 },
      chunk_max_files: 6,
      chunk_max_lines: 400,
      max_tool_reads: 50,
      verifier_effort: "medium",
      correctness_model: "correctness",
      verify: true,
      max_parallel: 2,
    },
    chunks: 3,
    instances: [
      { reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 100 },
      { reviewer: "correctness", chunk: 2, sample: 1, tokens_est: 200 },
      { reviewer: "correctness", chunk: 3, sample: 1, tokens_est: 300 },
      { reviewer: "guidelines", chunk: 1, sample: 1, tokens_est: 50 },
      { reviewer: "guidelines", chunk: 2, sample: 1, tokens_est: 150 },
    ],
    tokens: 800,
  });
  expect(out).toContain("Chunks: 3; reviewer instances: 5");
  expect(out).toContain(
    "| correctness | correctness | historical | 3 | 0 | 0 | 0 | ≥ $0.00 (unclassified ≥ $0.00) |",
  );
  expect(out).toContain(
    "| guidelines | guidelines | historical | 2 | 0 | 0 | 0 | ≥ $0.00 (unclassified ≥ $0.00) |",
  );
  expect(out).not.toContain("more reviewer instances omitted");
});

test("renderPrSummary appends configured bot footer without disturbing sections", () => {
  const app = {
    name: "sample-review-bot",
    external_url: "https://home.example",
    html_url: "https://github.com/apps/sample-review-bot",
  };
  const out = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    static: [],
    risk: { status: "ok", summary: "", entries: [] },
    sinceLastReview: { fixed: 1, still_open: 2, unsure: 3, new: 4 },
    footer: { enabled: true, url: "", label: "", runId: "eab9937b-long", app },
  });
  expect(out).toEndWith(
    '---\n<sub>Reviewed by <a href="https://home.example">sample-review-bot</a> · revu 0.1.0 · run eab9937b · <a href="https://github.com/apps/sample-review-bot">install</a></sub>\n',
  );
  expect(out).toContain(SUMMARY_MARKER);
  expect(out).toContain("### Since last review");
  expect(out).toContain("### Static tools");
  expect(out).toContain("### Risk");

  const override = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    footer: { enabled: true, url: "https://override.example", label: "", runId: "abcdefgh", app },
  });
  expect(override).toContain('<a href="https://override.example">sample-review-bot</a>');
  expect(override).not.toContain("https://home.example");

  const ghWithUrl = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    footer: { enabled: true, url: "https://config.example", label: "configured", runId: "abcdefgh" },
  });
  expect(ghWithUrl).toContain('<a href="https://config.example">configured</a>');
  expect(ghWithUrl).not.toContain(">install</a>");

  const ghWithoutUrl = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    footer: { enabled: true, url: "", label: "", runId: "abcdefgh" },
  });
  expect(ghWithoutUrl).toContain("Reviewed by revu · revu 0.1.0 · run abcdefgh");
  expect(ghWithoutUrl).not.toContain("<a href=");

  const disabled = renderPrSummary({
    findings: [],
    inline: [],
    overflow: [],
    sinceLastReview: { fixed: 0, still_open: 0, unsure: 0, new: 0 },
    footer: { enabled: false, url: "", label: "", runId: "abcdefgh" },
  });
  expect(disabled).toContain(SUMMARY_MARKER);
  expect(disabled).toContain("### Since last review");
  expect(disabled).not.toContain("Reviewed by");

  const report = renderReport({ mode: "branch", base_sha: "base", head_sha: "head" } as never, [], {
    enabled: true,
    url: "https://config.example",
    label: "configured",
    runId: "abcdefgh",
  });
  expect(report).toEndWith(
    "---\nReviewed by [configured](https://config.example) · revu 0.1.0 · run abcdefgh\n",
  );
  expect(report).not.toContain("install");
});

test("renderPrSummary bounds escaped documentation bundles without dangling citations", () => {
  const findings = Array.from({ length: 10 }, (_, index) => finding({ id: `f-${index}`, line: index + 1 }));
  const evidence = findings.map((item, index) => ({
    evidence_id: `e-${index}`,
    source_id: "safe-source",
    library_id: "safe-library",
    version: "1.0.0",
    excerpt: "<&😀".repeat(500),
    content_sha256: "hash",
    retrieved_at: "2026-01-01T00:00:00.000Z",
  }));
  const documentation = {
    schema_version: 1,
    enabled: true,
    citations: findings.map((item, index) => ({
      finding_id: item.id,
      candidate_id: `c-${index}`,
      group_id: `g-${index}`,
      digest: `d-${index}`,
      receipt_digest: `r-${index}`,
      claims: [{ claim_id: `claim-${index}`, evidence_id: `e-${index}` }],
    })),
    evidence,
    omitted: { citations: 0, evidence: 0 },
  } as never;
  const input = {
    findings,
    inline: [],
    nitpicks: findings,
    diagnostics: Array.from({ length: 70 }, () => "<&😀".repeat(60)),
    documentation,
  };
  const first = renderPrSummary(input);
  const second = renderPrSummary(input);
  expect(Buffer.byteLength(first, "utf8")).toBeLessThanOrEqual(60_000);
  expect(first).toBe(second);
  expect(first).toContain("Summary limit: ");
  for (const [, evidenceId] of first.matchAll(/evidence:(e-\d+)/g))
    expect(first).toContain(`Evidence ${evidenceId}`);
  expect(first).not.toContain("evidence:e-9");
});

test("renderPrSummary omits empty documentation and bounds oversized diagnostics", () => {
  const summary = renderPrSummary({
    findings: [],
    inline: [],
    diagnostics: Array.from({ length: 300 }, () => "😀".repeat(120)),
    documentation: {
      schema_version: 1,
      enabled: true,
      citations: [
        {
          finding_id: "missing",
          candidate_id: "candidate",
          group_id: "group",
          digest: "digest",
          receipt_digest: "receipt",
          claims: [{ claim_id: "claim", evidence_id: "missing-evidence" }],
        },
      ],
      evidence: [],
      omitted: { citations: 0, evidence: 0 },
      diagnostics: {
        candidates: { repository_only: 0, external: 0, unknown: 0 },
        claims: 0,
        assessments: { affirmative: 0, negative: 0, unknown: 0, missing: 0 },
        http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
      },
    } as never,
  });
  expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(60_000);
  expect(summary).toContain(SUMMARY_MARKER);
  expect(summary).not.toContain("### Documentation");
  expect(summary).toContain("Summary truncated to GitHub comment limit.");
  expect(summary).toEndWith("</details>\n");
  expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test("renderPrSummary drops walkthrough before documentation or tail bounding", () => {
  const diagnostics: string[] = [];
  const input = {
    findings: [finding()],
    inline: [finding()],
    diagnostics,
    documentation: {
      schema_version: 1,
      enabled: true,
      citations: [],
      evidence: [],
      omitted: { citations: 0, evidence: 0 },
    } as never,
    footer: { enabled: true, url: "https://revu.example", label: "revu", runId: "abcdefgh" },
  };
  while (Buffer.byteLength(renderPrSummary({ ...input, walkthrough: [] }), "utf8") < 59_600)
    diagnostics.push("x".repeat(240));

  const summary = renderPrSummary({
    ...input,
    walkthrough: [{ path: "src/a.ts", change: "x".repeat(240), reason: "x".repeat(240) }],
  });

  expect(Buffer.byteLength(summary, "utf8")).toBeLessThanOrEqual(60_000);
  expect(summary).toContain(SUMMARY_MARKER);
  expect(summary).toContain("| high | 1 |");
  expect(summary).toContain('Reviewed by <a href="https://revu.example">revu</a>');
  expect(summary).not.toContain("### Walkthrough");
  expect(summary).not.toContain("Summary truncated to GitHub comment limit.");
});

test("renderPrSummary bounds selected documentation after dropping walkthrough", () => {
  const currentFinding = finding();
  const findings = [currentFinding];
  const documentation = {
    schema_version: 1,
    enabled: true,
    citations: Array.from({ length: 10 }, (_, index) => ({
      finding_id: currentFinding.id,
      candidate_id: `c-${index}`,
      group_id: `g-${index}`,
      digest: `d-${index}`,
      receipt_digest: `r-${index}`,
      claims: [{ claim_id: `claim-${index}`, evidence_id: `omitted-evidence-${index}` }],
    })),
    evidence: Array.from({ length: 10 }, (_, index) => ({
      evidence_id: `omitted-evidence-${index}`,
      source_id: "source",
      library_id: "library",
      version: "1.0.0",
      excerpt: "x".repeat(20_000),
      content_sha256: "hash",
      retrieved_at: "2026-01-01T00:00:00.000Z",
    })),
    omitted: { citations: 0, evidence: 0 },
  } as never;
  const byteLength = Buffer.byteLength;
  let checks = 0;
  Buffer.byteLength = ((...args: Parameters<typeof Buffer.byteLength>) => {
    checks += 1;
    return checks === 1 || checks === 2 || checks === 13 ? 60_001 : byteLength(...args);
  }) as typeof Buffer.byteLength;
  let summary: string;
  try {
    summary = renderPrSummary({
      findings,
      inline: findings,
      documentation,
      walkthrough: [{ path: "src/a.ts", change: "change", reason: "reason" }],
      footer: { enabled: true, url: "https://revu.example", label: "revu", runId: "abcdefgh" },
    });
  } finally {
    Buffer.byteLength = byteLength;
  }

  expect(byteLength(summary, "utf8")).toBeLessThanOrEqual(60_000);
  expect(summary).toContain(SUMMARY_MARKER);
  expect(summary).toContain("| high | 1 |");
  expect(summary).toContain("Summary details omitted; compact findings follow.");
  expect(summary).toContain('Reviewed by <a href="https://revu.example">revu</a>');
  expect(summary).not.toContain("### Walkthrough");
  expect(summary).not.toContain("omitted-evidence-9");
});

function recall(overrides: Partial<RecallResult> = {}): RecallResult {
  return { status: "ok", hits: [], notes: [], ...overrides };
}

function hit(overrides: Partial<RecallResult["hits"][number]> = {}): RecallResult["hits"][number] {
  return { id: "h", text: "text", score: 1, tags: [], source: "review", ...overrides };
}

test("profile renders costs, totals, cache hit rate, and unpriced models", () => {
  const profile = { name: "standard", reason: "default" } as never;
  const instances = [
    {
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      tokens_est: 0,
      usage: {
        input: 1_000_000,
        cache_read: 500_000,
        cache_write: 100_000,
        output: 200_000,
        reasoning: 100_000,
        turns: 1,
      },
    },
    {
      reviewer: "correctness",
      chunk: 2,
      sample: 1,
      tokens_est: 0,
      usage: { input: 500_000, cache_read: 500_000, cache_write: 0, output: 100_000, reasoning: 0, turns: 1 },
    },
    {
      reviewer: "guidelines",
      chunk: 1,
      sample: 1,
      tokens_est: 0,
      usage: {
        input: 1_000_000,
        cache_read: 200_000,
        cache_write: 100_000,
        output: 200_000,
        reasoning: 100_000,
        turns: 1,
      },
    },
  ] as never;
  const models = { correctness: "correct", guidelines: "guide" };
  const prices = {
    correct: { input: 2, output: 10 },
    guide: { input: 1, cached_input: 0.5, cache_write: 3, output: 4 },
  };
  const out = renderPrSummary({ findings: [], inline: [], profile, instances, models, prices });
  expect(out).toContain(
    "| correctness | correct | historical | 2 | 1500000 | 1000000 | 400000 | $7.40 (unclassified $7.40) |",
  );
  expect(out).toContain(
    "| guidelines | guide | historical | 1 | 1000000 | 200000 | 300000 | $2.60 (unclassified $2.60) |",
  );
  expect(out).toContain(
    "| **TOTAL** |  |  | 3 | 2500000 | 1200000 | 700000 | $10.00 (unclassified $10.00) |",
  );
  expect(out).toContain("Cache hit rate: 32.4%");
  const partial = renderPrSummary({
    findings: [],
    inline: [],
    profile,
    instances: [
      {
        reviewer: "security",
        chunk: 1,
        sample: 1,
        tokens_est: 0,
        usage: { input: 1, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 1 },
      },
    ],
    models: { security: "unknown/model" },
    prices: {},
  });
  expect(partial).toContain("≥ $0.00");
  expect(partial).toContain("Unpriced models: unknown/model");
  expect(
    renderReport({ mode: "branch", base_sha: "base", head_sha: "head" } as never, [], undefined, [], {
      profile,
      instances,
      models,
      prices,
    }),
  ).toContain("Cache hit rate: 32.4%");
});

test("renderPrSummary preserves incomplete finalized accounting", () => {
  const accounting = {
    tokens_input: 2,
    tokens_cache_read: 0,
    tokens_cache_write: 0,
    tokens_output: 3,
    tokens_reasoning: 0,
    cost_usd: 0.01,
    cost_complete: false,
    unpriced_models: [],
    reviewers: new Map([
      [
        "correctness",
        {
          model: "priced",
          runs: 1,
          tokens_input: 2,
          tokens_cache_read: 0,
          tokens_cache_write: 0,
          tokens_output: 3,
          tokens_reasoning: 0,
          cost_usd: 0.01,
          cost_complete: true,
          unpriced_models: [],
        },
      ],
    ]),
  };
  const out = renderPrSummary({
    findings: [],
    inline: [],
    profile: { name: "standard", reason: "test" } as never,
    instances: [],
    models: { correctness: "priced" },
    prices: { priced: { input: 1, output: 1 } },
    accounting,
  });
  expect(out).toContain("≥ $0.01");
});

test("local report cache labels preserve findings and profile wording", async () => {
  const regular = finding({ id: "regular" });
  const nitpick = finding({ id: "nitpick", severity: "low" });
  const cacheRuns = new Map([
    [regular.id, "abcdefgh123"],
    [nitpick.id, "ijklmnop456"],
  ]);
  const input = { mode: "branch", base_sha: "base", head_sha: "head" } as never;
  const before = JSON.stringify([regular, nitpick]);
  const markdown = renderReport(input, [regular, nitpick], undefined, [nitpick], undefined, cacheRuns);
  expect(markdown).toContain("Confidence: 1 (cached, run abcdefgh)");
  expect(markdown).toContain("Confidence: 1 (cached, run ijklmnop)");
  const fresh = renderReport(input, [finding({ id: "fresh" })]);
  expect(fresh).toContain("Confidence: 1\n");
  expect(fresh).not.toContain("(cached, run");
  expect(renderTerminal([regular, nitpick], "report.md", [nitpick], cacheRuns)).toBe(
    "high     src/a.ts:2 Bug (cached, run abcdefgh)\nNitpicks:\nlow      src/a.ts:2 Bug (cached, run ijklmnop)\nReport: report.md",
  );
  expect(JSON.stringify([regular, nitpick])).toBe(before);
  expect(
    renderProfile({
      profile: { name: "standard", reason: "default" } as never,
      chunks: 4,
      chunksReused: 3,
    })[3],
  ).toBe("Chunks: 4 (3 cached); reviewer instances: 1");
  expect(renderProfile({ profile: { name: "standard", reason: "default" } as never, chunks: 4 })[3]).toBe(
    "Chunks: 4; reviewer instances: 1",
  );
  expect(
    renderProfile({
      profile: { name: "standard", reason: "default" } as never,
      instances: [],
      samples: 0,
    })[3],
  ).toBe("Chunks: 1; reviewer instances: 0");
  const repo = await mkdtemp(join(tmpdir(), "revu-report-"));
  try {
    const written = await writeMarkdownReport(
      repo,
      input,
      [regular, nitpick],
      undefined,
      undefined,
      [nitpick],
      undefined,
      cacheRuns,
    );
    expect(written.text).toContain("(cached, run abcdefgh)");
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test("profile cap outcomes omit zeros and report nonzero instance counts", () => {
  const profile = { name: "standard", reason: "default" } as never;
  expect(renderProfile({ profile, instances: [] }).join("\n")).not.toContain("Cap outcomes:");
  expect(
    renderProfile({
      profile,
      instances: [
        { timed_out: true, reviewer: "correctness", chunk: 1, sample: 1, model: "m", tokens_est: 0 },
        {
          finalized_after_cap: true,
          reviewer: "correctness",
          chunk: 2,
          sample: 1,
          model: "m",
          tokens_est: 0,
        },
      ],
    }).join("\n"),
  ).toContain("Cap outcomes: 1 timed out; 1 finalized after cap");
});

test("profile reports gate decisions and usage", () => {
  const text = renderProfile({
    profile: { name: "standard", reason: "default" } as never,
    gate: { skipped: 2, light: 1, memoHits: 3 },
    models: { gate: "gate-model" } as never,
    prices: { "gate-model": { input: 1, output: 1 } },
    stageUsage: [
      {
        name: "gate",
        model: "gate-model",
        usage: { input: 10, cache_read: 0, cache_write: 0, output: 2, reasoning: 0, turns: 1 },
        attempts: 1,
      },
    ],
  }).join("\n");
  expect(text).toContain("Gate: 2 skipped; 1 light; 3 cached");
  expect(text).toContain("| gate | gate-model | historical | 1 | 10 | 0 | 2 |");
});

test("profile cache diagnostics render authoritative task accounting", () => {
  const profile = { name: "standard", reason: "default" } as never;
  const cases = [
    {
      cache: { status: "active", reason: null, reused: 0, total: 2 },
      tasksReused: 1,
      tasksTotal: 2,
      expected: "local cache: 1/2 tasks reused",
    },
    {
      cache: { status: "active", reason: "no prior results for this profile/model", reused: 0, total: 2 },
      tasksReused: 0,
      tasksTotal: 2,
      expected: "local cache: 0/2 tasks reused (no prior results for this profile/model)",
    },
    {
      cache: { status: "off", reason: "--no-cache", reused: 0, total: 0 },
      tasksReused: 0,
      tasksTotal: 0,
      expected: "local cache: off (--no-cache)",
    },
    {
      cache: { status: "write_skipped", reason: "proposal mismatch: sample_count", reused: 0, total: 2 },
      tasksReused: 1,
      tasksTotal: 2,
      expected: "local cache: 1/2 tasks reused; write skipped (proposal mismatch: sample_count)",
    },
    {
      cache: {
        status: "written",
        reason: null,
        reused: 0,
        total: 2,
        written: 2,
        rejected: 0,
        miss_components: {},
        rejections: {},
      },
      tasksReused: 1,
      tasksTotal: 2,
      expected: "local cache: 1/2 tasks reused; written 2/2, rejected 0",
    },
    {
      cache: {
        status: "partial",
        reason: null,
        reused: 0,
        total: 2,
        written: 1,
        rejected: 1,
        miss_components: { "policy_extras.gate_treatment": 1 },
        rejections: { rebase: 1 },
      },
      tasksReused: 1,
      tasksTotal: 2,
      expected:
        "local cache: 1/2 tasks reused (misses: policy_extras.gate_treatment 1); written 1/2, rejected 1 (rebase 1)",
    },
    {
      cache: {
        status: "skipped",
        reason: "diagnostics unavailable",
        reused: 0,
        total: 2,
        written: 0,
        rejected: 2,
      },
      tasksReused: 0,
      tasksTotal: 2,
      expected: "local cache: 0/2 tasks reused; written 0/2, rejected 2",
    },
  ] as const;
  for (const { cache, tasksReused, tasksTotal, expected } of cases)
    expect(renderProfile({ profile, chunks: 2, chunksReused: 0, cache, tasksReused, tasksTotal })).toContain(
      expected,
    );
  expect(cases[5]?.expected).toContain("tasks reused");
  expect(cases[5]?.expected).toContain("written 1/2, rejected 1");
  for (const cache of [undefined, null])
    expect(
      renderProfile({ profile, chunks: 2, chunksReused: 0, cache, tasksReused: 1, tasksTotal: 2 }),
    ).toEqual([
      "### Profile",
      "",
      "Profile: standard (default)",
      "Chunks: 2 (0 cached); reviewer instances: 1",
    ]);
  expect(
    renderProfile({
      profile,
      chunks: 2,
      chunksReused: 0,
      cache: { status: "partial", reason: null, reused: 0, total: 2, written: 1, rejected: 1 },
      tasksReused: 1,
      tasksTotal: 2,
    }),
  ).toContain("local cache: 1/2 tasks reused; written 1/2, rejected 1");
});

test("local markdown report renders mixed cache task reuse independently of chunks", () => {
  const output = renderReport(
    { mode: "branch", base_sha: "base", head_sha: "head" } as never,
    [],
    undefined,
    [],
    {
      profile: { name: "standard", reason: "default" } as never,
      chunks: 2,
      chunksReused: 0,
      cache: { status: "active", reason: null, reused: 0, total: 2 },
      tasksReused: 1,
      tasksTotal: 2,
    },
  );
  expect(output).toContain("Chunks: 2 (0 cached); reviewer instances: 1\nlocal cache: 1/2 tasks reused");
});
