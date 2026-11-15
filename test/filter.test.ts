import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LearningStore } from "../src/memory/learnings.ts";
import { renderPrSummary } from "../src/output/summary.ts";
import { compareFinding, filterFindings } from "../src/stages/filter.ts";
import { applyVerdict } from "../src/stages/verify.ts";
import type { Finding, Learning } from "../src/types.ts";

function finding(line: number, severity: Finding["severity"] = "medium", file = "src/a.ts"): Finding {
  return {
    id: crypto.randomUUID(),
    source: "correctness",
    kind: "bug",
    severity,
    file,
    line,
    title: `Bug ${line}`,
    body: "body",
    confidence: 1,
    verdict: "real",
  };
}

test("unsure medium is a nitpick in scope and preserves outside-diff routing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-unsure-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\n");
    const original = finding(1);
    const reason = "Cannot confirm <edge> without runtime evidence";
    const findings = applyVerdict(original, { id: original.id, verdict: "unsure", line: 1, reason });
    expect(findings).toMatchObject([{ severity: "low", verdict: "unsure", verifier_reason: reason }]);
    for (const inDiff of [true, false]) {
      const out = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings,
        posted: new Set(),
        inlineMinSeverity: "low",
        inDiff: () => inDiff,
      });
      expect(out.inline).toEqual([]);
      expect(out.outsideDiff).toHaveLength(inDiff ? 0 : 1);
      expect(out.nitpicks).toHaveLength(inDiff ? 1 : 0);
      const summary = renderPrSummary({
        findings: out.findings,
        inline: out.inline,
        nitpicks: out.nitpicks,
        outsideDiff: out.outsideDiff,
      });
      expect(summary).toContain(`<summary>${inDiff ? "Nitpicks" : "Outside the diff"} (1)</summary>`);
      expect(summary).toContain(
        "verifier unsure: <code>Cannot confirm &lt;edge&gt; without runtime evidence",
      );
    }
    expect(applyVerdict(original, { id: original.id, verdict: "false", line: 1, reason })).toEqual([]);
    expect(
      applyVerdict(finding(2, "high"), { id: "high", verdict: "unsure", line: 2, reason })[0]?.severity,
    ).toBe("high");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsure low preserves explicit outside-diff classification with nitpicks disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-unsure-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\n");
    for (const configSyntax of [false, true]) {
      const candidate: Finding = {
        ...finding(1, "low"),
        verdict: "unsure",
        ...(configSyntax ? { rule_id: "static:config-syntax:json" } : {}),
      };
      const out = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [candidate],
        posted: new Set(),
        nitpicks: false,
        inlineMinSeverity: "low",
        inDiff: () => configSyntax,
      });
      expect(out.outsideDiff).toHaveLength(1);
      expect(out.nitpicks).toEqual([]);
      expect(out.inline).toEqual([]);
      expect(out.droppedLow).toBe(0);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collapsed verifier reasons render literal text without links or formatting", async () => {
  const reason =
    '[details](https://example.com) https://example.com www.example.com user@example.com *bold* _em_ ~~strike~~ `code` \\ </code><a href="https://evil.example">link</a>\n# heading';
  const candidate: Finding = {
    ...finding(1, "low"),
    verdict: "unsure",
    verifier_reason: reason,
  };
  const summary = renderPrSummary({ findings: [candidate], inline: [], nitpicks: [candidate] });
  const findingsBlock = summary.match(/<details><summary>Nitpicks \(1\)<\/summary>[\s\S]*?<\/details>/)?.[0];
  expect(findingsBlock).toBeDefined();
  const html = Bun.markdown.html(findingsBlock ?? "", { autolinks: true });
  expect(html).not.toMatch(/<a\b|<em>|<strong>|<del>|<h1>/);
  expect(summary).toContain("verifier unsure: <code>");
  let renderedText = "";
  await new HTMLRewriter()
    .on("li > code", {
      text(chunk) {
        renderedText += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  expect(renderedText.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"')).toBe(
    `src/a.ts:1${reason.replaceAll("\n", " ")}`,
  );
  const { verifier_reason: _reason, ...withoutReason } = candidate;
  expect(renderPrSummary({ findings: [withoutReason], inline: [], nitpicks: [withoutReason] })).toContain(
    "verifier unsure: <code>reason unavailable</code>",
  );
});

test("unsure low without source text preserves outside-diff precedence and nitpick suppression", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-unsure-"));
  try {
    await mkdir(join(dir, "src"));
    for (const source of ["   \n", "x".repeat(1024 * 1024 + 1)]) {
      await Bun.write(join(dir, "src/a.ts"), source);
      const original = finding(1);
      const findings = applyVerdict(original, {
        id: original.id,
        verdict: "unsure",
        line: 1,
        reason: "Read budget exhausted",
      });
      for (const classification of ["in-scope", "outside-diff", "config-syntax"]) {
        const candidates = findings.map((candidate) => ({
          ...candidate,
          ...(classification === "config-syntax" ? { rule_id: "static:config-syntax:json" } : {}),
        }));
        const outside = classification !== "in-scope";
        for (const nitpicks of [true, false]) {
          const out = await filterFindings({
            repoKey: "o/r",
            cwd: dir,
            findings: [...candidates, ...candidates],
            posted: new Set(),
            inlineMinSeverity: "low",
            nitpicks,
            inDiff: (candidate) => {
              expect(candidate.fingerprint).toBeUndefined();
              return classification !== "outside-diff";
            },
          });
          expect(out.inline).toEqual([]);
          expect(out.outsideDiff).toHaveLength(outside ? 1 : 0);
          expect(out.inlineOverflow).toEqual([]);
          expect(out.nitpicks).toHaveLength(!outside && nitpicks ? 1 : 0);
          expect(out.findings).toHaveLength(outside || nitpicks ? 1 : 0);
          expect(out.droppedLow).toBe(!outside && !nitpicks ? 1 : 0);
          if (outside || nitpicks) {
            expect(out.findings[0]?.fingerprint).toBeUndefined();
            const summary = renderPrSummary({
              findings: out.findings,
              inline: out.inline,
              nitpicks: out.nitpicks,
              outsideDiff: out.outsideDiff,
            });
            expect(summary).toContain(`<summary>${outside ? "Outside the diff" : "Nitpicks"} (1)</summary>`);
            expect(summary).toContain("verifier unsure: <code>Read budget exhausted");
          }
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("source-unavailable unsure nitpicks honor open, rejected and posted identities", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-unsure-"));
  try {
    await mkdir(join(dir, "src"));
    for (const source of [undefined, "   \n", "x".repeat(1024 * 1024 + 1)]) {
      if (source !== undefined) await Bun.write(join(dir, "src/a.ts"), source);
      for (const rule_id of [undefined, "yaml:rule"]) {
        const candidate: Finding = {
          ...finding(1, "low"),
          verdict: "unsure",
          ...(rule_id ? { rule_id } : {}),
        };
        const location = [candidate.file, candidate.line, ...(rule_id ? [rule_id] : [])].join("\0");
        for (const suppression of ["open", "rejected", "posted"]) {
          for (const inDiff of [true, false]) {
            const fingerprint = "prior-fingerprint";
            const out = await filterFindings({
              repoKey: "o/r",
              cwd: dir,
              findings: [{ ...candidate, ...(suppression === "open" ? {} : { fingerprint }) }],
              posted: new Set(suppression === "posted" ? [fingerprint] : []),
              rejected: new Set(suppression === "rejected" ? [fingerprint] : []),
              openByLocation: new Map(suppression === "open" ? [[location, fingerprint]] : []),
              inDiff: () => inDiff,
            });
            expect(out.findings).toEqual([]);
            expect(out.suppressedByOutcome).toEqual([{ finding_id: candidate.id, fingerprint }]);
            expect(out.droppedLow).toBe(0);
          }
        }
        const unrelated = await filterFindings({
          repoKey: "o/r",
          cwd: dir,
          findings: [candidate],
          posted: new Set(["unrelated"]),
          rejected: new Set(["unrelated"]),
          openByLocation: new Map([[`${location}-other`, "unrelated"]]),
          inDiff: () => true,
        });
        expect(unrelated.nitpicks).toEqual([candidate]);
        expect(unrelated.suppressedByOutcome).toEqual([]);
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings sorts, filters severity, dedupes fingerprints, and caps overflow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\nfour\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(4, "low"), finding(3, "medium"), finding(2, "high"), finding(2, "critical")],
      posted: new Set(),
      maxComments: 2,
      minSeverity: "medium",
    });
    expect(out.inline.map((f) => f.severity)).toEqual(["critical", "medium"]);
    expect(out.inline.map((f) => f.line)).toEqual([2, 3]);
    expect(out.overflow).toHaveLength(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings uses risk priority after severity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\n");
    await Bun.write(join(dir, "src/b.ts"), "one\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1, "medium", "src/b.ts"), finding(1, "medium", "src/a.ts")],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
      riskReport: {
        status: "ok",
        summary: "x",
        entries: [
          { file: "src/b.ts", symbol: "b", fan_in: -1, flows: [], has_test: "unknown", priority: "high" },
        ],
      },
    });
    expect(out.inline.map((f) => f.file)).toEqual(["src/b.ts", "src/a.ts"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings merges same-line cross-review duplicates and keeps the best", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "same issue\nother issue\n");
    const weaker = { ...finding(1, "medium"), id: "weaker", confidence: 0.2 };
    const best = {
      ...finding(1, "high"),
      id: "best",
      source: "guidelines" as const,
      kind: "rule-violation" as const,
      rule_id: "agents:AGENTS.md",
      confidence: 0.9,
    };
    const distinct = { ...finding(2, "medium"), id: "distinct", confidence: 0.1 };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [weaker, best, distinct],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline.map((item) => item.id)).toEqual(["best", "distinct"]);
    expect(out.mergedDuplicates).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings preserves grouped identities for posted cross-reviewer duplicates", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "same source text\ndistinct source text\n");
    await Bun.write(join(dir, "src/b.ts"), "same source text\n");
    const weaker = {
      ...finding(1, "high"),
      id: "correctness-sample-1",
      body: "weaker body",
      seen_in: { count: 1, total: 2 },
    };
    const strongest = {
      ...finding(1, "critical"),
      id: "guidelines-sample-2",
      source: "guidelines" as const,
      kind: "rule-violation" as const,
      rule_id: "agents:AGENTS.md",
      body: "strongest body",
      seen_in: { count: 2, total: 3 },
    };
    const run = (findings: Finding[], posted = new Set<string>()) =>
      filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings,
        posted,
        maxComments: 10,
        minSeverity: "low",
      });
    const [weakerFingerprint, strongestFingerprint] = await Promise.all([
      run([weaker]).then((out) => out.inline[0]?.fingerprint),
      run([strongest]).then((out) => out.inline[0]?.fingerprint),
    ]);
    if (!weakerFingerprint || !strongestFingerprint) throw new Error("expected fingerprints");

    for (const posted of [weakerFingerprint, strongestFingerprint]) {
      for (const findings of [
        [weaker, strongest],
        [strongest, weaker],
      ]) {
        const out = await run(findings, new Set([posted]));
        expect(out.findings).toEqual([]);
        expect(out.suppressedByOutcome).toEqual([{ finding_id: strongest.id, fingerprint: posted }]);
      }
    }

    const emptyPosted = await run([weaker, strongest]);
    expect(emptyPosted.inline).toHaveLength(1);
    expect(emptyPosted.inline[0]).toMatchObject({
      id: strongest.id,
      severity: "critical",
      body: "strongest body",
      seen_in: { count: 3, total: 5 },
    });
    expect(emptyPosted.mergedDuplicates).toBe(1);

    const separate = await run([
      weaker,
      strongest,
      { ...weaker, id: "different-line", line: 2 },
      { ...weaker, id: "different-file", file: "src/b.ts" },
    ]);
    expect(separate.inline.map((finding) => finding.id)).toEqual([
      strongest.id,
      "different-line",
      "different-file",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings keeps static and risk findings distinct from reviewers at the same location", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "static and reviewer\nrisk and reviewer\n");
    const staticFinding = { ...finding(1), id: "static", source: "static" as const, kind: "lint" as const };
    const staticReviewer = { ...finding(1), id: "static-reviewer" };
    const riskFinding = { ...finding(2), id: "risk", source: "risk" as const, kind: "test-gap" as const };
    const riskReviewer = { ...finding(2), id: "risk-reviewer" };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [staticFinding, staticReviewer, riskFinding, riskReviewer],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline.map((item) => item.id).sort()).toEqual([
      "risk",
      "risk-reviewer",
      "static",
      "static-reviewer",
    ]);
    expect(out.mergedDuplicates).toBe(0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings merges custom attribution only when every contributor agrees", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "same line\n");
    const run = (findings: Finding[], posted = new Set<string>()) =>
      filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings,
        posted,
        maxComments: 10,
        minSeverity: "low",
      });
    const custom = {
      ...finding(1),
      id: "custom",
      rule_id: "same",
      custom_agent_name: "agent",
      seen_in: { count: 1, total: 1 },
    };
    const builtIn = { ...finding(1), id: "built-in", rule_id: "same", seen_in: { count: 2, total: 3 } };
    const builtInAndCustom = await run([custom, builtIn]);
    expect(builtInAndCustom.inline).toHaveLength(1);
    expect(builtInAndCustom.inline[0]).not.toHaveProperty("custom_agent_name");
    expect(builtInAndCustom.inline[0]?.seen_in).toEqual({ count: 3, total: 4 });
    expect(builtInAndCustom.mergedDuplicates).toBe(1);
    const fingerprint = builtInAndCustom.inline[0]?.fingerprint;
    if (!fingerprint) throw new Error("missing fingerprint");
    expect((await run([custom, builtIn], new Set([fingerprint]))).findings).toEqual([]);
    expect((await run([custom, { ...custom, id: "custom-2" }])).inline[0]).toMatchObject({
      custom_agent_name: "agent",
    });
    expect(
      (await run([custom, { ...custom, id: "other-custom", custom_agent_name: "other" }])).inline[0],
    ).not.toHaveProperty("custom_agent_name");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings exactly dedupes identical static fingerprints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "duplicate static finding\n");
    const duplicate = { ...finding(1), source: "static" as const, id: "static-duplicate" };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [{ ...duplicate, id: "static-first" }, duplicate],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline).toHaveLength(1);
    expect(out.inline[0]?.source).toBe("static");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compareFinding orders same-severity findings by descending confidence", () => {
  const lowConfidence = { ...finding(1, "high"), confidence: 0.2 };
  const highConfidence = { ...finding(2, "high"), confidence: 0.9 };
  expect(compareFinding(highConfidence, lowConfidence, new Map())).toBeLessThan(0);
});

test("filterFindings splits postable before cap", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"));
    const findings = [
      ...Array.from({ length: 8 }, (_, i) => finding(i + 1, "high")),
      ...Array.from({ length: 5 }, (_, i) => finding(i + 9, "medium")),
    ];
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings,
      posted: new Set(),
      maxComments: 10,
      minSeverity: "medium",
      inDiff: (f) => f.line >= 9,
    });
    expect(out.inline).toHaveLength(5);
    expect(out.inline.every((f) => f.severity === "medium")).toBe(true);
    expect(out.overflow).toHaveLength(8);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings routes unreadable and out-of-range to overflow without fingerprints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(3), finding(1, "medium", "src/missing.ts")],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline).toEqual([]);
    expect(out.overflow).toHaveLength(2);
    expect(out.overflow.every((f) => f.fingerprint === undefined)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings dedupes whitespace/unreadable overflow and sorts globally", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "   \n");
    const dup = { ...finding(9, "medium", "src/missing.ts"), id: "same" };
    const high = finding(1, "high", "src/a.ts");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [dup, { ...dup }, high],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline).toEqual([]);
    expect(out.overflow).toHaveLength(2);
    expect(out.findings.map((f) => f.severity)).toEqual(["high", "medium"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings applies exception learnings before file reads", async () => {
  const out = await filterFindings({
    repoKey: "o/r",
    cwd: "/definitely/missing",
    findings: [finding(1, "high", "src/a.ts")],
    posted: new Set(),
    maxComments: 10,
    minSeverity: "low",
    learnings: [learning({ id: "L-1", pattern: "src/**" })],
  });
  expect(out.findings).toEqual([]);
  expect(out.suppressed).toEqual([{ learning_id: "L-1", finding_id: out.suppressed[0]?.finding_id ?? "" }]);
});

test("filterFindings matches exception primary and explicit aliases only within its path", async () => {
  const primary = { ...finding(1, "high", "src/a.ts"), id: "primary", rule_id: "yaml:new" };
  const alias = { ...finding(1, "high", "src/a.ts"), id: "alias", rule_id: "coderabbit:old" };
  const unrelated = { ...finding(1, "high", "src/a.ts"), id: "unrelated", rule_id: "yaml:other" };
  const pathMismatch = { ...finding(1, "high", "src/b.ts"), id: "path", rule_id: "coderabbit:old" };
  const out = await filterFindings({
    repoKey: "o/r",
    cwd: "/definitely/missing",
    findings: [primary, alias, unrelated, pathMismatch],
    posted: new Set(),
    maxComments: 10,
    minSeverity: "low",
    learnings: [learning({ pattern: "src/a.ts", rule_id: "yaml:new", aliases: ["coderabbit:old"] })],
  });
  expect(out.suppressed).toEqual([
    { learning_id: "L-1", finding_id: "primary" },
    { learning_id: "L-1", finding_id: "alias" },
  ]);
});

test("filterFindings suppresses rejected path exceptions by trusted rule and records one hit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    const store = new LearningStore(join(await realpath(dir), "learnings.yaml"));
    const ruleId = "coderabbit:src/routes/**#rule";
    const saved = await store.addLearning({
      kind: "exception",
      scope: "path",
      pattern: "src/routes/**",
      rule_id: ruleId,
      statement: "Intentional route exception.",
      source: { pr: 1, thread: "t", author: "a" },
    });
    const matching = { ...finding(1, "high", "src/routes/a.ts"), id: "matching", rule_id: ruleId };
    const outside = { ...finding(1, "high", "src/other.ts"), id: "outside", rule_id: ruleId };
    const otherRule = { ...finding(1, "high", "src/routes/b.ts"), id: "other-rule", rule_id: "other" };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: "/definitely/missing",
      findings: [matching, outside, otherRule],
      posted: new Set(),
      minSeverity: "low",
      learnings: await store.list(),
    });
    expect(out.suppressed).toEqual([{ learning_id: saved.id, finding_id: "matching" }]);
    await store.recordHits([...new Set(out.suppressed.map((item) => item.learning_id))]);
    expect((await store.list())[0]?.hits).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings keeps YAML suppression before reads when rejected set supplied", async () => {
  const out = await filterFindings({
    repoKey: "o/r",
    cwd: "/definitely/missing",
    findings: [finding(1, "high", "src/a.ts")],
    posted: new Set(),
    rejected: new Set(),
    maxComments: 10,
    minSeverity: "low",
    learnings: [learning({ id: "L-early", pattern: "src/**" })],
  });
  expect(out.findings).toEqual([]);
  expect(out.suppressed).toEqual([
    { learning_id: "L-early", finding_id: out.suppressed[0]?.finding_id ?? "" },
  ]);
  expect(out.suppressedByOutcome).toEqual([]);
});

test("filterFindings learning suppression respects kind, pattern, rule, dotfiles, invalid data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, ".github"));
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, ".github/workflows/ci.yml"), "x\n");
    await Bun.write(join(dir, "src/a.ts"), "x\n");
    const kept = finding(1, "high", "src/a.ts");
    kept.rule_id = "keep";
    const suppressed = finding(1, "high", ".github/workflows/ci.yml");
    suppressed.rule_id = "r";
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [kept, suppressed],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
      learnings: [
        learning({ id: "P", kind: "preference", pattern: "src/**" }),
        learning({ id: "R", kind: "rule", pattern: "src/**" }),
        learning({ id: "BAD", pattern: "../**" }),
        learning({ id: "DOT", pattern: ".github/**", rule_id: "r" }),
        learning({ id: "MISS", pattern: "src/**", rule_id: "other" }),
      ],
    });
    expect(out.inline.map((f) => f.id)).toEqual([kept.id]);
    expect(out.suppressed).toEqual([{ learning_id: "DOT", finding_id: suppressed.id }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings chooses deterministic narrowest learning", async () => {
  const out = await filterFindings({
    repoKey: "o/r",
    cwd: "/definitely/missing",
    findings: [{ ...finding(1, "high", "src/deep/a.ts"), rule_id: "r" }],
    posted: new Set(),
    maxComments: 10,
    minSeverity: "low",
    learnings: [
      learning({ id: "B", pattern: "src/**" }),
      learning({ id: "A", pattern: "src/deep/**" }),
      learning({ id: "RULE", pattern: "src/**", rule_id: "r" }),
    ],
  });
  expect(out.suppressed[0]?.learning_id).toBe("RULE");
});

test("filterFindings uses stable tiebreakers and cap boundary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "same\n");
    const items = [
      { ...finding(1), id: "z", kind: "lint" as const, rule_id: "b", title: "B" },
      { ...finding(1), id: "a", kind: "bug" as const, rule_id: "a", title: "A" },
      { ...finding(1), id: "m", kind: "security" as const, rule_id: "c", title: "C" },
    ];
    const run = () =>
      filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [...items].reverse(),
        posted: new Set(),
        maxComments: 2,
        minSeverity: "low",
      });
    const first = await run();
    const second = await run();
    const third = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: items.map((item, index) => ({ ...item, id: `other-${index}` })).reverse(),
      posted: new Set(),
      maxComments: 2,
      minSeverity: "low",
    });
    expect(second.findings.map((f) => f.title)).toEqual(first.findings.map((f) => f.title));
    expect(third.findings.map((f) => f.title)).toEqual(first.findings.map((f) => f.title));
    expect(first.inline.map((f) => f.title)).toEqual(first.findings.slice(0, 2).map((f) => f.title));
    expect(first.overflow.map((f) => f.title)).toEqual(first.findings.slice(2).map((f) => f.title));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings dedupes unreadable identical issues without using id", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    const a = { ...finding(9, "medium", "src/missing.ts"), id: "a" };
    const b = { ...a, id: "b" };
    const c = { ...a, id: "c", title: "different" };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [a, b, c],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.overflow.map((f) => f.title)).toEqual(["Bug 9", "different"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings rejects unsafe paths and already-posted fingerprints", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\n");
    const first = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1)],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(first.inline).toHaveLength(1);
    const fp = first.inline[0]?.fingerprint;
    if (!fp) throw new Error("expected fingerprint");
    const second = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1)],
      posted: new Set([fp]),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(second.findings).toEqual([]);
    await expect(
      filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(1, "medium", "../x.ts")],
        posted: new Set(),
        maxComments: 1,
        minSeverity: "low",
      }),
    ).rejects.toThrow(/invalid path/);
    await expect(
      filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(1, "medium", "/x.ts")],
        posted: new Set(),
        maxComments: 1,
        minSeverity: "low",
      }),
    ).rejects.toThrow(/invalid path/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("filterFindings reports rejected suppression separately from YAML and posted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\n");
    const rejected = finding(1, "high");
    const yaml = finding(2, "high");
    yaml.rule_id = "yaml";
    const postedFinding = finding(3, "high");
    const seed = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [rejected, postedFinding],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    const rejectedFp = seed.inline.find((f) => f.id === rejected.id)?.fingerprint;
    const postedFp = seed.inline.find((f) => f.id === postedFinding.id)?.fingerprint;
    if (!rejectedFp || !postedFp) throw new Error("expected fingerprints");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [rejected, yaml, postedFinding],
      posted: new Set([postedFp]),
      rejected: new Set([rejectedFp]),
      maxComments: 10,
      minSeverity: "low",
      learnings: [learning({ id: "L-1", pattern: "src/**", rule_id: "yaml" })],
    });
    expect(out.findings).toEqual([]);
    expect(out.suppressed).toEqual([{ learning_id: "L-1", finding_id: yaml.id }]);
    expect(out.suppressedByOutcome).toEqual([
      { finding_id: rejected.id, fingerprint: rejectedFp },
      { finding_id: postedFinding.id, fingerprint: postedFp },
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings preserves seen_in through fingerprint dedupe", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\n");
    const item = { ...finding(1), seen_in: { count: 2, total: 3 } };
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [item, { ...item, id: crypto.randomUUID() }],
      posted: new Set(),
      maxComments: 10,
      minSeverity: "low",
    });
    expect(out.inline).toHaveLength(1);
    expect(out.inline[0]?.seen_in).toEqual({ count: 2, total: 3 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings routes severities and outside-diff findings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\nfour\nfive\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [
        finding(1, "critical"),
        finding(2, "high"),
        finding(3, "medium"),
        finding(4, "low"),
        finding(5, "high"),
      ],
      posted: new Set(),
      maxInline: 100,
      inlineMinSeverity: "medium",
      nitpicks: true,
      inDiff: (item) => item.line !== 5,
    });
    expect(out.inline.map((item) => item.severity)).toEqual(["critical", "high", "medium"]);
    expect(out.nitpicks.map((item) => item.severity)).toEqual(["low"]);
    expect(out.outsideDiff.map((item) => item.line)).toEqual([5]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings drops lows when nitpicks are disabled", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1, "low")],
      posted: new Set(),
      maxInline: 100,
      inlineMinSeverity: "medium",
      nitpicks: false,
    });
    expect(out.nitpicks).toEqual([]);
    expect(out.droppedLow).toBe(1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings routes inline safety-valve tail to inlineOverflow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), Array.from({ length: 5 }, (_, i) => `line ${i}`).join("\n"));
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: Array.from({ length: 5 }, (_, i) => finding(i + 1)),
      posted: new Set(),
      maxInline: 2,
      inlineMinSeverity: "medium",
      nitpicks: true,
    });
    expect(out.inline).toHaveLength(2);
    expect(out.inlineOverflow).toHaveLength(3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings keeps valid outside-diff findings out of inline overflow", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\nthree\n");
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1), finding(2), finding(3)],
      posted: new Set(),
      maxInline: 1,
      inlineMinSeverity: "medium",
      inDiff: (item) => item.line !== 3,
    });
    expect(out.outsideDiff.map((item) => item.line)).toEqual([3]);
    expect(out.inlineOverflow.map((item) => item.line)).toEqual([2]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings rejects symlinks outside the worktree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  const secretDir = await mkdtemp(join(tmpdir(), "revu-secret-"));
  try {
    await mkdir(join(dir, "src"));
    const secret = join(secretDir, "secret.ts");
    await Bun.write(secret, "secret value\n");
    try {
      await symlink(secret, join(dir, "src/a.ts"));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") return;
      throw error;
    }
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1)],
      posted: new Set(),
      minSeverity: "low",
    });
    expect(out.inline).toEqual([]);
    expect(out.outsideDiff).toHaveLength(1);
    expect(out.outsideDiff[0]?.fingerprint).toBeUndefined();
  } finally {
    await Promise.all([
      rm(dir, { recursive: true, force: true }),
      rm(secretDir, { recursive: true, force: true }),
    ]);
  }
});

test("filterFindings rejects symlinks within the worktree", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/target.ts"), "target\n");
    try {
      await symlink("target.ts", join(dir, "src/a.ts"));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "EPERM" || code === "EACCES") return;
      throw error;
    }
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1)],
      posted: new Set(),
      minSeverity: "low",
    });
    expect(out.outsideDiff).toHaveLength(1);
    expect(out.outsideDiff[0]?.fingerprint).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("filterFindings rejects directories and oversized regular files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
  try {
    await mkdir(join(dir, "src/a.ts"), { recursive: true });
    await Bun.write(join(dir, "src/large.ts"), "x".repeat(1024 * 1024 + 1));
    const out = await filterFindings({
      repoKey: "o/r",
      cwd: dir,
      findings: [finding(1), finding(1, "medium", "src/large.ts")],
      posted: new Set(),
      minSeverity: "low",
    });
    expect(out.inline).toEqual([]);
    expect(out.outsideDiff).toHaveLength(2);
    expect(out.outsideDiff.every((item) => item.fingerprint === undefined)).toBe(true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(
  "filterFindings rejects FIFOs without blocking",
  async () => {
    if (process.platform === "win32") return;
    const dir = await mkdtemp(join(tmpdir(), "revu-filter-"));
    try {
      await mkdir(join(dir, "src"));
      const fifo = join(dir, "src/a.ts");
      const result = Bun.spawnSync(["mkfifo", fifo]);
      if (result.exitCode !== 0) throw new Error(`mkfifo failed with exit code ${result.exitCode}`);
      const out = await filterFindings({
        repoKey: "o/r",
        cwd: dir,
        findings: [finding(1)],
        posted: new Set(),
        minSeverity: "low",
      });
      expect(out.inline).toEqual([]);
      expect(out.outsideDiff).toHaveLength(1);
      expect(out.outsideDiff[0]?.fingerprint).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  { timeout: 1_000 },
);

function learning(overrides: Partial<Learning> = {}): Learning {
  return {
    id: "L-1",
    kind: "exception",
    scope: "path",
    pattern: "**/*",
    statement: "accepted",
    source: { pr: 1, thread: "t", author: "a" },
    hits: 0,
    last_hit: null,
    created: "2026-09-03",
    ...overrides,
  };
}

test("config syntax findings always route outside the diff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-filter-static-"));
  try {
    await mkdir(join(dir, "src"));
    await Bun.write(join(dir, "src/a.ts"), "one\ntwo\n");
    const syntax: Finding = {
      ...finding(2),
      source: "static",
      kind: "lint",
      severity: "high",
      verdict: "n/a",
      rule_id: "static:config-syntax:json",
    };
    const result = await filterFindings({
      repoKey: "owner/repo",
      cwd: dir,
      findings: [syntax],
      posted: new Set(),
      inDiff: () => true,
    });
    expect(result.inline).toEqual([]);
    expect(result.outsideDiff.map((item) => item.id)).toEqual([syntax.id]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
