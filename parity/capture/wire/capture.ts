import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createDebugArtifactSink } from "../../../src/output/debug-artifacts.ts";
import { documentationOutput, validateDocumentationOutput } from "../../../src/output/documentation.ts";
import { buildGithubReviewPlan } from "../../../src/output/github.ts";
import {
  JsonEventSink,
  outputEventSize,
  serializeFinalJson,
  toOutputStats,
} from "../../../src/output/protocol.ts";
import { questionText } from "../../../src/output/question.ts";
import { writeMarkdownReport } from "../../../src/output/report.ts";
import { renderReviewBody } from "../../../src/output/review-body.ts";
import { validateSuggestion } from "../../../src/output/suggestion.ts";
import {
  billingMoney,
  renderPrSummary,
  replaceStaticChecksSection,
  replaceStaticSection,
} from "../../../src/output/summary.ts";
import { decideApproval } from "../../../src/stages/approval.ts";
import {
  documentationCandidateDigest,
  documentationClaimId,
  documentationReceiptDigest,
} from "../../../src/stages/documentation.ts";
import type { Finding, ReviewInput } from "../../../src/types.ts";
import { truncateGithubCommentBody } from "../../../src/vcs/provider.ts";

const destination = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("../../../crates/revu/tests/fixtures/wire/", import.meta.url));
const tmp = await mkdtemp(join(await realpath(tmpdir()), "revu-wire-"));
const ts = "2025-02-03T04:05:06.789Z";
const runId = "wire-run-01";
const repo = "fixture/cafe";
const base = "a".repeat(40);
const head = "b".repeat(40);
const finding = {
  id: "finding-1",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/café-🦊.ts",
  line: 2,
  title: "Café 🦊 <check>",
  body: "Replace 🦊 with a guarded check. @example `code`",
  confidence: 0.875,
  verdict: "real",
  verifier_reason: "Vérifié 🦊",
  fingerprint: "c".repeat(40),
} satisfies Finding & { fingerprint: string };
const { fingerprint: _fingerprint, ...wireFinding } = finding;
const plan = {
  chunks: 1,
  reviewers: ["correctness" as const],
  samples: { correctness: 1, guidelines: 0, security: 0 },
  review_runs: 1,
};
const profile = { name: "standard" as const, reason: "Café 🦊" };
const stats = toOutputStats({ findings_n: 1, chunks_reused: 0, cost_usd: 2.675, cost_complete: false });
const write = (name: string, data: string) => writeFile(join(destination, name), data);
const json = (name: string, data: unknown) => write(name, JSON.stringify(data));

try {
  for (const group of ["protocol", "comments", "diagnostics"]) {
    await mkdir(join(destination, group), { recursive: true });
  }

  const final = {
    run: { id: runId, mode: "changes" as const, repo, base_sha: base, head_sha: head },
    profile,
    plan,
    findings: [wireFinding],
    skipped: { guidelines: 0 },
    stats,
    exit_code: 1,
    reviewed_files: 1,
    nothing_reviewed: false,
    status: "partial" as const,
  };
  const streamed: string[] = [];
  const replay: { sequence: number; event: unknown }[] = [];
  const sink = new JsonEventSink({ runId, now: () => ts, write: (line) => streamed.push(line) });
  sink.emit({
    type: "run.started",
    mode: "changes",
    repo,
    profile: profile.name,
    reason: profile.reason,
    plan,
  });
  sink.setPersistence((event) => replay.push({ sequence: replay.length + 1, event }));
  sink.emit({ type: "stage.started", stage: "review" });
  // JS serializes integer-like keys numerically, then ordinary keys in insertion order.
  sink.emit({ type: "stage.completed", stage: "review", counts: { z: 1, "10": 2, "2": 3, a: 4 } });
  sink.emit({ type: "run.completed", stats, exit_code: 1, reviewed_files: 1, status: "partial" });
  await write("protocol/final.json", serializeFinalJson(final));
  await write("protocol/events.ndjson", `${streamed.join("\n")}\n`);
  await json("protocol/replay.json", replay);
  const sample = "é🦊x";
  const event = { type: "run.skipped" as const, reason: sample, ts, run_id: runId };
  await json("protocol/lengths.json", {
    event,
    code_units: sample.length,
    code_points: [...sample].length,
    utf8_bytes: Buffer.byteLength(sample),
    event_bytes: outputEventSize(event),
  });

  const approval = decideApproval({ mode: "shadow", status: "completed", findings: [finding] });
  const nitpick = { ...finding, id: "nit-1", severity: "low" as const, title: "Nit | <tag> @someone" };
  const walkthrough = ["z.ts", "ä.ts", "A.ts", "a.ts"].map((path) => ({
    path,
    change: "edit",
    reason: "Café",
  }));
  const usage = { input: 2, cache_read: 1, cache_write: 0, output: 1, reasoning: 0, turns: 1 };
  const reportProfile = {
    profile: {
      ...profile,
      source: "cli" as const,
      reviewers: plan.reviewers,
      samples: plan.samples,
      chunk_max_files: 1,
      chunk_max_lines: 10,
      max_tool_reads: 0,
      verifier_effort: "low" as const,
      correctness_model: "correctness" as const,
      verify: true,
      max_parallel: 1,
    },
    stageUsage: [{ name: "verify", model: "known", usage, attempts: 1 }],
    prices: { known: { input: 1, output: 1 } },
    prefixCacheHits: 1,
    prefixCacheMeasured: 3,
  };
  const OriginalDate = Date;
  let report: Awaited<ReturnType<typeof writeMarkdownReport>>;
  try {
    // Only the reference report writer reads the wall clock; isolate the override to this process and call.
    globalThis.Date = class extends OriginalDate {
      constructor() {
        super(ts);
      }
      static now() {
        return OriginalDate.parse(ts);
      }
    } as DateConstructor;
    const input: ReviewInput = {
      repo,
      cwd: tmp,
      mode: "branch",
      base_sha: base,
      head_sha: head,
      hunks: [],
      changed_files: [finding.file],
    };
    report = await writeMarkdownReport(
      tmp,
      input,
      [finding, nitpick],
      undefined,
      undefined,
      [nitpick],
      reportProfile,
      undefined,
      undefined,
      undefined,
      walkthrough,
      approval,
    );
  } finally {
    globalThis.Date = OriginalDate;
  }
  await copyFile(report.path, join(destination, "comments", basename(report.path)));
  await copyFile(join(tmp, ".revu", ".gitignore"), join(destination, "comments/report-ignore.txt"));
  await write(
    "comments/summary.md",
    renderPrSummary({
      findings: [finding, nitpick],
      inline: [finding],
      nitpicks: [nitpick],
      walkthrough,
      approval,
    }),
  );
  const staticTable = (title: string) =>
    "<!-- revu:summary -->\n\nExisting\n\n" +
    `### ${title}\n\n| Tool | Status | Findings | Detail |\n| --- | --- | ---: | --- |\n` +
    "| Z | pending | 0 | wait |\n| Keep | ok | 8 | untouched |\n\nFooter\n";
  await write(
    "comments/static-tools-refresh.md",
    replaceStaticSection(staticTable("Static tools"), [
      { tool: "Z", status: "ok", detail: "a|b", findings: [{ ...finding, source: "static" }, finding] },
      { tool: "a", status: "failed", findings: [] },
    ]),
  );
  await write(
    "comments/static-checks-refresh.md",
    replaceStaticChecksSection(staticTable("Static checks"), [
      { tool: "Z", status: "ok", detail: "a|b", findings_n: 1 },
      { tool: "a", status: "failed", findings_n: 0 },
    ]),
  );
  const source = "// fixture\nconst café = check();\n";
  const patchFinding = {
    ...finding,
    suggestion_base: "const café = check();",
    suggestion: "const café = safeCheck();",
  };
  const suggestion = validateSuggestion({
    finding: patchFinding,
    source,
    headSha: head,
    fullHunks: [{ start: 2, end: 2 }],
    addedLines: new Set([2]),
  });
  if (!suggestion.ok) throw new Error(`fixture suggestion rejected: ${suggestion.reason}`);
  const review = buildGithubReviewPlan({
    findings: [patchFinding],
    inline: [patchFinding],
    overflow: [],
    suggestions: new Map([[patchFinding.fingerprint, suggestion.value]]),
  });
  await json("comments/suggestion-input.json", { finding: patchFinding, source, head });
  await json("comments/inline.json", review.comments);
  await write(
    "comments/review-body.md",
    renderReviewBody({
      ref: { repo, number: 7 },
      commitId: head,
      comments: review.comments,
      findings: [finding],
    }),
  );
  const long = `${"🦊".repeat(15_000)}é`;
  const truncated = truncateGithubCommentBody(long, "…");
  await json("comments/lengths.json", {
    question: questionText("é🦊x <&@>", 2),
    comment_bytes: Buffer.byteLength(truncated),
    comment_code_units: truncated.length,
    comment_code_points: [...truncated].length,
    comment_tail: [...truncated].slice(-2).join(""),
  });

  const prompt = "Café 🦊\nAuthorization: Bearer fixture-value\n";
  const debug = createDebugArtifactSink({ statePath: join(tmp, "state", "state.db"), runId });
  debug.capture({ task_id: "review:wire", attempt: 1, prompt });
  const debugFiles = (await readdir(debug.path)).sort();
  if (debugFiles.length !== 2) throw new Error("expected a prompt and a manifest");
  for (const file of debugFiles)
    await copyFile(join(debug.path, file), join(destination, "diagnostics", file));
  const digest = documentationCandidateDigest(finding);
  const receiptDigest = documentationReceiptDigest(finding);
  if (!receiptDigest) throw new Error("missing fixture receipt digest");
  const span = {
    field: "body" as const,
    start: 8,
    end: 10,
    assertion: "🦊",
    library: "fixture",
    api: "check",
    version: "1.0.0",
  };
  const claim = {
    claim_id: documentationClaimId("cafe", span),
    candidate_id: "candidate-1",
    assertion: span.assertion,
    span,
    package: undefined,
  };
  const evidence = {
    evidence_id: "evidence-1",
    source_id: "fixture-source",
    library_id: "fixture",
    version: "1.0.0",
    excerpt: "Café 🦊",
    content_sha256: "d".repeat(64),
    retrieved_at: ts,
  };
  const link = { claim_id: claim.claim_id, evidence_id: evidence.evidence_id };
  const links = [link];
  const assessments = [
    {
      ...link,
      candidate_id: claim.candidate_id,
      digest: receiptDigest,
      disposition: "affirmative" as const,
      excerpt: evidence.excerpt,
    },
  ];
  const sidecar = {
    candidate_id: claim.candidate_id,
    digest,
    receipt_digest: receiptDigest,
    claims: [claim],
    occurrences: [
      {
        task_id: "task",
        raw_id: finding.id,
        canonical_finding_id: finding.id,
        finding,
        canonical_finding: finding,
      },
    ],
    assessments,
    links,
    evidence: [evidence],
  };
  const output = documentationOutput({
    enabled: true,
    findings: [finding],
    inventory: {
      candidates: [
        {
          ...sidecar,
          group_id: "cafe",
          canonical_finding_id: finding.id,
          finding,
          task_ids: ["task"],
          kind: "external",
          complete: true,
        },
      ],
      claims: [claim],
      evidence: [evidence],
      links,
      assessments,
      conflicting_evidence_ids: [],
      usage: { input: 0, cache_read: 0, cache_write: 0, output: 0, reasoning: 0, turns: 0 },
      tokens_est: 0,
      usageComplete: true,
      task_counts: { planned: 1, completed: 1, successful: 1, failed: 0 },
      http: { attempted: 1, deduped: 0, failures: 0, omitted: 0, unusable: 0 },
      complete: true,
      suppression_reasons: [],
    },
    qualification: { findings: [finding], sidecars: [sidecar], suppressed: [] },
  });
  validateDocumentationOutput(output);
  if (output.citations[0]?.receipt_digest !== receiptDigest) throw new Error("missing projected receipt");
  await json("diagnostics/receipt.json", { finding: wireFinding, span, output });
  await json(
    "diagnostics/money.json",
    [0.005, 1.005, 1.125, 2.675].map((amount) => ({
      amount,
      complete: billingMoney(amount, true, undefined),
      partial: billingMoney(amount, false, undefined),
    })),
  );
  const manifestName = debugFiles.find((file) => file.endsWith(".json"));
  if (!manifestName) throw new Error("missing diagnostic manifest");
  const manifest = JSON.parse(await readFile(join(debug.path, manifestName), "utf8"));
  if (!manifest.redacted || manifest.exact) throw new Error("expected the fixture prompt to be redacted");
} finally {
  await rm(tmp, { recursive: true, force: true });
}
