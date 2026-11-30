import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { PredictionSnapshot } from "../src/bench/index.ts";
import type { RecordedRunInput } from "../src/input/chunk.ts";
import {
  CHUNK_CACHE_FORMAT_VERSION,
  type CachedGroup,
  type ChunkCacheKeyInput,
  chunkCacheKey,
  chunkCacheKeyComponents,
  keyComponentsBucket,
} from "../src/input/chunk-cache.ts";
import { JsonEventSink, type OutputEvent } from "../src/output/protocol.ts";
import { DirectRunner } from "../src/runner/direct.ts";
import { loadAgentRegistry } from "../src/runner/registry.ts";
import {
  documentationCandidateDigest,
  documentationPolicyDigest,
  documentationReceiptDigest,
  inventoryGroupId,
} from "../src/stages/documentation.ts";
import {
  CHUNK_CACHE_TTL_MS,
  type PostedFinding,
  StateDb,
  defaultStatePath,
  parseReviewedBlobs,
  serializeReviewedBlobs,
} from "../src/state/db.ts";
import { normalizeToolPolicy } from "../src/tools/policy.ts";
import type { Finding } from "../src/types.ts";
import { withTestLearningLock, withTestLearningStore } from "./helpers/learning-lock.ts";

test("review attempt claims survive reopen and atomically exclude another handle", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-attempt-state-"));
  const path = join(dir, "state.db");
  const a = await StateDb.open(path);
  const b = await StateDb.open(path);
  const input = { repo: "OWNER/name", number: 1, head_sha: "A".repeat(40), exclusive: true };
  try {
    expect(a.claimReviewAttempt(input)).toBe(true);
    expect(b.claimReviewAttempt(input)).toBe(false);
    expect(b.getPrState(input.repo, 1)?.last_reviewed_sha).toBeNull();
    expect(b.claimReviewAttempt({ ...input, exclusive: false })).toBe(true);
    expect(a.claimReviewAttempt({ ...input, head_sha: "b".repeat(40) })).toBe(true);
    b.releaseReviewAttempt(input);
    expect(a.getPrState(input.repo, 1)?.last_attempted_sha).toBe("b".repeat(40));
  } finally {
    a.close();
    b.close();
  }
  const reopened = await StateDb.open(path);
  try {
    expect(reopened.getPrState(input.repo, 1)?.last_attempted_sha).toBe("b".repeat(40));
    reopened.releaseReviewAttempt({ ...input, head_sha: "b".repeat(40) });
    expect(reopened.claimReviewAttempt(input)).toBe(true);
  } finally {
    reopened.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("attempt migration uses only latest PR run and tolerates malformed historical events", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-attempt-migration-"));
  const path = join(dir, "state.db");
  const db = await StateDb.open(path);
  const cases = [
    ["partial", 0, true, true],
    ["failed", 1, true, true],
    ["failed", 0, true, false],
    ["refused", 1, true, false],
    ["completed", 1, true, false],
    ["partial", 0, false, false],
    ["aborted", 1, true, true],
    ["running", 1, true, true],
    ["failed", 0, true, true],
  ] as const;
  db.close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE prs DROP COLUMN last_attempted_sha");
  for (const [index, [status, cost, head, expected]] of cases.entries()) {
    const number = index + 1;
    raw
      .query("INSERT INTO prs(repo, number, updated_at) VALUES (?, ?, ?)")
      .run("owner/name", number, "2026-01-01");
    raw
      .query(
        "INSERT INTO runs(id, repo, pr, mode, started_at, status, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(`run-${number}`, "owner/name", number, "pr", "2026-01-02", status, cost);
    if (number === 9) raw.query("UPDATE runs SET tokens_cache_read = 1 WHERE id = ?").run(`run-${number}`);
    raw
      .query("INSERT INTO run_events(run_id, sequence, event_json) VALUES (?, 1, ?)")
      .run(`run-${number}`, "malformed{");
    raw
      .query("INSERT INTO run_events(run_id, sequence, event_json) VALUES (?, 2, ?)")
      .run(
        `run-${number}`,
        JSON.stringify({ type: "run.started", ...(head ? { head_sha: "A".repeat(40) } : {}) }),
      );
    // Older paid partials must never override a newer nonqualifying run.
    raw
      .query("INSERT INTO runs(id, repo, pr, mode, started_at, status) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`old-${number}`, "owner/name", number, "pr", "2026-01-01", "partial");
    raw
      .query("INSERT INTO run_events(run_id, sequence, event_json) VALUES (?, 1, ?)")
      .run(`old-${number}`, JSON.stringify({ type: "run.started", head_sha: "b".repeat(40) }));
    void expected;
  }
  raw.close();
  for (let pass = 0; pass < 2; pass++) {
    const migrated = await StateDb.open(path);
    try {
      for (const [index, [, , , expected]] of cases.entries()) {
        const row = migrated.getPrState("owner/name", index + 1);
        expect(row?.last_attempted_sha).toBe(expected ? "a".repeat(40) : null);
        expect(row?.last_reviewed_sha).toBeNull();
      }
    } finally {
      migrated.close();
    }
  }
  await rm(dir, { recursive: true, force: true });
});
test("reviewer output migration, redaction, byte cap and run retention", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-output-"));
  const file = join(dir, "state.db");
  let state = await StateDb.open(file);
  try {
    state.startRun({ id: "diagnostic", repo: "owner/repo", mode: "branch" });
    state.putReviewerOutput("diagnostic", "task", {
      text: `Bearer secret-token ${"😀".repeat(20000)}`,
      candidate_count: null,
    });
    const secrets = [
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"b".repeat(22)}_${"c".repeat(59)}`,
      `sk_live_${"d".repeat(24)}`,
      `rk_live_${"e".repeat(24)}`,
    ];
    const inspect = new Database(file);
    try {
      for (const candidate_count of [null, 1]) {
        state.putReviewerOutput("diagnostic", "repair", { text: secrets.join(" "), candidate_count });
        const stored = inspect
          .query("SELECT text, candidate_count FROM reviewer_outputs WHERE task_id = 'repair'")
          .get() as { text: string; candidate_count: number | null };
        expect(stored.candidate_count).toBe(candidate_count);
        expect(stored.text).toBe(secrets.map(() => "[REDACTED]").join(" "));
      }
    } finally {
      inspect.close();
    }
    state.finishRun("diagnostic", {
      instances: [
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 0,
          effective_effort: "high",
          variant_ignored: false,
          variant_downgraded: false,
        },
      ],
    });
    expect(state.getRun("diagnostic")?.instances?.[0]?.effective_effort).toBe("high");
    state.close();
    state = await StateDb.open(file);
    const raw = new Database(file);
    const row = raw.query("SELECT * FROM reviewer_outputs").get() as {
      text: string;
      truncated: number;
      candidate_count: number | null;
    };
    expect(row.text).toContain("[REDACTED]");
    expect(row.text).not.toContain("secret-token");
    expect(Buffer.byteLength(row.text)).toBeLessThanOrEqual(16384);
    expect(row.truncated).toBe(1);
    expect(row.candidate_count).toBeNull();
    raw.exec("PRAGMA foreign_keys = ON");
    raw.run("DELETE FROM runs WHERE id = 'diagnostic'");
    expect(raw.query("SELECT * FROM reviewer_outputs").all()).toEqual([]);
    raw.close();
  } finally {
    state.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const fp1 = "a".repeat(40);
const fp2 = "b".repeat(40);
const fp3 = "c".repeat(40);
const iso = "2026-01-02T03:04:05.000Z";

const posted = (fingerprint: string, id = "c1"): PostedFinding => ({
  finding: {
    id: fingerprint,
    source: "correctness",
    kind: "bug",
    severity: "high",
    file: "src/a.ts",
    line: 1,
    title: "t",
    body: "b",
    confidence: 1,
    verdict: "real",
    fingerprint,
  },
  comment_id: id,
  thread_id: `${id}-t`,
});

function recordedInput(text = ""): RecordedRunInput {
  return {
    version: 1,
    repo: "owner/name",
    chunks: [
      {
        source: {
          mode: "branch",
          base_sha: "a",
          head_sha: "b",
          changed_files: ["src/a.ts"],
          hunks: [{ file: "src/a.ts", text, new_start: 1, new_lines: 1, added_lines: [1] }],
        },
        chunk: { id: "chunk-1", index: 0, total: 1, files: ["src/a.ts"], other_files: [] },
      },
    ],
  };
}

test("default state path honors and restores REVU_STATE_PATH", () => {
  const original = process.env.REVU_STATE_PATH;
  try {
    process.env.REVU_STATE_PATH = "/tmp/revu-state.db";
    expect(defaultStatePath()).toBe("/tmp/revu-state.db");
    process.env.REVU_STATE_PATH = "relative.db";
    expect(defaultStatePath).toThrow("REVU_STATE_PATH must be an absolute file path");
    process.env.REVU_STATE_PATH = "";
    expect(defaultStatePath).toThrow("REVU_STATE_PATH must be an absolute file path");
    Reflect.deleteProperty(process.env, "REVU_STATE_PATH");
    expect(defaultStatePath()).toBe(join(homedir(), ".local", "state", "revu", "state.db"));
  } finally {
    if (original === undefined) Reflect.deleteProperty(process.env, "REVU_STATE_PATH");
    else process.env.REVU_STATE_PATH = original;
  }
  expect(process.env.REVU_STATE_PATH === original).toBe(true);
});

test("reviewed blob envelopes are canonical, bounded, and fail closed", () => {
  const oid = "a".repeat(40);
  const mixedCase = serializeReviewedBlobs({ "ä.ts": oid, "a.ts": oid, "Z.ts": oid });
  expect(mixedCase).toBe(`{"version":1,"blobs":{"Z.ts":"${oid}","a.ts":"${oid}","ä.ts":"${oid}"}}`);
  expect(parseReviewedBlobs(mixedCase)).toEqual({ "Z.ts": oid, "a.ts": oid, "ä.ts": oid });
  const oversizedEntries = Object.fromEntries(
    Array.from({ length: 10_001 }, (_, index) => [`${index}.ts`, oid]),
  );
  const oversizedEntriesJson = JSON.stringify({ version: 1, blobs: oversizedEntries });
  expect(() => serializeReviewedBlobs(oversizedEntries)).toThrow("too many reviewed blobs");
  expect(parseReviewedBlobs(oversizedEntriesJson)).toBeNull();
  const oversizedBytes = { ["x".repeat(2 * 1024 * 1024)]: oid };
  const oversizedBytesJson = JSON.stringify({ version: 1, blobs: oversizedBytes });
  expect(() => serializeReviewedBlobs(oversizedBytes)).toThrow("reviewed blobs too large");
  expect(parseReviewedBlobs(oversizedBytesJson)).toBeNull();
  const canonical = serializeReviewedBlobs({ "z.ts": oid, "a.ts": oid });
  expect(canonical).toBe(`{"version":1,"blobs":{"a.ts":"${oid}","z.ts":"${oid}"}}`);
  expect(parseReviewedBlobs(canonical)).toEqual({ "a.ts": oid, "z.ts": oid });
  expect(parseReviewedBlobs(`{"version":1,"blobs":{"z.ts":"${oid}","a.ts":"${oid}"}}`)).toBeNull();
  expect(parseReviewedBlobs(`${canonical.slice(0, -1)},"extra":true}`)).toBeNull();
  expect(parseReviewedBlobs('{"version":2,"blobs":{}}')).toBeNull();
  for (const path of ["bad\tpath", "bad\u000bpath"]) {
    const raw = JSON.stringify({ version: 1, blobs: { [path]: oid } });
    expect(() => serializeReviewedBlobs({ [path]: oid })).toThrow("invalid reviewed blob");
    expect(parseReviewedBlobs(raw)).toBeNull();
  }
  expect(() => serializeReviewedBlobs({ "a.ts": oid.toUpperCase() })).toThrow("invalid reviewed blob");
  expect(parseReviewedBlobs(`{"version":1,"blobs":{"a.ts":"${oid.toUpperCase()}"}}`)).toBeNull();
  expect(() => serializeReviewedBlobs({ "a.ts": oid, "b.ts": "b".repeat(64) })).toThrow(
    "mixed reviewed blob hash widths",
  );
  expect(parseReviewedBlobs(`{"version":1,"blobs":{"a.ts":"${oid}","b.ts":"${"b".repeat(64)}"}}`)).toBeNull();
  expect(parseReviewedBlobs("not json")).toBeNull();
});

test("state db creates v29 continuity columns and partial status", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    const raw = (db as unknown as { db: Database }).db;
    expect(raw.query("PRAGMA table_info(runs)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "successful", notnull: 1, dflt_value: "0" }),
        expect.objectContaining({ name: "failed", notnull: 1, dflt_value: "0" }),
      ]),
    );
    db.startRun({ id: "partial-status", repo: "owner/name", mode: "branch" });
    db.finishRun("partial-status", {
      status: "partial",
      planned: 2,
      completed: 2,
      successful: 2,
      failed: 0,
    });
    expect(db.getRun("partial-status")).toMatchObject({
      status: "partial",
      planned: 2,
      completed: 2,
      successful: 2,
      failed: 0,
    });
    expect(db.listRuns()[0]).toMatchObject({
      status: "partial",
      planned: 2,
      completed: 2,
      successful: 2,
      failed: 0,
    });
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    expect(reopened.getRun("partial-status")).toMatchObject({
      planned: 2,
      completed: 2,
      successful: 2,
      failed: 0,
    });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db persists nullable cap aggregates across completion paths and guarded migrations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-caps-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    for (const input of [
      { id: "caps-direct", repo: "owner/name", mode: "branch" as const },
      { id: "caps-omitted", repo: "owner/name", mode: "branch" as const },
      { id: "caps-posted", repo: "owner/name", pr: 1, mode: "pr" as const },
    ])
      db.startRun({ ...input, started_at: "2026-01-09T00:00:00.000Z" });
    expect(db.getRun("caps-direct")).toMatchObject({ timed_out: null, finalized_after_cap: null });
    db.finishRun("caps-direct", { timed_out: 0, finalized_after_cap: 3 });
    db.finishRun("caps-omitted");
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "a".repeat(40),
      summary_comment_id: "caps",
      run_id: "caps-posted",
      findings: [],
      timed_out: 4,
      finalized_after_cap: 0,
    });
    expect(db.getRun("caps-direct")).toMatchObject({ timed_out: 0, finalized_after_cap: 3 });
    expect(db.getRun("caps-posted")).toMatchObject({ timed_out: 4, finalized_after_cap: 0 });
    expect(db.getRun("caps-omitted")).toMatchObject({ timed_out: null, finalized_after_cap: null });
    expect(db.listRuns({ now: "2026-01-10T00:00:00.000Z" })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "caps-omitted", timed_out: null, finalized_after_cap: null }),
      ]),
    );
    expect(db.runAccounting({ now: "2026-01-10T00:00:00.000Z" })).toMatchObject({
      timed_out: 4,
      finalized_after_cap: 3,
    });
    db.close();
    for (const column of ["timed_out", "finalized_after_cap"]) {
      const raw = new Database(path);
      raw.exec(`ALTER TABLE runs DROP COLUMN ${column}; PRAGMA user_version = 29`);
      raw.close();
      const migrated = await StateDb.open(path);
      const columns = (migrated as unknown as { db: Database }).db
        .query("PRAGMA table_info(runs)")
        .all() as Array<{ name: string; notnull: number; dflt_value: string | null }>;
      expect(columns).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "timed_out", notnull: 0, dflt_value: null }),
          expect.objectContaining({ name: "finalized_after_cap", notnull: 0, dflt_value: null }),
        ]),
      );
      migrated.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates a derived v28 fixture without losing rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v28-"));
  const path = join(dir, "state.db");
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({ id: "v28", repo: "owner/name", pr: 28, mode: "pr" });
    seeded.recordSuccessfulPost({
      repo: "owner/name",
      pr: 28,
      head_sha: "a".repeat(40),
      summary_comment_id: "summary-v28",
      run_id: "v28",
      findings: [posted(fp1, "comment-v28")],
    });
    seeded.close();
    const raw = new Database(path);
    raw.exec(`ALTER TABLE prs DROP COLUMN last_reviewed_tree;
ALTER TABLE prs DROP COLUMN last_reviewed_profile;
ALTER TABLE prs DROP COLUMN last_polled_nothing_reviewed_sha;
ALTER TABLE prs DROP COLUMN last_reviewed_base_sha;
ALTER TABLE prs DROP COLUMN reviewed_blobs_json;
ALTER TABLE findings DROP COLUMN current_blob;
PRAGMA user_version = 28;`);
    raw.close();

    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    expect(migrated.diagnostics().userVersion).toBe(32);
    expect(migrated.getPrState("owner/name", 28)).toMatchObject({
      last_reviewed_sha: "a".repeat(40),
      summary_comment_id: "summary-v28",
      last_reviewed_tree: null,
      last_reviewed_base_sha: null,
      reviewed_blobs_json: null,
    });
    expect(
      migratedRaw.query("SELECT comment_id, current_blob FROM findings WHERE fingerprint = ?").get(fp1),
    ).toEqual({ comment_id: "comment-v28", current_blob: null });
    for (const [table, columns] of [
      [
        "prs",
        [
          "last_reviewed_tree",
          "last_reviewed_profile",
          "last_reviewed_base_sha",
          "reviewed_blobs_json",
          "last_polled_nothing_reviewed_sha",
        ],
      ],
      ["findings", ["current_blob"]],
    ] as const) {
      const info = migratedRaw.query(`PRAGMA table_info(${table})`).all() as {
        name: string;
        notnull: number;
      }[];
      for (const column of columns)
        expect(info).toContainEqual(expect.objectContaining({ name: column, notnull: 0 }));
    }
    migrated.close();

    const reopened = await StateDb.open(path);
    const reopenedRaw = (reopened as unknown as { db: Database }).db;
    expect(reopened.diagnostics().userVersion).toBe(32);
    expect(reopened.getPrState("owner/name", 28)?.reviewed_blobs_json).toBeNull();
    expect(reopened.getPrState("owner/name", 28)?.last_reviewed_profile).toBeNull();
    expect(reopened.getPrState("owner/name", 28)?.last_polled_nothing_reviewed_sha).toBeNull();
    expect(reopenedRaw.query("SELECT current_blob FROM findings WHERE fingerprint = ?").get(fp1)).toEqual({
      current_blob: null,
    });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db finalizes successful posts atomically with verifier-inclusive counts", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "posted-complete", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "a".repeat(40),
      summary_comment_id: "summary",
      run_id: "posted-complete",
      findings: [posted(fp1)],
      planned: 3,
      completed: 3,
      successful: 3,
      failed: 0,
    });
    expect(db.getRun("posted-complete")).toMatchObject({
      status: "completed",
      planned: 3,
      completed: 3,
      successful: 3,
      failed: 0,
    });

    db.startRun({ id: "posted-partial", repo: "owner/name", pr: 2, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 2,
      head_sha: "b".repeat(40),
      summary_comment_id: "summary",
      run_id: "posted-partial",
      findings: [],
      status: "partial",
      planned: 3,
      completed: 2,
      successful: 1,
      failed: 1,
    });
    expect(db.getRun("posted-partial")).toMatchObject({
      status: "partial",
      planned: 3,
      completed: 2,
      successful: 1,
      failed: 1,
    });

    db.startRun({ id: "posted-rollback", repo: "owner/name", pr: 3, mode: "pr" });
    expect(() =>
      db.recordSuccessfulPost({
        repo: "owner/name",
        pr: 3,
        head_sha: "c".repeat(40),
        summary_comment_id: "summary",
        run_id: "posted-rollback",
        findings: [posted("invalid")],
        planned: 1,
        completed: 1,
        successful: 1,
        failed: 0,
      }),
    ).toThrow(/invalid fingerprint/);
    expect(db.getPrState("owner/name", 3)).toBeNull();
    expect(db.getRun("posted-rollback")).toMatchObject({ status: "running", completed: 0 });
  } finally {
    db.close();
  }
});

// biome-ignore format: continuity transaction matrix remains compact.
test("state db records successful-post continuity atomically", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-post-continuity-"));
  const path = join(dir, "state.db");
  const base = "a".repeat(40);
  const tree = "b".repeat(40);
  const blobs_json = serializeReviewedBlobs({ "src/a.ts": "c".repeat(40) });
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "continuity-valid", repo: "owner/name", pr: 1, mode: "pr" });
    initial.recordSuccessfulPost({
      repo: "owner/name", pr: 1, head_sha: "d".repeat(40), summary_comment_id: "summary", run_id: "continuity-valid", findings: [posted(fp1)],
      continuity: { base_sha: base, tree_sha: tree, blobs_json },
    });
    initial.close();

    const db = await StateDb.open(path);
    expect(db.getPrState("owner/name", 1)).toMatchObject({
      last_reviewed_sha: "d".repeat(40), last_reviewed_base_sha: base, last_reviewed_tree: tree, reviewed_blobs_json: blobs_json,
    });
    db.startRun({ id: "continuity-omitted", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({ repo: "owner/name", pr: 1, head_sha: "e".repeat(40), summary_comment_id: "summary", run_id: "continuity-omitted", findings: [] });
    expect(db.getPrState("owner/name", 1)).toMatchObject({ last_reviewed_sha: "e".repeat(40), last_reviewed_base_sha: null, last_reviewed_tree: null, reviewed_blobs_json: null });

    db.startRun({ id: "continuity-reseed", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name", pr: 1, head_sha: "f".repeat(40), summary_comment_id: "summary", run_id: "continuity-reseed", findings: [],
      continuity: { base_sha: base, tree_sha: tree, blobs_json },
    });
    db.startRun({ id: "continuity-null", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name", pr: 1, head_sha: "0".repeat(40), summary_comment_id: "summary", run_id: "continuity-null", findings: [],
      continuity: { base_sha: null, tree_sha: null, blobs_json: null },
    });
    expect(db.getPrState("owner/name", 1)).toMatchObject({ last_reviewed_base_sha: null, last_reviewed_tree: null, reviewed_blobs_json: null });

    const beforeInvalid = db.getPrState("owner/name", 1);
    const reject = (id: string, continuity: { base_sha: string | null; tree_sha: string | null; blobs_json: string | null }, reason: string) => {
      db.startRun({ id, repo: "owner/name", pr: 1, mode: "pr" });
      expect(() => db.recordSuccessfulPost({
        repo: "owner/name", pr: 1, head_sha: "1".repeat(40), summary_comment_id: "summary", run_id: id, findings: [posted(fp2)], continuity,
      })).toThrow(reason);
      expect(db.getPrState("owner/name", 1)).toEqual(beforeInvalid);
      expect(db.getRun(id)).toMatchObject({ status: "running", findings_n: 0, completed: 0 });
      expect(db.postedFingerprints("owner/name", 1)).toEqual(new Set([fp1]));
    };
    reject("continuity-invalid-oid", { base_sha: "A".repeat(40), tree_sha: null, blobs_json: null }, "invalid reviewed continuity oid");
    reject("continuity-width", { base_sha: base, tree_sha: "b".repeat(64), blobs_json: null }, "mixed reviewed continuity hash widths");
    reject("continuity-malformed", { base_sha: null, tree_sha: null, blobs_json: "{" }, "invalid reviewed blobs");
    reject("continuity-noncanonical", { base_sha: null, tree_sha: null, blobs_json: `{"version":1,"blobs":{"z.ts":"${base}","a.ts":"${base}"}}` }, "invalid reviewed blobs");
    reject("continuity-oversized", { base_sha: null, tree_sha: null, blobs_json: JSON.stringify({ version: 1, blobs: { ["x".repeat(2 * 1024 * 1024)]: base } }) }, "invalid reviewed blobs");

    db.startRun({ id: "continuity-rollback-seed", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name", pr: 1, head_sha: "2".repeat(40), summary_comment_id: "summary", run_id: "continuity-rollback-seed", findings: [],
      continuity: { base_sha: base, tree_sha: tree, blobs_json },
    });
    const beforeRollback = db.getPrState("owner/name", 1);
    const raw = (db as unknown as { db: Database }).db;
    raw.exec("CREATE TRIGGER continuity_forced_failure BEFORE UPDATE ON runs WHEN NEW.id = 'continuity-rollback' BEGIN SELECT RAISE(ABORT, 'forced continuity failure'); END");
    db.startRun({ id: "continuity-rollback", repo: "owner/name", pr: 1, mode: "pr" });
    expect(() => db.recordSuccessfulPost({
      repo: "owner/name", pr: 1, head_sha: "3".repeat(40), summary_comment_id: "summary-next", run_id: "continuity-rollback", findings: [posted(fp2)],
      continuity: { base_sha: "4".repeat(40), tree_sha: "5".repeat(40), blobs_json: serializeReviewedBlobs({ "src/a.ts": "6".repeat(40) }) },
    })).toThrow("forced continuity failure");
    expect(db.getPrState("owner/name", 1)).toEqual(beforeRollback);
    expect(db.postedFingerprints("owner/name", 1)).toEqual(new Set([fp1]));
    expect(db.getRun("continuity-rollback")).toMatchObject({ status: "running", findings_n: 0, planned: 0, completed: 0, successful: 0, failed: 0 });
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("partial and refused posts preserve reviewed continuity", async () => {
  const db = await StateDb.open(":memory:");
  const base = "a".repeat(40);
  const tree = "b".repeat(40);
  const blobs_json = serializeReviewedBlobs({ "src/a.ts": "c".repeat(40) });
  try {
    db.startRun({ id: "continuity-complete", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "d".repeat(40),
      summary_comment_id: "summary",
      run_id: "continuity-complete",
      findings: [],
      continuity: { base_sha: base, tree_sha: tree, blobs_json },
    });
    db.startRun({ id: "continuity-partial", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "e".repeat(40),
      summary_comment_id: "summary",
      run_id: "continuity-partial",
      findings: [],
      status: "partial",
      continuity: { base_sha: "f".repeat(40), tree_sha: "0".repeat(40), blobs_json: null },
    });
    db.startRun({ id: "continuity-refused", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "summary",
      run_id: "continuity-refused",
      findings: [],
      status: "refused",
    });
    expect(db.getPrState("owner/name", 1)).toMatchObject({
      last_reviewed_sha: "d".repeat(40),
      last_reviewed_base_sha: base,
      last_reviewed_tree: tree,
      reviewed_blobs_json: blobs_json,
    });
    expect(db.getRun("continuity-partial")?.status).toBe("partial");
    expect(db.getRun("continuity-refused")?.status).toBe("refused");
  } finally {
    db.close();
  }
});

test("state db abortRun preserves terminal rows and finalizes running evidence", async () => {
  const db = await StateDb.open(":memory:");
  try {
    for (const status of ["completed", "partial", "failed", "refused"] as const) {
      const id = `terminal-${status}`;
      db.startRun({ id, repo: "owner/name", mode: "branch", planned: 1 });
      db.finishRun(id, { status, completed: 1, successful: 1, failed: 0, findings_n: 1 });
      const before = db.getRun(id);
      db.abortRun(id, { completed: 0, successful: 0, failed: 0, findings_n: 0 });
      expect(db.getRun(id)).toEqual(before);
    }
    db.startRun({ id: "running-abort", repo: "owner/name", mode: "branch", planned: 2 });
    db.abortRun("running-abort", { completed: 1, successful: 1, failed: 0, findings_n: 1 });
    expect(db.getRun("running-abort")).toMatchObject({
      status: "aborted",
      planned: 2,
      completed: 1,
      successful: 1,
      failed: 0,
      findings_n: 1,
      pid: null,
    });
  } finally {
    db.close();
  }
});

test("state db shape-migrates pre-v23 chunks_reused rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({ id: "old", repo: "owner/name", mode: "branch" });
    seeded.close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE runs DROP COLUMN chunks_reused; PRAGMA user_version = 22");
    raw.close();
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    expect(db.getRun("old")?.chunks_reused).toBe(0);
    db.finishRun("old", { chunks_reused: 3 });
    expect(db.getRun("old")?.chunks_reused).toBe(3);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db persists cache accounting across run lifecycle and repairs current schemas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({ id: "old", repo: "owner/name", mode: "branch" });
    seeded.close();
    const raw = new Database(path);
    raw.exec(
      "ALTER TABLE runs DROP COLUMN cache_status; ALTER TABLE runs DROP COLUMN tasks_reused; ALTER TABLE runs DROP COLUMN tasks_total; PRAGMA user_version = 23",
    );
    raw.close();
    const db = await StateDb.open(path);
    expect(db.getRun("old")).toMatchObject({ cache: null, tasks_reused: 0, tasks_total: 0 });
    db.startRun({
      id: "cache",
      repo: "owner/name",
      mode: "branch",
      cache: { status: "off", reason: "--no-cache", reused: 0, total: 2 },
      tasks_reused: 0,
      tasks_total: 2,
    });
    db.finishRun("cache", {
      cache: { status: "active", reason: null, reused: 1, total: 2 },
      tasks_reused: 1,
      tasks_total: 2,
      cost_usd: 1.25,
      cost_complete: true,
      findings_n: 3,
    });
    expect(db.getRun("cache")).toMatchObject({
      status: "completed",
      cache: { status: "active", reason: null, reused: 1, total: 2 },
      tasks_reused: 1,
      tasks_total: 2,
      cost_usd: 1.25,
      findings_n: 3,
    });
    expect(db.runAccounting({ now: "2026-01-03T00:00:00.000Z" }).count).toBe(2);
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.getRun("cache")?.cache).toEqual({ status: "active", reason: null, reused: 1, total: 2 });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db persists cache accounting on abort", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "cache-abort", repo: "owner/name", mode: "branch", planned: 2, completed: 2 });
    db.abortRun("cache-abort", {
      chunks: 2,
      chunks_reused: 1,
      cache: { status: "write_skipped", reason: "opencode.json missing agent.reviewer", reused: 1, total: 2 },
      tasks_reused: 1,
      tasks_total: 2,
      samples: 2,
      tokens_input: 10,
      tokens_output: 2,
      cost_usd: 1.5,
      cost_complete: false,
      findings_n: 1,
      successful: 1,
      failed: 1,
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 12 }],
    });
    expect(db.getRun("cache-abort")).toMatchObject({
      status: "aborted",
      chunks: 2,
      chunks_reused: 1,
      cache: { status: "write_skipped", reason: "opencode.json missing agent.reviewer", reused: 1, total: 2 },
      tasks_reused: 1,
      tasks_total: 2,
      samples: 2,
      tokens_input: 10,
      tokens_output: 2,
      cost_usd: 1.5,
      cost_complete: 0,
      findings_n: 1,
      successful: 1,
      failed: 1,
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 12 }],
    });
  } finally {
    db.close();
  }
});

test("state db does not alter terminal runs on abort", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "terminal",
      repo: "owner/name",
      mode: "branch",
      planned: 1,
      completed: 1,
      successful: 1,
    });
    db.finishRun("terminal");
    const before = db.getRun("terminal");
    db.abortRun("terminal", { findings_n: 99 });
    expect(db.getRun("terminal")).toEqual(before);
  } finally {
    db.close();
  }
});

test("state db persists cache accounting through successful posts and aggregates", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "posted-cache", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "a".repeat(40),
      summary_comment_id: "summary",
      run_id: "posted-cache",
      findings: [],
      cache: { status: "active", reason: null, reused: 2, total: 3 },
      tasks_reused: 2,
      tasks_total: 3,
    });
    expect(db.getRun("posted-cache")).toMatchObject({
      cache: { status: "active", reason: null, reused: 2, total: 3 },
      tasks_reused: 2,
      tasks_total: 3,
    });
    expect(db.listRuns()[0]).toMatchObject({ tasks_reused: 2, tasks_total: 3 });
    expect(db.runAccounting()).toMatchObject({
      tasks_reused: 2,
      tasks_total: 3,
      cache: { active: 1, unknown: 0, reused: 2, total: 3 },
    });
    expect(() => db.finishRun("posted-cache", { tasks_reused: 4 })).toThrow("invalid task cache counts");
  } finally {
    db.close();
  }
});

test("state db finds bounded repository prefix matches without an age filter", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "attach-old",
      repo: "owner/one",
      mode: "branch",
      started_at: "2020-01-01T00:00:00.000Z",
    });
    db.startRun({ id: "attach-new", repo: "owner/one", mode: "branch" });
    db.startRun({ id: "attach-other", repo: "owner/two", mode: "branch" });
    expect(db.findRunsByPrefix("attach-old", "owner/one").map((run) => run.id)).toEqual(["attach-old"]);
    expect(db.findRunsByPrefix("attach", "owner/one").map((run) => run.id)).toEqual([
      "attach-new",
      "attach-old",
    ]);
    expect(db.findRunsByPrefix("attach", "owner/two").map((run) => run.id)).toEqual(["attach-other"]);
  } finally {
    db.close();
  }
});

// biome-ignore format: focused state persistence vectors stay compact.
test("state db persists nullable prefix-cache counters through terminal lifecycle and repairs old rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-prefix-"));
  const path = join(dir, "state.db");
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({ id: "old-prefix", repo: "owner/name", mode: "branch" });
    seeded.close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE runs DROP COLUMN prefix_cache_hits; ALTER TABLE runs DROP COLUMN prefix_cache_measured; PRAGMA user_version = 24");
    raw.close();
    const db = await StateDb.open(path);
    expect(db.getRun("old-prefix")).toMatchObject({ prefix_cache_hits: null, prefix_cache_measured: null, bench_recall: null, bench_precision: null, bench_coverage: null, bench_golden_digest: null, bench_status: null });
    db.startRun({ id: "finish-prefix", repo: "owner/name", mode: "branch", prefix_cache_hits: 0, prefix_cache_measured: 0 });
    db.finishRun("finish-prefix", { prefix_cache_hits: 2, prefix_cache_measured: 3 });
    db.startRun({ id: "partial-prefix", repo: "owner/name", mode: "branch", prefix_cache_hits: 1, prefix_cache_measured: 3 });
    db.finishRun("partial-prefix", { status: "failed" });
    db.startRun({ id: "abort-prefix", repo: "owner/name", mode: "branch" });
    db.abortRun("abort-prefix", { prefix_cache_hits: 1, prefix_cache_measured: 2 });
    expect(db.getRun("finish-prefix")).toMatchObject({ prefix_cache_hits: 2, prefix_cache_measured: 3 });
    expect(db.getRun("partial-prefix")).toMatchObject({ status: "failed", prefix_cache_hits: 1, prefix_cache_measured: 3 });
    expect(db.getRun("abort-prefix")).toMatchObject({ status: "aborted", prefix_cache_hits: 1, prefix_cache_measured: 2 });
    expect(db.listRuns({ repo: "owner/name" })).toContainEqual(expect.objectContaining({ id: "finish-prefix", prefix_cache_hits: 2, prefix_cache_measured: 3 }));
    for (const [hits, measured] of [[-1, 0], [1.5, 2], [3, 2], [0, 1.5]] as const)
      expect(() => db.startRun({ id: `invalid-prefix-${hits}-${measured}`, repo: "owner/name", mode: "branch", prefix_cache_hits: hits, prefix_cache_measured: measured })).toThrow(hits === 3 ? "invalid prefix cache counts" : `invalid count: ${Number.isInteger(measured) ? hits : measured}`);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// biome-ignore format: focused state persistence vectors stay compact.
test("state db strictly round-trips optional instance metadata and rejects malformed rows", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const instance = { reviewer: "correctness" as const, chunk: 1, sample: 2, tokens_est: 3, model: "openai/gpt-5.6-terra", backend: "direct", endpoint: "x".repeat(255), provider: "openai", cost_reported: 0.25, variant_ignored: true, classification: "mixed", classification_mix: ["docs", "source"], usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6, first_turn_cache_read: 7 }, evidence: { status: "partial" as const, symbols: 1, sites: 2, bytes: 3, truncated: 0, missing: 4 }, redundant_searches: 5, timed_out: true, finalized_after_cap: false };
    const legacy = { reviewer: "correctness" as const, chunk: 0, sample: 0, tokens_est: 0 };
    db.startRun({ id: "instance-metadata", repo: "owner/name", mode: "branch" });
    db.finishRun("instance-metadata", { instances: [instance] });
    expect(db.getRun("instance-metadata")?.instances).toEqual([instance]);
    const raw = (db as unknown as { db: Database }).db;
    raw.run("UPDATE runs SET instance_stats_json = ? WHERE id = ?", [JSON.stringify([legacy, { ...legacy, evidence: { status: "invalid", symbols: 0, sites: 0, bytes: 0, truncated: 0, missing: 0 } }, { ...legacy, redundant_searches: -1 }]), "instance-metadata"]);
    expect(db.getRun("instance-metadata")?.instances).toEqual([legacy]);
    expect(() => db.startRun({ id: "bad-instance", repo: "owner/name", mode: "branch", instances: [{ ...instance, classification_mix: ["source", "source"] }] })).toThrow("invalid reviewer instance");
    expect(() => db.startRun({ id: "bad-evidence", repo: "owner/name", mode: "branch", instances: [{ ...instance, evidence: { ...instance.evidence, symbols: -1 } }] })).toThrow("invalid reviewer instance");
    expect(() => db.startRun({ id: "bad-redundant-searches", repo: "owner/name", mode: "branch", instances: [{ ...instance, redundant_searches: -1 }] })).toThrow("invalid reviewer instance");
    expect(() => db.startRun({ id: "bad-usage", repo: "owner/name", mode: "branch", instances: [{ ...instance, usage: { ...instance.usage, first_turn_cache_read: -1 } }] })).toThrow("invalid reviewer instance");
  } finally {
    db.close();
  }
});

test("state db rejects invalid instance metadata before run mutations", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const instance = { reviewer: "correctness" as const, chunk: 1, sample: 1, tokens_est: 1 };
    const invalid = [
      { ...instance, provenance: { location: { file: "", ranges: [], owned_added: [] } } },
      { ...instance, timed_out: "true" },
      { ...instance, finalized_after_cap: 1 },
      { ...instance, backend: "bad\nvalue" },
      { ...instance, endpoint: "" },
      { ...instance, endpoint: "x".repeat(256) },
      { ...instance, cost_reported: -1 },
      { ...instance, variant_ignored: "true" },
    ] as unknown as (typeof instance)[];
    for (const [index, item] of invalid.entries()) {
      const startId = `invalid-instance-start-${index}`;
      expect(() =>
        db.startRun({ id: startId, repo: "owner/name", mode: "branch", instances: [item] }),
      ).toThrow("invalid reviewer instance");
      expect(db.getRun(startId)).toBeNull();
      const finishId = `invalid-instance-finish-${index}`;
      db.startRun({ id: finishId, repo: "owner/name", mode: "branch" });
      expect(() => db.finishRun(finishId, { instances: [item] })).toThrow("invalid reviewer instance");
      expect(db.getRun(finishId)).toMatchObject({ status: "running", finished_at: null, instances: [] });
    }
  } finally {
    db.close();
  }
});

test("state db persists normalized reviewer-instance provenance", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const provenance = {
      location: {
        file: "src/a.ts",
        ranges: [{ start: 4, end: 8 }],
        owned_added: [{ start: 5, end: 7 }],
      },
      attempts: [
        {
          ordinal: 1,
          purpose: "initial" as const,
          outcome: "success" as const,
          usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
          usage_complete: true,
          session_id: null,
          backend: "direct",
          endpoint: "https://example.test/v1",
          provider: "openai",
          cost_reported: 0.25,
          variant_ignored: true,
        },
      ],
    };
    db.startRun({
      id: "provenance",
      repo: "owner/name",
      mode: "branch",
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 1, provenance }],
    });
    const raw = (db as unknown as { db: Database }).db;
    const stored = () =>
      raw.query("SELECT provenance_json FROM reviewer_instances WHERE run_id = 'provenance'").get() as {
        provenance_json: string | null;
      };
    expect(stored().provenance_json).toBe(JSON.stringify(provenance));
    expect(db.getRun("provenance")?.instances?.[0]?.provenance?.attempts?.[0]).toMatchObject({
      backend: "direct",
      endpoint: "https://example.test/v1",
      provider: "openai",
      cost_reported: 0.25,
      variant_ignored: true,
    });
    db.finishRun("provenance", {
      instances: [
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 2,
          provenance: { ...provenance, attempts: [] },
        },
      ],
    });
    expect(stored().provenance_json).toBe(JSON.stringify({ ...provenance, attempts: [] }));
    db.finishRun("provenance", {
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 3 }],
    });
    expect(stored().provenance_json).toBeNull();
  } finally {
    db.close();
  }
});

test("persists actual runner read/grep telemetry through task protocol", async () => {
  const db = await StateDb.open(":memory:");
  const root = await mkdtemp(join(tmpdir(), "revu-state-runner-"));
  const previousPath = process.env.PATH;
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/a.ts"), "export const value = 1;\n");
    await writeFile(join(root, "src/b.ts"), "export const other = 2;\n");
    // Exercise the real tool/process/evidence pipeline without requiring host ripgrep.
    const bin = join(root, "bin");
    await mkdir(bin);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    const fixture = fileURLToPath(new URL("./fixtures/state-telemetry-rg.ts", import.meta.url));
    await writeFile(join(bin, "rg"), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`);
    await chmod(join(bin, "rg"), 0o755);
    process.env.PATH = bin;
    let turns = 0;
    const result = await new DirectRunner({
      endpoints: {
        local: {
          transport: "openai-compatible",
          base_url: "http://127.0.0.1:1",
          request_timeout_ms: 1_000,
          prompt_cache_key: false,
          reasoning_effort: false,
          provider_routing: false,
        },
      },
      models: [["test/model", "local"]],
      registry: loadAgentRegistry(),
      policy: normalizeToolPolicy({ ignore: [] }),
      request: async () => ({
        content: ++turns === 1 ? "" : "ok",
        finish_reason: turns === 1 ? "tool_calls" : "stop",
        usage: { prompt_tokens: 10, completion_tokens: 2, reasoning_tokens: 3, cached_tokens: 4 },
        ...(turns === 1
          ? {
              tool_calls: [
                {
                  id: "read",
                  function: { name: "read_file", arguments: JSON.stringify({ path: "src/a.ts" }) },
                },
                {
                  id: "grep",
                  function: {
                    name: "grep",
                    arguments: JSON.stringify({ path: "src/b.ts", pattern: "other" }),
                  },
                },
              ],
            }
          : {}),
      }),
    }).run({ agent: "reviewer", model: "test/model", cwd: root, prompt: "p" });
    expect(result.backend).toBe("direct");
    expect(result.tool_evidence?.map(({ status }) => status)).toEqual(["completed", "completed"]);
    const provenance = {
      location: {
        file: "src/a.ts",
        ranges: [{ start: 1, end: 1 }],
        ranges_truncated: true,
        owned_added: [],
      },
      attempts: [
        {
          ordinal: 1,
          purpose: "initial" as const,
          outcome: "success" as const,
          usage: result.usage,
          usage_complete: result.usageComplete,
          session_id: result.sessionId ?? null,
          application_prompt: result.application_prompt,
          first_step_usage: result.first_step_usage,
          tool_evidence: result.tool_evidence,
        },
      ],
    };
    db.startRun({ id: "runner-telemetry", repo: "owner/name", mode: "branch" });
    const sink = new JsonEventSink({
      runId: "runner-telemetry",
      write: () => undefined,
      persist: (event) => db.appendOutputEvent(event),
    });
    sink.emit({
      type: "run.started",
      mode: "branch",
      repo: "owner/name",
      profile: "standard",
      reason: "test",
      plan: {
        chunks: 1,
        reviewers: [],
        samples: { correctness: 0, guidelines: 0, security: 0 },
        review_runs: 0,
      },
    });
    sink.emit({
      type: "task.completed",
      reviewer: "correctness",
      chunk: 1,
      sample: 1,
      duration_ms: 1,
      findings_n: 0,
      completed: 1,
      total: 1,
      remaining_est_ms: 0,
      provenance,
    } as never);
    sink.emit({ type: "run.completed", stats: { chunks_reused: 0, findings_n: 0 }, exit_code: 0 });
    const events = db.listOutputEvents("runner-telemetry", { limit: 10 });
    expect(events).toHaveLength(3);
    expect(events[1]?.event).toMatchObject({
      provenance: {
        attempts: [{ tool_evidence: [{ input: { path: "src/a.ts" } }, { input: { path: "src/b.ts" } }] }],
      },
    });
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("state db adds nullable provenance_json to v26 reviewer instances", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v26-"));
  const path = join(dir, "state.db");
  try {
    const seeded = await StateDb.open(path);
    const seededRaw = (seeded as unknown as { db: Database }).db;
    expect(seededRaw.query("PRAGMA table_info(reviewer_instances)").all()).toContainEqual(
      expect.objectContaining({ name: "provenance_json", notnull: 0 }),
    );
    seeded.startRun({
      id: "legacy-instance",
      repo: "owner/name",
      mode: "branch",
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 1 }],
    });
    seeded.close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE reviewer_instances DROP COLUMN provenance_json; PRAGMA user_version = 26");
    raw.close();
    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    expect(migrated.diagnostics().userVersion).toBe(32);
    expect(migratedRaw.query("PRAGMA table_info(reviewer_instances)").all()).toContainEqual(
      expect.objectContaining({ name: "provenance_json", notnull: 0 }),
    );
    expect(
      migratedRaw
        .query("SELECT reviewer, provenance_json FROM reviewer_instances WHERE run_id = 'legacy-instance'")
        .get(),
    ).toEqual({ reviewer: "correctness", provenance_json: null });
    migrated.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db v27 migration preserves provenance and defaults task counts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v27-"));
  const path = join(dir, "state.db");
  const provenance = {
    location: { file: "src/a.ts", ranges: [{ start: 1, end: 1 }], owned_added: [] },
    attempts: [],
  };
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({
      id: "v27",
      repo: "owner/name",
      mode: "branch",
      planned: 1,
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 1, provenance }],
    });
    seeded.close();
    const raw = new Database(path);
    raw.exec(
      "ALTER TABLE runs DROP COLUMN successful; ALTER TABLE runs DROP COLUMN failed; PRAGMA user_version = 27",
    );
    raw.close();
    const migrated = await StateDb.open(path);
    expect(migrated.diagnostics().userVersion).toBe(32);
    expect(migrated.getRun("v27")).toMatchObject({ successful: 0, failed: 0 });
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    expect(
      migratedRaw.query("SELECT provenance_json FROM reviewer_instances WHERE run_id = 'v27'").get(),
    ).toEqual({ provenance_json: JSON.stringify(provenance) });
    migrated.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db round-trips partial accounting and validates task counts", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const instance = {
      reviewer: "correctness" as const,
      chunk: 1,
      sample: 1,
      tokens_est: 7,
      usage: { input: 2, cache_read: 3, cache_write: 4, output: 5, reasoning: 6, turns: 1 },
    };
    db.startRun({
      id: "partial",
      repo: "owner/name",
      mode: "branch",
      planned: 3,
      completed: 2,
      successful: 1,
      failed: 1,
    });
    db.finishRun("partial", {
      status: "partial",
      findings_n: 4,
      tokens_input: 2,
      tokens_cache_read: 3,
      tokens_cache_write: 4,
      tokens_output: 5,
      tokens_reasoning: 6,
      cost_usd: 1.25,
      cost_complete: false,
      models: { correctness: "openai/gpt" },
      skipped: { correctness: 1 },
      instances: [instance],
      successful: 1,
      failed: 1,
    });
    expect(db.getRun("partial")).toMatchObject({
      status: "partial",
      findings_n: 4,
      tokens_input: 2,
      tokens_cache_read: 3,
      tokens_cache_write: 4,
      tokens_output: 5,
      tokens_reasoning: 6,
      cost_usd: 1.25,
      cost_complete: 0,
      models: { correctness: "openai/gpt" },
      skipped: { correctness: 1 },
      instances: [instance],
      successful: 1,
      failed: 1,
    });
    expect(db.listRuns({ repo: "owner/name" })[0]).toMatchObject({
      status: "partial",
      successful: 1,
      failed: 1,
    });
    db.startRun({ id: "legacy", repo: "owner/name", mode: "branch", planned: 1 });
    db.finishRun("legacy");
    expect(db.getRun("legacy")).toMatchObject({ successful: 0, failed: 0 });
    expect(() =>
      db.startRun({
        id: "bad",
        repo: "owner/name",
        mode: "branch",
        planned: 2,
        completed: 1,
        successful: 1,
        failed: 1,
      }),
    ).toThrow("invalid task counts");
    expect(() => db.finishRun("partial", { successful: 2, failed: 1 })).toThrow("invalid task counts");
  } finally {
    db.close();
  }
});

test("state db repairs a missing latest-version routing column", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    db.startRun({ id: "repair", repo: "owner/name", mode: "branch", tokens_est: 7 });
    db.close();
    const raw = new Database(path);
    raw.exec("ALTER TABLE runs DROP COLUMN inline_overflow; PRAGMA user_version = 16");
    raw.close();
    const repaired = await StateDb.open(path);
    expect(repaired.diagnostics().userVersion).toBe(32);
    expect(repaired.getRun("repair")).toMatchObject({ tokens_est: 7, inline_overflow: 0 });
    repaired.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db reopens current schema without data loss or schema changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    const instance = {
      reviewer: "correctness" as const,
      chunk: 0,
      sample: 0,
      tokens_est: 0,
      evidence: { status: "ok" as const, symbols: 1, sites: 2, bytes: 3, truncated: 0, missing: 0 },
      redundant_searches: 4,
    };
    db.startRun({ id: "idempotent", repo: "owner/name", mode: "branch", tokens_est: 7 });
    db.finishRun("idempotent", { instances: [instance] });
    db.close();
    const before = new Database(path);
    const userVersion = before.query("PRAGMA user_version").get() as { user_version: number };
    const schema = before
      .query(
        "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name",
      )
      .all();
    before.close();
    const reopened = await StateDb.open(path);
    expect(reopened.getRun("idempotent")).toMatchObject({ tokens_est: 7, instances: [instance] });
    reopened.close();
    const after = new Database(path);
    expect(after.query("PRAGMA user_version").get()).toEqual(userVersion);
    expect(
      after
        .query(
          "SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY type, name, tbl_name",
        )
        .all(),
    ).toEqual(schema);
    after.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db v13 run columns are not null with schema defaults", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    db.close();
    const raw = new Database(path);
    const cols = raw.query("PRAGMA table_info(runs)").all() as {
      name: string;
      notnull: number;
      dflt_value: string | null;
    }[];
    expect(Object.fromEntries(cols.map((col) => [col.name, [col.notnull, col.dflt_value]]))).toMatchObject({
      profile: [1, "'standard'"],
      chunks: [1, "1"],
      samples: [1, "1"],
      instance_stats_json: [1, "'[]'"],
      skipped_json: [1, "'{}'"],
      model_stats_json: [1, "'{}'"],
      cached_input_tokens: [1, "0"],
      planned: [1, "0"],
      completed: [1, "0"],
      status: [1, "'running'"],
      fix_checks: [1, "0"],
    });
    raw.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v11 to v13 adding cached input tokens once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}', planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, pid INTEGER, status TEXT NOT NULL DEFAULT 'running', model_stats_json TEXT NOT NULL DEFAULT '{}', verifier_reused INTEGER NOT NULL DEFAULT 0);
CREATE TABLE verdicts (repo TEXT NOT NULL, fingerprint TEXT NOT NULL, head_line_text_hash TEXT NOT NULL, verdict TEXT NOT NULL CHECK(verdict IN ('real', 'false', 'unsure')), reason TEXT NOT NULL, model TEXT NOT NULL, verified_at TEXT NOT NULL, PRIMARY KEY(repo, fingerprint, head_line_text_hash, model));
INSERT INTO runs(id, repo, mode, started_at, finished_at, tokens_est) VALUES ('old', 'owner/name', 'branch', '2026-01-09T00:00:00.000Z', '2026-01-09T00:01:00.000Z', 10);
PRAGMA user_version = 11;`);
    raw.close();
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    expect(db.getRun("old")?.cached_input_tokens).toBe(0);
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v10 to v11 by adding verdict memos", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}', planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, pid INTEGER, status TEXT NOT NULL DEFAULT 'running', model_stats_json TEXT NOT NULL DEFAULT '{}');
PRAGMA user_version = 10;`);
    raw.close();
    const db = await StateDb.open(path);
    db.upsertVerdict({
      repo: "owner/name",
      fingerprint: fp1,
      head_line_text_hash: fp2,
      model: "openai/x",
      verdict: "real",
      reason: "ok",
      verified_at: iso,
    });
    expect(
      db.lookupVerdict({ repo: "owner/name", fingerprint: fp1, head_line_text_hash: fp2, model: "openai/x" }),
    ).toMatchObject({ verdict: "real" });
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v1 data to v13 preserving rows and adding columns/indexes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0);
INSERT INTO prs VALUES ('owner/name', 1, NULL, 's1', '${iso}');
INSERT INTO findings VALUES ('${fp1}', 'owner/name', 1, 'src/a.ts', 1, NULL, 'high', 'c1', 't1', 'lc1', '${iso}', 'rejected', '${iso}', 'L-1');
PRAGMA user_version = 1;`);
    raw.close();
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    expect(db.lookupFeedbackState({ repo: "OWNER/NAME", pr: 1, fingerprint: fp1 })).toMatchObject({
      comment_id: "c1",
      thread_id: "t1",
      last_seen_comment_id: "lc1",
      last_seen_at: null,
      outcome: "rejected",
      learning_id: "L-1",
    });
    expect(db.rejectedFingerprints("owner/name")).toEqual(new Set([fp1]));
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v2 data to v13 and aggregates last seven days", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0);
INSERT INTO runs VALUES ('old', 'owner/name', NULL, 'branch', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 99, 9);
INSERT INTO runs VALUES ('done', 'owner/name', 1, 'pr', '2026-01-08T00:00:00.000Z', '2026-01-08T00:01:00.000Z', 10, 2);
INSERT INTO runs VALUES ('open', 'owner/name', NULL, 'staged', '2026-01-09T00:00:00.000Z', NULL, 5, 1);
PRAGMA user_version = 2;`);
    raw.close();
    const db = await StateDb.open(path);
    const totals = db.runAccounting({ now: "2026-01-10T00:00:00.000Z" });
    expect(db.diagnostics().userVersion).toBe(32);
    expect(totals).toMatchObject({ count: 2, completed: 1, tokens: 15, cached_input_tokens: 0, findings: 3 });
    expect(totals.byMode.pr).toEqual({
      count: 1,
      completed: 1,
      tokens: 10,
      cached_input_tokens: 0,
      findings: 2,
    });
    expect(totals.byMode.staged).toEqual({
      count: 1,
      completed: 0,
      tokens: 5,
      cached_input_tokens: 0,
      findings: 1,
    });
    expect(totals.byProfile?.standard).toEqual({
      count: 2,
      completed: 1,
      tokens: 15,
      cached_input_tokens: 0,
      findings: 3,
    });
    expect(totals.skipped).toEqual({});
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("migrated db markPolled creates row with last_polled_sha", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0);
PRAGMA user_version = 2;`);
    raw.close();
    const db = await StateDb.open(path);
    db.markPolled({ repo: "owner/name", number: 9, head_sha: fp1 });
    expect(db.getPrState("owner/name", 9)?.last_polled_sha).toBe(fp1);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db rejects future versions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    await expect(StateDb.open(path)).rejects.toThrow(/unsupported state db version: 99/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db tracks rejected fingerprints repo-wide across PRs only", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "r1", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "s1",
      run_id: "r1",
      findings: [posted(fp1, "c1")],
    });
    db.startRun({ id: "r2", repo: "owner/name", pr: 2, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 2,
      head_sha: "2".repeat(40),
      summary_comment_id: "s2",
      run_id: "r2",
      findings: [posted(fp1, "c2"), posted(fp2, "c3")],
    });
    db.startRun({ id: "r3", repo: "other/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "other/name",
      pr: 1,
      head_sha: "3".repeat(40),
      summary_comment_id: "s3",
      run_id: "r3",
      findings: [posted(fp3, "c4")],
    });
    db.updateFindingOutcome({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      outcome: "rejected",
      outcome_at: iso,
    });
    db.updateFindingOutcome({
      repo: "owner/name",
      pr: 2,
      fingerprint: fp1,
      outcome: "rejected",
      outcome_at: iso,
    });
    db.updateFindingOutcome({
      repo: "owner/name",
      pr: 2,
      fingerprint: fp2,
      outcome: "accepted",
      outcome_at: iso,
    });
    db.updateFindingOutcome({
      repo: "other/name",
      pr: 1,
      fingerprint: fp3,
      outcome: "rejected",
      outcome_at: iso,
    });
    expect(db.rejectedFingerprints("owner/name")).toEqual(new Set([fp1]));
  } finally {
    db.close();
  }
});

test("state db updates outcome atomically and cursor separately with validation", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "r1", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "s1",
      run_id: "r1",
      findings: [posted(fp1, "c1")],
    });
    db.updateFindingOutcome({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      outcome: "rejected",
      outcome_at: iso,
      learning_id: "L-1",
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      outcome: "rejected",
      outcome_at: iso,
      learning_id: "L-1",
      last_seen_comment_id: null,
      last_seen_at: null,
    });
    db.advanceFindingCursor({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      last_seen_comment_id: "seen-1",
      last_seen_at: iso,
      expected_last_seen_comment_id: null,
      expected_last_seen_at: null,
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      outcome: "rejected",
      learning_id: "L-1",
      last_seen_comment_id: "seen-1",
      last_seen_at: iso,
    });
    db.startRun({ id: "r2", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "2".repeat(40),
      summary_comment_id: "s2",
      run_id: "r2",
      findings: [(({ thread_id, last_seen_comment_id, ...item }) => item)(posted(fp1, "c2"))],
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      comment_id: "c2",
      thread_id: "c1-t",
      last_seen_comment_id: "seen-1",
    });
    db.advanceFindingCursor({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      last_seen_comment_id: "older",
      last_seen_at: "2026-01-02T03:04:04.000Z",
      expected_last_seen_comment_id: "seen-1",
      expected_last_seen_at: iso,
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      last_seen_comment_id: "older",
      last_seen_at: "2026-01-02T03:04:04.000Z",
    });
    expect(
      db.advanceFindingCursor({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp1,
        expected_last_seen_comment_id: null,
        expected_last_seen_at: null,
        last_seen_comment_id: "equal",
        last_seen_at: iso,
      }),
    ).toBe(false);
    db.advanceFindingCursor({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      last_seen_comment_id: "newer",
      last_seen_at: "2026-01-02T03:04:06.000Z",
      expected_last_seen_comment_id: "older",
      expected_last_seen_at: "2026-01-02T03:04:04.000Z",
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      last_seen_comment_id: "newer",
      last_seen_at: "2026-01-02T03:04:06.000Z",
    });
    expect(() =>
      db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp2, outcome: "rejected" }),
    ).toThrow(/finding not found/);
    expect(() =>
      db.advanceFindingCursor({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp1,
        last_seen_comment_id: "bad\n",
        last_seen_at: iso,
      }),
    ).toThrow(/invalid last_seen_comment_id/);
    expect(() =>
      db.advanceFindingCursor({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp1,
        last_seen_comment_id: "seen-2",
        last_seen_at: "nope",
      }),
    ).toThrow(/invalid timestamp/);
  } finally {
    db.close();
  }
});

test("state db preserves terminal outcome and learning on later question", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "r1", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "s1",
      run_id: "r1",
      findings: [posted(fp1, "c1")],
    });
    db.updateFindingOutcome({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      outcome: "instruction",
      learning_id: "L-0001",
    });
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp1, outcome: "question" });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      outcome: "instruction",
      learning_id: "L-0001",
    });
    expect(db.rejectedFingerprints("owner/name")).toEqual(new Set());
  } finally {
    db.close();
  }
});

test("summary-only upsert preserves static pending", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "static", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "s1",
      run_id: "static",
      findings: [],
      static_pending: true,
      summary_markdown: "summary",
    });
    db.upsertPrSummary({ repo: "owner/name", number: 1, summary_comment_id: "s2" });
    expect(db.getPrState("owner/name", 1)).toMatchObject({ static_pending: true, summary_comment_id: "s2" });
  } finally {
    db.close();
  }
});

test("state db upserts summary markdown and static pending independently", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "summary-1", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "s1",
      run_id: "summary-1",
      findings: [],
      static_pending: true,
      summary_markdown: "first summary",
    });
    expect(db.getPrState("owner/name", 1)).toMatchObject({
      static_pending: true,
      summary_markdown: "first summary",
    });

    db.startRun({ id: "summary-2", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "2".repeat(40),
      summary_comment_id: "s2",
      run_id: "summary-2",
      findings: [],
      static_pending: false,
      summary_markdown: "second summary",
    });
    expect(db.getPrState("owner/name", 1)).toMatchObject({
      static_pending: false,
      summary_markdown: "second summary",
    });
  } finally {
    db.close();
  }
});

test("state db round-trips profile accounting, skipped counts, and instance stats", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "deep-run",
      repo: "owner/name",
      mode: "branch",
      profile: "deep",
      chunks: 2,
      samples: 3,
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 42 }],
      skipped: { guidelines: 2 },
      cached_input_tokens: 8,
      started_at: "2026-01-09T00:00:00.000Z",
    });
    db.finishRun("deep-run", {
      tokens_est: 42,
      cached_input_tokens: 13,
      findings_n: 1,
      skipped: { security: 1 },
      finished_at: "2026-01-09T00:01:00.000Z",
    });
    expect(db.getRun("deep-run")).toMatchObject({
      profile: "deep",
      chunks: 2,
      samples: 3,
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 42 }],
      skipped: { security: 1 },
      cached_input_tokens: 13,
    });
    expect(db.runAccounting({ now: "2026-01-10T00:00:00.000Z" }).byProfile?.deep).toEqual({
      count: 1,
      completed: 1,
      tokens: 42,
      cached_input_tokens: 13,
      findings: 1,
    });
    expect(db.runAccounting({ now: "2026-01-10T00:00:00.000Z" }).skipped).toEqual({ security: 1 });
  } finally {
    db.close();
  }
});

test("state db round-trips Wave A usage and cost through run lifecycles", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "usage-finish",
      repo: "owner/name",
      mode: "branch",
      tokens_input: 1,
      tokens_cache_read: 2,
      tokens_cache_write: 3,
      tokens_output: 4,
      tokens_reasoning: 5,
      cost_usd: 0.25,
      cost_complete: false,
    });
    expect(db.getRun("usage-finish")).toMatchObject({
      tokens_input: 1,
      tokens_cache_read: 2,
      tokens_cache_write: 3,
      tokens_output: 4,
      tokens_reasoning: 5,
      cost_usd: 0.25,
      cost_complete: 0,
    });
    db.finishRun("usage-finish", {
      tokens_input: 101,
      tokens_cache_read: 102,
      tokens_cache_write: 103,
      tokens_output: 104,
      tokens_reasoning: 105,
      cost_usd: 1.25,
      cost_complete: true,
    });
    expect(db.getRun("usage-finish")).toMatchObject({
      tokens_input: 101,
      tokens_cache_read: 102,
      tokens_cache_write: 103,
      tokens_output: 104,
      tokens_reasoning: 105,
      cost_usd: 1.25,
      cost_complete: 1,
    });

    db.startRun({ id: "usage-post", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "usage-summary",
      run_id: "usage-post",
      findings: [],
      tokens_input: 201,
      tokens_cache_read: 202,
      tokens_cache_write: 203,
      tokens_output: 204,
      tokens_reasoning: 205,
      cost_usd: 2.5,
      cost_complete: false,
    });
    expect(db.getRun("usage-post")).toMatchObject({
      tokens_input: 201,
      tokens_cache_read: 202,
      tokens_cache_write: 203,
      tokens_output: 204,
      tokens_reasoning: 205,
      cost_usd: 2.5,
      cost_complete: 0,
    });
  } finally {
    db.close();
  }
});

test("state db treats malformed instance stats json as empty", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "bad-json", repo: "owner/name", mode: "branch" });
    (db as unknown as { db: Database }).db.run("UPDATE runs SET instance_stats_json = ? WHERE id = ?", [
      "{bad",
      "bad-json",
    ]);
    expect(db.getRun("bad-json")?.instances).toEqual([]);
  } finally {
    db.close();
  }
});

test("state db bounds full instance stats without losing aggregate run fields", async () => {
  const db = await StateDb.open(":memory:");
  const instances = Array.from({ length: 128 }, (_, index) => ({
    reviewer: "correctness" as const,
    chunk: index,
    sample: 1,
    tokens_est: 100,
    usage: { input: 10, cache_read: 20, cache_write: 30, output: 40, reasoning: 50, turns: 1 },
    session_id: `ses_${index}_${"x".repeat(180)}`,
  }));
  try {
    db.startRun({ id: "many-finish", repo: "owner/name", mode: "pr", instances });
    db.finishRun("many-finish", { tokens_input: 1_280, cost_usd: 1.28, cost_complete: true, instances });
    expect(db.getRun("many-finish")).toMatchObject({
      tokens_input: 1_280,
      cost_usd: 1.28,
      cost_complete: 1,
      instances,
    });

    db.startRun({ id: "many-post", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "many-summary",
      run_id: "many-post",
      findings: [],
      tokens_input: 1_280,
      cost_usd: 1.28,
      cost_complete: true,
      instances,
    });
    expect(db.getRun("many-post")).toMatchObject({
      tokens_input: 1_280,
      cost_usd: 1.28,
      cost_complete: 1,
      instances,
    });

    const oversized = Array.from({ length: 5 }, () => instances).flat();
    db.startRun({ id: "many-truncated", repo: "owner/name", mode: "pr", instances: oversized });
    db.finishRun("many-truncated", {
      tokens_input: 6_000,
      cost_usd: 6,
      cost_complete: true,
      instances: oversized,
    });
    const truncated = db.getRun("many-truncated");
    expect(truncated).toMatchObject({ tokens_input: 6_000, cost_usd: 6, cost_complete: 1 });
    expect(truncated?.instances.length).toBeLessThan(oversized.length);
  } finally {
    db.close();
  }
});

test("state db roundtrips instance usage and session_id", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "usage",
      repo: "owner/name",
      mode: "branch",
      instances: [
        {
          reviewer: "correctness",
          chunk: 0,
          sample: 0,
          tokens_est: 7,
          usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
          session_id: "ses_123",
        },
      ],
    });
    expect(db.getRun("usage")?.instances).toEqual([
      {
        reviewer: "correctness",
        chunk: 0,
        sample: 0,
        tokens_est: 7,
        usage: { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 },
        session_id: "ses_123",
      },
    ]);
  } finally {
    db.close();
  }
});

test("state db accounting sums nullable costs and requires complete pricing", async () => {
  const db = await StateDb.open(":memory:");
  try {
    for (const id of ["priced-1", "incomplete", "priced-2"])
      db.startRun({ id, repo: "owner/name", mode: "branch", started_at: "2026-01-09T00:00:00.000Z" });
    const raw = (db as unknown as { db: Database }).db;
    raw.run("UPDATE runs SET cost_usd = ?, cost_complete = ? WHERE id = ?", [0.25, 1, "priced-1"]);
    raw.run("UPDATE runs SET cost_usd = ?, cost_complete = ? WHERE id = ?", [null, 0, "incomplete"]);
    raw.run("UPDATE runs SET cost_usd = ?, cost_complete = ? WHERE id = ?", [1.5, 1, "priced-2"]);
    expect(db.runAccounting({ now: "2026-01-10T00:00:00.000Z" })).toMatchObject({
      cost_usd: 1.75,
      cost_complete: false,
    });
  } finally {
    db.close();
  }
});

test("state db estimates completed reviewer instances independently", async () => {
  const db = await StateDb.open(":memory:");
  const prices = { high: { input: 1, output: 1 }, low: { input: 1, output: 1 } };
  const usage = (input: number) => ({
    input,
    cache_read: 0,
    cache_write: 0,
    output: 0,
    reasoning: 0,
    turns: 1,
  });
  try {
    db.startRun({
      id: "mixed",
      repo: "owner/name",
      mode: "branch",
      models: { correctness: "high", guidelines: "low" },
      instances: [
        {
          reviewer: "correctness",
          chunk: 1,
          sample: 1,
          tokens_est: 0,
          model: "high",
          usage: usage(10_000_000),
          usage_complete: true,
        },
        {
          reviewer: "guidelines",
          chunk: 1,
          sample: 1,
          tokens_est: 0,
          model: "low",
          usage: usage(1_000_000),
          usage_complete: true,
        },
        {
          reviewer: "correctness",
          chunk: 2,
          sample: 1,
          tokens_est: 0,
          model: "high",
          usage: usage(100_000_000),
          usage_complete: false,
        },
      ],
    });
    db.finishRun("mixed");
    db.startRun({
      id: "no-guidelines",
      repo: "owner/name",
      mode: "branch",
      models: { correctness: "high", guidelines: "low" },
      instances: [
        {
          reviewer: "correctness",
          chunk: 3,
          sample: 1,
          tokens_est: 0,
          usage: usage(100_000_000),
          usage_complete: true,
        },
      ],
    });
    db.finishRun("no-guidelines");
    db.startRun({
      id: "aborted",
      repo: "owner/name",
      mode: "branch",
      models: { correctness: "high", guidelines: "low" },
      instances: [{ reviewer: "correctness", chunk: 1, sample: 1, tokens_est: 0, usage: usage(100_000_000) }],
    });
    db.finishRun("aborted", { status: "aborted" });
    expect(db.medianTaskCost({ reviewer: "correctness", model: "high", prices, repo: "owner/name" })).toBe(
      10,
    );
    expect(db.medianTaskCost({ reviewer: "guidelines", model: "low", prices, repo: "owner/name" })).toBe(1);
    expect(
      db.estimatedReviewCost({
        repo: "owner/name",
        prices,
        reviewers: [
          { reviewer: "correctness", model: "high", instances: 2 },
          { reviewer: "guidelines", model: "low", instances: 3 },
        ],
      }),
    ).toBe(23);
    expect(
      db.medianTaskCost({ reviewer: "correctness", model: "other", prices, repo: "owner/name" }),
    ).toBeNull();
    expect(
      db.estimatedReviewCost({
        repo: "owner/name",
        prices,
        reviewers: [{ reviewer: "correctness", model: "other", instances: 1 }],
      }),
    ).toBeNull();
  } finally {
    db.close();
  }
});

test("state db repairs missing v17 columns from a latest-version database idempotently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v17-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.close();
    const raw = new Database(path);
    const runSql = raw
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'")
      .get() as {
      sql: string;
    };
    raw.exec("DROP TABLE runs");
    raw.exec(runSql.sql.replace(", tokens_input INTEGER NOT NULL DEFAULT 0", ""));
    raw.exec("PRAGMA user_version = 17");
    raw.close();

    const repaired = await StateDb.open(path);
    expect(repaired.diagnostics().userVersion).toBe(32);
    expect(
      (
        (repaired as unknown as { db: Database }).db.query("PRAGMA table_info(runs)").all() as {
          name: string;
        }[]
      ).map((column) => column.name),
    ).toContain("tokens_input");
    repaired.close();

    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v8 runs to v13 preserving rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));",
    );
    raw.exec(
      "CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint));",
    );
    raw.exec(
      "CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}');",
    );
    raw.exec(
      "INSERT INTO runs(id, repo, pr, mode, started_at, finished_at, tokens_est, findings_n) VALUES ('old', 'owner/name', 1, 'pr', '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z', 7, 2); PRAGMA user_version = 8;",
    );
    raw.close();
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    expect(db.getRun("old")).toMatchObject({ tokens_est: 7, findings_n: 2 });
    expect(db.inFlightRuns()).toEqual([]);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db preserves existing v9 in-flight columns during migration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(
      "CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));",
    );
    raw.exec(
      "CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint));",
    );
    raw.exec(
      "CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}', planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT, pid INTEGER, status TEXT NOT NULL DEFAULT 'running');",
    );
    raw.exec(
      "INSERT INTO runs(id, repo, pr, mode, started_at, finished_at, planned, completed, updated_at, pid, status) VALUES ('live', 'owner/name', 2, 'pr', '2026-01-01T00:00:00.000Z', NULL, 3, 1, '2026-01-01T00:01:00.000Z', 123, 'running'); PRAGMA user_version = 8;",
    );
    raw.close();
    const db = await StateDb.open(path);
    expect(db.inFlightRuns({ now: "2026-01-01T00:02:00.000Z" })[0]).toMatchObject({
      id: "live",
      planned: 3,
      completed: 1,
      pid: 123,
      stalled: false,
    });
    db.abortRun("live", { finished_at: "2026-01-01T00:03:00.000Z" });
    db.abortRun("live", { finished_at: "2026-01-01T00:04:00.000Z" });
    expect(db.getRun("live")).toMatchObject({ status: "aborted", pid: null });
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db tracks in-flight lifecycle progress and pid clearing", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "live",
      repo: "owner/name",
      mode: "branch",
      planned: 4,
      pid: 123,
      started_at: "2026-01-01T00:00:00.000Z",
      fix_checks: 2,
    });
    db.updateRunProgress("live", { increment: 1, updated_at: "2026-01-01T00:01:00.000Z" });
    expect(db.inFlightRuns({ now: "2026-01-01T00:02:00.000Z" })[0]).toMatchObject({
      id: "live",
      completed: 1,
      planned: 4,
      pid: 123,
      stalled: false,
    });
    db.finishRun("live", { finished_at: "2026-01-01T00:04:00.000Z", fix_checks: 3 });
    expect(db.inFlightRuns({ now: "2026-01-01T00:05:00.000Z" })).toEqual([]);
    const row = (db as unknown as { db: Database }).db
      .query("SELECT status, pid FROM runs WHERE id = 'live'")
      .get() as { status: string; pid: number | null };
    expect(row).toEqual({ status: "completed", pid: null });
    expect(db.getRun("live")?.fix_checks).toBe(3);
  } finally {
    db.close();
  }
});

test("state db persists run model stats deterministically", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({
      id: "models",
      repo: "owner/name",
      mode: "branch",
      models: { verifier: "openai/gpt-5.5", correctness: "openai/gpt-5.1" },
    });
    expect(db.getRun("models")?.models).toEqual({
      correctness: "openai/gpt-5.1",
      verifier: "openai/gpt-5.5",
    });
    const raw = (db as unknown as { db: Database }).db
      .query("SELECT model_stats_json FROM runs WHERE id = 'models'")
      .get() as { model_stats_json: string };
    expect(raw.model_stats_json).toBe('{"correctness":"openai/gpt-5.1","verifier":"openai/gpt-5.5"}');
    db.finishRun("models", { models: { classifier: "openai/gpt-5.2" } });
    expect(db.getRun("models")?.models).toEqual({ classifier: "openai/gpt-5.2" });
  } finally {
    db.close();
  }
});

test("state db caches repo installation ids without token or key columns", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.setRepoInstallation("Owner/Repo", 123);
    expect(db.getRepoInstallation("owner/repo")).toBe(123);
    expect(db.getRepoInstallation("other/repo")).toBeNull();
    expect(() => db.setRepoInstallation("bad repo", 1)).toThrow(/invalid repo/);
    expect(() => db.setRepoInstallation("owner/repo", 0)).toThrow(/invalid installation ID/);
    const cols = (db as unknown as { db: Database }).db
      .query("PRAGMA table_info(github_installations)")
      .all() as { name: string }[];
    expect(cols.map((col) => col.name).sort()).toEqual(["installation_id", "repo", "updated_at"]);
  } finally {
    db.close();
  }
});

test("v7 to v15 migration preserves data and adds skipped accounting only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-v6-"));
  const path = join(dir, "state.db");
  const raw = new Database(path);
  raw.exec(
    [
      "CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER NOT NULL DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));",
      "CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number));",
      "CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]');",
      `INSERT INTO prs VALUES ('owner/name', 1, '${fp1}', 's1', '${fp2}', '${iso}', 1, 'summary');`,
      `INSERT INTO runs VALUES ('run1', 'owner/name', 1, 'pr', '${iso}', NULL, 2, 3, 'deep', 4, 5, '[]');`,
      `INSERT INTO findings VALUES ('${fp3}', 'owner/name', 1, 'a.ts', 7, 'rule', 'high', 'c1', 't1', 'h1', '${iso}', 'accepted', '${iso}', 'l1', '${iso}');`,
      "PRAGMA user_version = 7;",
    ].join("\n"),
  );
  raw.close();
  try {
    const db = await StateDb.open(path);
    db.setRepoInstallation("Owner/Name", 77);
    expect(db.diagnostics().userVersion).toBe(32);
    expect(db.getPrState("owner/name", 1)).toMatchObject({
      last_reviewed_sha: fp1,
      last_polled_sha: fp2,
      static_pending: true,
      summary_markdown: "summary",
    });
    expect(db.getRun("run1")).toMatchObject({ tokens_est: 2, findings_n: 3, profile: "deep", skipped: {} });
    expect(db.getRun("run1")?.models).toEqual({});
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp3 })).toMatchObject({
      comment_id: "c1",
      thread_id: "t1",
      outcome: "accepted",
      learning_id: "l1",
    });
    expect(db.getRepoInstallation("owner/name")).toBe(77);
    const cols = (db as unknown as { db: Database }).db
      .query("PRAGMA table_info(github_installations)")
      .all() as { name: string }[];
    expect(cols.map((col) => col.name).sort()).toEqual(["installation_id", "repo", "updated_at"]);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db verdict memo roundtrips, invalidates, and accounts", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const lineHash = "d".repeat(40);
    db.upsertVerdict({
      repo: "Owner/Name",
      fingerprint: fp1,
      head_line_text_hash: lineHash,
      verdict: "real",
      reason: "ok",
      model: "openai/gpt-5.5",
      verified_at: iso,
    });
    expect(
      db.lookupVerdict({
        repo: "owner/name",
        fingerprint: fp1,
        head_line_text_hash: lineHash,
        model: "openai/gpt-5.5",
      }),
    ).toMatchObject({ repo: "owner/name", verdict: "real", reason: "ok" });
    for (const key of [
      { repo: "other/name", fingerprint: fp1, head_line_text_hash: lineHash, model: "openai/gpt-5.5" },
      { repo: "owner/name", fingerprint: fp2, head_line_text_hash: lineHash, model: "openai/gpt-5.5" },
      { repo: "owner/name", fingerprint: fp1, head_line_text_hash: fp2, model: "openai/gpt-5.5" },
      { repo: "owner/name", fingerprint: fp1, head_line_text_hash: lineHash, model: "openai/gpt-5.4" },
    ]) {
      expect(db.lookupVerdict(key)).toBeNull();
    }
    db.upsertVerdict({
      repo: "owner/name",
      fingerprint: fp1,
      head_line_text_hash: lineHash,
      verdict: "false",
      reason: "no",
      model: "openai/gpt-5.5",
      verified_at: "2026-01-02T03:05:05.000Z",
    });
    expect(
      db.lookupVerdict({
        repo: "owner/name",
        fingerprint: fp1,
        head_line_text_hash: lineHash,
        model: "openai/gpt-5.5",
      }),
    ).toMatchObject({ verdict: "false", reason: "no" });
    expect(db.verdictAccounting("owner/name")).toEqual({
      count: 1,
      byVerdict: { real: 0, false: 1, unsure: 0 },
    });
    expect(() =>
      db.upsertVerdict({
        repo: "owner/name",
        fingerprint: fp1,
        head_line_text_hash: lineHash,
        verdict: "n/a" as never,
        reason: "x",
        model: "openai/gpt-5.5",
        verified_at: iso,
      }),
    ).toThrow(/invalid verdict/);
  } finally {
    db.close();
  }
});

async function runBunOpen(path: string): Promise<string> {
  const code = `import { StateDb } from "./src/state/db.ts"; const db = await StateDb.open(process.argv.at(-1)); console.log(db.diagnostics().userVersion); db.close();`;
  const proc = Bun.spawn(["bun", "-e", code, path], {
    cwd: process.cwd(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeout = setTimeout(() => proc.kill(), 10_000);
  try {
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) throw new Error(err || `bun exited ${code}`);
    return out.trim();
  } finally {
    clearTimeout(timeout);
    proc.kill();
  }
}

test("feedback claim API enforces owner renewal release and expiry steal", async () => {
  const db = await StateDb.open(":memory:");
  try {
    expect(
      db.claimFeedback({ repo: "owner/name", pr: 1, owner: "one", now: "2026-01-01T00:00:00.000Z" }),
    ).toBe(true);
    expect(
      db.claimFeedback({ repo: "owner/name", pr: 1, owner: "one", now: "2026-01-01T00:00:00.500Z" }),
    ).toBe(false);
    expect(
      db.claimFeedback({ repo: "owner/name", pr: 1, owner: "two", now: "2026-01-01T00:00:01.000Z" }),
    ).toBe(false);
    expect(
      db.renewFeedbackClaim({ repo: "owner/name", pr: 1, owner: "one", now: "2026-01-01T00:00:02.000Z" }),
    ).toBe(true);
    expect(
      db.renewFeedbackClaim({ repo: "owner/name", pr: 1, owner: "two", now: "2026-01-01T00:00:03.000Z" }),
    ).toBe(false);
    db.releaseFeedbackClaim({ repo: "owner/name", pr: 1, owner: "two" });
    expect(
      db.claimFeedback({ repo: "owner/name", pr: 1, owner: "two", now: "2026-01-01T00:00:04.000Z" }),
    ).toBe(false);
    expect(
      db.claimFeedback({
        repo: "owner/name",
        pr: 1,
        owner: "two",
        now: "2026-01-01T00:00:10.000Z",
        leaseMs: 1000,
      }),
    ).toBe(true);
    db.releaseFeedbackClaim({ repo: "owner/name", pr: 1, owner: "one" });
    expect(
      db.claimFeedback({ repo: "owner/name", pr: 1, owner: "three", now: "2026-01-01T00:00:11.000Z" }),
    ).toBe(false);
  } finally {
    db.close();
  }
});

test("two OS processes can concurrently open a fresh state db and exit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-race-"));
  const path = join(dir, "state.db");
  try {
    const [a, b] = await Promise.all([runBunOpen(path), runBunOpen(path)]);
    expect([a, b].sort()).toEqual(["32", "32"]);
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates v13 findings to v14 once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v13-"));
  const path = join(dir, "state.db");
  try {
    const raw = new Database(path);
    raw.exec(`CREATE TABLE prs (repo TEXT NOT NULL, number INTEGER NOT NULL, last_reviewed_sha TEXT, summary_comment_id TEXT, last_polled_sha TEXT, updated_at TEXT NOT NULL, static_pending INTEGER DEFAULT 0, summary_markdown TEXT, PRIMARY KEY(repo, number));
CREATE TABLE findings (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, PRIMARY KEY(repo, pr, fingerprint));
CREATE TABLE runs (id TEXT PRIMARY KEY, repo TEXT NOT NULL, pr INTEGER, mode TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, tokens_est INTEGER NOT NULL DEFAULT 0, cached_input_tokens INTEGER NOT NULL DEFAULT 0, findings_n INTEGER NOT NULL DEFAULT 0, profile TEXT NOT NULL DEFAULT 'standard', chunks INTEGER NOT NULL DEFAULT 1, samples INTEGER NOT NULL DEFAULT 1, instance_stats_json TEXT NOT NULL DEFAULT '[]', skipped_json TEXT NOT NULL DEFAULT '{}', planned INTEGER NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, pid INTEGER, status TEXT NOT NULL DEFAULT 'running', model_stats_json TEXT NOT NULL DEFAULT '{}', verifier_reused INTEGER NOT NULL DEFAULT 0);
CREATE TABLE verdicts (repo TEXT NOT NULL, fingerprint TEXT NOT NULL, head_line_text_hash TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT NOT NULL, model TEXT NOT NULL, verified_at TEXT NOT NULL, PRIMARY KEY(repo, fingerprint, head_line_text_hash, model));
PRAGMA user_version = 13;`);
    raw.close();
    const db = await StateDb.open(path);
    expect(db.diagnostics().userVersion).toBe(32);
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db tracks fix verification state with conditional outcomes", async () => {
  const db = await StateDb.open(":memory:");
  const fp4 = "d".repeat(40);
  const fp5 = "e".repeat(40);
  const fp6 = "f".repeat(40);
  try {
    db.startRun({ id: "fix-check", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "summary",
      run_id: "fix-check",
      findings: [
        { ...posted(fp1, "c1"), current_sha: "1".repeat(40), current_blob: "a".repeat(40) },
        posted(fp2, "c2"),
        posted(fp3, "c3"),
        posted(fp4, "c4"),
        posted(fp5, "c5"),
        posted(fp6, "c6"),
      ],
    });
    const raw = (db as unknown as { db: Database }).db;
    raw.run("UPDATE findings SET outcome = NULL WHERE repo = ? AND pr = ? AND fingerprint = ?", [
      "owner/name",
      1,
      fp1,
    ]);
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp3, outcome: "question" });
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp4, outcome: "accepted" });
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp5, outcome: "rejected" });
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp6, outcome: "instruction" });
    const open = db.listOpenFindings("owner/name", 1);
    expect(new Set(open.map((finding) => finding.fingerprint))).toEqual(new Set([fp1, fp2, fp3]));
    expect(open.find((finding) => finding.fingerprint === fp1)?.current_blob).toBe("a".repeat(40));
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp2 })?.current_blob).toBeNull();
    db.startRun({ id: "fix-check-repost", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "2".repeat(40),
      summary_comment_id: "summary-2",
      run_id: "fix-check-repost",
      findings: [posted(fp1, "c1-repost")],
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })?.current_blob).toBe(
      "a".repeat(40),
    );
    db.updateFixCheckLocation({
      repo: "owner/name",
      pr: 1,
      fingerprint: fp1,
      current_line: 9,
      current_path: "src/moved.ts",
      current_sha: "2".repeat(40),
      current_blob: "b".repeat(40),
    });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })).toMatchObject({
      line: 1,
      current_line: 9,
      current_path: "src/moved.ts",
      current_sha: "2".repeat(40),
      current_blob: "b".repeat(40),
      fix_notified: false,
    });
    db.setFixNotified({ repo: "owner/name", pr: 1, fingerprint: fp1 });
    db.setFixNotified({ repo: "owner/name", pr: 1, fingerprint: fp1 });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })?.fix_notified).toBe(true);
    const effect = JSON.stringify({ kind: "still_present_reply", sha: "2".repeat(40) });
    db.setFixPendingEffect({ repo: "owner/name", pr: 1, fingerprint: fp1, effect });
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })?.fix_pending_effect).toBe(
      effect,
    );
    db.setFixPendingEffect({ repo: "owner/name", pr: 1, fingerprint: fp1, effect: null });
    expect(
      db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })?.fix_pending_effect,
    ).toBeNull();
    expect(
      db.updateFindingOutcomeIfEligible({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp1,
        outcome: "fixed",
        from: ["open"],
      }),
    ).toBe(true);
    expect(
      db.updateFindingOutcomeIfEligible({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp2,
        outcome: "fixed",
        from: ["open"],
      }),
    ).toBe(true);
    expect(
      db.updateFindingOutcomeIfEligible({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp2,
        outcome: "fixed",
        from: ["open"],
      }),
    ).toBe(false);
    expect(
      db.updateFindingOutcomeIfEligible({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp3,
        outcome: "fixed",
        from: ["question"],
      }),
    ).toBe(true);
    expect(
      db.updateFindingOutcomeIfEligible({
        repo: "owner/name",
        pr: 1,
        fingerprint: fp5,
        outcome: "fixed",
        from: ["open", "question"],
      }),
    ).toBe(false);
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp5 })?.outcome).toBe("rejected");
  } finally {
    db.close();
  }
});

test("run events are isolated, ordered, bounded, and durable across reopen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-events-"));
  const path = join(dir, "state.db");
  const event = (run_id: string, type: OutputEvent["type"]): OutputEvent =>
    ({
      type,
      ts: "2026-09-06T00:00:00.000Z",
      run_id,
      ...(type === "run.started"
        ? {
            mode: "branch",
            repo: "owner/repo",
            profile: "standard",
            reason: "test",
            plan: {
              chunks: 1,
              reviewers: [],
              samples: { correctness: 0, guidelines: 0, security: 0 },
              review_runs: 0,
            },
          }
        : { stage: "static" }),
    }) as OutputEvent;
  try {
    const db = await StateDb.open(path);
    db.appendOutputEvent(event("run-a", "run.started"));
    db.appendOutputEvent(event("run-b", "run.started"));
    db.appendOutputEvent(event("run-a", "stage.started"));
    db.appendOutputEvent(event("run-a", "stage.completed"));
    expect(db.listOutputEvents("run-a").map(({ sequence }) => sequence)).toEqual([1, 2, 3]);
    expect(db.listOutputEvents("run-a", { after: 1, limit: 1 }).map(({ sequence }) => sequence)).toEqual([2]);
    expect(db.listOutputEvents("run-b")).toHaveLength(1);
    expect(() => db.listOutputEvents("run-a", { after: -1 })).toThrow("invalid event sequence");
    expect(() => db.listOutputEvents("run-a", { limit: 0 })).toThrow("invalid event limit");
    expect(() => db.listOutputEvents("run-a", { limit: 1001 })).toThrow("invalid event limit");
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.listOutputEvents("run-a")).toEqual([
      { sequence: 1, event: event("run-a", "run.started") },
      { sequence: 2, event: event("run-a", "stage.started") },
      { sequence: 3, event: event("run-a", "stage.completed") },
    ]);
    expect(reopened.listOutputEvents("run-b")).toEqual([
      { sequence: 1, event: event("run-b", "run.started") },
    ]);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("output event persistence validates documentation before sequencing and round-trips valid DTOs", async () => {
  const db = await StateDb.open(":memory:");
  const documentation = {
    schema_version: 1 as const,
    enabled: true,
    citations: [
      {
        finding_id: "finding",
        candidate_id: "candidate",
        group_id: "group",
        digest: "digest",
        receipt_digest: "receipt",
        claims: [{ claim_id: "claim", evidence_id: "evidence" }],
      },
    ],
    evidence: [
      {
        evidence_id: "evidence",
        source_id: "source",
        library_id: "library",
        version: "1",
        excerpt: "safe excerpt",
        content_sha256: "hash",
        retrieved_at: iso,
      },
    ],
    omitted: { citations: 0, evidence: 0 },
  };
  const event = {
    type: "documentation.updated" as const,
    ts: iso,
    run_id: "documentation-state",
    documentation,
  };
  try {
    db.appendOutputEvent(event);
    expect(db.listOutputEvents(event.run_id)).toEqual([{ sequence: 1, event }]);
    expect(() =>
      db.appendOutputEvent({ ...event, documentation: { ...documentation, error: "raw response" } } as never),
    ).toThrow("invalid documentation output");
    expect(db.listOutputEvents(event.run_id)).toHaveLength(1);
  } finally {
    db.close();
  }
});

// biome-ignore format: preserves focused lock-capability test assertions.
test("TUI journal applies and undoes local outcomes with CAS", async () => withTestLearningStore(async (store) => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "tui-run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", posted(fp1).finding, "question");
    const request = {
      requestId: "request-1",
      sessionId: "session-a",
      runId: "tui-run",
      findingId: fp1,
      author: "matt",
      outcome: "accepted" as const,
      expectedRevision: 0,
      request: { source: "tui" },
      learningStorePath: store.path,
    };
    const prepared = await withTestLearningLock(store, (locked) => db.prepareTuiAction(request, locked));
    if (!prepared.actionId) throw new Error("missing action id");
    const actionId = prepared.actionId;
    expect(prepared.status).toBe("pending");
    expect(await withTestLearningLock(store, (locked) => db.prepareTuiAction(request, locked))).toMatchObject({ status: "pending", actionId });
    expect(db.listPendingTuiActions("owner/name")).toHaveLength(1);
    const applyClaim = await withTestLearningLock(store, (locked) => db.claimTuiAction(actionId, locked));
    if (!applyClaim) throw new Error("missing apply claim");
    expect(db.recordTuiLearning(actionId, applyClaim, { id: "L-1" })).toMatchObject({ status: "pending" });
    expect(await withTestLearningLock(store, (locked) => db.commitTuiAction(actionId, applyClaim, locked))).toMatchObject({
      status: "committed",
      revision: 1,
    });
    expect(db.recallOutcomes("owner/name", ["src/a.ts"], 1)[0]?.text).toContain("Outcome: accepted");
    expect(db.listPendingTuiActions("owner/name")[0]?.learning_json).toContain("L-1");
    const undo = await withTestLearningLock(store, (locked) => db.prepareTuiUndo(actionId, "session-b", 1, locked));
    expect(undo).toMatchObject({ status: "pending" });
    if (!undo.claimToken) throw new Error("missing undo claim");
    expect(await withTestLearningLock(store, (locked) => db.commitTuiUndo(actionId, undo.claimToken, locked))).toMatchObject({ status: "committed", revision: 2 });
    expect(db.recallOutcomes("owner/name", ["src/a.ts"], 1)[0]?.text).toContain("Outcome: question");
    const second = await withTestLearningLock(store, (locked) => db.prepareTuiAction({ ...request, requestId: "request-2", expectedRevision: 2 }, locked));
    if (!second.actionId) throw new Error("missing second action id");
    const secondActionId = second.actionId;
    const secondClaim = await withTestLearningLock(store, (locked) => db.claimTuiAction(secondActionId, locked));
    if (!secondClaim) throw new Error("missing second claim");
    expect(await withTestLearningLock(store, (locked) => db.commitTuiAction(secondActionId, secondClaim, locked))).toMatchObject({
      status: "committed",
      revision: 3,
    });
    db.retainOutcome("owner/name", posted(fp1).finding, "accepted");
    expect(await withTestLearningLock(store, (locked) => db.prepareTuiUndo(secondActionId, "session-c", 3, locked))).toMatchObject({
      status: "conflict",
      revision: 4,
    });
    expect(db.listOutputEvents("tui-run")).toEqual([]);
  } finally {
    db.close();
  }
}));

// biome-ignore format: preserves focused lock-capability test assertions.
test("TUI reservations preserve immutable requests and human outcome authority", async () => withTestLearningStore(async (store) => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "journal-run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", posted(fp2).finding, "question");
    const request = {
      requestId: "immutable-1",
      sessionId: "session-a",
      runId: "journal-run",
      findingId: fp2,
      author: "matt",
      outcome: "accepted" as const,
      expectedRevision: 0,
      request: { b: 2, a: 1 },
      learningStorePath: store.path,
    };
    const prepared = await withTestLearningLock(store, (locked) => db.prepareTuiAction(request, locked));
    if (!prepared.actionId) throw new Error("missing action id");
    const actionId = prepared.actionId;
    expect(
      await withTestLearningLock(store, (locked) =>
        db.prepareTuiAction({ ...request, request: { a: 1, b: 2 } }, locked),
      ),
    ).toMatchObject({
      status: "pending",
      actionId: prepared.actionId,
      request: { request: { a: 1, b: 2 } },
    });
    expect(
      await withTestLearningLock(store, (locked) =>
        db.prepareTuiAction({ ...request, requestId: "immutable-2" }, locked),
      ),
    ).toMatchObject({ status: "conflict", error: "target busy" });
    expect(
      await withTestLearningLock(store, (locked) =>
        db.prepareTuiAction({ ...request, request: { a: 9 } }, locked),
      ),
    ).toMatchObject({ status: "conflict", error: "request id reused with different request" });
    expect(
      db.updateFindingOutcome({ repo: "owner/name", pr: 0, fingerprint: fp2, outcome: "question" }),
    ).toEqual({ status: "conflict", revision: 0 });
    const claim = await withTestLearningLock(store, (locked) => db.claimTuiAction(actionId, locked));
    if (!claim) throw new Error("missing claim");
    expect(await withTestLearningLock(store, (locked) => db.abortTuiAction(actionId, claim, locked))).toMatchObject({
      status: "failed",
      actionId: prepared.actionId,
    });
    expect(
      db.updateFindingOutcome({ repo: "owner/name", pr: 0, fingerprint: fp2, outcome: "accepted" }),
    ).toEqual({ status: "updated", revision: 1 });
    expect(
      db.updateFindingOutcome({ repo: "owner/name", pr: 0, fingerprint: fp2, outcome: "accepted" }),
    ).toEqual({ status: "updated", revision: 2 });
    expect(db.listTuiFindingsForRepo("owner/name")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fingerprint: fp2,
          outcome: "accepted",
          outcome_revision: 2,
          outcome_action_id: null,
        }),
      ]),
    );
  } finally {
    db.close();
  }
}));

test("state db keeps every outcome in all-outcomes listing", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "outcomes", repo: "owner/name", mode: "branch" });
    for (const [fingerprint, value] of [
      [fp1, "open"],
      [fp2, "fixed"],
      [fp3, "accepted"],
      ["d".repeat(40), "rejected"],
      ["e".repeat(40), "question"],
      ["f".repeat(40), "instruction"],
    ] as const)
      db.retainOutcome("owner/name", posted(fingerprint).finding, value);
    expect(
      db
        .listTuiFindingsForRepo("owner/name")
        .map((row) => row.outcome)
        .sort(),
    ).toEqual(["accepted", "fixed", "instruction", "open", "question", "rejected"]);
    expect(
      db.updateFindingOutcome({
        repo: "owner/name",
        pr: 0,
        fingerprint: "d".repeat(40),
        outcome: "rejected",
      }),
    ).toMatchObject({ status: "updated", revision: 1 });
  } finally {
    db.close();
  }
});

// biome-ignore format: preserves focused lock-capability test assertions.
test("TUI rejected journal requires learning and release remains terminal", async () => withTestLearningStore(async (store) => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "reject-run", repo: "owner/name", mode: "branch" });
    db.retainOutcome("owner/name", posted(fp3).finding, "question");
    const receipt = await withTestLearningLock(store, (locked) =>
      db.prepareTuiAction(
        {
          requestId: "reject-1",
          sessionId: "s",
          runId: "reject-run",
          findingId: fp3,
          author: "matt",
          outcome: "rejected",
          expectedRevision: 0,
          learningStorePath: store.path,
        },
        locked,
      ),
    );
    if (!receipt.actionId) throw new Error("missing action id");
    const actionId = receipt.actionId;
    const claim = await withTestLearningLock(store, (locked) => db.claimTuiAction(actionId, locked));
    if (!claim) throw new Error("missing claim");
    expect(await withTestLearningLock(store, (locked) => db.commitTuiAction(actionId, claim, locked))).toMatchObject({
      status: "failed",
      error: "learning snapshot required before rejected outcome",
    });
    expect(db.listPendingTuiActions("owner/name")).toHaveLength(1);
    expect(db.recordTuiLearning(actionId, claim, { id: "L-reject" })).toMatchObject({
      status: "pending",
    });
    expect(await withTestLearningLock(store, (locked) => db.commitTuiAction(actionId, claim, locked))).toMatchObject({
      status: "committed",
      revision: 1,
    });
    expect(await withTestLearningLock(store, (locked) => db.abortTuiAction(actionId, "gone", locked))).toMatchObject({ status: "conflict" });
    const released = await withTestLearningLock(store, (locked) =>
      db.prepareTuiAction(
        {
          requestId: "release-1",
          sessionId: "s",
          runId: "reject-run",
          findingId: fp3,
          author: "matt",
          outcome: "accepted",
          expectedRevision: 1,
          learningStorePath: store.path,
        },
        locked,
      ),
    );
    if (!released.actionId) throw new Error("missing release action id");
    const releasedActionId = released.actionId;
    const releaseClaim = await withTestLearningLock(store, (locked) => db.claimTuiAction(releasedActionId, locked));
    if (!releaseClaim) throw new Error("missing release claim");
    expect(await withTestLearningLock(store, (locked) => db.abortTuiAction(releasedActionId, releaseClaim, locked))).toMatchObject({ status: "failed" });
    expect(await withTestLearningLock(store, (locked) => db.abortTuiAction(releasedActionId, releaseClaim, locked))).toMatchObject({ status: "conflict" });
    expect(
      await withTestLearningLock(store, (locked) =>
        db.prepareTuiAction(
          {
            requestId: "release-2",
            sessionId: "s",
            runId: "reject-run",
            findingId: fp3,
            author: "matt",
            outcome: "accepted",
            expectedRevision: 1,
            learningStorePath: store.path,
          },
          locked,
        ),
      ),
    ).toMatchObject({ status: "pending" });
  } finally {
    db.close();
  }
}));

// biome-ignore format: preserves focused lock-capability test assertions.
test("reopened coordinator rotates persisted TUI claims and fences old tokens", async () => withTestLearningStore(async (store) => {
  const dir = await mkdtemp(join(tmpdir(), "revu-tui-claim-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "claim-run", repo: "owner/name", mode: "branch" });
    initial.retainOutcome("owner/name", posted(fp1).finding, "open");
    const prepared = await withTestLearningLock(store, (locked) =>
      initial.prepareTuiAction(
        {
          requestId: "claim-request",
          sessionId: "session",
          runId: "claim-run",
          findingId: fp1,
          author: "matt",
          outcome: "accepted",
          expectedRevision: 0,
          learningStorePath: store.path,
        },
        locked,
      ),
    );
    if (!prepared.actionId) throw new Error("missing action id");
    const actionId = prepared.actionId;
    const oldToken = await withTestLearningLock(store, (locked) => initial.claimTuiAction(actionId, locked, "00000000-0000-4000-8000-000000000001"));
    expect(oldToken).toBe("00000000-0000-4000-8000-000000000001");
    initial.close();

    const reopened = await StateDb.open(path);
    const newToken = await withTestLearningLock(store, (locked) => reopened.claimTuiAction(actionId, locked, "00000000-0000-4000-8000-000000000002"));
    expect(newToken).toBe("00000000-0000-4000-8000-000000000002");
    expect(await withTestLearningLock(store, (locked) => reopened.abortTuiAction(actionId, "00000000-0000-4000-8000-000000000001", locked))).toMatchObject({
      status: "conflict",
    });
    expect(await withTestLearningLock(store, (locked) => reopened.abortTuiAction(actionId, "00000000-0000-4000-8000-000000000002", locked))).toMatchObject({
      status: "failed",
    });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}));

test("state db repairs legacy finding outcome columns", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    db.startRun({ id: "legacy", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "legacy",
      run_id: "legacy",
      findings: [posted(fp1)],
    });
    db.updateFindingOutcome({ repo: "owner/name", pr: 1, fingerprint: fp1, outcome: "accepted" });
    db.close();
    const raw = new Database(path);
    raw.exec(
      "ALTER TABLE findings DROP COLUMN outcome_revision; ALTER TABLE findings DROP COLUMN outcome_action_id; PRAGMA user_version = 19",
    );
    raw.close();
    const reopened = await StateDb.open(path);
    expect(reopened.getTuiFinding({ runId: "legacy", findingId: fp1 })).toMatchObject({
      outcome: "accepted",
      outcome_revision: 0,
      outcome_action_id: null,
    });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db stores immutable run inputs without a runs row", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-run-input-"));
  const path = join(dir, "state.db");
  try {
    const input = recordedInput();
    const db = await StateDb.open(path);
    const { digest } = db.putRunInput("input-1", input);
    expect(db.putRunInput("input-1", input)).toEqual({ digest });
    expect(db.getRunInput("input-1", "OWNER/NAME", digest)).toEqual(input);
    expect(db.getRunInput("other", "owner/name", digest)).toBeNull();
    expect(db.getRunInput("input-1", "other/name", digest)).toBeNull();
    expect(db.getRunInput("input-1", "owner/name", "0".repeat(64))).toBeNull();
    expect(() => db.putRunInput("input-1", recordedInput("different"))).toThrow(/run input conflict/);
    const unsafe = recordedInput();
    const [unsafeChunk] = unsafe.chunks;
    if (!unsafeChunk) throw new Error("missing unsafe chunk");
    unsafeChunk.source.changed_files = ["../a.ts"];
    expect(() => db.putRunInput("unsafe", unsafe)).toThrow(/invalid recorded run input/);
    db.close();
    const reopened = await StateDb.open(path);
    expect(reopened.getRunInput("input-1", "owner/name", digest)).toEqual(input);
    reopened.deleteRunInput("input-1");
    expect(reopened.getRunInput("input-1", "owner/name", digest)).toBeNull();
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("run input recordability preflight validates availability and bounds without writes", async () => {
  const db = await StateDb.open(":memory:");
  const raw = (db as unknown as { db: Database }).db;
  const count = () => (raw.query("SELECT count(*) AS n FROM run_inputs").get() as { n: number }).n;
  try {
    const input = recordedInput();
    db.assertRunInputRecordable("preflight", input);
    db.assertRunInputRecordable("preflight", input);
    expect(count()).toBe(0);
    expect(() => db.assertRunInputRecordable("bad\n", input)).toThrow();
    const unsafe = recordedInput();
    const unsafeChunk = unsafe.chunks[0];
    if (!unsafeChunk) throw new Error("missing fixture chunk");
    unsafeChunk.source.changed_files = ["../a.ts"];
    expect(() => db.assertRunInputRecordable("unsafe", unsafe)).toThrow(/invalid recorded run input/);
    expect(() => db.assertRunInputRecordable("large", recordedInput("x".repeat(8_000_001)))).toThrow();
    expect(count()).toBe(0);
    db.startRun({ id: "expired", repo: "owner/name", mode: "branch" });
    raw.run("INSERT INTO artifact_expiry(run_id, artifact, expired_at) VALUES (?, ?, ?)", [
      "expired",
      "run_inputs",
      new Date().toISOString(),
    ]);
    expect(() => db.assertRunInputRecordable("expired", input)).toThrow(/expired/);
    expect(count()).toBe(0);
    const { digest } = db.putRunInput("existing", input);
    expect(() => db.assertRunInputRecordable("existing", input)).toThrow(/run input conflict/);
    expect(() => db.assertRunInputRecordable("existing", recordedInput("different"))).toThrow(
      /run input conflict/,
    );
    expect(count()).toBe(1);
    expect(db.getRunInput("existing", "owner/name", digest)).toEqual(input);
  } finally {
    db.close();
  }
});

test("state db rejects corrupt and oversized run inputs", async () => {
  const db = await StateDb.open(":memory:");
  try {
    const input = recordedInput();
    const { digest } = db.putRunInput("input-corrupt", input);
    const raw = (db as unknown as { db: Database }).db;
    raw.run("UPDATE run_inputs SET payload_json = ? WHERE run_id = ?", ["{", "input-corrupt"]);
    expect(() => db.getRunInput("input-corrupt", "owner/name", digest)).toThrow(/corrupt run input/);
    raw.run("UPDATE run_inputs SET payload_json = ? WHERE run_id = ?", [
      JSON.stringify({ ...input, chunks: [] }),
      "input-corrupt",
    ]);
    expect(() => db.getRunInput("input-corrupt", "owner/name", digest)).toThrow(/corrupt run input/);
    const template = recordedInput();
    const exact = recordedInput("x".repeat(8_000_000 - Buffer.byteLength(JSON.stringify(template))));
    expect(Buffer.byteLength(JSON.stringify(exact))).toBe(8_000_000);
    expect(db.putRunInput("input-max", exact).digest).toHaveLength(64);
    expect(() =>
      db.putRunInput(
        "input-large",
        recordedInput("x".repeat(8_000_001 - Buffer.byteLength(JSON.stringify(template)))),
      ),
    ).toThrow(/too large/);
  } finally {
    db.close();
  }
});

test("state db creates run input storage independent of schema version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-run-input-migrate-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.close();
    for (const version of [19, 20]) {
      const raw = new Database(path);
      raw.exec(`DROP TABLE run_inputs; PRAGMA user_version = ${version}`);
      raw.close();
      const db = await StateDb.open(path);
      const cols = (db as unknown as { db: Database }).db.query("PRAGMA table_info(run_inputs)").all() as {
        name: string;
      }[];
      expect(cols.map((col) => col.name)).toEqual(["run_id", "repo", "digest", "payload_json", "created_at"]);
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// biome-ignore format: preserves migration schema assertions.
test("state db rebuilds legacy NOT NULL findings regardless of user version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-findings-rebuild-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "legacy-post", repo: "owner/name", pr: 7, mode: "pr" });
    initial.recordSuccessfulPost({ repo: "owner/name", pr: 7, head_sha: "1".repeat(40), summary_comment_id: "summary", run_id: "legacy-post", findings: [posted(fp1, "comment-1")] });
    initial.close();
    const raw = new Database(path);
    raw.exec([
      "PRAGMA foreign_keys = OFF", "BEGIN", "CREATE TABLE findings_new (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, current_line INTEGER, current_path TEXT, current_sha TEXT, fix_notified INTEGER NOT NULL DEFAULT 0, fix_pending_effect TEXT, outcome_revision INTEGER NOT NULL DEFAULT 0, outcome_action_id TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number))", "INSERT INTO findings_new(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id) SELECT fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id FROM findings", "DROP TABLE findings", "ALTER TABLE findings_new RENAME TO findings", "CREATE INDEX findings_repo_outcome_idx ON findings(repo, outcome)", "PRAGMA user_version = 21", "COMMIT", "PRAGMA foreign_keys = ON",
    ].join(";"));
    raw.close();

    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    expect(migratedRaw.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 1 });
    expect(migratedRaw.query("SELECT comment_id, thread_id, outcome_revision FROM findings").get()).toEqual({ comment_id: "comment-1", thread_id: "comment-1-t", outcome_revision: 0 });
    expect((migratedRaw.query("PRAGMA table_info(findings)").all() as { name: string; notnull: number; pk: number }[]).find((column) => column.name === "comment_id")?.notnull).toBe(0);
    expect((migratedRaw.query("PRAGMA table_info(findings)").all() as { name: string; pk: number }[]).filter((column) => column.pk).sort((a, b) => a.pk - b.pk).map((column) => column.name)).toEqual(["repo", "pr", "fingerprint"]);
    expect(migratedRaw.query("PRAGMA foreign_key_list(findings)").all()).toEqual(expect.arrayContaining([expect.objectContaining({ table: "prs", from: "repo", to: "repo" })]));
    expect((migratedRaw.query("PRAGMA index_list(findings)").all() as { name: string }[]).some((index) => index.name === "findings_repo_outcome_idx")).toBe(true);
    expect(migratedRaw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(migrated.diagnostics().foreignKeys).toBe(1);
    migrated.close();
    const reopened = await StateDb.open(path);
    expect((reopened as unknown as { db: Database }).db.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 1 });
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// biome-ignore format: preserves schema-shape assertions.
test("state db leaves current nullable findings intact and rejects NOT NULL verification", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-findings-current-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "current-post", repo: "owner/name", pr: 8, mode: "pr" });
    initial.recordSuccessfulPost({ repo: "owner/name", pr: 8, head_sha: "2".repeat(40), summary_comment_id: "summary", run_id: "current-post", findings: [posted(fp2, "comment-2")] });
    const initialRaw = (initial as unknown as { db: Database }).db;
    initialRaw.exec("CREATE INDEX findings_no_rebuild_probe ON findings(file)");
    const roots = initialRaw.query("SELECT name, rootpage FROM sqlite_schema WHERE name IN ('findings', 'findings_repo_outcome_idx') ORDER BY name").all();
    initial.close();
    const reopened = await StateDb.open(path);
    expect((reopened as unknown as { db: Database }).db.query("SELECT name, rootpage FROM sqlite_schema WHERE name IN ('findings', 'findings_repo_outcome_idx') ORDER BY name").all()).toEqual(roots);
    expect(reopened.postedFingerprints("owner/name", 8)).toEqual(new Set([fp2]));
    expect(((reopened as unknown as { db: Database }).db.query("PRAGMA index_list(findings)").all() as { name: string }[]).some((index) => index.name === "findings_no_rebuild_probe")).toBe(true);
    const raw = (reopened as unknown as { db: Database }).db;
    raw.exec("CREATE TABLE findings_bad (repo TEXT NOT NULL, pr INTEGER NOT NULL, fingerprint TEXT NOT NULL, comment_id TEXT NOT NULL, PRIMARY KEY(repo, pr, fingerprint)); DROP TABLE findings; ALTER TABLE findings_bad RENAME TO findings");
    expect(() => (reopened as unknown as { verifySchema(): void }).verifySchema()).toThrow("findings.comment_id must be nullable, run migration");
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state readers separate local outcomes from posted GitHub findings", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "local-reader", repo: "owner/name", mode: "branch" });
    db.appendOutputEvent({
      type: "finding.added",
      ts: iso,
      run_id: "local-reader",
      finding: posted(fp1).finding,
    });
    db.retainOutcome("owner/name", posted(fp1).finding, "accepted");
    db.startRun({ id: "posted-reader", repo: "owner/name", pr: 1, mode: "pr" });
    db.recordSuccessfulPost({
      repo: "owner/name",
      pr: 1,
      head_sha: "1".repeat(40),
      summary_comment_id: "summary",
      run_id: "posted-reader",
      findings: [posted(fp1, "comment-1")],
    });

    expect(db.postedFingerprints("owner/name", 1)).toEqual(new Set([fp1]));
    expect(db.listOpenFindings("owner/name", 1).map((row) => row.comment_id)).toEqual(["comment-1"]);
    expect(db.lookupFeedbackState({ repo: "owner/name", pr: 1, fingerprint: fp1 })?.comment_id).toBe(
      "comment-1",
    );
    expect(db.listTuiFindings("local-reader")).toMatchObject([
      { pr: 0, fingerprint: fp1, outcome: "accepted" },
    ]);
    expect(db.getTuiFinding({ runId: "local-reader", findingId: fp1 })).toMatchObject({
      pr: 0,
      fingerprint: fp1,
      outcome: "accepted",
    });
    expect(
      db.recallOutcomes("owner/name", ["src/a.ts"], 10).some((row) => row.text.includes("Outcome: accepted")),
    ).toBe(true);
  } finally {
    db.close();
  }
});

// biome-ignore format: preserves writer constraint assertions.
test("local finding writers keep NULL comment IDs and surface constraints", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "local-run", repo: "owner/name", mode: "branch" });
    db.appendOutputEvent({ type: "finding.added", ts: iso, run_id: "local-run", finding: posted(fp3).finding });
    expect(db.getTuiFinding({ runId: "local-run", findingId: fp3 })).toMatchObject({ fingerprint: fp3, outcome_revision: 0 });
    expect(db.getTuiFinding({ runId: "local-run", findingId: fp3 })).toMatchObject({ fingerprint: fp3 });
    const raw = (db as unknown as { db: Database }).db;
    expect(raw.query("SELECT comment_id FROM findings WHERE repo = ? AND pr = 0 AND fingerprint = ?").get("owner/name", fp3)).toEqual({ comment_id: null });
    db.retainOutcome("owner/name", posted(fp1).finding, "accepted");
    expect(raw.query("SELECT comment_id, outcome, outcome_revision FROM findings WHERE repo = ? AND pr = 0 AND fingerprint = ?").get("owner/name", fp1)).toEqual({ comment_id: null, outcome: "accepted", outcome_revision: 0 });
    db.retainOutcome("owner/name", posted(fp1).finding, "rejected");
    expect(raw.query("SELECT comment_id, outcome, outcome_revision FROM findings WHERE repo = ? AND pr = 0 AND fingerprint = ?").get("owner/name", fp1)).toEqual({ comment_id: null, outcome: "rejected", outcome_revision: 1 });
    db.startRun({ id: "posted-run", repo: "owner/name", pr: 1, mode: "pr" });
    expect(() =>
      db.recordSuccessfulPost({
        repo: "owner/name",
        pr: 1,
        head_sha: "1".repeat(40),
        summary_comment_id: "summary",
        run_id: "posted-run",
        findings: [{ ...posted(fp2), comment_id: "" }],
      }),
    ).toThrow("comment_id");
    raw.exec(`CREATE TRIGGER findings_insert_fail BEFORE INSERT ON findings WHEN NEW.fingerprint = '${fp2}' BEGIN SELECT RAISE(ABORT, 'unrelated constraint'); END`);
    db.appendOutputEvent({ type: "finding.added", ts: iso, run_id: "local-run", finding: posted(fp2).finding });
    expect(() => db.getTuiFinding({ runId: "local-run", findingId: fp2 })).toThrow("unrelated constraint");
  } finally {
    db.close();
  }
});

// biome-ignore format: preserves rollback assertions for the legacy schema rebuild.
test("state db rolls back a legacy findings rebuild with invalid foreign keys", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-findings-invalid-fk-"));
  const path = join(dir, "state.db");
  try {
    const initial = await StateDb.open(path);
    initial.startRun({ id: "invalid-fk", repo: "owner/name", pr: 9, mode: "pr" });
    initial.recordSuccessfulPost({ repo: "owner/name", pr: 9, head_sha: "3".repeat(40), summary_comment_id: "summary", run_id: "invalid-fk", findings: [posted(fp3, "comment-3")] });
    initial.close();
    const raw = new Database(path);
    raw.exec([
      "PRAGMA foreign_keys = OFF", "BEGIN", "CREATE TABLE findings_new (fingerprint TEXT NOT NULL, repo TEXT NOT NULL, pr INTEGER NOT NULL, file TEXT NOT NULL, line INTEGER NOT NULL, rule_id TEXT, severity TEXT NOT NULL, comment_id TEXT NOT NULL, thread_id TEXT, last_seen_comment_id TEXT, posted_at TEXT, outcome TEXT, outcome_at TEXT, learning_id TEXT, last_seen_at TEXT, current_line INTEGER, current_path TEXT, current_sha TEXT, fix_notified INTEGER NOT NULL DEFAULT 0, fix_pending_effect TEXT, outcome_revision INTEGER NOT NULL DEFAULT 0, outcome_action_id TEXT, PRIMARY KEY(repo, pr, fingerprint), FOREIGN KEY(repo, pr) REFERENCES prs(repo, number))", "INSERT INTO findings_new(fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id) SELECT fingerprint, repo, pr, file, line, rule_id, severity, comment_id, thread_id, last_seen_comment_id, posted_at, outcome, outcome_at, learning_id, last_seen_at, current_line, current_path, current_sha, fix_notified, fix_pending_effect, outcome_revision, outcome_action_id FROM findings", "DROP TABLE findings", "ALTER TABLE findings_new RENAME TO findings", "CREATE INDEX findings_repo_outcome_idx ON findings(repo, outcome)", "DELETE FROM prs WHERE repo = 'owner/name' AND number = 9", "COMMIT", "PRAGMA foreign_keys = ON",
    ].join(";"));
    raw.close();

    await expect(StateDb.open(path)).rejects.toThrow("findings rebuild foreign key check failed");
    const afterFailure = new Database(path);
    expect((afterFailure.query("PRAGMA table_info(findings)").all() as { name: string; notnull: number }[]).find((column) => column.name === "comment_id")?.notnull).toBe(1);
    expect(afterFailure.query("SELECT COUNT(*) AS n FROM findings").get()).toEqual({ n: 1 });
    expect((afterFailure.query("PRAGMA index_list(findings)").all() as { name: string }[]).some((index) => index.name === "findings_repo_outcome_idx")).toBe(true);
    expect(afterFailure.query("SELECT name FROM sqlite_master WHERE name = 'findings_new'").all()).toEqual([]);
    afterFailure.exec("INSERT INTO prs(repo, number, updated_at) VALUES ('owner/name', 9, '2026-01-01T00:00:00.000Z')");
    afterFailure.close();

    const migrated = await StateDb.open(path);
    expect(migrated.diagnostics().foreignKeys).toBe(1);
    migrated.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

const cachedTaskId = "task-0";
const cachedTaskIds = [cachedTaskId];
const rawCachedFinding: Finding = {
  id: "raw-candidate",
  source: "correctness",
  kind: "bug",
  severity: "high",
  file: "src/a.ts",
  line: 1,
  title: "t",
  body: "b",
  confidence: 1,
  verdict: "real",
  verifier_reason: "ok",
  seen_in: { count: 1, total: 1 },
};
const {
  id: _rawId,
  line: _rawLine,
  end_line: _rawEndLine,
  seen_in: _rawSeenIn,
  ...cachedFinding
} = rawCachedFinding;
const cachedCandidate: CachedGroup["candidates"][number] = {
  canonical_finding_id: "canonical-candidate",
  finding: cachedFinding,
  anchor: { file: "src/a.ts", hunk_hash: "d".repeat(64), hunk_start: 1, line_offset: 0 },
  samples: [0],
  disposition: { source: "runner", verdict: "real", reason: "ok" },
  retained: true,
  contributors: [rawCachedFinding.id],
};
const cachedGroup = (candidates: CachedGroup["candidates"] = []): CachedGroup => {
  const policyDigest = documentationPolicyDigest();
  return {
    version: CHUNK_CACHE_FORMAT_VERSION,
    sample_count: cachedTaskIds.length,
    candidates,
    documentation: {
      policy_digest: policyDigest,
      inventory_prompt_digest: policyDigest,
      task_ids: cachedTaskIds,
      zero_candidates: candidates.length === 0,
      candidates: candidates.map((candidate, index) => ({
        candidate_id: `documentation-${index}`,
        group_id: inventoryGroupId(rawCachedFinding),
        canonical_finding_id: candidate.canonical_finding_id ?? "",
        digest: documentationCandidateDigest(rawCachedFinding),
        receipt_digest: documentationReceiptDigest(rawCachedFinding),
        occurrences: [{ task_id: cachedTaskId, raw_id: rawCachedFinding.id, finding: rawCachedFinding }],
        kind: "repository_only",
        complete: true,
      })),
    },
  };
};
const chunkUsage = { input: 1, cache_read: 2, cache_write: 3, output: 4, reasoning: 5, turns: 6 };
const chunkKeyInput = (): ChunkCacheKeyInput => ({
  repo: "owner/name",
  profile: "deep",
  reviewer: "correctness",
  model: "openai/gpt",
  sample_count: 1,
  rules_hash: "rules",
  learnings_hash: "learnings",
  agents_hash: "agents",
  policy_hash: "policy",
  hunks: [{ file: "src/a.ts", text: "@@ -1 +1 @@\n+x", new_start: 1, new_lines: 1, added_lines: [1] }],
});

test("chunk results create and repair independently of user version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-chunk-results-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    const raw = (db as unknown as { db: Database }).db;
    expect(raw.query("PRAGMA table_info(chunk_results)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: "verified", notnull: 1 })]),
    );
    expect(
      (raw.query("PRAGMA index_list(chunk_results)").all() as { name: string }[]).some(
        (index) => index.name === "chunk_results_repo_created_idx",
      ),
    ).toBe(true);
    db.close();
    const dropped = new Database(path);
    dropped.exec("DROP TABLE chunk_results; PRAGMA user_version = 22");
    dropped.close();
    const repaired = await StateDb.open(path);
    expect(
      (repaired as unknown as { db: Database }).db.query("SELECT COUNT(*) AS n FROM chunk_results").get(),
    ).toEqual({ n: 0 });
    repaired.close();
    const malformed = new Database(path);
    malformed.exec(
      "DROP TABLE chunk_results; CREATE TABLE chunk_results (chunk_key TEXT PRIMARY KEY, repo TEXT); INSERT INTO chunk_results VALUES ('a', 'owner/name'); PRAGMA user_version = 22",
    );
    malformed.close();
    await expect(StateDb.open(path)).rejects.toThrow("invalid chunk_results DDL");
    const after = new Database(path);
    expect(after.query("SELECT COUNT(*) AS n FROM chunk_results").get()).toEqual({ n: 1 });
    after.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chunk results reject malformed shapes without deleting seeded rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-chunk-schema-"));
  const table =
    "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL CHECK (verified IN (0, 1)))";
  const fixtures: [string, string][] = [
    [table.replace("repo TEXT", "repo INTEGER"), "invalid chunk_results DDL"],
    [
      `${table}; DROP INDEX IF EXISTS chunk_results_repo_created_idx; CREATE UNIQUE INDEX chunk_results_repo_created_idx ON chunk_results(repo, created_at)`,
      "invalid chunk_results repo/created index",
    ],
    [
      `${table}; DROP INDEX IF EXISTS chunk_results_repo_created_idx; CREATE INDEX chunk_results_repo_created_idx ON chunk_results(repo, created_at) WHERE repo IS NOT NULL`,
      "invalid chunk_results repo/created index",
    ],
    [
      "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL CHECK(length(chunk_key) = 64))",
      "invalid chunk_results DDL",
    ],
    [
      "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL CHECK (verified IN (0, 1, 2)))",
      "invalid chunk_results DDL",
    ],
    [
      "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL CHECK (verified IN (1)))",
      "invalid chunk_results DDL",
    ],
    [
      "CREATE TABLE chunk_results (chunk_key TEXT NOT NULL PRIMARY KEY, repo TEXT NOT NULL, run_id TEXT NOT NULL, created_at TEXT NOT NULL, findings_json TEXT NOT NULL, usage_json TEXT NOT NULL, verified INTEGER NOT NULL /* CHECK (verified IN (0, 1)) */)",
      "invalid chunk_results DDL",
    ],
  ];
  try {
    for (const [index, [schema, message]] of fixtures.entries()) {
      const path = join(dir, `${index}.db`);
      const initial = await StateDb.open(path);
      initial.close();
      const raw = new Database(path);
      raw.exec(
        `DROP TABLE chunk_results; ${schema}; INSERT INTO chunk_results VALUES ('${"a".repeat(64)}', 'owner/name', 'seed', '${iso}', '{}', '{}', 1); PRAGMA user_version = 22`,
      );
      raw.close();
      await expect(StateDb.open(path)).rejects.toThrow(message);
      const after = new Database(path);
      expect(after.query("SELECT COUNT(*) AS n FROM chunk_results").get()).toEqual({ n: 1 });
      after.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chunk results round trip, overwrite, TTL, malformed rows, prune, and clear", async () => {
  const db = await StateDb.open(":memory:");
  const key = chunkCacheKey(chunkKeyInput());
  const now = Date.parse(iso);
  try {
    db.putVerifiedChunkResult({
      chunk_key: key,
      repo: "owner/name",
      run_id: "run-1",
      created_at: new Date(now - CHUNK_CACHE_TTL_MS).toISOString(),
      group: cachedGroup(),
      usage: chunkUsage,
    });
    expect(db.getChunkResult("owner/name", key, now)).toMatchObject({
      run_id: "run-1",
      group: cachedGroup(),
      usage: chunkUsage,
    });
    db.putVerifiedChunkResult({
      chunk_key: key,
      repo: "owner/name",
      run_id: "run-2",
      created_at: iso,
      group: cachedGroup([cachedCandidate]),
      usage: { ...chunkUsage, input: 7, first_turn_cache_read: 99 },
    });
    expect(db.getChunkResult("owner/name", key, now)).toMatchObject({
      run_id: "run-2",
      group: cachedGroup([cachedCandidate]),
      usage: { ...chunkUsage, input: 7 },
    });
    const raw = (db as unknown as { db: Database }).db;
    const storedUsage = JSON.parse(
      (
        raw.query("SELECT usage_json FROM chunk_results WHERE chunk_key = ?").get(key) as {
          usage_json: string;
        }
      ).usage_json,
    );
    expect(Object.keys(storedUsage.usage).sort()).toEqual([
      "cache_read",
      "cache_write",
      "input",
      "output",
      "reasoning",
      "turns",
    ]);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    const beforeInvalid = raw
      .query("SELECT run_id, created_at, findings_json, usage_json FROM chunk_results WHERE chunk_key = ?")
      .get(key);
    expect(() =>
      db.putVerifiedChunkResult({
        chunk_key: key,
        repo: "owner/name",
        run_id: "invalid",
        group: { version: 1, sample_count: 1, candidates: [{}] } as CachedGroup,
        usage: chunkUsage,
      }),
    ).toThrow("invalid verified chunk result");
    expect(
      raw
        .query("SELECT run_id, created_at, findings_json, usage_json FROM chunk_results WHERE chunk_key = ?")
        .get(key),
    ).toEqual(beforeInvalid);
    expect(raw.query("SELECT COUNT(*) AS n FROM chunk_results").get()).toEqual({ n: 1 });
    raw.run("UPDATE chunk_results SET verified = 0 WHERE chunk_key = ?", [key]);
    expect(db.getChunkResult("owner/name", key, now)).toBeNull();
    raw.run(
      "UPDATE chunk_results SET verified = 1, created_at = ?, findings_json = ?, usage_json = ? WHERE chunk_key = ?",
      ["invalid", "{}", '{"version":2,"usage":{}}', key],
    );
    expect(db.getChunkResult("owner/name", key, now)).toBeNull();
    db.putVerifiedChunkResult({
      chunk_key: key,
      repo: "owner/name",
      run_id: "run-3",
      created_at: iso,
      group: cachedGroup(),
      usage: chunkUsage,
    });
    raw.run("UPDATE chunk_results SET created_at = ? WHERE chunk_key = ?", [
      new Date(now + 1).toISOString(),
      key,
    ]);
    expect(db.getChunkResult("owner/name", key, now)).toBeNull();
    raw.run("UPDATE chunk_results SET created_at = ? WHERE chunk_key = ?", [
      new Date(now - CHUNK_CACHE_TTL_MS - 1).toISOString(),
      key,
    ]);
    expect(db.getChunkResult("owner/name", key, now)).toBeNull();
    raw.run("UPDATE chunk_results SET created_at = ? WHERE chunk_key = ?", [
      new Date(now).toISOString(),
      key,
    ]);
    expect(db.getChunkResult("owner/name", key, now)).toMatchObject({ run_id: "run-3" });
    expect(db.getChunkResult("other/repo", key, now)).toBeNull();
    expect(() =>
      db.putVerifiedChunkResult({
        chunk_key: "bad",
        repo: "owner/name",
        run_id: "run-3",
        group: cachedGroup(),
        usage: chunkUsage,
      }),
    ).toThrow("invalid chunk key");
    expect(raw.query("SELECT COUNT(*) AS n FROM chunk_results").get()).toEqual({ n: 1 });
    raw.run(
      "INSERT INTO chunk_results(chunk_key, repo, run_id, created_at, findings_json, usage_json, verified) VALUES (?, ?, ?, ?, ?, ?, 1)",
      [
        "f".repeat(64),
        "other/repo",
        "run-3",
        new Date(now - CHUNK_CACHE_TTL_MS - 1).toISOString(),
        JSON.stringify(cachedGroup()),
        JSON.stringify({ version: 1, usage: chunkUsage }),
      ],
    );
    expect(db.pruneChunkResults(new Date(now - CHUNK_CACHE_TTL_MS).toISOString())).toBe(1);
    expect(db.clearChunkResults("owner/name")).toBe(1);
    expect(db.clearChunkResults()).toBe(0);
  } finally {
    db.close();
  }
});

test("chunk key components migration is guarded across baseline and older schemas", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-key-components-migration-"));
  try {
    for (const version of [0, 31]) {
      const path = join(dir, `${version}.db`);
      const seeded = await StateDb.open(path);
      seeded.close();
      const raw = new Database(path);
      raw.exec(`ALTER TABLE chunk_results DROP COLUMN key_components_json; PRAGMA user_version = ${version}`);
      raw.close();
      const migrated = await StateDb.open(path);
      expect(() => (migrated as unknown as { verifySchema(): void }).verifySchema()).not.toThrow();
      expect(
        (
          (migrated as unknown as { db: Database }).db.query("PRAGMA table_info(chunk_results)").all() as {
            name: string;
          }[]
        ).some((column) => column.name === "key_components_json"),
      ).toBe(true);
      migrated.close();
      const reopened = await StateDb.open(path);
      expect(() => (reopened as unknown as { verifySchema(): void }).verifySchema()).not.toThrow();
      reopened.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("chunk key component diagnostics retain newest valid bucket entries and ignore invalid rows", async () => {
  const db = await StateDb.open(":memory:");
  const now = Date.parse(iso);
  const components = (chunk_semantic_id: string, profile = "deep") =>
    chunkCacheKeyComponents(
      { ...chunkKeyInput(), profile, chunk_semantic_id, files: ["src/a.ts"] },
      { policy: "test" },
    );
  const older = components("older");
  const newest = components("newest");
  const other = components("other", "standard");
  try {
    for (const [chunk_key, run_id, created_at, key_components] of [
      ["a".repeat(64), "components-older", new Date(now - 2_000).toISOString(), older],
      ["b".repeat(64), "components-newest", new Date(now - 1_000).toISOString(), newest],
      ["c".repeat(64), "components-other", new Date(now).toISOString(), other],
    ] as const)
      db.putVerifiedChunkResult({
        chunk_key,
        repo: "owner/name",
        run_id,
        created_at,
        group: cachedGroup(),
        usage: chunkUsage,
        key_components,
      });
    const raw = (db as unknown as { db: Database }).db;
    for (const [key, created_at, key_components_json] of [
      ["d".repeat(64), new Date(now).toISOString(), "not json"],
      ["e".repeat(64), new Date(now).toISOString(), `\"${"x".repeat(64 * 1024)}\"`],
      ["f".repeat(64), new Date(now - CHUNK_CACHE_TTL_MS - 1).toISOString(), JSON.stringify(older)],
    ] as Array<[string, string, string]>)
      raw.run(
        "INSERT INTO chunk_results(chunk_key, repo, run_id, created_at, findings_json, usage_json, verified, key_components_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
        [
          key,
          "owner/name",
          "components-invalid",
          created_at,
          JSON.stringify(cachedGroup()),
          JSON.stringify({ version: 1, usage: chunkUsage }),
          key_components_json,
        ],
      );
    expect(db.latestKeyComponentsByBucket("owner/name", now)).toEqual(
      new Map([
        [keyComponentsBucket(newest), newest],
        [keyComponentsBucket(other), other],
      ]),
    );
  } finally {
    db.close();
  }
});

test("run cache diagnostics round trip and retain legacy cache accounting", async () => {
  const db = await StateDb.open(":memory:");
  const cache = {
    status: "partial" as const,
    reason: "some chunks rejected",
    reused: 1,
    total: 3,
    miss_components: { model: 1 },
    rejections: { malformed: 1 },
    written: 2,
    rejected: 1,
  };
  try {
    db.startRun({ id: "cache-partial", repo: "owner/name", mode: "branch" });
    db.finishRun("cache-partial", { cache });
    db.startRun({ id: "cache-legacy", repo: "owner/name", mode: "branch" });
    db.finishRun("cache-legacy", {
      cache: { status: "write_skipped", reason: "legacy", reused: 0, total: 1 },
    });
    expect(db.getRun("cache-partial")?.cache).toEqual(cache);
    expect(db.listRuns()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "cache-partial", cache }),
        expect.objectContaining({
          id: "cache-legacy",
          cache: { status: "write_skipped", reason: "legacy", reused: 0, total: 1 },
        }),
      ]),
    );
    expect(db.runAccounting()).toMatchObject({ cache: { partial: 1, write_skipped: 1 } });
  } finally {
    db.close();
  }
});

// biome-ignore format: benchmark snapshot vectors stay compact.
test("state db persists immutable target bases and nullable automatic metrics", async () => {
  const db = await StateDb.open(":memory:");
  const targetBase = "d".repeat(40);
  const snapshot = (run_id: string, overrides: Partial<PredictionSnapshot> = {}): PredictionSnapshot => ({
    version: 1, run_id, repo: "owner/name", pr: 1, head_sha: "a".repeat(40), tree_sha: "b".repeat(40), base_sha: "c".repeat(40), target_base_sha: targetBase, mode: "pr", scope: "full", captured_at: iso, complete: true, completeness_reasons: [], predictions: [{ fingerprint: fp1, file: "src/a.ts", line: 1, side: "RIGHT", title: "t", body: "b" }], golden_bytes: null, golden_digest: null, ...overrides,
  });
  try {
    for (const id of ["bench-a", "bench-b", "bench-incomplete"]) {
      db.startRun({ id, repo: "owner/name", pr: 1, mode: "pr" });
      db.finishRun(id);
    }
    const first = snapshot("bench-a");
    const digest = db.putBenchmarkSnapshot(first).digest;
    expect(db.putBenchmarkSnapshot(first)).toEqual({ digest });
    expect(db.getBenchmarkSnapshotForRun("bench-a")).toEqual({ snapshot: first, digest });
    expect(() => db.putBenchmarkSnapshot({ ...first, target_base_sha: "e".repeat(40) })).toThrow("benchmark snapshot conflict");
    db.recordBenchmarkSnapshot({ snapshot: snapshot("bench-b"), metrics: { bench_recall: 1, bench_precision: null, bench_coverage: 1, bench_golden_digest: "d".repeat(64), bench_status: "ok" } });
    db.putBenchmarkSnapshot(snapshot("bench-incomplete", { complete: false, completeness_reasons: ["incomplete"] }));
    expect(db.findBenchmarkSnapshot({ repo: "Owner/Name", pr: 1, head_sha: "a".repeat(40), target_base_sha: targetBase })?.snapshot.run_id).toBe("bench-b");
    expect(db.findBenchmarkSnapshot({ repo: "owner/name", pr: 1, head_sha: "a".repeat(40), target_base_sha: "e".repeat(40) })).toBeNull();
    expect(db.getRun("bench-a")).toMatchObject({ bench_recall: null, bench_status: null });
    expect(db.getRun("bench-b")).toMatchObject({ bench_recall: 1, bench_precision: null, bench_status: "ok" });
  } finally {
    db.close();
  }
});

test("state db selects the newest eligible benchmark snapshot in SQL", async () => {
  const db = await StateDb.open(":memory:");
  const targetBase = "d".repeat(40);
  const snapshot = (
    run_id: string,
    captured_at: string,
    overrides: Partial<PredictionSnapshot> = {},
  ): PredictionSnapshot => ({
    version: 1,
    run_id,
    repo: "owner/name",
    pr: 1,
    head_sha: "a".repeat(40),
    tree_sha: "b".repeat(40),
    base_sha: "c".repeat(40),
    target_base_sha: targetBase,
    mode: "pr",
    scope: "full",
    captured_at,
    complete: true,
    completeness_reasons: [],
    predictions: [],
    golden_bytes: null,
    golden_digest: null,
    ...overrides,
  });
  const add = (
    id: string,
    captured_at: string,
    status: "running" | "completed" | "failed" | "aborted",
    overrides: Partial<PredictionSnapshot> = {},
  ) => {
    db.startRun({ id, repo: "owner/name", pr: 1, mode: overrides.mode ?? "pr" });
    if (status === "aborted") db.abortRun(id);
    else if (status !== "running") db.finishRun(id, { status });
    db.putBenchmarkSnapshot(snapshot(id, captured_at, overrides));
  };
  try {
    add("older-valid", "2026-01-01T00:00:00.000Z", "completed");
    add("newer-running", "2026-01-02T00:00:00.000Z", "running");
    add("newer-failed", "2026-01-03T00:00:00.000Z", "failed");
    add("newer-aborted", "2026-01-04T00:00:00.000Z", "aborted");
    add("newer-incomplete", "2026-01-05T00:00:00.000Z", "completed", {
      complete: false,
      completeness_reasons: ["incomplete"],
    });
    add("newer-incremental", "2026-01-06T00:00:00.000Z", "completed", { scope: "incremental" });
    add("newer-local", "2026-01-07T00:00:00.000Z", "completed", { mode: "branch" });
    expect(
      db.findBenchmarkSnapshot({
        repo: "owner/name",
        pr: 1,
        head_sha: "a".repeat(40),
        target_base_sha: targetBase,
      })?.snapshot.run_id,
    ).toBe("older-valid");
  } finally {
    db.close();
  }
});

test("state db repairs v25 snapshots without inferring target bases", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-state-v25-"));
  const path = join(dir, "state.db");
  const snapshot: PredictionSnapshot = {
    version: 1,
    run_id: "legacy",
    repo: "owner/name",
    pr: 1,
    head_sha: "a".repeat(40),
    tree_sha: "b".repeat(40),
    base_sha: "c".repeat(40),
    target_base_sha: "d".repeat(40),
    mode: "pr",
    scope: "full",
    captured_at: iso,
    complete: true,
    completeness_reasons: [],
    predictions: [],
    golden_bytes: null,
    golden_digest: null,
  };
  try {
    const seeded = await StateDb.open(path);
    seeded.startRun({ id: "legacy", repo: "owner/name", pr: 1, mode: "pr" });
    seeded.finishRun("legacy");
    seeded.putBenchmarkSnapshot(snapshot);
    seeded.close();
    const raw = new Database(path);
    raw.exec(
      "DROP INDEX benchmark_snapshots_lookup_idx; ALTER TABLE benchmark_snapshots DROP COLUMN target_base_sha; PRAGMA user_version = 25",
    );
    raw.close();
    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    expect(migrated.diagnostics().userVersion).toBe(32);
    expect(
      migratedRaw.query("SELECT target_base_sha FROM benchmark_snapshots WHERE run_id = 'legacy'").get(),
    ).toEqual({ target_base_sha: null });
    expect(migrated.getRun("legacy")).toMatchObject({
      bench_recall: null,
      bench_precision: null,
      bench_coverage: null,
      bench_status: null,
    });
    expect(migrated.getBenchmarkSnapshot("legacy")?.snapshot).toEqual(snapshot);
    expect(
      migrated.findBenchmarkSnapshot({
        repo: "owner/name",
        pr: 1,
        head_sha: "a".repeat(40),
        target_base_sha: "d".repeat(40),
      }),
    ).toBeNull();
    migrated.close();
    const reopened = await StateDb.open(path);
    expect(reopened.diagnostics().userVersion).toBe(32);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("state db migrates and preserves command receipts and PR command state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-pr-commands-"));
  const path = join(dir, "state.db");
  const receipt = (comment_id: string, body_digest = "b".repeat(64)) => ({
    repo: "Owner/Repo",
    pr: 7,
    comment_id,
    command: "review",
    actor: "octo",
    target_head: "a".repeat(40),
    body_digest,
    created_at: iso,
    claim_token: `token-${comment_id}`,
  });
  try {
    const db = await StateDb.open(path);
    const raw = (db as unknown as { db: Database }).db;
    expect(raw.query("PRAGMA table_info(pr_commands)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "comment_id", notnull: 1, pk: 3 }),
        expect.objectContaining({ name: "acked_at", notnull: 0 }),
        expect.objectContaining({ name: "claim_token", notnull: 0 }),
        expect.objectContaining({ name: "claimed_at", notnull: 0 }),
        expect.objectContaining({ name: "fix_branch", notnull: 0 }),
        expect.objectContaining({ name: "fix_commit", notnull: 0 }),
        expect.objectContaining({ name: "cost_usd", type: "REAL", notnull: 0 }),
        expect.objectContaining({ name: "cost_at", type: "TEXT", notnull: 0 }),
      ]),
    );
    db.initializeCommandCutoff({ repo: "owner/repo", number: 7, since: iso, since_id: "9", after_id: "9" });
    db.initializeCommandCutoff({
      repo: "owner/repo",
      number: 7,
      since: "2027-01-01T00:00:00.000Z",
      since_id: "10",
      after_id: "10",
    });
    db.advanceCommandCursor({
      repo: "owner/repo",
      number: 7,
      since: "2027-01-01T00:00:00.000Z",
      since_id: "1000",
    });
    expect(db.getPrState("owner/repo", 7)).toMatchObject({
      commands_since: "2027-01-01T00:00:00.000Z",
      commands_since_id: "1000",
      commands_after_id: "9",
    });
    expect(db.claimPrCommand(receipt("1"))).toBe(true);
    expect(db.claimPrCommand(receipt("1", "c".repeat(64)))).toBe(false);
    expect(await Promise.all([db.claimPrCommand(receipt("2")), db.claimPrCommand(receipt("2"))])).toEqual([
      true,
      false,
    ]);
    for (const id of ["3", "4", "5", "6"]) expect(db.claimPrCommand(receipt(id))).toBe(true);
    raw.run("UPDATE pr_commands SET status = 'pending' WHERE repo = ? AND pr = ? AND comment_id = ?", [
      "owner/repo",
      7,
      "2",
    ]);
    expect(db.listPendingPrCommands("owner/repo", 7)).toEqual([]);
    expect(
      db.finishPrCommand({
        repo: "owner/repo",
        pr: 7,
        comment_id: "1",
        status: "completed",
        claim_token: "token-1",
        run_id: "run-1",
      }),
    ).toBe(true);
    expect(
      db.finishPrCommand({
        repo: "owner/repo",
        pr: 7,
        comment_id: "3",
        status: "refused",
        claim_token: "token-3",
      }),
    ).toBe(true);
    expect(
      db.finishPrCommand({
        repo: "owner/repo",
        pr: 7,
        comment_id: "4",
        status: "failed",
        claim_token: "token-4",
      }),
    ).toBe(true);
    expect(db.listPendingPrCommands("owner/repo", 7)).toEqual([
      expect.objectContaining({ comment_id: "1", status: "completed", acked_at: null }),
      expect.objectContaining({ comment_id: "3", status: "refused", acked_at: null }),
      expect.objectContaining({ comment_id: "4", status: "failed", acked_at: null }),
    ]);
    db.markPrCommandReplyPosted({ repo: "owner/repo", pr: 7, comment_id: "1", reply_kind: "review" });
    db.recordPrCommandReactionIntent({ repo: "owner/repo", pr: 7, comment_id: "1", content: "+1" });
    expect(() => db.markPrCommandAcked({ repo: "owner/repo", pr: 7, comment_id: "1" })).toThrow(
      "Acknowledgement requires confirmed reply, ack and settled eyes cleanup",
    );
    db.recordPrCommandReactionRemoved({ repo: "owner/repo", pr: 7, comment_id: "1", content: "+1" });
    expect(
      db.getPrCommandReaction({ repo: "owner/repo", pr: 7, comment_id: "1", content: "+1" })?.added_at,
    ).toBeNull();
    db.markPrCommandAcked({ repo: "owner/repo", pr: 7, comment_id: "1" });
    expect(db.listPendingPrCommands("owner/repo", 7)).toEqual([
      expect.objectContaining({ comment_id: "3", status: "refused", acked_at: null }),
      expect.objectContaining({ comment_id: "4", status: "failed", acked_at: null }),
    ]);
    db.setPrIgnored({ repo: "owner/repo", number: 7, ignored: true });
    db.markPolled({ repo: "owner/repo", number: 7, head_sha: "d".repeat(40) });
    expect(db.getPrState("owner/repo", 7)).toMatchObject({
      commands_since: "2027-01-01T00:00:00.000Z",
      ignored_at: expect.any(String),
      last_polled_sha: "d".repeat(40),
    });
    db.close();

    const reopened = await StateDb.open(path);
    expect(reopened.listPendingPrCommands("owner/repo", 7)).toEqual([
      expect.objectContaining({ comment_id: "3", status: "refused", acked_at: null }),
      expect.objectContaining({ comment_id: "4", status: "failed", acked_at: null }),
    ]);
    reopened.markPrCommandReplyPosted({ repo: "owner/repo", pr: 7, comment_id: "3", reply_kind: "review" });
    reopened.recordPrCommandReactionIntent({
      repo: "owner/repo",
      pr: 7,
      comment_id: "3",
      content: "confused",
    });
    reopened.recordPrCommandReactionAdded({
      repo: "owner/repo",
      pr: 7,
      comment_id: "3",
      content: "confused",
    });
    reopened.markPrCommandAcked({ repo: "owner/repo", pr: 7, comment_id: "3" });
    reopened.markPrCommandReplyPosted({ repo: "owner/repo", pr: 7, comment_id: "4", reply_kind: "review" });
    reopened.recordPrCommandReactionIntent({
      repo: "owner/repo",
      pr: 7,
      comment_id: "4",
      content: "confused",
    });
    reopened.recordPrCommandReactionAdded({
      repo: "owner/repo",
      pr: 7,
      comment_id: "4",
      content: "confused",
    });
    reopened.markPrCommandAcked({ repo: "owner/repo", pr: 7, comment_id: "4" });
    reopened.setPrIgnored({ repo: "owner/repo", number: 7, ignored: false });
    expect(reopened.listPendingPrCommands("owner/repo", 7)).toEqual([]);
    expect(reopened.getPrState("owner/repo", 7)?.ignored_at).toBeNull();
    expect(reopened.getPrState("owner/repo", 7)?.commands_after_id).toBe("9");
    reopened.close();

    const legacy = new Database(path);
    legacy.exec(
      "DROP TABLE pr_commands; ALTER TABLE prs DROP COLUMN ignored_at; ALTER TABLE prs DROP COLUMN commands_since; ALTER TABLE prs DROP COLUMN commands_after_id; PRAGMA user_version = 30",
    );
    legacy.close();
    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    for (const table of ["prs", "pr_commands"]) {
      expect(migratedRaw.query(`PRAGMA table_info(${table})`).all()).not.toEqual([]);
    }
    expect(migrated.getPrState("owner/repo", 7)).toMatchObject({
      commands_since: null,
      ignored_at: null,
    });
    migrated.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("command lease renewal and finish use matching tokens", async () => {
  const db = await StateDb.open(":memory:");
  const raw = (db as unknown as { db: Database }).db;
  const receipt = {
    repo: "owner/repo",
    pr: 1,
    comment_id: "1",
    command: "review",
    actor: "octo",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: iso,
    claim_token: "owner-token",
  };
  try {
    expect(db.claimPrCommand(receipt)).toBe(true);
    expect(
      db.acquirePrReviewLease({
        repo: receipt.repo,
        pr: receipt.pr,
        owner: "a",
        staleBefore: "2000-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    expect(
      db.acquirePrReviewLease({
        repo: receipt.repo,
        pr: receipt.pr,
        owner: "b",
        staleBefore: "2000-01-01T00:00:00.000Z",
      }),
    ).toBe(false);
    expect(db.renewPrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "b" })).toBe(false);
    expect(db.renewPrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "a" })).toBe(true);
    expect(db.releasePrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "b" })).toBe(false);
    expect(db.releasePrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "a" })).toBe(true);
    expect(
      db.acquirePrReviewLease({
        repo: receipt.repo,
        pr: receipt.pr,
        owner: "a",
        staleBefore: "2000-01-01T00:00:00.000Z",
      }),
    ).toBe(true);
    raw.run("UPDATE pr_review_leases SET renewed_at = ? WHERE repo = ? AND pr = ?", [
      "2000-01-01T00:00:00.000Z",
      receipt.repo,
      receipt.pr,
    ]);
    expect(
      db.acquirePrReviewLease({
        repo: receipt.repo,
        pr: receipt.pr,
        owner: "b",
        staleBefore: "2000-01-01T00:00:01.000Z",
      }),
    ).toBe(true);
    expect(db.renewPrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "a" })).toBe(false);
    expect(db.releasePrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "a" })).toBe(false);
    expect(db.renewPrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "b" })).toBe(true);
    expect(db.releasePrReviewLease({ repo: receipt.repo, pr: receipt.pr, owner: "b" })).toBe(true);
    expect(
      db.renewPrCommand({ repo: receipt.repo, pr: 1, comment_id: "1", claim_token: "owner-token" }),
    ).toBe(true);
    expect(raw.query("SELECT claimed_at FROM pr_commands WHERE comment_id = ?").get("1")).not.toEqual({
      claimed_at: "2000-01-01T00:00:00.000Z",
    });
    expect(db.renewPrCommand({ repo: receipt.repo, pr: 1, comment_id: "1", claim_token: "wrong" })).toBe(
      false,
    );
    expect(
      db.renewPrCommand({ repo: receipt.repo, pr: 1, comment_id: "missing", claim_token: "owner-token" }),
    ).toBe(false);
    expect(db.finishPrCommand({ ...receipt, status: "completed", claim_token: "wrong" })).toBe(false);
    expect(db.finishPrCommand({ ...receipt, status: "completed", claim_token: "owner-token" })).toBe(true);
    expect(
      raw.query("SELECT status, claim_token, claimed_at FROM pr_commands WHERE comment_id = ?").get("1"),
    ).toEqual({
      status: "completed",
      claim_token: null,
      claimed_at: null,
    });
  } finally {
    db.close();
  }
});

test("command lease migration preserves existing receipt rows", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-command-lease-"));
  const path = join(dir, "state.db");
  try {
    const db = await StateDb.open(path);
    expect(
      db.claimPrCommand({
        repo: "owner/repo",
        pr: 1,
        comment_id: "1",
        command: "fix",
        actor: "octo",
        target_head: "a".repeat(40),
        body_digest: "b".repeat(64),
        created_at: iso,
        claim_token: "owner-token",
      }),
    ).toBe(true);
    db.close();
    const legacy = new Database(path);
    legacy.exec(
      "ALTER TABLE pr_commands DROP COLUMN claim_token; ALTER TABLE pr_commands DROP COLUMN claimed_at; ALTER TABLE pr_commands DROP COLUMN reply; ALTER TABLE pr_commands DROP COLUMN reply_posted_at; ALTER TABLE pr_commands DROP COLUMN fix_branch; ALTER TABLE pr_commands DROP COLUMN fix_commit",
    );
    legacy.close();
    const migrated = await StateDb.open(path);
    const raw = (migrated as unknown as { db: Database }).db;
    expect(raw.query("PRAGMA table_info(pr_commands)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "claim_token", notnull: 0 }),
        expect.objectContaining({ name: "claimed_at", notnull: 0 }),
        expect.objectContaining({ name: "reply", notnull: 0 }),
        expect.objectContaining({ name: "reply_posted_at", notnull: 0 }),
        expect.objectContaining({ name: "fix_branch", notnull: 0 }),
        expect.objectContaining({ name: "fix_commit", notnull: 0 }),
      ]),
    );
    expect(
      raw
        .query(
          "SELECT command, claim_token, claimed_at, reply, reply_posted_at, fix_branch, fix_commit FROM pr_commands WHERE comment_id = ?",
        )
        .get("1"),
    ).toEqual({
      command: "fix",
      claim_token: null,
      claimed_at: null,
      reply: null,
      reply_posted_at: null,
      fix_branch: null,
      fix_commit: null,
    });
    migrated.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("fix publication receipts are token-fenced and durable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-fix-publication-"));
  const path = join(dir, "state.db");
  const receipt = (comment_id: string, command = "fix") => ({
    repo: "owner/repo",
    pr: 1,
    comment_id,
    command,
    actor: "octo",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: iso,
    claim_token: `token-${comment_id}`,
  });
  const publication = { fix_branch: "revu/fix/1", fix_commit: "c".repeat(40) };
  try {
    const db = await StateDb.open(path);
    expect(db.claimPrCommand(receipt("1"))).toBe(true);
    expect(
      db.getPrCommandFixPublication({
        repo: "owner/repo",
        pr: 1,
        comment_id: "0001",
        claim_token: "token-1",
      }),
    ).toBeNull();
    expect(db.recordPrCommandFixPublication({ ...receipt("1"), ...publication })).toBe(true);
    expect(
      db.getPrCommandFixPublication({ repo: "owner/repo", pr: 1, comment_id: "1", claim_token: "token-1" }),
    ).toEqual({ branch: publication.fix_branch, commit: publication.fix_commit });
    expect(db.recordPrCommandFixPublication({ ...receipt("1"), ...publication })).toBe(true);
    expect(
      db.recordPrCommandFixPublication({ ...receipt("1"), ...publication, fix_branch: "revu/fix/other" }),
    ).toBe(false);
    expect(
      db.recordPrCommandFixPublication({ ...receipt("1"), ...publication, fix_commit: "d".repeat(40) }),
    ).toBe(false);
    expect(db.recordPrCommandFixPublication({ ...receipt("1"), ...publication, claim_token: "stale" })).toBe(
      false,
    );
    expect(
      db.getPrCommandFixPublication({ repo: "owner/repo", pr: 1, comment_id: "1", claim_token: "stale" }),
    ).toBeNull();
    expect(db.claimPrCommand(receipt("3", "review"))).toBe(true);
    expect(db.recordPrCommandFixPublication({ ...receipt("3", "review"), ...publication })).toBe(false);
    expect(
      db.getPrCommandFixPublication({ repo: "owner/repo", pr: 1, comment_id: "3", claim_token: "token-3" }),
    ).toBeNull();
    expect(db.claimPrCommand(receipt("4"))).toBe(true);
    const raw = (db as unknown as { db: Database }).db;
    raw.run("UPDATE pr_commands SET status = 'pending' WHERE comment_id = ?", ["4"]);
    expect(db.recordPrCommandFixPublication({ ...receipt("4"), ...publication })).toBe(false);
    expect(
      db.getPrCommandFixPublication({ repo: "owner/repo", pr: 1, comment_id: "4", claim_token: "token-4" }),
    ).toBeNull();
    expect(db.claimPrCommand(receipt("2"))).toBe(true);
    raw.run("UPDATE pr_commands SET fix_branch = ? WHERE comment_id = ?", [publication.fix_branch, "2"]);
    expect(() =>
      db.getPrCommandFixPublication({ repo: "owner/repo", pr: 1, comment_id: "2", claim_token: "token-2" }),
    ).toThrow("invalid fix publication receipt");
    db.close();

    const reopened = await StateDb.open(path);
    expect(
      reopened.getPrCommandFixPublication({
        repo: "owner/repo",
        pr: 1,
        comment_id: "1",
        claim_token: "token-1",
      }),
    ).toEqual({ branch: publication.fix_branch, commit: publication.fix_commit });
    expect(reopened.recordPrCommandFixPublication({ ...receipt("1"), ...publication })).toBe(true);
    expect(
      (reopened as unknown as { db: Database }).db
        .query("SELECT fix_branch, fix_commit FROM pr_commands WHERE comment_id = ?")
        .get("1"),
    ).toEqual(publication);
    expect(reopened.finishPrCommand({ ...receipt("1"), status: "completed" })).toBe(true);
    expect(
      reopened.getPrCommandFixPublication({
        repo: "owner/repo",
        pr: 1,
        comment_id: "1",
        claim_token: "token-1",
      }),
    ).toBeNull();
    expect(reopened.recordPrCommandFixPublication({ ...receipt("1"), ...publication })).toBe(false);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("state db records fix command costs once and includes them in daily cost", async () => {
  const dir = await mkdtemp(join(tmpdir(), "revu-command-cost-"));
  const path = join(dir, "state.db");
  const receipt = (comment_id: string, command = "fix", repo = "owner/repo") => ({
    repo,
    pr: 1,
    comment_id,
    command,
    actor: "octo",
    target_head: "a".repeat(40),
    body_digest: "b".repeat(64),
    created_at: iso,
    claim_token: `token-${comment_id}`,
  });
  try {
    const seeded = await StateDb.open(path);
    seeded.close();
    const legacy = new Database(path);
    legacy.exec(
      "ALTER TABLE pr_commands DROP COLUMN cost_usd; ALTER TABLE pr_commands DROP COLUMN cost_at; ALTER TABLE decisions DROP COLUMN input_tokens; ALTER TABLE decisions DROP COLUMN truncated; PRAGMA user_version = 31",
    );
    legacy.close();

    const db = await StateDb.open(path);
    const raw = (db as unknown as { db: Database }).db;
    expect(db.diagnostics().userVersion).toBe(32);
    expect(raw.query("PRAGMA table_info(decisions)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "input_tokens", type: "INTEGER", notnull: 0 }),
        expect.objectContaining({ name: "truncated", type: "INTEGER", notnull: 0 }),
      ]),
    );
    expect(raw.query("PRAGMA table_info(pr_commands)").all()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "cost_usd", type: "REAL", notnull: 0 }),
        expect.objectContaining({ name: "cost_at", type: "TEXT", notnull: 0 }),
      ]),
    );
    expect(db.claimPrCommand(receipt("today"))).toBe(true);
    expect(db.recordPrCommandCost({ repo: "Owner/Repo", pr: 1, comment_id: "today", cost_usd: 0.75 })).toBe(
      true,
    );
    expect(db.finishPrCommand({ ...receipt("today"), status: "completed" })).toBe(true);
    expect(db.recordPrCommandCost({ repo: "owner/repo", pr: 1, comment_id: "today", cost_usd: 2 })).toBe(
      false,
    );
    expect(raw.query("SELECT cost_usd FROM pr_commands WHERE comment_id = ?").get("today")).toEqual({
      cost_usd: 0.75,
    });
    raw.run("UPDATE pr_commands SET cost_at = ? WHERE comment_id = ?", ["2026-01-09T01:00:00.000Z", "today"]);

    expect(db.claimPrCommand(receipt("review", "review"))).toBe(true);
    expect(db.recordPrCommandCost({ repo: "owner/repo", pr: 1, comment_id: "review", cost_usd: 1 })).toBe(
      false,
    );
    expect(() =>
      db.recordPrCommandCost({ repo: "owner/repo", pr: 1, comment_id: "today", cost_usd: Number.NaN }),
    ).toThrow("invalid command cost");
    expect(() =>
      db.recordPrCommandCost({ repo: "owner/repo", pr: 1, comment_id: "today", cost_usd: -1 }),
    ).toThrow("invalid command cost");

    for (const [id, repo, at] of [
      ["yesterday", "owner/repo", "2026-01-08T23:59:59.000Z"],
      ["other", "other/repo", "2026-01-09T02:00:00.000Z"],
    ] as Array<[string, string, string]>) {
      expect(db.claimPrCommand(receipt(id, "fix", repo))).toBe(true);
      expect(db.recordPrCommandCost({ repo, pr: 1, comment_id: id, cost_usd: 0.5 })).toBe(true);
      raw.run("UPDATE pr_commands SET cost_at = ? WHERE comment_id = ?", [at, id]);
    }
    db.startRun({
      id: "today-run",
      repo: "owner/repo",
      mode: "branch",
      started_at: "2026-01-09T03:00:00.000Z",
    });
    raw.run("UPDATE runs SET cost_usd = ? WHERE id = ?", [1.25, "today-run"]);
    expect(db.dailyRunCost({ repo: "OWNER/REPO", now: "2026-01-09T12:00:00.000Z" })).toBe(2);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("stores gate decisions by run without overwriting earlier runs", async () => {
  const db = await StateDb.open(":memory:");
  try {
    db.startRun({ id: "gate-run-a", repo: "owner/repo", mode: "branch" });
    db.startRun({ id: "gate-run-b", repo: "owner/repo", mode: "branch" });
    db.replaceGateRunDecisions("gate-run-a", [
      { path: "a.ts", blob: null, treatment: "full", reason: "floor", source: "floor" },
    ]);
    db.replaceGateRunDecisions("gate-run-b", [
      { path: "a.ts", blob: "a".repeat(40), treatment: "light", reason: "memo", source: "memo" },
    ]);
    expect(db.listGateRunDecisions("gate-run-a")).toEqual([
      { path: "a.ts", blob: null, treatment: "full", reason: "floor", source: "floor" },
    ]);
    expect(db.listGateRunDecisions("gate-run-b")).toEqual([
      { path: "a.ts", blob: "a".repeat(40), treatment: "light", reason: "memo", source: "memo" },
    ]);
    const many = Array.from({ length: 41 }, (_, index) => ({
      path: `z${index.toString().padStart(2, "0")}.ts`,
      blob: null,
      treatment: "full" as const,
      reason: "floor",
      source: "floor" as const,
    }));
    db.replaceGateRunDecisions("gate-run-a", many);
    expect(db.listGateRunDecisions("gate-run-a")).toHaveLength(41);
    expect(db.listGateRunDecisions("gate-run-a").at(-1)?.path).toBe("z40.ts");
    expect(db.listGateRunDecisions("gate-run-b")).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("migrates gate decision source constraints without touching the default state DB", async () => {
  const fresh = await StateDb.open(":memory:");
  try {
    fresh.startRun({ id: "fresh-gate", repo: "owner/repo", mode: "branch" });
    fresh.replaceGateRunDecisions(
      "fresh-gate",
      ["floor", "memo", "model", "unavailable", "decision"].map((source) => ({
        path: `${source}.ts`,
        blob: null,
        treatment: "full" as const,
        reason: source,
        source: source as "floor" | "memo" | "model" | "unavailable" | "decision",
      })),
    );
    const freshRaw = (fresh as unknown as { db: Database }).db;
    expect(fresh.listGateRunDecisions("fresh-gate").map((row) => row.source)).toEqual([
      "decision",
      "floor",
      "memo",
      "model",
      "unavailable",
    ]);
    expect(
      (
        freshRaw
          .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gate_decisions'")
          .get() as { sql: string }
      ).sql,
    ).toContain("'decision'");
    expect(() =>
      freshRaw.run(
        "INSERT INTO gate_decisions(run_id, path, blob_id, treatment, reason, source) VALUES (?, ?, ?, ?, ?, ?)",
        ["fresh-gate", "invalid.ts", null, "full", "invalid", "invalid"],
      ),
    ).toThrow("CHECK constraint failed");
  } finally {
    fresh.close();
  }

  const dir = await mkdtemp(join(tmpdir(), "revu-gate-decisions-migrate-"));
  const path = join(dir, "state.db");
  try {
    expect(path).not.toBe(defaultStatePath());
    const initial = await StateDb.open(path);
    initial.startRun({ id: "legacy-gate", repo: "owner/repo", mode: "branch" });
    initial.close();
    const raw = new Database(path);
    raw.exec(`DROP TABLE gate_decisions;
      CREATE TABLE gate_decisions (run_id TEXT NOT NULL, path TEXT NOT NULL, blob_id TEXT, treatment TEXT NOT NULL CHECK(treatment IN ('full', 'light', 'skip')), reason TEXT NOT NULL CHECK(length(CAST(reason AS BLOB)) <= 120), source TEXT NOT NULL CHECK(source IN ('floor', 'memo', 'model', 'unavailable')), PRIMARY KEY(run_id, path), FOREIGN KEY(run_id) REFERENCES runs(id) ON DELETE CASCADE);
      CREATE INDEX gate_decisions_path_idx ON gate_decisions(path);
      INSERT INTO gate_decisions(run_id, path, blob_id, treatment, reason, source) VALUES
        ('legacy-gate', 'floor.ts', NULL, 'full', 'floor', 'floor'),
        ('legacy-gate', 'memo.ts', NULL, 'full', 'memo', 'memo'),
        ('legacy-gate', 'model.ts', NULL, 'full', 'model', 'model'),
        ('legacy-gate', 'unavailable.ts', NULL, 'full', 'unavailable', 'unavailable');`);
    raw.close();

    const migrated = await StateDb.open(path);
    const migratedRaw = (migrated as unknown as { db: Database }).db;
    const rows = migrated.listGateRunDecisions("legacy-gate");
    expect(rows.map((row) => row.source)).toEqual(["floor", "memo", "model", "unavailable"]);
    expect(
      (
        migratedRaw
          .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'gate_decisions'")
          .get() as { sql: string }
      ).sql,
    ).toContain("'decision'");
    expect(
      (migratedRaw.query("PRAGMA index_list(gate_decisions)").all() as { name: string }[]).some(
        (index) => index.name === "gate_decisions_path_idx",
      ),
    ).toBe(true);
    expect(migratedRaw.query("PRAGMA foreign_key_list(gate_decisions)").all()).toEqual(
      expect.arrayContaining([expect.objectContaining({ table: "runs", from: "run_id", to: "id" })]),
    );
    migrated.close();

    const reopened = await StateDb.open(path);
    expect(reopened.listGateRunDecisions("legacy-gate")).toEqual(rows);
    expect(
      (
        (reopened as unknown as { db: Database }).db.query("PRAGMA index_list(gate_decisions)").all() as {
          name: string;
        }[]
      ).some((index) => index.name === "gate_decisions_path_idx"),
    ).toBe(true);
    reopened.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("billing and repair routes survive strict start finish list and detail codecs", async () => {
  const db = await StateDb.open(":memory:");
  const usage = { input: 1, cache_read: 0, cache_write: 0, output: 2, reasoning: 3, turns: 1 };
  const instance = {
    reviewer: "correctness" as const,
    chunk: 1,
    sample: 1,
    tokens_est: 0,
    billing: "api" as const,
    fallback_from: "sub",
    provenance: {
      attempts: [
        {
          ordinal: 1,
          purpose: "initial" as const,
          outcome: "invalid_response" as const,
          usage,
          usage_complete: true,
          billing: "subscription" as const,
        },
        {
          ordinal: 2,
          purpose: "format_repair" as const,
          outcome: "error" as const,
          usage,
          usage_complete: false,
          billing: "api" as const,
          fallback_from: "sub",
        },
      ],
    },
  };
  try {
    db.startRun({ id: "billing-start", repo: "owner/name", mode: "branch", instances: [instance] });
    expect(db.getRun("billing-start")?.instances).toEqual([instance]);
    db.finishRun("billing-start", { status: "partial", instances: [instance] });
    expect(db.getRun("billing-start")?.instances).toEqual([instance]);
    expect(db.getRun(db.listRuns({ repo: "owner/name" })[0]?.id ?? "")?.instances).toEqual([instance]);
    for (const fields of [{ billing: "mixed" }, { fallback_from: "/auth/file" }, { accountId: "secret" }])
      expect(() =>
        db.startRun({
          id: "billing-invalid",
          repo: "owner/name",
          mode: "branch",
          instances: [{ ...instance, ...fields } as never],
        }),
      ).toThrow("invalid reviewer instance");
  } finally {
    db.close();
  }
});
