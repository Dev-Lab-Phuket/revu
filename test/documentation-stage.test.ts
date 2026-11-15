import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import inventoryPrompt from "../prompts/documentation-inventory.md" with { type: "text" };
import retryPrompt from "../prompts/documentation-inventory-retry.md" with { type: "text" };
import { aggregateRunCosts } from "../src/cost.ts";
import {
  type DocumentationAssessment,
  type DocumentationEvidence,
  type DocumentationProvider,
  type PublicPackageReference,
  collectPublicPackageInventory,
} from "../src/documentation.ts";
import { documentationOutput, documentationSuppressionReasonCode } from "../src/output/documentation.ts";
import { toOutputStageCost } from "../src/output/protocol.ts";
import { RunFailure, type RunResult, type Runner } from "../src/runner/runner.ts";
import {
  type DocumentationCandidateRecord,
  type DocumentationClaimRecord,
  type DocumentationInventoryProgress,
  type DocumentationInventoryResult,
  documentationCandidateDigest,
  documentationClaimId,
  documentationPolicyDigest,
  documentationPromptProjection,
  documentationReceiptDigest,
  inventoryGroupId,
  partialDocumentationInventory,
  qualifyDocumentation,
  runDocumentationInventory,
} from "../src/stages/documentation.ts";
import type { Finding } from "../src/types.ts";

const usage = {
  input: 1,
  cache_read: 2,
  cache_write: 3,
  output: 4,
  reasoning: 5,
  turns: 6,
};

function finding(id = "a", body = "React claim"): Finding {
  return {
    id,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "x.ts",
    line: 1,
    title: "React claim",
    body,
    confidence: 1,
    verdict: "real",
  };
}

function observation(task_id: string, raw = finding(), canonical = raw) {
  return {
    task_id,
    raw_id: raw.id,
    canonical_finding_id: canonical.id,
    finding: raw,
    canonical_finding: canonical,
  };
}

function contributor(task_id: string, raw = finding(), canonical = raw) {
  return observation(task_id, raw, canonical);
}

function runResult(text: string): RunResult {
  return { text, tokens_est: 1, usage: { ...usage }, steps: 1 };
}

function replies(respond: (prompt: string, call: number) => Promise<RunResult>): Runner {
  let call = 0;
  return {
    name: "fake",
    check: async () => ({ ok: true, detail: "" }),
    run: (options) => respond(options.prompt, call++),
  };
}

function candidateIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `documentation-${index + 1}`);
}

function repositoryOnly(count = 1): string {
  return JSON.stringify(
    candidateIds(count).map((candidate_id) => ({
      candidate_id,
      classification: "repository_only",
      claims: [],
    })),
  );
}

function repo(versions = ["1.0.0"]): string {
  const cwd = mkdtempSync(join(tmpdir(), "revu-documentation-"));
  writeFileSync(
    join(cwd, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: Object.fromEntries(
        versions.map((version, index) => [
          index === 0 ? "node_modules/zod" : `node_modules/other-${index}/node_modules/zod`,
          {
            version,
            resolved: `https://registry.npmjs.org/zod/-/zod-${version}.tgz`,
          },
        ]),
      ),
    }),
  );
  return cwd;
}

function publicPackage(): PublicPackageReference {
  const cwd = repo();
  try {
    const reference = collectPublicPackageInventory(cwd, new Set(["zod"])).resolve("zod", "1.0.0");
    if (!reference) throw new Error("missing public package");
    return reference;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function external(_prompt: string, claims = 1, candidates = 1, version = "1.0.0"): string {
  return JSON.stringify(
    candidateIds(candidates).map((candidate_id) => ({
      candidate_id,
      classification: "external",
      claims: Array.from({ length: claims }, (_, index) => ({
        field: "body",
        start: 0,
        end: 1,
        assertion: "R",
        library: "zod",
        api: `api-${index}`,
        version,
      })),
    })),
  );
}

function inventory(
  candidate: DocumentationCandidateRecord,
  claims: readonly DocumentationClaimRecord[] = [],
  evidence: readonly DocumentationEvidence[] = [],
  assessments: readonly DocumentationAssessment[] = [],
  links: readonly { claim_id: string; evidence_id: string }[] = [],
): DocumentationInventoryResult {
  return {
    candidates: [candidate],
    claims,
    evidence,
    links,
    assessments,
    conflicting_evidence_ids: [],
    usage: { ...usage },
    tokens_est: 1,
    usageComplete: true,
    task_counts: { planned: 0, completed: 0, successful: 0, failed: 0 },
    http: { attempted: 0, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
    complete: true,
    suppression_reasons: [],
  };
}

function qualified() {
  const source = { ...finding(), verifier_reason: "verified" };
  const candidate: DocumentationCandidateRecord = {
    candidate_id: "candidate",
    group_id: inventoryGroupId(source),
    digest: documentationCandidateDigest(source),
    receipt_digest: documentationReceiptDigest(source),
    canonical_finding_id: source.id,
    finding: source,
    occurrences: [observation("task", source)],
    task_ids: ["task"],
    kind: "external",
    claims: [],
    complete: true,
  };
  const span = {
    field: "body" as const,
    start: 0,
    end: 5,
    assertion: "React",
    library: "zod",
    api: "parse",
    version: "1.0.0",
  };
  const claim: DocumentationClaimRecord = {
    claim_id: documentationClaimId(candidate.group_id, span),
    candidate_id: candidate.candidate_id,
    assertion: "React",
    span,
    package: publicPackage(),
  };
  const evidence: DocumentationEvidence = {
    evidence_id: "evidence",
    source_id: "source",
    library_id: "library",
    version: "1.0.0",
    excerpt: "exact excerpt",
    content_sha256: "hash",
    retrieved_at: "2026-01-01T00:00:00.000Z",
  };
  const assessment: DocumentationAssessment = {
    candidate_id: candidate.candidate_id,
    digest: candidate.receipt_digest ?? "",
    claim_id: claim.claim_id,
    disposition: "affirmative",
    evidence_id: evidence.evidence_id,
    excerpt: evidence.excerpt,
  };
  return { candidate: { ...candidate, claims: [claim] }, claim, evidence, assessment };
}

for (const layout of ["bare", "prose", "extra fence"]) {
  test(`inventory assertions preserve nested code fences with ${layout}`, async () => {
    const assertion = "```ts\nconst x = 1;\n```";
    const response = JSON.stringify([
      {
        candidate_id: "documentation-1",
        classification: "external",
        claims: [{ field: "body", start: 0, end: assertion.length, assertion, library: "zod", api: "parse" }],
      },
    ]);
    const result = await runDocumentationInventory({
      contributors: [contributor("task", finding("a", assertion))],
      cwd: process.cwd(),
      approvedPackages: new Set<string>(),
      model: "test",
      runner: replies(async () =>
        runResult(
          [
            layout === "bare" ? "" : "Here is the inventory:",
            "```json",
            response,
            "```",
            layout === "extra fence" ? "```json\n[]\n```" : layout === "prose" ? "Done." : "",
          ].join("\n"),
        ),
      ),
    });
    expect(result.suppression_reasons).not.toContain("inventory malformed invalid_json");
    expect(result.candidates[0]?.suppression_reason).toBe("package version ambiguous");
  });
}

for (const [name, text] of [
  ["candidate", '[{"candidate_id":"documentation-1","classification":"invalid","claims":[]}]'],
  ["claim", '[{"candidate_id":"documentation-1","classification":"external","claims":[{}]}]'],
  ["envelope", "not json"],
] as const) {
  test(`repairs invalid ${name} inventory once`, async () => {
    const calls: string[] = [];
    const options: unknown[] = [];
    let progressUsage: RunResult["usage"] | undefined;
    const runner = replies(async (prompt, call) => {
      calls.push(prompt);
      return {
        ...runResult(call === 0 ? text : repositoryOnly()),
        cost_reported: 0.25,
        usageComplete: call !== 0,
      };
    });
    const result = await runDocumentationInventory({
      contributors: [contributor("task")],
      cwd: process.cwd(),
      approvedPackages: new Set(),
      model: "test",
      runner: {
        ...runner,
        run: (opts) => {
          options.push({ ...opts, prompt: undefined });
          return runner.run(opts);
        },
      },
      runOptions: { maxTurns: 2, finalizeOnLimit: true },
      onProgress: (event) => {
        if (event.event === "completed") progressUsage = event.result?.usage;
      },
    });
    expect(calls).toHaveLength(2);
    expect(options[0]).toEqual(options[1]);
    expect(options[1]).toMatchObject({
      agent: "verifier",
      model: "test",
      maxTurns: 2,
      finalizeOnLimit: false,
    });
    expect(progressUsage).toEqual(result.usage);
    expect(calls[1]).toContain("documentation-1");
    expect(calls[1]).toContain("React claim");
    expect(calls[1]).toContain(
      name === "claim"
        ? "invalid inventory claim schema"
        : name === "candidate"
          ? "invalid inventory candidate schema"
          : "inventory malformed invalid_json",
    );
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
    expect(result.complete).toBeTrue();
    expect(result.usage).toEqual({
      input: 2,
      cache_read: 4,
      cache_write: 6,
      output: 8,
      reasoning: 10,
      turns: 12,
    });
    expect(result.tokens_est).toBe(2);
    expect(result.cost_reported).toBe(0.5);
    expect(result.usageComplete).toBeFalse();
    expect(qualifyDocumentation(result).findings).toHaveLength(1);
  });
}

test("repairs external source spans without weakening exact UTF-16 correspondence", async () => {
  const cwd = repo();
  const body = "😀 Use `parse`\nwith whitespace.";
  const assertion = "`parse`\nwith whitespace.";
  const start = body.indexOf(assertion);
  let calls = 0;
  let progress: DocumentationInventoryProgress | undefined;
  try {
    const result = await runDocumentationInventory({
      contributors: [contributor("task", finding("a", body))],
      cwd,
      approvedPackages: new Set(["zod"]),
      model: "test",
      runner: replies(async (prompt, call) => {
        calls++;
        if (call === 1) {
          expect(prompt).toContain("invalid inventory claim schema");
          expect(prompt).toContain("UTF-16 code units of the decoded field");
          expect(prompt).toContain("slice(start, end)");
          expect(prompt).toContain("Omit uncertain `version` rather than returning");
          expect(prompt).toContain("do not relabel external assertions");
          expect(prompt).toContain(JSON.stringify(body));
        }
        return {
          ...runResult(
            JSON.stringify([
              {
                candidate_id: "documentation-1",
                classification: "external",
                claims: [
                  {
                    field: "body",
                    start: call === 0 ? start - 1 : start,
                    end: start + assertion.length,
                    assertion,
                    library: "zod",
                    api: "parse",
                  },
                ],
              },
            ]),
          ),
          cost_reported: 0.25,
          usageComplete: true,
        };
      }),
      onProgress: (event) => {
        if (event.event === "completed") progress = event;
      },
    });
    expect(calls).toBe(2);
    expect(result.complete).toBeTrue();
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
    expect(result.candidates[0]).toMatchObject({ kind: "external", complete: true });
    expect(result.claims[0]?.span).toMatchObject({ field: "body", start, end: body.length, assertion });
    expect(result.claims[0]?.package).toBeDefined();
    // Valid inventory is not evidence qualification; disabled retrieval cannot publish it.
    expect(qualifyDocumentation(result).findings).toEqual([]);
    expect(progress?.failure).toBeUndefined();
    expect(progress?.failed).toBeFalse();
    expect(progress?.result?.usage).toEqual(result.usage);
    expect(progress?.result?.attempt_costs).toHaveLength(2);
    expect(result.usage.input).toBe(2);
    expect(result.tokens_est).toBe(2);
    expect(result.cost_reported).toBe(0.5);
    expect(result.usageComplete).toBeTrue();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const repair of [false, true]) {
  test(`progress consumer errors propagate without phantom attempts (repair=${repair})`, async () => {
    let completedEvents = 0;
    let calls = 0;
    try {
      await runDocumentationInventory({
        contributors: [contributor("task")],
        cwd: process.cwd(),
        approvedPackages: new Set(),
        model: "test",
        runner: replies(async () => runResult(repair && calls++ === 0 ? "invalid json" : repositoryOnly())),
        onProgress: (event) => {
          if (event.event === "completed") {
            completedEvents++;
            throw new Error("consumer failed");
          }
        },
      });
      throw new Error("expected consumer failure");
    } catch (caught) {
      const partial = partialDocumentationInventory(caught);
      expect(partial).toBeDefined();
      expect(partial?.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
      expect(partial?.attempt_costs).toHaveLength(repair ? 2 : 1);
      expect(partial?.usage.input).toBe(repair ? 2 : 1);
      expect(completedEvents).toBe(1);
    }
  });
}

for (const initial of [
  "invalid json",
  JSON.stringify(
    candidateIds(2).map((candidate_id) => ({ candidate_id, classification: "invalid", claims: [] })),
  ),
]) {
  test(`partly valid inventory repair preserves siblings after ${initial}`, async () => {
    let calls = 0;
    let progress: DocumentationInventoryProgress | undefined;
    const result = await runDocumentationInventory({
      contributors: [
        contributor("task", finding("a")),
        contributor("task", finding("b", "Repository-only bug")),
      ],
      cwd: process.cwd(),
      approvedPackages: new Set(),
      model: "test",
      runner: replies(async () =>
        runResult(
          calls++ === 0
            ? initial
            : JSON.stringify([
                { candidate_id: "documentation-1", classification: "invalid", claims: [] },
                { candidate_id: "documentation-2", classification: "repository_only", claims: [] },
              ]),
        ),
      ),
      onProgress: (event) => {
        if (event.event === "completed") progress = event;
      },
    });
    expect(calls).toBe(2);
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(result.complete).toBeFalse();
    expect(progress?.failed).toBeTrue();
    expect(result.candidates[0]).toMatchObject({
      kind: "unknown",
      complete: false,
      suppression_reason: "invalid inventory candidate schema",
    });
    expect(result.candidates[1]).toMatchObject({ kind: "repository_only", complete: true });
    expect(qualifyDocumentation(result).findings).toEqual(
      result.candidates.slice(1).map((record) => record.finding),
    );
    expect(result.usage.input).toBe(2);
    expect(result.tokens_est).toBe(2);
    expect(result.attempt_costs).toHaveLength(2);
  });
}

test("inventory repair merges classifications per candidate without invalidating valid siblings", async () => {
  let calls = 0;
  let progress: DocumentationInventoryProgress | undefined;
  const result = await runDocumentationInventory({
    contributors: [
      contributor("task", finding("a")),
      contributor("task", finding("b", "Repository-only bug")),
    ],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    model: "test",
    runner: replies(async () => {
      const first = calls++ === 0;
      return runResult(
        JSON.stringify([
          {
            candidate_id: "documentation-2",
            classification: first ? "invalid" : "repository_only",
            claims: [],
          },
          {
            candidate_id: "documentation-1",
            classification: first ? "repository_only" : "invalid",
            claims: [],
          },
        ]),
      );
    }),
    onProgress: (event) => {
      if (event.event === "completed") progress = event;
    },
  });
  expect(calls).toBe(2);
  expect(result.candidates.map((record) => [record.candidate_id, record.kind, record.complete])).toEqual([
    ["documentation-1", "repository_only", true],
    ["documentation-2", "repository_only", true],
  ]);
  expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
  expect(result.complete).toBeTrue();
  expect(progress?.failed).toBeFalse();
  expect(result.suppression_reasons).toEqual([]);
  expect(qualifyDocumentation(result).findings).toEqual(result.candidates.map((record) => record.finding));
  expect(result.tokens_est).toBe(2);
  expect(result.attempt_costs).toHaveLength(2);
});

test("nonfatal inventory repair timeout preserves valid repository-only siblings", async () => {
  let progress: DocumentationInventoryProgress["result"];
  const malformed = finding("a");
  const valid = finding("b", "Repository-only bug");
  let calls = 0;
  const result = await runDocumentationInventory({
    contributors: [contributor("task", malformed), contributor("task", valid)],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    model: "test",
    runner: replies(async () => {
      if (calls++ === 0)
        return runResult(
          JSON.stringify([
            { candidate_id: "documentation-1", classification: "invalid", claims: [] },
            { candidate_id: "documentation-2", classification: "repository_only", claims: [] },
          ]),
        );
      throw new RunFailure("timeout", { usage, steps: 1, usageComplete: false });
    }),
    onProgress: (event) => {
      if (event.event === "completed") progress = event.result;
    },
  });
  expect(calls).toBe(2);
  expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
  expect(result.complete).toBeFalse();
  expect(result.candidates[0]).toMatchObject({ kind: "unknown", complete: false });
  expect(result.candidates[0]?.suppression_reason).toBe("invalid inventory candidate schema");
  expect(result.candidates[1]).toMatchObject({ kind: "repository_only", complete: true });
  expect(qualifyDocumentation(result).findings).toEqual(
    result.candidates.slice(1).map((record) => record.finding),
  );
  expect(qualifyDocumentation(result).findings).not.toContainEqual(result.candidates[0]?.finding);
  expect(result.usage.input).toBe(2);
  expect(result.tokens_est).toBe(16);
  expect(progress?.tokens_est).toBe(result.tokens_est);
  expect(progress?.usage).toEqual(result.usage);
  expect(progress?.usageComplete).toBeFalse();
  expect(result.usageComplete).toBeFalse();
});

for (const repairFails of [false, true]) {
  test(`inventory progress omits incomplete aggregate reported cost when repair ${repairFails ? "fails" : "succeeds"}`, async () => {
    let progress: DocumentationInventoryProgress["result"];
    const attemptUsage = {
      ...usage,
      input: 1_000_000,
      cache_read: 0,
      cache_write: 0,
      output: 0,
      reasoning: 0,
    };
    const result = await runDocumentationInventory({
      contributors: [contributor("task")],
      cwd: process.cwd(),
      approvedPackages: new Set(),
      model: "test",
      runner: replies(async (_prompt, call) => {
        if (call === 0) return { ...runResult("invalid json"), usage: attemptUsage };
        if (repairFails)
          throw new RunFailure("timeout", {
            usage: attemptUsage,
            steps: 1,
            cost_reported: 10,
            usageComplete: true,
          });
        return {
          ...runResult(repositoryOnly()),
          usage: attemptUsage,
          cost_reported: 10,
          usageComplete: true,
        };
      }),
      onProgress: (event) => {
        if (event.event === "completed") progress = event.result;
      },
    });
    expect(progress).toBeDefined();
    expect(progress?.usage).toEqual(result.usage);
    expect(progress?.usageComplete).toBeTrue();
    expect(progress?.cost_reported).toBeUndefined();
    expect(Object.hasOwn(progress ?? {}, "cost_reported")).toBeFalse();
    expect(result.cost_reported).toBeUndefined();
    expect(result.attempt_costs).toHaveLength(2);
    expect(result.attempt_costs?.[1]?.cost_reported).toBe(10);
    expect(progress?.attempt_costs).toEqual(result.attempt_costs);
    const prices = { test: { input: 1, output: 1 } };
    const stage = { name: "documentation", model: "test", usage: result.usage, attempts: 1 };
    const terminal = aggregateRunCosts([], {}, prices, [{ ...stage, attempt_costs: result.attempt_costs }]);
    const emitted = toOutputStageCost({ ...stage, attempt_costs: progress?.attempt_costs }, prices);
    expect(emitted.cost_usd).toBe(terminal.cost_usd);
    expect(emitted.cost_usd).toBe(repairFails ? 2 : 11);
    expect(emitted.cost_components).toEqual(terminal.cost_components);
  });
}

test("aborted malformed inventory never starts repair", async () => {
  const controller = new AbortController();
  let calls = 0;
  const result = await runDocumentationInventory({
    contributors: [contributor("task")],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    model: "test",
    signal: controller.signal,
    runner: replies(async () => {
      calls++;
      controller.abort();
      return runResult("invalid json");
    }),
  });
  expect(calls).toBe(1);
  expect(result.complete).toBeFalse();
});

test("fatal inventory repair retains both attempts and propagates", async () => {
  let calls = 0;
  try {
    await runDocumentationInventory({
      contributors: [contributor("task")],
      cwd: process.cwd(),
      approvedPackages: new Set(),
      model: "test",
      runner: replies(async () => {
        if (calls++ === 0) return runResult("invalid json");
        throw new RunFailure("fatal", { usage, steps: 1 }, undefined, "policy");
      }),
    });
    throw new Error("expected failure");
  } catch (error) {
    expect(error).toBeInstanceOf(RunFailure);
    expect(partialDocumentationInventory(error)?.task_counts).toEqual({
      planned: 1,
      completed: 1,
      successful: 0,
      failed: 1,
    });
    expect(partialDocumentationInventory(error)?.usage.input).toBe(2);
    expect(partialDocumentationInventory(error)?.attempt_costs).toHaveLength(2);
  }
  expect(calls).toBe(2);
});

test("documentation policy binds retry prompt bytes", () => {
  const digest = (retryPrompt: string) =>
    createHash("sha256")
      .update(JSON.stringify({ policy: "documentation-inventory-v1", prompt: inventoryPrompt, retryPrompt }))
      .digest("hex");
  expect(documentationPolicyDigest()).toBe(digest(retryPrompt));
  expect(documentationPolicyDigest()).not.toBe(digest(`${retryPrompt}changed`));
});

test("candidate digest ignores volatile identity", () => {
  expect(documentationCandidateDigest(finding("a"))).toBe(
    documentationCandidateDigest({
      ...finding("b"),
      line: 99,
      end_line: 100,
      seen_in: { count: 2, total: 2 },
    }),
  );
});

test("qualifies complete multi-claim evidence linkage", () => {
  const fixture = qualified();
  const secondSpan = { ...fixture.claim.span, api: "parse-2" };
  const second = {
    ...fixture.claim,
    claim_id: documentationClaimId(fixture.candidate.group_id, secondSpan),
    span: secondSpan,
  };
  const secondEvidence = { ...fixture.evidence, evidence_id: "evidence-2" };
  const secondAssessment = {
    ...fixture.assessment,
    claim_id: second.claim_id,
    evidence_id: secondEvidence.evidence_id,
  };
  const candidate = { ...fixture.candidate, claims: [fixture.claim, second] };
  expect(
    qualifyDocumentation(
      inventory(
        candidate,
        [fixture.claim, second],
        [fixture.evidence, secondEvidence],
        [fixture.assessment, secondAssessment],
        [
          { claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id },
          { claim_id: second.claim_id, evidence_id: secondEvidence.evidence_id },
        ],
      ),
    ).findings,
  ).toEqual([candidate.finding]);
});

test("rejects forged candidate and digest assessments", () => {
  const fixture = qualified();
  for (const assessment of [
    { ...fixture.assessment, candidate_id: "forged" },
    { ...fixture.assessment, digest: "forged" },
  ]) {
    expect(
      qualifyDocumentation(
        inventory(
          fixture.candidate,
          [fixture.claim],
          [fixture.evidence],
          [assessment],
          [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }],
        ),
      ).suppressed[0]?.reason,
    ).toBe("forged documentation assessment");
  }
});

test("rejects duplicate and unknown assessments", () => {
  const fixture = qualified();
  const valid = inventory(
    fixture.candidate,
    [fixture.claim],
    [fixture.evidence],
    [fixture.assessment, fixture.assessment],
    [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }],
  );
  expect(qualifyDocumentation(valid).suppressed[0]?.reason).toBe(
    "extra or duplicate documentation assessment",
  );
  expect(
    qualifyDocumentation({
      ...valid,
      assessments: [{ ...fixture.assessment, claim_id: "unknown" }],
    }).suppressed[0]?.reason,
  ).toBe("extra or duplicate documentation assessment");
});

test("rejects foreign, unlinked, missing, extra, and mismatched evidence", () => {
  const fixture = qualified();
  const cases: [string, DocumentationInventoryResult][] = [
    [
      "foreign",
      inventory(
        fixture.candidate,
        [fixture.claim],
        [fixture.evidence],
        [fixture.assessment],
        [{ claim_id: "foreign", evidence_id: fixture.evidence.evidence_id }],
      ),
    ],
    ["unlinked", inventory(fixture.candidate, [fixture.claim], [fixture.evidence], [fixture.assessment])],
    ["missing", inventory(fixture.candidate, [fixture.claim], [], [fixture.assessment])],
    [
      "extra",
      inventory(
        fixture.candidate,
        [fixture.claim],
        [fixture.evidence, { ...fixture.evidence, evidence_id: "extra" }],
        [fixture.assessment],
        [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }],
      ),
    ],
    [
      "mismatch",
      inventory(
        fixture.candidate,
        [fixture.claim],
        [fixture.evidence],
        [{ ...fixture.assessment, excerpt: "not exact" }],
        [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }],
      ),
    ],
  ];
  for (const [name, input] of cases) {
    expect(qualifyDocumentation(input).findings, name).toHaveLength(0);
  }
});

test("isolates failed inventory batches while another batch succeeds", async () => {
  const calls: string[] = [];
  const runner = replies(async (prompt, call) => {
    calls.push(prompt);
    if (call === 1) throw new Error("batch failure");
    return runResult(repositoryOnly(5));
  });
  const result = await runDocumentationInventory({
    contributors: Array.from({ length: 6 }, (_, index) =>
      contributor(`task-${index}`, { ...finding(String(index)), title: `title-${index}` }),
    ),
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner,
    model: "test",
  });
  expect(calls).toHaveLength(2);
  expect(result.task_counts).toEqual({ planned: 2, completed: 2, successful: 1, failed: 1 });
  expect(result.candidates.filter((candidate) => candidate.kind === "unknown")).toHaveLength(1);
});

test("renders inventory candidates with literal replacement metacharacters", async () => {
  const calls: string[] = [];
  const metacharacters = "$& $$ $` $' $1 $12";
  await runDocumentationInventory({
    contributors: [contributor("task", { ...finding(), title: metacharacters })],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner: replies(async (prompt) => {
      calls.push(prompt);
      return runResult(repositoryOnly());
    }),
    model: "test",
  });
  expect(calls[0]).toContain(metacharacters);
});

test("publishes qualified siblings when an inventory batch fails", () => {
  const fixture = qualified();
  const failedFinding = finding("failed");
  const failed = {
    ...fixture.candidate,
    candidate_id: "failed",
    group_id: inventoryGroupId(failedFinding),
    digest: documentationCandidateDigest(failedFinding),
    receipt_digest: documentationReceiptDigest(failedFinding),
    canonical_finding_id: failedFinding.id,
    finding: failedFinding,
    occurrences: [observation("failed", failedFinding)],
    task_ids: ["failed"],
    kind: "unknown" as const,
    claims: [],
    complete: false,
  };
  const sibling = { ...fixture.candidate, kind: "repository_only" as const, claims: [] };
  const result = qualifyDocumentation({
    ...inventory(failed),
    candidates: [failed, sibling],
    task_counts: { planned: 2, completed: 2, successful: 1, failed: 1 },
    complete: false,
  });
  expect(result.findings.map(({ id }) => id)).toEqual([fixture.candidate.finding.id]);
  expect(result.findings.map(({ id }) => id)).not.toContain(failedFinding.id);
});

test("preserves partial usage after abort", async () => {
  const controller = new AbortController();
  let received: AbortSignal | undefined;
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "" }),
    run: async (options) => {
      received = options.signal;
      controller.abort();
      throw new RunFailure("aborted", { usage, steps: 1 });
    },
  };
  const result = await runDocumentationInventory({
    contributors: [contributor("task")],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner,
    model: "test",
    signal: controller.signal,
  });
  expect(received).toBe(controller.signal);
  expect(result.usage).toEqual(usage);
  expect(result.complete).toBeFalse();
  expect(result.usageComplete).toBeFalse();
  expect(result.suppression_reasons).toEqual(["inventory aborted"]);
});

test("disables inventory finalization after caller options", async () => {
  let finalizeOnLimit: boolean | undefined;
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "" }),
    run: async (options) => {
      finalizeOnLimit = options.finalizeOnLimit;
      return runResult(repositoryOnly());
    },
  };
  await runDocumentationInventory({
    contributors: [contributor("task")],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner,
    model: "test",
    runOptions: { finalizeOnLimit: true },
  });
  expect(finalizeOnLimit).toBeFalse();
});

test("fails inventory batches closed while retaining timed-out partial usage", async () => {
  let calls = 0;
  const progress: boolean[] = [];
  const runner: Runner = {
    name: "fake",
    check: async () => ({ ok: true, detail: "" }),
    run: async () => {
      calls++;
      throw new RunFailure("timed out", { usage, steps: 1, timed_out: true });
    },
  };
  const result = await runDocumentationInventory({
    contributors: [contributor("task")],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner,
    model: "test",
    onProgress: ({ event, failed }) => {
      if (event === "completed") progress.push(failed ?? false);
    },
  });
  expect(calls).toBe(1);
  expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
  expect(result.suppression_reasons).toEqual(["inventory batch failed"]);
  expect(result.candidates[0]?.kind).toBe("unknown");
  expect(result.usage).toEqual(usage);
  expect(result.usageComplete).toBeFalse();
  expect(result.complete).toBeFalse();
  expect(progress).toEqual([true]);
});

for (const scenario of [
  {
    name: "model unknown",
    text: JSON.stringify([{ candidate_id: "documentation-1", classification: "unknown", claims: [] }]),
    reason: "model classified candidate unknown",
    failed: false,
  },
  {
    name: "missing package inventory",
    text: external("", 1, 1, ""),
    reason: "package version ambiguous",
    failed: false,
  },
  {
    name: "unresolved package version",
    text: external(""),
    reason: "package version unresolved",
    failed: false,
  },
  { name: "malformed envelope", text: "{}", reason: "inventory malformed not_array_or_length", failed: true },
  {
    name: "invalid candidate",
    text: JSON.stringify([{ candidate_id: "documentation-1", classification: "invalid", claims: [] }]),
    reason: "invalid inventory candidate schema",
    failed: true,
  },
  {
    name: "invalid claims array",
    text: JSON.stringify([{ candidate_id: "documentation-1", classification: "unknown", claims: null }]),
    reason: "invalid inventory candidate schema",
    failed: true,
  },
  {
    name: "invalid claim",
    text: JSON.stringify([{ candidate_id: "documentation-1", classification: "external", claims: [{}] }]),
    reason: "invalid inventory claim schema",
    failed: true,
  },
  {
    name: "unknown with claims",
    text: JSON.stringify([{ candidate_id: "documentation-1", classification: "unknown", claims: [{}] }]),
    reason: "unknown candidate has claims",
    failed: true,
  },
  {
    name: "repository-only with claims",
    text: JSON.stringify([
      { candidate_id: "documentation-1", classification: "repository_only", claims: [{}] },
    ]),
    reason: "repository-only candidate has claims",
    failed: true,
  },
]) {
  test(`separates inventory execution from qualification: ${scenario.name}`, async () => {
    const cwd = repo([]);
    const progress: boolean[] = [];
    try {
      let calls = 0;
      const result = await runDocumentationInventory({
        contributors: [contributor("task")],
        cwd,
        approvedPackages: new Set(["zod"]),
        runner: replies(async () => {
          calls++;
          return runResult(scenario.text);
        }),
        model: "test",
        onProgress: ({ event, failed }) => {
          if (event === "completed") progress.push(failed ?? false);
        },
      });
      expect(result.task_counts).toEqual({
        planned: 1,
        completed: 1,
        successful: scenario.failed ? 0 : 1,
        failed: scenario.failed ? 1 : 0,
      });
      expect(calls).toBe(scenario.failed ? 2 : 1);
      const code = documentationSuppressionReasonCode(scenario.reason);
      if (scenario.name === "invalid candidate" || scenario.name === "invalid claims array")
        expect(code).toBe("invalid_candidate_schema");
      if (scenario.name === "invalid claim") expect(code).toBe("invalid_claim_schema");
      if (scenario.name === "repository-only with claims") expect(code).toBe("repository_only_claims");
      expect(progress).toEqual([scenario.failed]);
      expect(result.complete).toBeFalse();
      expect(result.candidates[0]).toMatchObject({
        kind: "unknown",
        complete: false,
        suppression_reason: scenario.reason,
      });
      expect(qualifyDocumentation(result).findings).toEqual([]);
      expect(qualifyDocumentation(result).suppressed).toHaveLength(1);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

for (const version of ["", "1.0.0"]) {
  for (const defect of ["malformed", "duplicate"]) {
    for (const reverse of [false, true]) {
      test(`package suppression cannot hide ${defect} claims: version=${version}, reverse=${reverse}`, async () => {
        const cwd = repo([]);
        const progress: boolean[] = [];
        try {
          const output = JSON.parse(external("", 1, 1, version));
          output[0].claims.push(defect === "malformed" ? {} : output[0].claims[0]);
          if (reverse) output[0].claims.reverse();
          const result = await runDocumentationInventory({
            contributors: [contributor("task")],
            cwd,
            approvedPackages: new Set(["zod"]),
            runner: replies(async () => runResult(JSON.stringify(output))),
            model: "test",
            onProgress: ({ event, failed }) => {
              if (event === "completed") progress.push(failed ?? false);
            },
          });
          expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
          expect(result.suppression_reasons).toEqual([
            defect === "malformed" ? "invalid inventory claim schema" : "duplicate inventory claim",
          ]);
          expect(progress).toEqual([true]);
          expect(result.complete).toBeFalse();
          expect(result.candidates[0]).toMatchObject({ kind: "unknown", claims: [], complete: false });
          expect(qualifyDocumentation(result).findings).toEqual([]);
          expect(qualifyDocumentation(result).suppressed).toHaveLength(1);
        } finally {
          rmSync(cwd, { recursive: true, force: true });
        }
      });
    }
  }
}

test("duplicate inventory claims remain a failed batch", async () => {
  const cwd = repo();
  const progress: boolean[] = [];
  try {
    const output = JSON.parse(external(""));
    output[0].claims.push(output[0].claims[0]);
    const result = await runDocumentationInventory({
      contributors: [contributor("task")],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async () => runResult(JSON.stringify(output))),
      model: "test",
      onProgress: ({ event, failed }) => {
        if (event === "completed") progress.push(failed ?? false);
      },
    });
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(result.suppression_reasons).toEqual(["duplicate inventory claim"]);
    expect(progress).toEqual([true]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

for (const version of ["", "1.0.0"]) {
  test(`unapproved external package is suppressed with precise diagnostics ${version}`, async () => {
    const cwd = repo();
    try {
      const result = await runDocumentationInventory({
        contributors: [contributor("task")],
        cwd,
        approvedPackages: new Set(),
        runner: replies(async () => runResult(external("", 1, 1, version))),
        model: "test",
      });
      const qualification = qualifyDocumentation(result);
      expect(qualification.findings).toEqual([]);
      expect(qualification.suppressed).toHaveLength(1);
      expect(result.complete).toBeFalse();
      expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
      expect(result.http.attempted).toBe(0);
      const legacyReason = version ? "package version unresolved" : "package version ambiguous";
      expect(result.candidates[0]?.suppression_reason).toBe(legacyReason);
      const projection = documentationPromptProjection(result, new Set(["a"]));
      expect(projection[0]).toMatchObject({ suppression_reason: legacyReason });
      expect(JSON.stringify(projection)).not.toContain("package not approved");
      const output = documentationOutput({ enabled: false, inventory: result, qualification, findings: [] });
      expect(output.diagnostics?.suppression_reasons.package_not_approved).toBe(1);
      expect(output.diagnostics?.suppression_reasons.other).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

for (const unapprovedFirst of [false, true]) {
  test(`mixed unresolved claims prioritize package_not_approved (unapproved first: ${unapprovedFirst})`, async () => {
    const cwd = repo();
    try {
      const claims = [
        { library: "zod", version: "2.0.0", api: "parse" },
        { library: "react", version: "1.0.0", api: "render" },
      ].map((claim) => ({ field: "body", start: 0, end: 1, assertion: "R", ...claim }));
      if (unapprovedFirst) claims.reverse();
      const result = await runDocumentationInventory({
        contributors: [contributor("task")],
        cwd,
        approvedPackages: new Set(["zod"]),
        runner: replies(async () =>
          runResult(
            JSON.stringify([{ candidate_id: "documentation-1", classification: "external", claims }]),
          ),
        ),
        model: "test",
      });
      const qualification = qualifyDocumentation(result);
      expect(qualification.findings).toEqual([]);
      expect(qualification.suppressed).toHaveLength(1);
      expect(result.complete).toBeFalse();
      expect(result.http.attempted).toBe(0);
      expect(result.candidates[0]?.suppression_reason).toBe("package version unresolved");
      const output = documentationOutput({ enabled: false, inventory: result, qualification, findings: [] });
      expect(output.diagnostics?.suppression_reasons.package_not_approved).toBe(1);
      expect(output.diagnostics?.suppression_reasons.ambiguous_version).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("approved package with an unresolved explicit version reports ambiguous_version", async () => {
  const cwd = repo();
  try {
    const result = await runDocumentationInventory({
      contributors: [contributor("task")],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async () => runResult(external("", 1, 1, "2.0.0"))),
      model: "test",
    });
    expect(result.candidates[0]?.suppression_reason).toBe("package version unresolved");
    const qualification = qualifyDocumentation(result);
    expect(qualification.findings).toEqual([]);
    expect(qualification.suppressed).toHaveLength(1);
    expect(result.http.attempted).toBe(0);
    const output = documentationOutput({ enabled: false, inventory: result, qualification, findings: [] });
    expect(output.diagnostics?.suppression_reasons.ambiguous_version).toBe(1);
    expect(output.diagnostics?.suppression_reasons.unresolved).toBe(0);
    expect(output.diagnostics?.suppression_reasons.other).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fails closed on ambiguous package resolution", async () => {
  const cwd = repo(["1.0.0", "2.0.0"]);
  try {
    const result = await runDocumentationInventory({
      contributors: [contributor("task", finding("a", "React"))],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async () =>
        runResult(
          '[{"candidate_id":"documentation-1","classification":"external","claims":[{"field":"body","start":0,"end":1,"assertion":"R","library":"zod","api":"parse"}]}]',
        ),
      ),
      model: "test",
    });
    expect(result.candidates[0]?.kind).toBe("unknown");
    expect(result.suppression_reasons).toEqual(["package version ambiguous"]);
    const qualification = qualifyDocumentation(result);
    expect(qualification.findings).toEqual([]);
    expect(qualification.suppressed).toHaveLength(1);
    expect(result.complete).toBeFalse();
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
    expect(documentationSuppressionReasonCode(qualification.suppressed[0]?.reason ?? "")).toBe(
      "ambiguous_version",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("uses deterministic candidate task and claim lookup order", async () => {
  async function run(contributors: { task_id: string; finding: Finding }[]) {
    const cwd = repo();
    const lookups: string[] = [];
    try {
      await runDocumentationInventory({
        contributors,
        cwd,
        approvedPackages: new Set(["zod"]),
        runner: replies(async (prompt) => runResult(external(prompt, 1, 2))),
        model: "test",
        provider: {
          lookup: async ({ api }) => {
            lookups.push(api);
            return { status: "unavailable", requests: { attempted: 1, deduped: 0 } };
          },
        },
      });
      return lookups;
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }
  const contributors = [contributor("b", finding("b", "React")), contributor("a", finding("a", "React"))];
  expect(await run(contributors)).toEqual(await run([...contributors].reverse()));
});

test("caps each task at three logical lookups", async () => {
  const cwd = repo();
  let lookups = 0;
  try {
    const result = await runDocumentationInventory({
      contributors: [
        contributor("task", finding("a", "React")),
        contributor("task", { ...finding("b", "React"), title: "other" }),
      ],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async (prompt) => runResult(external(prompt, 3, 2))),
      model: "test",
      provider: {
        lookup: async () => {
          lookups++;
          return { status: "unavailable", requests: { attempted: 1, deduped: 0 } };
        },
      },
    });
    expect(lookups).toBe(3);
    expect(result.suppression_reasons).toContain("documentation lookup cap reached");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("missing attribution fails closed before inventory or lookup", async () => {
  let lookups = 0;
  const result = await runDocumentationInventory({
    contributors: [contributor("")],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner: replies(async () => runResult(repositoryOnly())),
    model: "test",
    provider: {
      lookup: async () => {
        lookups++;
        return { status: "unavailable", requests: { attempted: 1, deduped: 0 } };
      },
    },
  });
  expect(result.task_counts.planned).toBe(0);
  expect(lookups).toBe(0);
  expect(result.suppression_reasons).toEqual(["missing task attribution"]);
});

test("propagates reported inventory runner cost", async () => {
  const inventory = (runner: Runner) =>
    runDocumentationInventory({
      contributors: [contributor("task")],
      cwd: process.cwd(),
      approvedPackages: new Set(),
      runner,
      model: "test",
    });
  const success = await inventory(
    replies(async () => ({ ...runResult(repositoryOnly()), cost_reported: 1 })),
  );
  const partial: Runner = {
    name: "partial",
    check: async () => ({ ok: true, detail: "" }),
    run: async () => {
      throw new RunFailure("failed", { usage, steps: 1, cost_reported: 2 });
    },
  };
  const missing: Runner = {
    ...partial,
    run: async () => {
      throw Error("failed");
    },
  };
  expect(success.cost_reported).toBe(1);
  expect((await inventory(partial)).cost_reported).toBe(2);
  expect((await inventory(missing)).cost_reported).toBeUndefined();
  expect(
    (
      await runDocumentationInventory({
        contributors: [contributor("")],
        cwd: process.cwd(),
        approvedPackages: new Set(),
        runner: missing,
        model: "test",
      })
    ).cost_reported,
  ).toBeUndefined();
});

test("aggregates provider attempted deduped and failure accounting", async () => {
  const cwd = repo();
  let call = 0;
  const provider: DocumentationProvider = {
    lookup: async () => {
      call++;
      return call === 3
        ? { status: "unavailable", requests: { attempted: 2, deduped: 1 } }
        : {
            status: "ok",
            evidence: [{ ...qualified().evidence, evidence_id: `e${call}` }],
            links: [],
            library_id: "library",
            version: "1.0.0",
            omitted: 2,
            unusable: 3,
            requests: { attempted: 1, deduped: 1 },
          };
    },
  };
  try {
    const result = await runDocumentationInventory({
      contributors: [contributor("task", finding("a", "React"))],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async (prompt) => runResult(external(prompt, 3))),
      model: "test",
      provider,
    });
    expect(result.http).toEqual({ attempted: 4, deduped: 3, failures: 1, omitted: 4, unusable: 6 });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("shares evidence, expands occurrences, and keeps repository-only candidates eligible", () => {
  const fixture = qualified();
  const secondFinding = { ...fixture.candidate.finding, id: "same-content-other-line", line: 9 };
  const secondSpan = { ...fixture.claim.span, api: "safeParse" };
  const secondGroup = inventoryGroupId(secondFinding);
  const second = {
    ...fixture.claim,
    candidate_id: "second",
    claim_id: documentationClaimId(secondGroup, secondSpan),
    span: secondSpan,
  };
  const external = {
    ...fixture.candidate,
    claims: [fixture.claim],
    occurrences: [observation("a", fixture.candidate.finding)],
  };
  const additional = {
    ...external,
    candidate_id: "second",
    group_id: secondGroup,
    digest: documentationCandidateDigest(secondFinding),
    receipt_digest: documentationReceiptDigest(secondFinding),
    canonical_finding_id: secondFinding.id,
    finding: secondFinding,
    occurrences: [observation("b", secondFinding)],
    task_ids: ["b"],
    claims: [second],
  };
  const repositoryFinding = { ...finding("repository"), title: "repository only" };
  const repository: DocumentationCandidateRecord = {
    candidate_id: "repository",
    group_id: inventoryGroupId(repositoryFinding),
    digest: documentationCandidateDigest(repositoryFinding),
    receipt_digest: undefined,
    canonical_finding_id: repositoryFinding.id,
    finding: repositoryFinding,
    occurrences: [observation("repository-task", repositoryFinding)],
    task_ids: ["repository-task"],
    kind: "repository_only",
    claims: [],
    complete: true,
  };
  const secondAssessment = {
    ...fixture.assessment,
    candidate_id: additional.candidate_id,
    claim_id: second.claim_id,
  };
  const result = qualifyDocumentation({
    ...inventory(
      external,
      [fixture.claim, second],
      [fixture.evidence],
      [fixture.assessment, secondAssessment],
      [
        { claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id },
        { claim_id: second.claim_id, evidence_id: fixture.evidence.evidence_id },
      ],
    ),
    candidates: [external, additional, repository],
  });
  expect(result.findings.map((item) => item.id)).toEqual(["a", "same-content-other-line", "repository"]);
  expect(result.sidecars[0]?.evidence).toEqual([fixture.evidence]);
  expect(result.suppressed).toEqual([]);
});

test("rejects changed verifier receipts and swapped claim ownership", () => {
  const fixture = qualified();
  const changed = {
    ...fixture.candidate,
    finding: { ...fixture.candidate.finding, verifier_reason: "changed" },
  };
  const linked = [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }];
  expect(
    qualifyDocumentation(
      inventory(changed, [fixture.claim], [fixture.evidence], [fixture.assessment], linked),
    ).suppressed[0]?.reason,
  ).toBe("forged documentation candidate");
  expect(
    qualifyDocumentation(
      inventory(
        fixture.candidate,
        [{ ...fixture.claim, candidate_id: "swapped" }],
        [fixture.evidence],
        [fixture.assessment],
        linked,
      ),
    ).suppressed[0]?.reason,
  ).toBe("orphan documentation claim");
});
test("classifies malformed inventory envelopes without retaining model output", async () => {
  const args = {
    contributors: [contributor("task")],
    cwd: process.cwd(),
    approvedPackages: new Set<string>(),
    model: "test",
  };
  const cases = [
    ["not json https://secret.example/raw", "inventory malformed invalid_json"],
    ["{}", "inventory malformed not_array_or_length"],
    ["[]", "inventory malformed not_array_or_length"],
    [
      '[{"id":"finding","verdict":"real","line":1,"reason":"verifier-shaped"}]',
      "inventory malformed candidate_ids",
    ],
    [
      '[{"candidate_id":"foreign","classification":"repository_only","claims":[]}]',
      "inventory malformed candidate_ids",
    ],
  ] as const;
  for (const [response, reason] of cases) {
    const progress: boolean[] = [];
    const result = await runDocumentationInventory({
      ...args,
      runner: replies(async () => runResult(response)),
      onProgress: ({ event, failed }) => {
        if (event === "completed") progress.push(failed ?? false);
      },
    });
    expect(result.task_counts).toEqual({ planned: 1, completed: 1, successful: 0, failed: 1 });
    expect(result.complete).toBeFalse();
    expect(result.candidates[0]?.suppression_reason).toBe(reason);
    expect(result.suppression_reasons).toEqual([reason]);
    expect(JSON.stringify(result)).not.toContain("secret.example");
    expect(progress).toEqual([true]);
  }
  const valid = await runDocumentationInventory({
    ...args,
    runner: replies(async () => runResult(repositoryOnly())),
  });
  expect(valid.task_counts).toEqual({ planned: 1, completed: 1, successful: 1, failed: 0 });
  expect(valid.candidates[0]?.kind).toBe("repository_only");
});

test("isolates unknown and unresolved siblings while unique host version accepts omitted version", async () => {
  const cwd = repo();
  try {
    const result = await runDocumentationInventory({
      contributors: [
        contributor("one", finding("one", "React")),
        contributor("two", { ...finding("two", "React"), title: "other" }),
      ],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async () =>
        runResult(
          JSON.stringify([
            { candidate_id: "documentation-1", classification: "repository_only", claims: [] },
            {
              candidate_id: "documentation-2",
              classification: "external",
              claims: [
                {
                  field: "body",
                  start: 0,
                  end: 1,
                  assertion: "R",
                  library: "missing",
                  api: "parse",
                  version: "1.0.0",
                },
              ],
            },
          ]),
        ),
      ),
      model: "test",
    });
    expect(result.candidates.map((candidate) => candidate.kind).sort()).toEqual([
      "repository_only",
      "unknown",
    ]);
    expect(
      result.candidates.some((candidate) => candidate.suppression_reason === "package version unresolved"),
    ).toBeTrue();
    const omitted = await runDocumentationInventory({
      contributors: [contributor("three", finding("three", "React"))],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async () =>
        runResult(
          '[{"candidate_id":"documentation-1","classification":"external","claims":[{"field":"body","start":0,"end":1,"assertion":"R","library":"zod","api":"parse"}]}]',
        ),
      ),
      model: "test",
    });
    expect(omitted.candidates[0]?.kind).toBe("external");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("abort preserves planned unstarted batches without double completion", async () => {
  const controller = new AbortController();
  const result = await runDocumentationInventory({
    contributors: Array.from({ length: 6 }, (_, index) =>
      contributor(String(index), { ...finding(String(index)), title: String(index) }),
    ),
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner: replies(async () => {
      controller.abort();
      return runResult(repositoryOnly(5));
    }),
    model: "test",
    signal: controller.signal,
  });
  expect(result.task_counts).toEqual({ planned: 2, completed: 1, successful: 1, failed: 0 });
  expect(
    result.candidates.filter((candidate) => candidate.suppression_reason === "inventory aborted"),
  ).toHaveLength(1);
});

test("preserves claim identity across verifier transition and separates final receipts", async () => {
  const before = finding();
  const after = { ...before, verdict: "real" as const, verifier_reason: "verified" };
  const span = qualified().claim.span;
  expect(documentationCandidateDigest(before)).toBe(documentationCandidateDigest(after));
  expect(documentationClaimId(documentationCandidateDigest(before), span)).toBe(
    documentationClaimId(documentationCandidateDigest(after), span),
  );
  expect(documentationReceiptDigest(after)).not.toBe(
    documentationReceiptDigest({ ...after, verdict: "false" }),
  );

  const result = await runDocumentationInventory({
    contributors: [
      contributor("one", { ...after, id: "one", verifier_reason: "one" }),
      contributor("two", { ...after, id: "two", verifier_reason: "two" }),
    ],
    cwd: process.cwd(),
    approvedPackages: new Set(),
    runner: replies(async () => runResult(repositoryOnly(2))),
    model: "test",
  });
  expect(result.candidates).toHaveLength(2);
});

test("rejects changed occurrence bodies and verifier reasons", () => {
  const fixture = qualified();
  const linked = [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }];
  for (const occurrence of [
    observation("changed-body", { ...fixture.candidate.finding, body: "Changed" }),
    observation("changed-reason", { ...fixture.candidate.finding, verifier_reason: "Changed" }),
  ]) {
    const candidate = { ...fixture.candidate, occurrences: [...fixture.candidate.occurrences, occurrence] };
    expect(
      qualifyDocumentation(
        inventory(candidate, [fixture.claim], [fixture.evidence], [fixture.assessment], linked),
      ).suppressed[0]?.reason,
    ).toBe("documentation occurrence changed");
  }
});

test("withholds a selected same-ID final mismatch", () => {
  const fixture = qualified();
  const final = { ...fixture.candidate.finding, body: "Changed" };
  const candidate = { ...fixture.candidate, finding: final };
  const linked = [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }];
  const result = qualifyDocumentation(
    inventory(candidate, [fixture.claim], [fixture.evidence], [fixture.assessment], linked),
  );
  expect(result.findings).toEqual([]);
  expect(result.suppressed[0]?.reason).toBe("forged documentation candidate");
});

test("records conflicting provider evidence without suppressing repository-only siblings", async () => {
  const cwd = repo();
  let call = 0;
  try {
    const result = await runDocumentationInventory({
      contributors: [
        contributor("one", finding("one", "React")),
        contributor("two", { ...finding("two", "React"), title: "other" }),
        contributor("three", { ...finding("three", "React"), title: "third" }),
      ],
      cwd,
      approvedPackages: new Set(["zod"]),
      runner: replies(async (prompt) => runResult(external(prompt, 1, 3))),
      model: "test",
      provider: {
        lookup: async ({ claim_id }) => {
          call++;
          return {
            status: "ok",
            evidence: [
              { ...qualified().evidence, evidence_id: "conflict", excerpt: `excerpt-${call === 3 ? 3 : 1}` },
            ],
            links: [{ claim_id, evidence_id: "conflict" }],
            library_id: "library",
            version: "1.0.0",
            omitted: 0,
            unusable: 0,
            requests: { attempted: 1, deduped: 0 },
          };
        },
      },
    });
    const repositoryFinding = { ...finding("repository"), title: "repository" };
    const repository: DocumentationCandidateRecord = {
      candidate_id: "repository",
      group_id: inventoryGroupId(repositoryFinding),
      digest: documentationCandidateDigest(repositoryFinding),
      receipt_digest: undefined,
      canonical_finding_id: repositoryFinding.id,
      finding: repositoryFinding,
      occurrences: [observation("repository", repositoryFinding)],
      task_ids: ["repository"],
      kind: "repository_only",
      claims: [],
      complete: true,
    };
    expect(result.conflicting_evidence_ids).toEqual(["conflict"]);
    expect(result.evidence[0]?.excerpt).toBe("excerpt-1");
    expect(
      qualifyDocumentation({ ...result, candidates: [...result.candidates, repository] }).findings,
    ).toEqual([repositoryFinding]);
    const fixture = qualified();
    expect(
      qualifyDocumentation({
        ...inventory(
          fixture.candidate,
          [fixture.claim],
          [fixture.evidence],
          [fixture.assessment],
          [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }],
        ),
        candidates: [fixture.candidate, repository],
        conflicting_evidence_ids: [fixture.evidence.evidence_id],
      }).findings,
    ).toEqual([repositoryFinding]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("rejects orphan, stale, and mismatched authoritative claims", () => {
  const fixture = qualified();
  const linked = [{ claim_id: fixture.claim.claim_id, evidence_id: fixture.evidence.evidence_id }];
  const orphan = { ...fixture.claim, candidate_id: "orphan" };
  expect(
    qualifyDocumentation(
      inventory(fixture.candidate, [orphan], [fixture.evidence], [fixture.assessment], linked),
    ).suppressed[0]?.reason,
  ).toBe("orphan documentation claim");

  const staleSpan = { ...fixture.claim.span, assertion: "stale" };
  const stale = {
    ...fixture.claim,
    claim_id: documentationClaimId(fixture.candidate.group_id, staleSpan),
    span: staleSpan,
  };
  expect(
    qualifyDocumentation(inventory({ ...fixture.candidate, claims: [stale] }, [stale])).suppressed[0]?.reason,
  ).toBe("forged documentation candidate");

  for (const claim of [
    { ...fixture.claim, resolved_version: "2.0.0" },
    { ...fixture.claim, retrieval: { outcome: "ok" as const, reason: "changed" } },
  ]) {
    expect(
      qualifyDocumentation(
        inventory(fixture.candidate, [claim], [fixture.evidence], [fixture.assessment], linked),
      ).suppressed[0]?.reason,
    ).toBe("forged documentation candidate");
  }
});

test("keeps identical external spans distinct by initial verifier receipt across input order", async () => {
  const cwd = repo();
  const externalOne = { ...finding("one", "React claim"), verifier_reason: "initial one" };
  const externalTwo = { ...finding("two", "React claim"), verifier_reason: "initial two" };
  const repository = { ...finding("repository", "React claim"), title: "repository sibling" };
  try {
    async function run(contributors: { task_id: string; finding: Finding }[]) {
      const result = await runDocumentationInventory({
        contributors,
        cwd,
        approvedPackages: new Set(["zod"]),
        model: "test",
        runner: replies(async (prompt) => {
          const candidates = [
            ...prompt.matchAll(
              /"candidate_id":"(documentation-\d+)","digest":"[^"]+","task_ids":\["([^"]+)"\]/g,
            ),
          ];
          return runResult(
            JSON.stringify(
              candidates.map((match) => ({
                candidate_id: match[1],
                classification: match[2] === "repository" ? "repository_only" : "external",
                claims:
                  match[2] === "repository"
                    ? []
                    : [
                        {
                          field: "body",
                          start: 0,
                          end: 1,
                          assertion: "R",
                          library: "zod",
                          api: "parse",
                          version: "1.0.0",
                        },
                      ],
              })),
            ),
          );
        }),
        provider: {
          lookup: async ({ claim_id }) => ({
            status: "ok",
            evidence: [{ ...qualified().evidence, evidence_id: claim_id, excerpt: "evidence" }],
            links: [{ claim_id, evidence_id: claim_id }],
            library_id: "library",
            version: "1.0.0",
            omitted: 0,
            unusable: 0,
            requests: { attempted: 1, deduped: 0 },
          }),
        },
      });
      const candidatesById = new Map(
        result.candidates.map((candidate) => {
          if (candidate.kind === "repository_only") return [candidate.candidate_id, candidate] as const;
          const finding = { ...candidate.finding, verifier_reason: `final ${candidate.finding.id}` };
          return [
            candidate.candidate_id,
            {
              ...candidate,
              finding,
              occurrences: candidate.occurrences.map((occurrence) => ({
                ...occurrence,
                canonical_finding: finding,
              })),
              receipt_digest: documentationReceiptDigest(finding),
            },
          ] as const;
        }),
      );
      const assessments = result.claims.map((claim) => ({
        candidate_id: claim.candidate_id,
        digest: candidatesById.get(claim.candidate_id)?.receipt_digest ?? "",
        claim_id: claim.claim_id,
        disposition: "affirmative" as const,
        evidence_id: claim.claim_id,
        excerpt: "evidence",
      }));
      return {
        claims: result.claims,
        candidates: [...candidatesById.values()],
        qualification: qualifyDocumentation({
          ...result,
          candidates: [...candidatesById.values()],
          assessments,
        }),
      };
    }

    const forward = await run([
      contributor("one", externalOne),
      contributor("two", externalTwo),
      contributor("repository", repository),
    ]);
    const reverse = await run([
      contributor("repository", repository),
      contributor("two", externalTwo),
      contributor("one", externalOne),
    ]);
    expect(forward.claims.map((claim) => claim.claim_id)).toEqual(
      reverse.claims.map((claim) => claim.claim_id),
    );
    expect(new Set(forward.claims.map((claim) => claim.claim_id)).size).toBe(2);
    expect(forward.claims.every((claim) => claim.retrieval?.outcome === "ok")).toBeTrue();
    expect(forward.claims.every((claim) => claim.resolved_version === "1.0.0")).toBeTrue();
    expect(forward.qualification.suppressed).toEqual([]);
    expect(forward.qualification.findings.map((finding) => finding.id).sort()).toEqual([
      "one",
      "repository",
      "two",
    ]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
