// Run from the workspace root: bun parity/state/verify/capture-operations.ts
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { StateDb, findingFingerprint } from "../../../src/state/db.ts";
import { pruneArtifacts } from "../../../src/state/retention.ts";

const root = await mkdtemp(join(tmpdir(), "revu-state-ops-"));
const path = join(root, "state.db");
const fixtures = new URL("../../../crates/revu-engine/tests/fixtures/state_operations/", import.meta.url);
const capture = (name: string, value: unknown) => writeFile(new URL(name, fixtures), `${JSON.stringify(value, null, 2)}\n`);
try {
  const db = await StateDb.open(path);
  const raw = new Database(path);
  const at = "2026-01-01T00:00:00.000Z";
  const repo = "Owner/Repo";
  const fp = findingFingerprint({ repo, file: "src/main.rs", kind: "bug", rule_id: "rule", lineText: "let sample = true;" });
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const tree = "c".repeat(40);
  const partialHead = "d".repeat(40);
  const blobs = JSON.stringify({ version: 1, blobs: { "src/main.rs": base } });
  const run = (id: string) => raw.query("SELECT * FROM runs WHERE id = ?").get(id);
  const pr = () => {
    const found = db.getPrState(repo, 7);
    if (!found) throw new Error("missing PR");
    const { updated_at: _clock, ...rest } = found;
    return rest;
  };
  const output = () => {
    const persisted = raw.query("SELECT * FROM findings WHERE fingerprint = ?").get(fp) as Record<string, unknown>;
    const { posted_at: _clock, ...finding } = persisted;
    return { pr: pr(), run: run("post"), finding, readback: db.lookupFeedbackState({ repo, pr: 7, fingerprint: fp }), fingerprints: [...db.postedFingerprints(repo, 7)] };
  };
  try {
    db.startRun({ id: "post", repo, pr: 7, mode: "pr", started_at: at, pid: 12, planned: 2, tokens_est: 17 });
    const started = run("post");
    db.updateRunProgress("post", { increment: 1, updated_at: at });
    const progress = run("post");
    db.startRun({ id: "finish", repo, mode: "branch", started_at: at, pid: 13 });
    db.finishRun("finish", { finished_at: at, status: "failed", tokens_est: 34 });
    db.startRun({ id: "abort", repo, mode: "branch", started_at: at, pid: 13 });
    db.abortRun("abort", { finished_at: at });
    db.upsertPrSummary({ repo, number: 7, summary_comment_id: "before" });
    db.markPolled({ repo, number: 7, head_sha: partialHead, nothingReviewed: true });
    const finding = { finding: { fingerprint: fp, file: "./src\\main.rs", line: 5, rule_id: "rule", severity: "high" }, comment_id: "22", thread_id: "thread" } as Parameters<StateDb["recordSuccessfulPost"]>[0]["findings"][number];
    const before = pr();
    const post = { repo, pr: 7, head_sha: head, summary_comment_id: "11", run_id: "post", finished_at: at, summary_markdown: "report", static_pending: true, profile: "deep", completed: 2, successful: 2, findings: [finding], continuity: { base_sha: base, tree_sha: tree, blobs_json: blobs } };
    db.recordSuccessfulPost(post);
    const completed = output();
    db.markPolled({ repo, number: 7, head_sha: partialHead, nothingReviewed: true });
    db.startRun({ id: "partial", repo, pr: 7, mode: "pr", started_at: at });
    db.recordSuccessfulPost({ ...post, run_id: "partial", head_sha: partialHead, profile: "standard", status: "partial", static_pending: false, planned: 0, completed: 0, successful: 0, continuity: undefined, summary_comment_id: "12", findings: [{ ...finding, comment_id: "23", thread_id: undefined }] });
    await capture("transactions.json", { fp, started, progress, finish: run("finish"), abort: run("abort"), before, completed, partial: { ...output(), run: run("partial") } });

    raw.exec(await readFile(new URL("retention-seed.sql", fixtures), "utf8"));
    const now = Date.parse("2026-04-01T00:00:00.000Z");
    const dry = pruneArtifacts(raw, { now, dryRun: true });
    const first = pruneArtifacts(raw, { now, automatic: true });
    const cursors = () => raw.query("SELECT * FROM artifact_scan_cursors ORDER BY name").all();
    const firstCursors = cursors();
    const notDue = pruneArtifacts(raw, { now, automatic: true });
    const second = pruneArtifacts(raw, { now: now + 86_400_000, automatic: true });
    await capture("retention.json", { dry, first, firstCursors, notDue, second, secondCursors: cursors(), remaining: raw.query("SELECT run_id, count(*) AS n FROM reviewer_outputs GROUP BY run_id ORDER BY run_id").all(), cache_remaining: raw.query("SELECT count(*) AS n FROM chunk_results").get() });
  } finally { raw.close(); db.close(); }
} finally { await rm(root, { recursive: true, force: true }); }
