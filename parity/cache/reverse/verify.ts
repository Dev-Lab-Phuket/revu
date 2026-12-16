import { strict as assert } from "node:assert";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareLocalCache } from "../../../src/cli/local-cache.ts";
import { chunkReviewInput } from "../../../src/input/chunk.ts";
import { anchorFinding } from "../../../src/input/chunk-cache.ts";
import type { Runner } from "../../../src/runner/runner.ts";
import {
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../../../src/stages/documentation.ts";
import {
  planReviewTaskRouting,
  runConfiguredReviews,
  type ReviewConfig,
} from "../../../src/stages/review.ts";
import { StateDb } from "../../../src/state/db.ts";
import type { Finding, ReviewInput } from "../../../src/types.ts";

const repo = "owner/repo";
const created_at = "2026-01-01T00:00:00.000Z";
const now = Date.parse(created_at);
const verifierModel = "openai/verifier";
const reviewers: ReviewConfig[] = [
  { source: "correctness", model: "openai/gpt", variant: "low", required: true },
];
const profile = {
  samples: { correctness: 1, guidelines: 1, security: 1 },
  chunk_max_files: 1,
  chunk_max_lines: 100,
  max_tool_reads: 8,
  max_parallel: 1,
  review_tests: "cheap" as const,
};
const signatureFor = async (_model: string, agent: string) => ({
  backend: "direct" as const,
  digest: (agent === "reviewer" ? "1" : "2").repeat(64),
});
const rules = new Map();
const usage = { input: 12, cache_read: 3, cache_write: 2, output: 8, reasoning: 4, turns: 1 };
const inputAt = (start: number): ReviewInput => ({
  repo,
  cwd: "/offline-fixture",
  mode: "staged",
  base_sha: "base",
  head_sha: "head",
  changed_files: ["src/a.ts"],
  hunks: [
    {
      file: "src/a.ts",
      text: `@@ -1,2 +${start},2 @@ context\n line\n+added`,
      new_start: start,
      new_lines: 2,
      added_lines: [start + 1],
    },
  ],
});
const routing = { reviewTests: "cheap" as const, correctnessTestsModel: "openai/gpt" };
async function plan(input: ReviewInput, state: StateDb, fresh: boolean) {
  const chunks = chunkReviewInput(input, rules, { maxFiles: 1, maxDiffLines: 100 });
  const routingPlan = planReviewTaskRouting({ chunks, reviewers, rules, profile, ...routing });
  const cache = await prepareLocalCache({
    input,
    repoKey: repo,
    chunks,
    reviewers,
    rules,
    profile,
    profileName: "deep",
    routingPlan,
    verifierModel,
    state: {
      getChunkResult: (r, k) => state.getChunkResult(r, k, now),
      latestKeyComponentsByBucket: (r) => state.latestKeyComponentsByBucket(r, now),
      putVerifiedChunkResult: (row) => state.putVerifiedChunkResult(row),
    },
    signatureFor,
    fresh,
  });
  assert.equal(cache.active, true, cache.accounting.cache.reason ?? undefined);
  assert.equal(cache.groups.length, 1);
  return { cache, chunks, routingPlan };
}

const [mode, db] = process.argv.slice(2);
assert.ok(
  db && (mode === "capture" || mode === "verify"),
  "usage: bun parity/cache/reverse/verify.ts {capture|verify} DB",
);
const temp = await mkdtemp(join(tmpdir(), "revu-cache-roundtrip-"));
try {
  const file = join(temp, "state.db");
  if (mode === "verify") await copyFile(db, file);
  const state = mode === "verify" ? await StateDb.openReadOnly(file) : await StateDb.open(file);
  try {
    const original = inputAt(10);
    const prepared = await plan(original, state, true);
    const group = prepared.cache.groups[0]!;
    if (mode === "capture") {
      const finding: Finding = {
        id: "fixture-canonical",
        file: "src/a.ts",
        line: 10,
        end_line: 11,
        source: "correctness",
        kind: "bug",
        severity: "high",
        title: "Fixture finding",
        body: "Fixture evidence",
        confidence: 1,
        fingerprint: "f".repeat(40),
        verdict: "real",
        verifier_reason: "confirmed",
      };
      const raw = { ...finding, id: "fixture-raw" };
      const { id, line: _line, end_line: _end, ...stored } = finding;
      const anchor = anchorFinding(finding, group.chunk);
      assert.ok(anchor);
      const policy = documentationPolicyDigest();
      const task = group.tasks[0]!;
      state.putVerifiedChunkResult({
        repo,
        chunk_key: group.key,
        run_id: "ts-production-cache-fixture",
        created_at,
        usage,
        key_components: group.keyComponents,
        group: {
          version: 2,
          sample_count: 1,
          candidates: [
            {
              canonical_finding_id: id,
              finding: stored,
              anchor,
              samples: [0],
              contributors: [raw.id],
              retained: true,
              disposition: { source: "runner", verdict: "real", reason: "confirmed" },
            },
          ],
          documentation: {
            policy_digest: policy,
            inventory_prompt_digest: policy,
            task_ids: [task.task_id],
            zero_candidates: false,
            candidates: [
              {
                candidate_id: "fixture-documentation",
                group_id: inventoryGroupId(raw),
                digest: documentationCandidateDigest(finding),
                receipt_digest: documentationReceiptDigest(finding),
                canonical_finding_id: id,
                complete: true,
                kind: "repository_only",
                occurrences: [
                  {
                    task_id: task.task_id,
                    raw_id: raw.id,
                    finding: raw,
                    canonical_finding_id: id,
                    canonical_finding: finding,
                  },
                ],
              },
            ],
          },
        },
      });
      console.log(
        JSON.stringify(
          { key: group.key, task_id: task.task_id, anchor, components: group.keyComponents },
          null,
          2,
        ),
      );
    } else {
      const input = inputAt(20);
      const { cache, chunks, routingPlan } = await plan(input, state, false);
      const [hit] = cache.hits;
      assert.equal(cache.hits.length, 1, `no Rust hit, expected key ${group.key}`);
      assert.ok(hit);
      assert.equal(hit.row.run_id, "rust-cache-fixture");
      assert.deepEqual(hit.row.usage, usage);
      assert.equal(cache.reusedTasks.length, 1);

      assert.equal(hit.group.candidates.length, 1);
      const [candidate] = hit.group.candidates;
      assert.ok(candidate);
      assert.deepEqual(candidate.anchor, {
        file: "src/a.ts",
        hunk_hash: group.keyComponents.hunk_hashes[0],
        hunk_start: 10,
        line_offset: 0,
        end_line_offset: 1,
      });
      assert.equal(candidate.retained, true);
      assert.equal(candidate.finding.title, "Rust fixture finding");
      assert.deepEqual(
        [candidate.finding.file, candidate.finding.line, candidate.finding.end_line],
        ["src/a.ts", 20, 21],
      );
      assert.deepEqual(candidate.disposition, {
        source: "runner",
        verdict: "real",
        reason: "confirmed offline",
      });

      const documentation = hit.group.documentation;
      assert.equal(documentation.zero_candidates, false);
      const taskIds = cache.reusedTasks.map((task) => task.task_id);
      assert.deepEqual(documentation.task_ids, taskIds);
      assert.equal(documentation.candidates.length, 1);
      const [record] = documentation.candidates;
      assert.ok(record);
      assert.equal(record.kind, "repository_only");
      assert.equal(record.complete, true);
      assert.equal(record.canonical_finding_id, candidate.finding.id);
      assert.equal(record.occurrences.length, 1);
      const [occurrence] = record.occurrences;
      assert.ok(occurrence);
      assert.equal(occurrence.task_id, taskIds[0]);
      assert.deepEqual(candidate.contributors, [occurrence.raw_id]);
      // The canonical finding relocates; its raw provenance stays at the stored range.
      assert.deepEqual([occurrence.finding.line, occurrence.finding.end_line], [10, 11]);
      const ids = new Set(taskIds);
      let dispatched = 0;
      const runner = {
        run: async () => {
          dispatched++;
          throw new Error("unexpected reviewer dispatch");
        },
      } as unknown as Runner;
      await runConfiguredReviews(input, rules, runner, reviewers, undefined, {
        profile,
        routing,
        routingPlan,
        exactChunks: chunks,
        selectTask: (task) => (ids.has(task.task_id) ? "reuse" : "run"),
      });
      assert.equal(dispatched, 0);
      console.log(`TypeScript reused Rust group ${hit.key} without reviewer dispatch`);
    }
  } finally {
    state.close();
  }
  if (mode === "capture") await copyFile(file, db);
} finally {
  await rm(temp, { recursive: true, force: true });
}
