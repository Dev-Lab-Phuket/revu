import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { PredictionSnapshot } from "../src/bench/index.ts";
import { StateDb } from "../src/state/db.ts";

const digest = "a".repeat(64);
const sha = "b".repeat(40);
const repo = "owner/repo";
const fp = "c".repeat(40);
type Raw = { db: Database };
// biome-ignore format: compact matrix fixture.
const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
// biome-ignore format: compact matrix fixture.
const raw = (db: StateDb) => (db as unknown as Raw).db;
// biome-ignore format: compact matrix fixture.
const decision = (db: StateDb, input: Partial<Parameters<StateDb["insertDecision"]>[0]> = {}) => db.insertDecision({ repo, question: "gate", subject_key: "src/a.ts", state_digest: digest, state_json: "{}", model: "m", mode: "shadow", created_at: at(1), ...input });
// biome-ignore format: compact matrix fixture.
const snapshot = (run_id: string, golden_bytes: string | null): PredictionSnapshot => ({ version: 1, run_id, repo, pr: 1, head_sha: sha, tree_sha: sha, base_sha: sha, target_base_sha: sha, mode: "pr", scope: "full", captured_at: at(1), complete: true, completeness_reasons: [], predictions: [], golden_bytes, golden_digest: golden_bytes ? createHash("sha256").update(golden_bytes).digest("hex") : null });
// biome-ignore format: compact matrix fixture.
const golden = (file: string, verdict = "real") => JSON.stringify({ version: 1, repo, pr: 1, head_sha: sha, base_sha: sha, captured_at: at(1), complete: true, entries: [{ thread_id: "t", comment_id: null, file, line: 1, side: "RIGHT", original_line: null, original_commit: null, source: null, fingerprint: null, title: "t", body: "b", source_kind: "human", resolved: false, outdated: false, minimized: false, verdict }] });
// biome-ignore format: compact matrix fixture.
const start = (db: StateDb, id: string, mode: "pr" | "branch" = "pr", pr: number | null = 1) => db.startRun({ id, repo, mode, ...(pr === null ? {} : { pr }) });
// biome-ignore format: compact matrix fixture.
const finding = (db: StateDb, outcome: "accepted" | "fixed" | "rejected", input: { fingerprint?: string; repo?: string; pr?: number; at?: string; action?: string | null; thread?: string | null } = {}) => raw(db).run("INSERT INTO findings(fingerprint, repo, pr, file, line, severity, thread_id, outcome, outcome_at, outcome_action_id, outcome_revision) VALUES (?, ?, ?, 'src/a.ts', 1, 'high', ?, ?, ?, ?, 1)", [input.fingerprint ?? fp, input.repo ?? repo, input.pr ?? 1, input.thread ?? null, outcome, input.at ?? at(2), input.action ?? null]);
// biome-ignore format: compact matrix fixture.
// biome-ignore lint/style/useTemplate: compact fixture request id.
const action = (db: StateDb, id: string, run: string, outcome: "accepted" | "fixed" | "rejected", fingerprint = fp, phase = "committed", pr = 1) => raw(db).run("INSERT INTO tui_actions(id, request_id, session_id, repo, pr, fingerprint, run_id, finding_id, author, outcome, phase, expected_revision, applied_revision, before_json, request_json, created_at, updated_at) VALUES (?, ?, 's', ?, ?, ?, ?, 'f', 'a', ?, ?, 0, 1, '{}', '{}', ?, ?)", [id, "r-" + id, repo, pr, fingerprint, run, outcome, phase, at(2), at(2)]);
// biome-ignore format: compact matrix fixture.
async function withDb(run: (db: StateDb) => void): Promise<void> { const db = await StateDb.open(":memory:"); try { raw(db).run("INSERT INTO prs(repo, number, updated_at) VALUES (?, 1, ?), (?, 0, ?)", [repo, at(1), repo, at(1)]); run(db); } finally { db.close(); } }

// biome-ignore format: focused resolver matrix.
test("golden gate requires same run and exact file, then outranks human and teacher", async () => withDb((db) => {
  start(db, "golden-run"); db.putBenchmarkSnapshot(snapshot("golden-run", golden("src/a.ts")));
  const goldenId = decision(db, { run_id: "golden-run" }); db.labelDecision({ id: goldenId, label: "skip", label_source: "teacher" });
  finding(db, "rejected", { action: "golden-action" }); action(db, "golden-action", "golden-run", "rejected");
  start(db, "wrong-run"); db.putBenchmarkSnapshot(snapshot("wrong-run", golden("src/other.ts")));
  const wrongFile = decision(db, { run_id: "wrong-run", state_digest: "d".repeat(64) });
  const malformed = decision(db, { run_id: "wrong-run", subject_key: "src/b.ts", state_digest: "e".repeat(64) }); raw(db).run("UPDATE benchmark_snapshots SET payload_json = '{' WHERE run_id = 'wrong-run'");
  expect(db.listResolvedDecisionExport()).toEqual([expect.objectContaining({ id: goldenId, label: "full", label_source: "golden" })]);
}));

// biome-ignore format: focused resolver matrix.
test("resolver keeps human over newer teacher, newest same-tier, and excludes used or decision labels", async () => withDb((db) => {
  const older = decision(db, { state_digest: "1".repeat(64), created_at: at(1) }); const newer = decision(db, { subject_key: "src/teacher.ts", state_digest: "1".repeat(64), created_at: at(2) });
  start(db, "human-run"); const human = decision(db, { run_id: "human-run", state_digest: "1".repeat(64), created_at: at(1) }); finding(db, "accepted", { action: "human-action" }); action(db, "human-action", "human-run", "accepted");
  const used = decision(db, { state_digest: "2".repeat(64) }); const ignored = decision(db, { state_digest: "3".repeat(64) });
  db.labelDecision({ id: older, label: "light", label_source: "teacher" }); db.labelDecision({ id: newer, label: "skip", label_source: "teacher" }); db.labelDecision({ id: used, label: "full", label_source: "teacher" }); db.markDecisionUsed(used); db.labelDecision({ id: ignored, label: "full", label_source: "decision" });
  expect(db.listResolvedDecisionExport().map(({ id, label, label_source }) => ({ id, label, label_source }))).toEqual([{ id: human, label: "full", label_source: "human" }, { id: newer, label: "skip", label_source: "teacher" }]);
}));

// biome-ignore format: focused resolver matrix.
test("gate labels require current committed TUI projection and exact decision repo", async () => withDb((db) => {
  start(db, "tui-run"); const current = decision(db, { run_id: "tui-run", state_digest: "4".repeat(64) }); finding(db, "accepted", { action: "current" }); action(db, "current", "tui-run", "accepted"); raw(db).run("UPDATE findings SET outcome = ?", ["fixed"]); raw(db).run("UPDATE tui_actions SET outcome = ? WHERE id = ?", ["fixed", "current"]); const fixed = decision(db, { run_id: "tui-run", state_digest: "7".repeat(64) }); expect(db.listResolvedDecisionExport()).toEqual(expect.arrayContaining([expect.objectContaining({ id: fixed, label: "full", label_source: "human" })])); raw(db).run("UPDATE findings SET outcome = ?", ["accepted"]); raw(db).run("UPDATE tui_actions SET outcome = ? WHERE id = ?", ["accepted", "current"]);
  const staleFp = "d".repeat(40); const stale = decision(db, { run_id: "tui-run", subject_key: "src/stale.ts", state_digest: "5".repeat(64) }); finding(db, "accepted", { fingerprint: staleFp, action: "stale" }); action(db, "stale", "tui-run", "accepted", staleFp, "prepared");
  const wrongRepo = decision(db, { run_id: "tui-run", repo: "other/repo", state_digest: "6".repeat(64) });
  expect(db.listResolvedDecisionExport()).toEqual(expect.arrayContaining([expect.objectContaining({ id: current, label: "full", label_source: "human" })])); expect(db.listResolvedDecisionExport().some(({ id }) => id === stale || id === wrongRepo)).toBe(false);
}));

// biome-ignore format: run-ownership resolver matrix.
test("gate labels require a committed action from the decision run for PR and local findings", async () => withDb((db) => {
  for (const [number, mode] of [[1, "pr"], [0, "branch"]] as const) {
    const decisionRun = `decision-${number}`; const otherRun = `other-${number}`; const runPr = number === 0 ? null : number; start(db, decisionRun, mode, runPr); start(db, otherRun, mode, runPr);
    const unmatched = decision(db, { run_id: decisionRun, state_digest: `${number}`.repeat(64) }); finding(db, "accepted", { action: `other-action-${number}`, pr: number }); action(db, `other-action-${number}`, otherRun, "accepted", fp, "committed", number);
    expect(db.listResolvedDecisionExport().some(({ id }) => id === unmatched)).toBe(false);
    const matchingFp = `${number}`.repeat(40); finding(db, "accepted", { fingerprint: matchingFp, action: `matching-action-${number}`, pr: number }); action(db, `matching-action-${number}`, decisionRun, "accepted", matchingFp, "committed", number);
    expect(db.listResolvedDecisionExport()).toEqual(expect.arrayContaining([expect.objectContaining({ id: unmatched, label: "full", label_source: "human" })]));
  }
}));

// biome-ignore format: focused resolver matrix.
// biome-ignore format: production post and reply provenance matrix.
test("reply resolves a null-run decision from a posted null thread but rejects a mismatched stored thread", async () => withDb((db) => {
  start(db, "reply-run");
  db.recordSuccessfulPost({ repo, pr: 1, head_sha: sha, summary_comment_id: "summary", run_id: "reply-run", findings: [{ finding: { id: fp, fingerprint: fp, source: "correctness", kind: "bug", severity: "high", file: "src/a.ts", line: 1, title: "finding", body: "body", confidence: 1, verdict: "real" }, comment_id: "comment" }] });
  raw(db).run("UPDATE findings SET outcome = 'accepted', outcome_at = ?, outcome_action_id = 'reply-action', outcome_revision = 1 WHERE repo = ? AND pr = 1 AND fingerprint = ?", [at(2), repo, fp]); action(db, "reply-action", "reply-run", "accepted");
  const accepted = decision(db, { run_id: null, question: "reply", subject_key: `${repo}#1#thread#${fp}`, state_digest: "7".repeat(64) });
  const wrongFp = "d".repeat(40); finding(db, "accepted", { action: "stored-action", fingerprint: wrongFp, thread: "stored" }); action(db, "stored-action", "reply-run", "accepted", wrongFp);
  const wrongThread = decision(db, { run_id: null, question: "reply", subject_key: `${repo}#1#other#${wrongFp}`, state_digest: "8".repeat(64) });
  const llm = decision(db, { question: "reply", subject_key: `${repo}#1#no-human#${"e".repeat(40)}`, state_digest: "9".repeat(64) }); db.labelDecision({ id: llm, label: "accepted", label_source: "llm" });
  const rows = db.listResolvedDecisionExport();
  expect(rows).toEqual(expect.arrayContaining([expect.objectContaining({ id: accepted, label: "accepted", label_source: "human" }), expect.objectContaining({ id: llm, label: "accepted", label_source: "teacher" })]));
  expect(rows.some(({ id }) => id === wrongThread)).toBe(false);
}));

// biome-ignore format: weak outcomes must not refresh terminal decision provenance.
test("weak outcome does not become a later human decision label", async () => withDb((db) => {
  start(db, "feedback-run");
  finding(db, "accepted", { at: at(1) });
  db.updateFindingOutcome({ repo, pr: 1, fingerprint: fp, outcome: "accepted", outcome_source: "reply_explicit", outcome_at: at(1) });
  const later = decision(db, { run_id: "feedback-run", created_at: at(2), state_digest: "f".repeat(64) });
  db.updateFindingOutcome({ repo, pr: 1, fingerprint: fp, outcome: "question", outcome_source: "reply_llm", outcome_at: at(3) });
  expect(db.listResolvedDecisionExport().some(({ id }) => id === later)).toBe(false);
}));

// biome-ignore format: production machine labels and gate outcome matrix.
test("exports production machine sources and keeps gate full after a later rejection", async () => withDb((db) => {
  const model = decision(db, { state_digest: "a".repeat(64) }); const memo = decision(db, { state_digest: "b".repeat(64), subject_key: "src/memo.ts" });
  const sample = decision(db, { question: "second_sample", subject_key: "chunk", state_digest: "c".repeat(64) }); const verify = decision(db, { question: "verify_prefilter", subject_key: fp, state_digest: "d".repeat(64) });
  db.labelDecision({ id: model, label: "light", label_source: "model" }); db.labelDecision({ id: memo, label: "skip", label_source: "memo" }); db.labelDecision({ id: sample, label: "true", label_source: "verified_samples" }); db.labelDecision({ id: verify, label: "real", label_source: "verifier" });
  start(db, "gate-run"); finding(db, "accepted", { action: "accepted-action", fingerprint: fp }); action(db, "accepted-action", "gate-run", "accepted"); const rejectedFp = "e".repeat(40); finding(db, "rejected", { action: "rejected-action", fingerprint: rejectedFp, at: at(3) }); action(db, "rejected-action", "gate-run", "rejected", rejectedFp);
  const gate = decision(db, { run_id: "gate-run", state_digest: "f".repeat(64) }); db.labelDecision({ id: gate, label: "skip", label_source: "teacher" });
  expect(db.listResolvedDecisionExport()).toEqual(expect.arrayContaining([expect.objectContaining({ id: model, label_source: "teacher" }), expect.objectContaining({ id: memo, label_source: "teacher" }), expect.objectContaining({ id: sample, label_source: "teacher" }), expect.objectContaining({ id: verify, label_source: "teacher" }), expect.objectContaining({ id: gate, label: "full", label_source: "human" })]));
}));
