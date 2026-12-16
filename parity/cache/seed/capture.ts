import { Database } from "bun:sqlite";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  anchorFinding,
  type CachedGroupV2,
  chunkCacheKey,
  chunkCacheKeyComponents,
  hunkContentHash,
  rebaseCachedGroup,
  validateCachedGroupCorrespondence,
} from "../../../src/input/chunk-cache.ts";
import type { ReviewChunk } from "../../../src/input/chunk.ts";
import {
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../../../src/stages/documentation.ts";
import { CHUNK_CACHE_TTL_MS, StateDb } from "../../../src/state/db.ts";
import type { Finding } from "../../../src/types.ts";

const output = import.meta.dir;
const root = await mkdtemp(join(tmpdir(), "revu-cache-seed-"));
try {
  const hunk = (start: number) => ({
    file: "src/a.ts", text: `@@ -1,2 +${start},2 @@ context\n line\n+added`,
    new_start: start, new_lines: 2, added_lines: [start + 1],
  });
  const chunk = (start: number): ReviewChunk => ({
    repo: "owner/repo", cwd: "/offline-fixture", mode: "staged", base_sha: "base", head_sha: "head",
    changed_files: ["src/a.ts"], hunks: [hunk(start)],
    chunk: { id: "chunk-1", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
  });
  const keyInput = {
    repo: "owner/repo", profile: "deep", reviewer: "correctness", model: "openai/gpt", sample_count: 1,
    rules_hash: "rules", learnings_hash: "learnings", agents_hash: "agents", policy_hash: "policy",
    task_kind: "ordinary" as const, chunk_semantic_id: "ordinary:src/a.ts",
    representation_policy: "ordinary-representation-v1", task_ids: ["a".repeat(64)], hunks: [hunk(10)],
  };
  const finding: Finding = {
    id: "raw-finding", line: 11, file: "src/a.ts", source: "correctness", kind: "bug", severity: "high",
    title: "Fixture finding", body: "Fixture evidence", confidence: 1, verdict: "real", verifier_reason: "confirmed",
  };
  const { id, line: _line, ...stored } = finding;
  const anchor = anchorFinding(finding, chunk(10));
  if (!anchor) throw new Error("reference did not anchor the fixture finding");
  const policy = documentationPolicyDigest();
  const canonical = { ...finding, id: "canonical-finding" };
  const group: CachedGroupV2 = {
    version: 2, sample_count: 1,
    candidates: [{
      canonical_finding_id: canonical.id, finding: stored, anchor, samples: [0], retained: true,
      disposition: { source: "runner", verdict: "real", reason: "confirmed" }, contributors: [id],
    }],
    documentation: {
      policy_digest: policy, inventory_prompt_digest: policy, task_ids: keyInput.task_ids, zero_candidates: false,
      candidates: [{
        candidate_id: "documentation-fixture", group_id: inventoryGroupId(canonical),
        digest: documentationCandidateDigest(canonical), receipt_digest: documentationReceiptDigest(canonical),
        canonical_finding_id: canonical.id, kind: "repository_only", complete: true,
        occurrences: [{ task_id: keyInput.task_ids[0]!, raw_id: id, finding, canonical_finding_id: canonical.id, canonical_finding: canonical }],
      }],
    },
  };
  const chunk_key = chunkCacheKey(keyInput);
  const created_at = "2026-01-01T00:00:00.000Z";
  const now_ms = Date.parse(created_at);
  const key_components = chunkCacheKeyComponents(keyInput, { prompt: "fixture" });
  const file = join(root, "cache.db");
  const state = await StateDb.open(file);
  const cases = { valid: chunk_key, stale: "b".repeat(64), unverified: "c".repeat(64), malformed: "d".repeat(64) };
  try {
    const row = {
      repo: keyInput.repo, run_id: "ts-cache-fixture", group, key_components, created_at,
      usage: { input: 12, cache_read: 3, cache_write: 2, output: 8, reasoning: 4, turns: 1 },
    };
    for (const [name, key] of Object.entries(cases)) {
      state.putVerifiedChunkResult({
        ...row, chunk_key: key,
        created_at: name === "stale" ? new Date(now_ms - CHUNK_CACHE_TTL_MS - 1).toISOString() : created_at,
      });
    }
  } finally {
    state.close();
  }
  const raw = new Database(file);
  try {
    raw.run("UPDATE chunk_results SET verified = 0 WHERE chunk_key = ?", [cases.unverified]);
    raw.run("UPDATE chunk_results SET findings_json = '{}' WHERE chunk_key = ?", [cases.malformed]);
    raw.exec("PRAGMA journal_mode = DELETE");
  } finally {
    raw.close();
  }
  const reader = await StateDb.openReadOnly(file);
  try {
    const hit = reader.getChunkResult(keyInput.repo, chunk_key, now_ms);
    if (!hit || hit.group.version !== 2 || !validateCachedGroupCorrespondence(hit.group, keyInput.task_ids)) {
      throw new Error("reference did not read a corresponding fixture row");
    }
    const rebased = rebaseCachedGroup(hit.group, chunk(20));
    if (rebased?.candidates[0]?.finding.line !== 21) throw new Error("reference did not rebase the fixture");
    for (const key of [cases.stale, cases.unverified, cases.malformed]) {
      if (reader.getChunkResult(keyInput.repo, key, now_ms)) throw new Error(`unexpected hit: ${key}`);
    }
    await writeFile(join(output, "cache.json"), `${JSON.stringify({
      key_input: keyInput, cases, created_at, now_ms, hit, key_components, chunk: chunk(10), moved_chunk: chunk(20),
      hunk_hash: hunkContentHash(hunk(10).file, hunk(10)), rebased_line: rebased.candidates[0].finding.line,
    }, null, 2)}\n`);
  } finally {
    reader.close();
  }
  await copyFile(file, join(output, "cache.db"));
} finally {
  await rm(root, { recursive: true, force: true });
}
