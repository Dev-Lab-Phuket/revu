import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseLearningProposal } from "../../../src/cli/learning-proposal.ts";
import { missDigest, parseMissProposal, serializeMissRecord, serializeMissReservation } from "../../../src/cli/missed-finding.ts";
import { canonicalJson } from "../../../src/stages/decision-state.ts";

const base = {
  version: 1, status: "proposed", repo: "/fixture/work", repoKey: "owner/repo",
  runId: "saved-run", reason: "Existing guard", evidence: "src/a.ts:2\nFixture evidence",
};
const location = { file: "src/a.ts", line: 2, end_line: 3 };
const candidate = { scope: "file", pattern: location.file, statement: "Respect the existing guard 🔒" };
const learning = {
  ...base, findingId: "saved-finding", finding: { title: "Guard", verdict: "real", confidence: 1e-7 },
  fingerprint: "a".repeat(40), expectedRevision: 3, candidate: { kind: "preference", ...candidate },
};
const miss = {
  ...base, type: "missed-finding", run: { mode: "branch", pr: null, head_sha: "a".repeat(40), status: "completed" },
  external: { source: "human", ref: "fixture-1", title: "Guard" }, location,
  snapshot: { blob_oid: "b".repeat(40), excerpt: "line 2\nline 3" },
  operator_hypothesis: "reviewer", distinct_from: [{ id: "saved-finding", fingerprint: null, emitted: location, posted: null }],
  diagnosis: {
    indicator: "no-recorded-candidate", in_recorded_scope: "yes", cost_complete: true,
    matching_task_failures: null, timed_out: 0, capped: 0, skipped: 0, retained_candidates: 0,
    output_mentions_path: false, limitations: "Synthetic saved evidence",
  },
  candidate: { kind: "rule", ...candidate },
} as const;
const parsedLearning = parseLearningProposal({
  ...learning,
  digest: createHash("sha256").update("revu-local-learning-v1\0").update(canonicalJson(learning)).digest("hex"),
  reason: " Existing guard ",
});
const parsedMiss = parseMissProposal({ ...miss, digest: missDigest(miss as Parameters<typeof missDigest>[0]) });
const date = "2000-01-01T00:00:00.000Z";
const output = { learning: parsedLearning, miss: parsedMiss,
  record: serializeMissRecord(parsedMiss, "L-0123", date), reservation: serializeMissReservation(parsedMiss, date) };
await writeFile(new URL("proposal-vectors.json", import.meta.url), `${JSON.stringify(output, null, 2)}\n`);
